import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateDiscoveryExtension } from "@x402/extensions/bazaar";

import { REVENUE_ROUTES } from "../bazaar-buyer-copy.mjs";
import { receiveHeaderBlock, summarizeQuoteHeaders } from "../test/http1-header-block.mjs";
import { unsignedFacilitator } from "../test/fixtures/unsigned-facilitator.mjs";

const PAYMENT_REQUIRED_LIMIT = 6500;
const HEADER_BLOCK_LIMIT = 8192;
const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const probes = {
  "/read": "/read?url=https://example.com",
  "/extract": "/extract?url=https://example.com",
  "/enrich": "/enrich?domain=example.com",
  "/credits/pack-100": "/credits/pack-100?sku=credits_pack_100",
};

function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.once("error", reject);
  });
}

async function boot(port, dataDir, facilitator) {
  const child = spawn(process.execPath, ["server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      ...facilitator,
      PORT: String(port),
      PUBLIC_URL: "https://agents.samedaydesk.com",
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      MPP_SECRET_KEY: "readiness-check-secret-readiness-check",
      CREDIT_TOKEN_SECRET: "readiness-check-credit-secret",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out:\n${output.slice(-2000)}`)), 25_000);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-20_000);
      if (!output.includes(`x402-merchant listening on :${port}`)) return;
      clearTimeout(timer);
      resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`startup exited code=${code} signal=${signal}\n${output.slice(-4000)}`));
    });
  });
  return child;
}

function fail(message) {
  throw new Error(message);
}

async function check(base) {
  const [manifest, openapi, catalog, card] = await Promise.all([
    fetch(`${base}/.well-known/x402`).then((response) => response.json()),
    fetch(`${base}/openapi.json`).then((response) => response.json()),
    fetch(`${base}/.well-known/ai-catalog.json`).then((response) => response.json()),
    fetch(`${base}/mcp/server-card`).then((response) => response.json()),
  ]);
  const report = [];
  for (const route of REVENUE_ROUTES) {
    const item = manifest.items.find((entry) => entry.resource?.routeTemplate === route.route);
    if (!item) fail(`${route.route} missing from /.well-known/x402`);
    if (item.accepts?.[0]?.amount !== route.priceAtomicUsdc) fail(`${route.route} manifest amount ${item.accepts?.[0]?.amount}`);
    if (!String(item.resource?.description || "").startsWith(route.descriptionPrefix)) fail(`${route.route} manifest description`);
    if (!Array.isArray(item.resource?.tags) || item.resource.tags.length > 5) fail(`${route.route} tag cap`);
    if (item.resource.tags.join(",") !== route.tags.join(",")) fail(`${route.route} tags ${item.resource.tags}`);
    const offers = openapi.paths?.[route.route]?.get?.["x-payment-info"]?.offers;
    if (!Array.isArray(offers) || !offers.some((offer) => offer.amount === route.priceAtomicUsdc)) fail(`${route.route} openapi offer parity`);
    const raw = await receiveHeaderBlock(base, probes[route.route]);
    const wire = summarizeQuoteHeaders(raw);
    if (wire.status !== 402) fail(`${route.route} status ${wire.status}`);
    if (Buffer.byteLength(wire.value, "latin1") > PAYMENT_REQUIRED_LIMIT) fail(`${route.route} PAYMENT-REQUIRED ${wire.value.length}`);
    if (wire.headerBlockBytes >= HEADER_BLOCK_LIMIT) fail(`${route.route} header block ${wire.headerBlockBytes}`);
    const quote = JSON.parse(Buffer.from(wire.value, "base64").toString("utf8"));
    const extension = validateDiscoveryExtension(quote.extensions?.bazaar);
    if (!extension.valid) fail(`${route.route} bazaar ${extension.errors}`);
    if (!String(quote.resource?.description || "").startsWith(route.descriptionPrefix)) fail(`${route.route} header description`);
    if (quote.accepts?.[0]?.amount !== route.priceAtomicUsdc) fail(`${route.route} header amount`);
    const published = catalog.routes?.find((entry) => entry.route === route.route);
    const cardRoute = card._meta?.["com.samedaydesk/priced-routes"]?.find((entry) => entry.route === route.route);
    if (!published || published.priceAtomicUsdc !== route.priceAtomicUsdc) fail(`${route.route} ai-catalog price`);
    if (!cardRoute || cardRoute.priceAtomicUsdc !== route.priceAtomicUsdc) fail(`${route.route} server card price`);
    report.push({ route: route.route, amount: route.priceAtomicUsdc, paymentRequiredBytes: Buffer.byteLength(wire.value, "latin1"), headerBlockBytes: wire.headerBlockBytes });
  }
  return report;
}

const supplied = process.argv[2];
const hooks = [];
const dataDir = supplied ? null : await mkdtemp(path.join(tmpdir(), "bazaar-readiness-"));
const port = supplied ? null : await unusedPort();
const facilitator = supplied ? null : await unsignedFacilitator({ after(fn) { hooks.push(fn); } });
const child = supplied ? null : await boot(port, dataDir, facilitator);
try {
  const base = supplied ? supplied.replace(/\/$/, "") : `http://127.0.0.1:${port}`;
  const report = await check(base);
  console.log(JSON.stringify({ ok: true, routes: report }, null, 2));
} finally {
  if (child) child.kill("SIGTERM");
  for (const fn of hooks) await fn();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
}

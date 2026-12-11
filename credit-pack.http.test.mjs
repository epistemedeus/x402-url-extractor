import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateDiscoveryExtension } from "@x402/extensions/bazaar";

import { CREDIT_PACK_AMOUNT_ATOMIC, CREDIT_PACK_DESCRIPTION, REVENUE_ROUTES } from "./bazaar-buyer-copy.mjs";
import { CREDIT_PACK_PATH } from "./credit-pack.mjs";

const cwd = path.dirname(fileURLToPath(import.meta.url));
const PAYER = `0x${"2".repeat(40)}`;
const NETWORK = "eip155:8453";
const PAGE = "https://ok.example/";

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

async function startFakeFacilitator() {
  const calls = { settle: 0, verify: 0 };
  const server = createHttpServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/supported") {
      return send(200, { kinds: [{ network: NETWORK, scheme: "exact", x402Version: 2 }], extensions: [], signers: {} });
    }
    if (req.method === "POST" && req.url === "/verify") {
      calls.verify += 1;
      return send(200, { isValid: true, payer: PAYER });
    }
    if (req.method === "POST" && req.url === "/settle") {
      calls.settle += 1;
      return send(200, { success: true, payer: PAYER, transaction: `0x${"3".repeat(64)}`, network: NETWORK });
    }
    return send(404, { error: "unexpected_test_facilitator_request" });
  });
  await new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", resolve);
    server.once("error", reject);
  });
  return {
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

async function startMerchant({ dataDir, facilitatorUrl }) {
  const preloadPath = path.join(dataDir, "credit-fetch-hook.mjs");
  await writeFile(preloadPath, `
globalThis.__SAMEDAYDESK_EXTRACT_FETCH__ = async () => {
  const bytes = new TextEncoder().encode("<html><head><title>OK</title></head><body><p>hello credit</p></body></html>");
  let delivered = false;
  return {
    status: 200,
    url: ${JSON.stringify(PAGE)},
    headers: { get: (name) => name.toLowerCase() === "content-type" ? "text/html" : null },
    body: { getReader() { return { async read() { if (delivered) return { done: true }; delivered = true; return { done: false, value: bytes }; }, async cancel() {} }; } },
  };
};
`, "utf8");
  const port = await unusedPort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      FACILITATOR: "xpay",
      FACILITATOR_URL: facilitatorUrl,
      MPP_SECRET_KEY: "",
      PUBLIC_URL: "https://agents.samedaydesk.com",
      CREDIT_TOKEN_SECRET: "http-test-credit-secret",
      NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2000)}`)), 25_000);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-40_000);
      if (!output.includes(`x402-merchant listening on :${port}`)) return;
      clearTimeout(timer);
      resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`startup exited: code=${code} signal=${signal}\n${output.slice(-4000)}`));
    });
  });
  return { base: `http://127.0.0.1:${port}`, child, output: () => output };
}

function paymentHeader(challenge) {
  const accepted = challenge.accepts.find((entry) => entry.network === NETWORK && entry.scheme === "exact");
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted,
    payload: {
      signature: `0x${"4".repeat(130)}`,
      authorization: {
        from: PAYER,
        to: accepted.payTo,
        value: accepted.amount,
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: `0x${randomBytes(32).toString("hex")}`,
      },
    },
    extensions: {
      "payment-identifier": {
        info: { required: challenge.extensions?.["payment-identifier"]?.info?.required === true, id: `credit_${randomBytes(8).toString("hex")}` },
      },
    },
  })).toString("base64");
}

test("a paid credit pack redeems on /read and rejects forged tokens", { timeout: 60_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "credit-pack-http-"));
  const facilitator = await startFakeFacilitator();
  const merchant = await startMerchant({ dataDir, facilitatorUrl: facilitator.url });
  t.after(async () => {
    merchant.child.kill("SIGTERM");
    await facilitator.close();
    await new Promise((resolve) => {
      if (merchant.child.exitCode !== null || merchant.child.signalCode !== null) return resolve();
      const kill = setTimeout(() => merchant.child.kill("SIGKILL"), 2_000);
      merchant.child.once("exit", () => {
        clearTimeout(kill);
        resolve();
      });
    });
    await rm(dataDir, { recursive: true, force: true });
  });

  const unpaid = await fetch(`${merchant.base}${CREDIT_PACK_PATH}`);
  assert.equal(unpaid.status, 402);
  const challenge = JSON.parse(Buffer.from(unpaid.headers.get("payment-required"), "base64").toString("utf8"));
  const accepted = challenge.accepts.find((entry) => entry.scheme === "exact");
  assert.equal(accepted.amount, CREDIT_PACK_AMOUNT_ATOMIC);
  assert.equal(challenge.resource.description.startsWith("100 page reads or structured extracts for $5 USDC (50% savings vs per-call)"), true);
  assert.equal(validateDiscoveryExtension(challenge.extensions.bazaar).valid, true);

  const paid = await fetch(`${merchant.base}${CREDIT_PACK_PATH}`, { headers: { "payment-signature": paymentHeader(challenge) } });
  const voucher = await paid.json();
  assert.equal(paid.status, 200, JSON.stringify(voucher));
  assert.equal(voucher.remaining, 100);
  assert.equal(voucher.sku, "credits_pack_100");
  assert.equal(facilitator.calls.settle, 1);

  const read = await fetch(`${merchant.base}/read?url=${encodeURIComponent(PAGE)}`, {
    headers: { "x-credit-token": voucher.credit_token },
  });
  const page = await read.json();
  assert.equal(read.status, 200, JSON.stringify(page));
  assert.equal(read.headers.get("x-credits-remaining"), "99");
  assert.equal(facilitator.calls.settle, 1);

  const balance = await fetch(`${merchant.base}/credits/balance`, { headers: { "x-credit-token": voucher.credit_token } });
  assert.equal(balance.status, 200);
  assert.deepEqual(await balance.json(), {
    valid: true,
    credit_id: voucher.credit_id,
    remaining: 99,
    allowed_routes: ["/read", "/extract"],
    expires_at: voucher.expires_at,
  });
  assert.equal((await fetch(`${merchant.base}/credits/balance`)).status, 401);

  const parts = voucher.credit_token.split(".");
  const forged = `${parts[0]}.${parts[1]}.${parts[2][0] === "A" ? "B" : "A"}${parts[2].slice(1)}`;
  const rejected = await fetch(`${merchant.base}/read?url=${encodeURIComponent(PAGE)}`, { headers: { "x-credit-token": forged } });
  assert.equal(rejected.status, 402);
  assert.equal((await fetch(`${merchant.base}/credits/balance`, { headers: { "x-credit-token": forged } })).status, 401);
  assert.equal((await (await fetch(`${merchant.base}/credits/balance`, { headers: { "x-credit-token": voucher.credit_token } })).json()).remaining, 99);

  const enrich = await fetch(`${merchant.base}/enrich?domain=example.com`, { headers: { "x-credit-token": voucher.credit_token } });
  assert.equal(enrich.status, 402);
  assert.equal((await (await fetch(`${merchant.base}/credits/balance`, { headers: { "x-credit-token": voucher.credit_token } })).json()).remaining, 99);

  const [manifest, openapi, catalog, card] = await Promise.all([
    fetch(`${merchant.base}/.well-known/x402`).then((response) => response.json()),
    fetch(`${merchant.base}/openapi.json`).then((response) => response.json()),
    fetch(`${merchant.base}/.well-known/ai-catalog.json`).then((response) => response.json()),
    fetch(`${merchant.base}/mcp/server-card`).then((response) => response.json()),
  ]);
  for (const route of REVENUE_ROUTES) {
    const item = manifest.items.find((entry) => entry.resource?.routeTemplate === route.route);
    assert.equal(item.accepts[0].amount, route.priceAtomicUsdc, route.route);
    assert.equal(item.resource.description.startsWith(route.descriptionPrefix), true, route.route);
    assert.deepEqual(item.resource.tags, [...route.tags]);
    const offers = openapi.paths[route.route].get["x-payment-info"].offers;
    assert.ok(offers.some((offer) => offer.amount === route.priceAtomicUsdc), route.route);
    const published = catalog.routes.find((entry) => entry.route === route.route);
    assert.equal(published.priceAtomicUsdc, route.priceAtomicUsdc);
    assert.equal(published.description.startsWith(route.descriptionPrefix), true);
  }
  assert.equal(card._meta["com.samedaydesk/priced-routes"].some((entry) => entry.route === CREDIT_PACK_PATH), true);
  assert.equal(CREDIT_PACK_DESCRIPTION.startsWith("100 page reads"), true);
});

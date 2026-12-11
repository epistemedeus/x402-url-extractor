import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { unsignedFacilitator } from "./test/fixtures/unsigned-facilitator.mjs";
import { renderGatewayLanding, wantsGatewayHtml } from "./gateway-landing.mjs";

const cwd = path.dirname(fileURLToPath(import.meta.url));
const GLAMA_CONNECTOR_HREF = "https://glama.ai/mcp/connectors/io.github.epistemedeus/x402-data-gateway";
const GLAMA_CONNECTOR_ANCHOR = `<a href="${GLAMA_CONNECTOR_HREF}">Glama MCP Connector</a>`;

function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.once("error", reject);
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test("serves HTML only to explicit browser-style clients", () => {
  assert.equal(wantsGatewayHtml("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"), true);
  assert.equal(wantsGatewayHtml("application/json"), false);
  assert.equal(wantsGatewayHtml("application/json,text/html"), false);
  assert.equal(wantsGatewayHtml("*/*"), false);
  assert.equal(wantsGatewayHtml(""), false);
});

test("renders a responsive human map without weakening the machine contract", () => {
  const paidRoutes = Object.fromEntries(Array.from({ length: 14 }, (_, index) => [
    `GET /tool-${index + 1}?value=`,
    `$0.0${index + 1} - deterministic result ${index + 1}`,
  ]));
  const html = renderGatewayLanding({
    service: "SameDayDesk agent gateway",
    what: "Pay per call.",
    machineCommerce: { paymentProtocols: ["x402", "mpp"], manifest: "/.well-known/x402", openapi: "/openapi.json" },
    paidRoutes,
    network: "eip155:8453",
    payTo: "0x1111111111111111111111111111111111111111",
  });
  assert.match(html, /SameDayDesk Agent Payment Gateway/);
  assert.match(html, />14<\/strong><span>paid tools/);
  assert.match(html, /x402 \+ mpp/);
  assert.match(html, /Human guide and seller integration/);
  assert.match(html, /\/mpp-openapi\.json/);
  assert.match(html, /application\/json/);
  assert.match(html, /<h3>For agents<\/h3>[\s\S]*?<a href="https:\/\/glama\.ai\/mcp\/connectors\/io\.github\.epistemedeus\/x402-data-gateway">Glama MCP Connector<\/a>/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.equal(html.includes("\u2014"), false);
});

test("GET / HTML links the Glama connector and JSON stays a descriptor", { timeout: 60_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "gateway-landing-glama-"));
  const facilitator = await unsignedFacilitator(t);
  const port = await unusedPort();
  const child = spawn(process.execPath, ["--import", "./test/independent-recovery-preload.mjs", "server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...facilitator,
      PORT: String(port),
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      MPP_SECRET_KEY: "",
      PUBLIC_URL: "https://agents.samedaydesk.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  t.after(async () => {
    await stopChild(child);
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2000)}`)), 30_000);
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
      reject(new Error(`startup exited before listening: code=${code} signal=${signal}\n${output.slice(-4000)}`));
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  const base = `http://127.0.0.1:${port}`;
  const htmlResponse = await fetch(`${base}/`, { headers: { accept: "text/html" } });
  const html = await htmlResponse.text();
  assert.equal(htmlResponse.status, 200);
  assert.match(htmlResponse.headers.get("content-type") || "", /text\/html/);
  assert.equal(html.includes(GLAMA_CONNECTOR_ANCHOR), true);
  assert.match(html, /<h3>For agents<\/h3>[\s\S]*?href="https:\/\/glama\.ai\/mcp\/connectors\/io\.github\.epistemedeus\/x402-data-gateway"/);

  const jsonResponse = await fetch(`${base}/`, { headers: { accept: "application/json" } });
  const raw = await jsonResponse.text();
  const descriptor = JSON.parse(raw);
  assert.equal(jsonResponse.status, 200);
  assert.match(jsonResponse.headers.get("content-type") || "", /application\/json/);
  assert.equal(typeof descriptor.service, "string");
  assert.equal(descriptor.service.length > 0, true);
  assert.equal(typeof descriptor.paidRoutes, "object");
  assert.equal(descriptor.paidRoutes === null, false);
  assert.equal(typeof descriptor.machineCommerce, "object");
  assert.equal(descriptor.machineCommerce === null, false);
  assert.equal(raw.includes(GLAMA_CONNECTOR_HREF), false);
  assert.equal(raw.includes("<a href="), false);
});

test("escapes route and descriptor content", () => {
  const html = renderGatewayLanding({
    service: "<script>alert(1)</script>",
    what: "<img src=x onerror=alert(1)>",
    machineCommerce: { paymentProtocols: ["x402"], manifest: "/manifest", openapi: "/openapi.json" },
    paidRoutes: { "GET /<script>": "$0.01 - <b>unsafe</b>" },
    network: "eip155:8453",
    payTo: "0x1111111111111111111111111111111111111111",
  });
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
});

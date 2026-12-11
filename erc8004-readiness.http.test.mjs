import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { keccak256Hex, keccak256Prefixed, writeErc8004Json } from "./keccak256.mjs";
import { buildSolanaAgentRegistration } from "./solana-agent-registration.mjs";
import { unsignedFacilitator } from "./test/fixtures/unsigned-facilitator.mjs";

const cwd = path.dirname(fileURLToPath(import.meta.url));
const host = "agents.samedaydesk.com";
const canonicalOrigin = `https://${host}`;
const unmintedOrigin = "https://agents.samedaydesk.com.example";
const solanaAsset = "9xQeWvG816bUx9EPfEZrjB7XbVjMLHcnmvheqnzzUNNu";
const fox = "The quick brown fox jumps over the lazy dog";

function mintedRegistrations(publicUrl, agentAsset) {
  const built = buildSolanaAgentRegistration({
    publicUrl,
    ...(agentAsset ? { agentAsset } : {}),
  });
  return Array.isArray(built.registrations) ? built.registrations : [];
}

function agentIds(value, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) agentIds(item, found);
    return found;
  }
  if (value && typeof value === "object") {
    if (Object.hasOwn(value, "agentId")) found.push(value.agentId);
    for (const child of Object.values(value)) agentIds(child, found);
  }
  return found;
}

async function bootMerchant(t, { publicUrl, agentAsset, unmintedOrigin = false } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "erc8004-readiness-"));
  const port = await unusedPort();
  const facilitator = await unsignedFacilitator(t);
  const child = spawn(process.execPath, [
    ...(unmintedOrigin ? ["--import", "./test/erc8004-unminted-origin-register.mjs"] : []),
    "server.js",
  ], {
    cwd,
    env: {
      PATH: process.env.PATH,
      ...facilitator,
      PORT: String(port),
      PUBLIC_URL: publicUrl,
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      MPP_SECRET_KEY: "",
      ...(agentAsset ? { SOLANA_AGENT_ASSET: agentAsset } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2000)}`)), 25_000);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-20_000);
      if (!output.includes(`x402-merchant listening on :${port}`) || !output.includes("MCP server:  POST /mcp (26 paid tools)")) return;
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
  return `http://127.0.0.1:${port}`;
}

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

test("keccak256 is Ethereum Keccak, not SHA3-256", () => {
  assert.equal(keccak256Hex(""), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(keccak256Hex("abc"), "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
  assert.equal(keccak256Hex(fox), "4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15");
  assert.equal(keccak256Prefixed("abc"), "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
  assert.notEqual(keccak256Hex("abc"), createHash("sha3-256").update("abc").digest("hex"));
});

test("ERC-8004 response hash covers the exact JSON bytes and stays out of the body", () => {
  const headers = new Map();
  const res = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    end(body) { this.body = body; },
  };
  res.setHeader("Access-Control-Expose-Headers", "PAYMENT-REQUIRED, PAYMENT-RESPONSE");
  res.setHeader("Cache-Control", "no-store");
  const value = { ok: true, decision: "pass", note: "audit" };
  const hash = writeErc8004Json(res, 200, value);
  const body = Buffer.from(res.body).toString("utf8");
  assert.equal(res.statusCode, 200);
  assert.equal(hash, keccak256Prefixed(body));
  assert.equal(res.getHeader("X-ERC8004-Response-Hash"), hash);
  assert.match(hash, /^0x[0-9a-f]{64}$/);
  assert.equal(JSON.parse(body).decision, "pass");
  assert.equal(Object.hasOwn(JSON.parse(body), "responseHash"), false);
  assert.equal(body.includes(hash), false);
  const exposed = String(res.getHeader("Access-Control-Expose-Headers")).toLowerCase();
  assert.match(exposed, /payment-required/);
  assert.match(exposed, /x-erc8004-response-hash/);
  assert.equal(res.getHeader("Content-Type"), "application/json; charset=utf-8");
});

test("canonical origin preserves minted Base registrations verbatim", { timeout: 60_000 }, async (t) => {
  const base = await bootMerchant(t, { publicUrl: canonicalOrigin });
  const registration = await fetch(`${base}/.well-known/agent-registration.json`);
  const text = await registration.text();
  const document = JSON.parse(text);
  assert.equal(registration.status, 200);
  assert.equal(registration.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(registration.headers.get("access-control-allow-origin"), "*");
  assert.match(String(registration.headers.get("access-control-expose-headers")), /ETag/);
  const etag = registration.headers.get("etag");
  assert.equal(etag, `"${createHash("sha256").update(text).digest("hex")}"`);
  assert.equal(document.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.deepEqual(document.registrations, mintedRegistrations(canonicalOrigin));
  assert.deepEqual(document.registrations, [{
    agentId: 60634,
    agentRegistry: "eip155:8453:0x8004a169fb4a3325136eb29fa0ceb6d2e539a432",
  }]);
  assert.equal(Object.hasOwn(document, "responseHash"), false);
  const endpoints = new Set(document.services.map((service) => service.endpoint));
  assert.equal(endpoints.has(`${canonicalOrigin}/mcp/server-card`), true);
  assert.equal(endpoints.has(`${canonicalOrigin}/openapi.json`), true);
  assert.equal(endpoints.has(`${canonicalOrigin}/.well-known/ai-catalog.json`), true);
  assert.equal(document.services.find((service) => service.name === "OpenAPI").version, "3.1.0");
  const head = await fetch(`${base}/.well-known/agent-registration.json`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.get("etag"), etag);
  const cached = await fetch(`${base}/.well-known/agent-registration.json`, { headers: { "if-none-match": etag } });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), "");
  const options = await fetch(`${base}/.well-known/agent-registration.json`, { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
  for (const route of ["/conformance/sep2127-audit", "/conformance/x402-budget-audit"]) {
    const bare = await fetch(base + route);
    assert.equal(bare.status, 402, route);
    const denied = await fetch(`${base}${route}?url=https%3A%2F%2F127.0.0.1%2F`);
    assert.equal(denied.status, 400, route);
    assert.equal((await denied.json()).charged, false);
    const plain = await fetch(`${base}${route}?url=http%3A%2F%2Fexample.com%2F`);
    assert.equal(plain.status, 400, route);
  }
  const openapi = await fetch(`${base}/openapi.json`).then((response) => response.json());
  for (const route of ["/conformance/sep2127-audit", "/conformance/x402-budget-audit"]) {
    const operation = openapi.paths[route].get;
    assert.equal(operation["x-payment-info"].price.amount, "0.05");
    assert.ok(operation["x-payment-info"].offers.length > 0);
    assert.equal(openapi.openapi, "3.1.0");
  }
});

test("canonical origin keeps the Solana asset beside the minted Base registration", { timeout: 60_000 }, async (t) => {
  const base = await bootMerchant(t, { publicUrl: canonicalOrigin, agentAsset: solanaAsset });
  const registration = await fetch(`${base}/.well-known/agent-registration.json`);
  const document = await registration.json();
  assert.equal(registration.status, 200);
  assert.deepEqual(document.registrations, mintedRegistrations(canonicalOrigin, solanaAsset));
  assert.equal(document.registrations[0].agentId, solanaAsset);
  assert.equal(document.registrations[1].agentId, 60634);
  assert.equal(document.registrations[1].agentRegistry, "eip155:8453:0x8004a169fb4a3325136eb29fa0ceb6d2e539a432");
});

test("an unminted origin publishes an empty registrations array", { timeout: 60_000 }, async (t) => {
  const base = await bootMerchant(t, { publicUrl: unmintedOrigin, unmintedOrigin: true });
  const registration = await fetch(`${base}/.well-known/agent-registration.json`);
  const text = await registration.text();
  const document = JSON.parse(text);
  assert.equal(registration.status, 200);
  assert.deepEqual(document.registrations, []);
  assert.deepEqual(mintedRegistrations(unmintedOrigin), []);
  assert.deepEqual(agentIds(document), []);
  assert.equal(text.includes("60634"), false);
  assert.equal(text.includes(solanaAsset), false);
  const endpoints = new Set(document.services.map((service) => service.endpoint));
  assert.equal(endpoints.has(`${unmintedOrigin}/mcp/server-card`), true);
  assert.equal(endpoints.has(`${unmintedOrigin}/openapi.json`), true);
  assert.equal(endpoints.has(`${unmintedOrigin}/.well-known/ai-catalog.json`), true);
});

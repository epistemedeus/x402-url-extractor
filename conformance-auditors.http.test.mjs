import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  ConformanceAuditError,
  auditSep2127,
  auditX402Budget,
  isBlockedConformanceAddress,
  normalizeConformanceTarget,
} from "./conformance-auditors.mjs";
import { unsignedFacilitator } from "./test/fixtures/unsigned-facilitator.mjs";

const exec = promisify(execFile);
const cwd = path.dirname(fileURLToPath(import.meta.url));
const host = "agents.samedaydesk.com";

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

function throwsCode(value, code, options) {
  assert.throws(() => normalizeConformanceTarget(value, options), (error) => (
    error instanceof ConformanceAuditError && error.code === code
  ));
}

test("conformance targets reject private, tunnel, and credential URLs before DNS", () => {
  for (const url of [
    "https://127.0.0.1/",
    "https://10.1.2.3/",
    "https://192.168.1.9/",
    "https://169.254.169.254/",
    "https://172.16.4.1/",
    "https://100.64.1.1/",
    "https://[::1]/",
    "https://[fc00::1]/",
    "https://[fe80::1]/",
    "https://[2002:7f00:1::1]/",
    "https://[2001:0:4136::1]/",
    "https://[64:ff9b:1::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://localhost/",
  ]) throwsCode(url, "ssrf_blocked");
  throwsCode("https://10.9.8.7/", "ssrf_blocked", { allowLoopback: true });
  throwsCode("http://example.com/", "invalid_url");
  throwsCode("https://user:pass@example.com/", "invalid_url");
  throwsCode("https://example.com/path?token=secret", "invalid_url");
  assert.equal(isBlockedConformanceAddress("8.8.8.8"), false);
  assert.equal(isBlockedConformanceAddress("127.0.0.1", { allowLoopback: true }), false);
  const allowed = normalizeConformanceTarget("https://127.0.0.1:8443/paid", { allowLoopback: true });
  assert.equal(allowed.hostname, "127.0.0.1");
  assert.equal(allowed.pathname, "/paid");
  const named = normalizeConformanceTarget("https://example.com/check?x=1");
  assert.equal(named.origin, "https://example.com");
});

function quotedSha256(body) {
  return `"${createHash("sha256").update(body).digest("hex")}"`;
}

function paymentHeaderInRange(min, max) {
  const bazaar = { info: { input: {} }, schema: { type: "object" } };
  for (let pad = 0; pad < 20000; pad += 1) {
    const encoded = Buffer.from(JSON.stringify({
      x402Version: 2,
      extensions: { bazaar },
      pad: "a".repeat(pad),
    })).toString("base64");
    if (encoded.length >= min && encoded.length <= max) return encoded;
    if (encoded.length > max) break;
  }
  throw new Error(`no PAYMENT-REQUIRED value between ${min} and ${max}`);
}

async function fixtureServer(t, { broken = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "conformance-fixture-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1"]);
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  const card = Buffer.from(JSON.stringify({ name: "fixture", version: "1", remotes: [{ type: "streamable-http", url: "https://127.0.0.1/mcp" }] }));
  const catalog = Buffer.from(JSON.stringify({
    specVersion: "0.9",
    host: { displayName: "Fixture Gateway" },
    entries: [{ identifier: "urn:fixture", type: "application/mcp-server-card+json", url: "https://127.0.0.1/mcp/server-card" }],
  }));
  const registration = Buffer.from(JSON.stringify({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    registrations: [],
    services: [{ name: "MCP Server Card", endpoint: "https://127.0.0.1/mcp/server-card" }],
  }));
  const documents = new Map([
    ["/mcp/server-card", { media: "application/mcp-server-card+json; charset=utf-8", body: card }],
    ["/.well-known/mcp/server-card.json", { media: "application/mcp-server-card+json; charset=utf-8", body: card }],
    ["/.well-known/ai-catalog.json", { media: "application/ai-catalog+json; charset=utf-8", body: catalog }],
    ["/.well-known/agent-registration.json", { media: "application/json; charset=utf-8", body: registration }],
  ]);
  const smallPayment = Buffer.from(JSON.stringify({
    x402Version: 2,
    extensions: { bazaar: { info: {}, schema: {} } },
  })).toString("base64");
  const warnPayment = paymentHeaderInRange(6501, 7000);
  const failPayment = paymentHeaderInRange(8193, 20000);
  const hits = [];
  const server = createHttpsServer({ key, cert }, (req, res) => {
    const url = new URL(req.url, "https://127.0.0.1");
    hits.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/redirect") {
      res.writeHead(302, { location: "/paid" }).end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/mcp") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [
        { name: "read", annotations: { readOnlyHint: true } },
        { name: "pay", annotations: { readOnlyHint: false } },
      ] } }));
      return;
    }
    if (url.pathname === "/broken") {
      res.writeHead(200, { "content-type": "text/plain" }).end("nope");
      return;
    }
    const budget = {
      "/pass": smallPayment,
      "/warn": warnPayment,
      "/fail": failPayment,
      "/no-mpp": smallPayment,
    }[url.pathname];
    if (budget) {
      const headers = {
        "payment-required": budget,
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "payment-required",
      };
      if (url.pathname !== "/no-mpp") headers["www-authenticate"] = "Payment realm=\"fixture\"";
      res.writeHead(402, headers).end();
      return;
    }
    const document = broken ? null : documents.get(url.pathname);
    if (broken && documents.has(url.pathname)) {
      res.writeHead(200, { "content-type": "text/plain" }).end("broken");
      return;
    }
    if (!document) {
      res.writeHead(404).end();
      return;
    }
    const etag = quotedSha256(document.body);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    const headers = { "content-type": document.media, etag };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers).end();
      return;
    }
    res.writeHead(200, headers);
    if (req.method === "HEAD") res.end();
    else res.end(document.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  return { base: `https://127.0.0.1:${server.address().port}`, hits };
}

test("SEP-2127 and x402 budget audits score a local HTTPS fixture", { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureServer(t);
  const options = { allowLoopback: true, rejectUnauthorized: false };
  const passed = await auditSep2127(`${fixture.base}/ignored`, options);
  assert.equal(passed.decision, "pass", passed.fix);
  assert.deepEqual(passed.failures, []);
  assert.equal(passed.url, fixture.base);
  assert.equal(Object.hasOwn(passed, "responseHash"), false);
  assert.equal(passed.boundary.targetPaymentSent, false);
  const brokenFixture = await fixtureServer(t, { broken: true });
  const broken = await auditSep2127(brokenFixture.base, options);
  assert.equal(broken.decision, "fail");
  assert.ok(broken.failures.includes("card_media"));
  assert.match(broken.fix, /application\/mcp-server-card\+json/);
  const budget = await auditX402Budget(`${fixture.base}/pass`, options);
  assert.equal(budget.decision, "pass", budget.fix);
  assert.ok(budget.bytes.paymentRequiredValue <= 6500);
  assert.ok(budget.bytes.headerBlock <= 8192);
  const warn = await auditX402Budget(`${fixture.base}/warn`, options);
  assert.equal(warn.decision, "warn", warn.fix);
  assert.ok(warn.bytes.paymentRequiredValue >= 6501 && warn.bytes.paymentRequiredValue <= 8192);
  const fail = await auditX402Budget(`${fixture.base}/fail`, options);
  assert.equal(fail.decision, "fail");
  assert.ok(fail.failures.includes("payment_required_bytes"));
  const noMpp = await auditX402Budget(`${fixture.base}/no-mpp`, options);
  assert.equal(noMpp.decision, "fail");
  assert.ok(noMpp.failures.includes("mpp_challenge"));
  const redirect = await auditX402Budget(`${fixture.base}/redirect`, options);
  assert.equal(redirect.decision, "fail");
  assert.ok(redirect.failures.includes("redirect_rejected"));
  assert.equal(fixture.hits.includes("GET /paid"), false);
  const closed = await auditSep2127("https://127.0.0.1:1/", options);
  assert.equal(closed.decision, "fail");
  assert.ok(closed.failures.includes("transport_failed"));
  assert.throws(() => normalizeConformanceTarget("https://127.0.0.1:1/"), (error) => error.code === "ssrf_blocked");
});

test("gateway conformance routes challenge a bare GET and reject blocked urls", { timeout: 60_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "conformance-gateway-"));
  const port = await unusedPort();
  const facilitator = await unsignedFacilitator(t);
  const child = spawn(process.execPath, ["server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      ...facilitator,
      PORT: String(port),
      PUBLIC_URL: `https://${host}`,
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      MPP_SECRET_KEY: "",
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
  const base = `http://127.0.0.1:${port}`;
  for (const route of ["/conformance/sep2127-audit", "/conformance/x402-budget-audit"]) {
    assert.equal((await fetch(base + route)).status, 402, route);
    const blocked = await fetch(`${base}${route}?url=${encodeURIComponent("https://[2002:7f00:1::1]/")}`);
    assert.equal(blocked.status, 400, route);
    assert.equal((await blocked.json()).charged, false);
  }
  const listed = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const listedText = await listed.text();
  assert.equal(listed.status, 200, listedText.slice(0, 300));
  const tools = JSON.parse(listedText.startsWith("{") ? listedText : listedText.split("\n").filter((line) => line.startsWith("data:")).at(-1).slice(5)).result.tools;
  for (const name of ["sep2127_audit", "x402_budget_audit"]) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, name);
    assert.equal(tool.annotations.readOnlyHint, true, name);
    assert.equal(tool.annotations.destructiveHint, false, name);
  }
});

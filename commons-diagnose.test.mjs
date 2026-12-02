import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as CurrentClient, StreamableHTTPClientTransport as CurrentTransport } from "@modelcontextprotocol/client";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { PaymentRequiredV2Schema } from "@x402/core/schemas";
import { validateDiscoveryExtension, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";
import { extractOffersFromPaymentRequired } from "@x402/extensions/offer-receipt";
import { Challenge } from "mppx";
import { createCommonsDiagnose } from "./commons-diagnose.mjs";

const merchant = "agents.samedaydesk.com";
const preflight = "/commerce/payment-offer-preflight";
const diagnoseTarget = `https://${merchant}${preflight}`;
const located = "https://neomorphic.io/commons/skill.md";
const publicObservation = {
  url: diagnoseTarget, kind: "x402", checked_at: "2026-12-02T13:00:00.000Z", status: 402, header_bytes: 3889,
  findings: [], units: [], observed: { method: "GET" }, not_observable: ["spending_caps", "settle_once"],
};
const refused = {
  type: "https://neomorphic.io/commons/errors#not_public", title: "not public",
  status: 400, detail: `Use a public endpoint. ${located}`,
};

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  if (t) t.after(() => { server.closeAllConnections(); return new Promise((done) => server.close(done)); });
  return server.address().port;
}

async function mount(t) {
  const calls = [];
  let received = false;
  const upstream = createServer((req, res) => {
    calls.push({ method: req.method, path: req.url, headers: req.headers });
    const url = new URL(req.url, "http://local");
    assert.equal(url.pathname, "/api/v1/diagnose");
    if (url.searchParams.get("url") !== diagnoseTarget) return res.writeHead(400, { "content-type": "application/problem+json" }).end(JSON.stringify(refused));
    if (!received) return res.writeHead(503).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(publicObservation));
  });
  const upstreamPort = await listen(upstream, t);
  const facilitatorCalls = [];
  const verification = [];
  const facilitator = createServer(async (req, res) => {
    facilitatorCalls.push(`${req.method} ${req.url}`);
    if (req.method === "POST" && req.url === "/verify") {
      verification.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
      return res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ isValid: false, invalidReason: "disposable_fixture_refused" }));
    }
    if (req.method !== "GET" || req.url !== "/supported") return res.writeHead(422).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      kinds: [{ network: "eip155:8453", scheme: "exact", x402Version: 2 }], extensions: [], signers: {},
    }));
  });
  const facilitatorPort = await listen(facilitator, t);
  const placeholder = createServer();
  const port = await listen(placeholder);
  await new Promise((done) => placeholder.close(done));

  const scratch = await mkdtemp(join(tmpdir(), "commons-gateway-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const env = {
      PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port), PUBLIC_URL: `https://${merchant}`,
      COMMERCE_DATA_DIR: scratch, COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      FACILITATOR: "xpay", FACILITATOR_URL: `http://127.0.0.1:${facilitatorPort}`,
      NETWORK: "eip155:8453", CIRCLE_GATEWAY_ENABLED: "false",
      X402_BUILDER_CODE: "bc_a", MPP_SECRET_KEY: "disposable-mpp-quote-fixture-key",
      RECEIPT_SIGNING_PRIVATE_KEY: "0x" + "12".repeat(32),
      COMMONS_DIAGNOSE_ENABLED: "1", COMMONS_DIAGNOSE_LOOPBACK: String(upstreamPort), COMMONS_X402_PREFLIGHT_COMPACT: "1",
  };
  const child = spawn(process.execPath, ["server.js"], {
    cwd: new URL(".", import.meta.url), env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 2500).unref();
      await closed;
      clearTimeout(timer);
    }
  });
  const ready = Promise.withResolvers();
  let log = "";
  const onData = (chunk) => {
    log = (log + chunk).slice(-10000);
    if (log.includes("MCP server:  POST /mcp (")) ready.resolve();
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.once("exit", (code) => ready.reject(new Error(`gateway exited ${code}: ${log}`)));
  const timer = setTimeout(() => ready.reject(new Error(log)), 15_000);
  try { await ready.promise; } finally { clearTimeout(timer); }
  return { port, calls, facilitatorCalls, verification, env, activate: () => { received = true; } };
}

function http(port, route, headers = {}) {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: route, headers: {
      host: merchant, "x-forwarded-proto": "https", connection: "close", ...headers,
    }, timeout: 8000 }, async (res) => {
      try {
        const body = JSON.parse(Buffer.concat(await Array.fromAsync(res)).toString());
        let bytes = Buffer.byteLength(`HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage}\r\n\r\n`, "latin1");
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          bytes += Buffer.byteLength(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}\r\n`, "latin1");
        }
        resolve({ status: res.statusCode, headers: res.headers, body, bytes });
      } catch (error) { reject(error); }
    }).on("error", reject).on("timeout", function () { this.destroy(new Error("HTTP fixture timed out")); }).end();
  });
}

test("the bridge keeps the canonical result and never uses a caller URL as its request origin", async () => {
  const diagnose = createCommonsDiagnose({ fetchImpl: async (url, options) => {
    assert.equal(url.origin, "https://api.neomorphic.io");
    assert.equal(url.pathname, "/api/v1/diagnose");
    assert.equal(url.searchParams.get("url"), diagnoseTarget);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.deepEqual(Object.keys(options.headers), ["accept"]);
    return Response.json(publicObservation);
  } });
  assert.deepEqual(await diagnose({ url: diagnoseTarget }), { status: 200, body: publicObservation });
  assert.equal((await diagnose({ url: ["one", "two"] })).status, 400);
});

test("the mounted free GET and MCP tool recover through the one upstream and the paid preflight fits the header budget", { timeout: 30_000 }, async (t) => {
  const m = await mount(t);
  const tail = "/commons/diagnose?url=" + encodeURIComponent(diagnoseTarget);
  const before = await http(m.port, tail);
  assert.equal(before.status, 502);
  assert.match(before.body.detail, /\/commons\/skill\.md$/);
  assert.equal(before.headers["payment-required"], undefined);
  m.activate();
  const received = await http(m.port, tail, { authorization: "Bearer discarded", cookie: "discarded=true" });
  assert.equal(received.status, 200);
  assert.deepEqual(received.body, { ...publicObservation, charged: false });
  assert.equal(received.headers["www-authenticate"], undefined);

  for (const [client, transport] of [
    [new Client({ name: "commons-installed-v1", version: "1.0.0" }), StreamableHTTPClientTransport],
    [new CurrentClient({ name: "commons-installed-v2", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } }), CurrentTransport],
  ]) {
    await client.connect(new transport(new URL(`http://127.0.0.1:${m.port}/mcp`)));
    try {
      const listed = await client.listTools();
      assert.ok(listed.tools.some(({ name }) => name === "commons.diagnose"));
      const ok = await client.callTool({ name: "commons.diagnose", arguments: { url: diagnoseTarget, kind: "x402" } });
      assert.equal(ok.isError, undefined);
      assert.deepEqual(JSON.parse(ok.content[0].text), { ...publicObservation, charged: false });
      const bad = await client.callTool({ name: "commons.diagnose", arguments: { url: "https://127.0.0.1" } });
      assert.equal(bad.isError, true);
      assert.equal(JSON.parse(bad.content[0].text).detail, refused.detail);
    } finally { await client.close(); }
  }
  assert.equal(m.calls.length, 6);
  for (const { method, headers } of m.calls) {
    assert.equal(method, "GET");
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers["payment-signature"], undefined);
  }

  const descriptor = await http(m.port, "/mcp");
  const listed = descriptor.body.freeTools.find(({ name }) => name === "commons.diagnose");
  assert.equal(listed.charged, false);
  assert.equal(listed.route, "/commons/diagnose");
  const catalog = await http(m.port, "/api/actions");
  assert.ok(catalog.body.freeRecipes.some((recipe) => recipe.route === "/commons/diagnose" && !recipe.charged));
  const { stdout } = await promisify(execFile)(process.execPath, ["server.js"], {
    cwd: new URL(".", import.meta.url), env: { ...m.env, X402_ROUTE_BINDING_INSPECT: "1" },
  });
  const report = JSON.parse(stdout.split("\n").find((line) => line.startsWith('{"ok":')));
  assert.equal(report.ok, true);
  assert.ok(report.routes.some(({ path }) => path === "/commons/diagnose"));

  const api = await http(m.port, "/openapi.json");
  assert.equal(api.body.paths[preflight].get.parameters.some((p) => p.name === "url" && p.required), true);
  const query = preflight + "?url=https%3A%2F%2Fexample.com";
  let emitted;
  for (const route of [preflight, query]) {
    const response = await http(m.port, route);
    assert.equal(response.status, 402);
    assert.ok(response.bytes < 4096, `total 402 headers were ${response.bytes} bytes`);
    assert.equal(response.headers["payment-response"], undefined);
    const value = response.headers["payment-required"];
    const quote = decodePaymentRequiredHeader(value);
    if (route === query) emitted = quote;
    assert.equal(PaymentRequiredV2Schema.safeParse(quote).success, true);
    assert.deepEqual(quote.accepts, response.body.accepts.map(({ outputSchema, description, maxAmountRequired, mimeType, ...rest }) => ({
      ...rest, extra: Object.fromEntries(Object.entries(rest.extra).filter(([key]) => !["serviceName", "tags"].includes(key))),
    })));
    assert.equal(quote.resource.url, `https://${merchant}${route}`);
    assert.equal(quote.resource.mimeType, response.body.resource.mimeType);
    assert.deepEqual(quote.extensions["offer-receipt"].info, response.body.extensions["offer-receipt"].info);
    assert.equal(extractOffersFromPaymentRequired(quote).length, 1);
    const bazaar = quote.extensions.bazaar;
    assert.equal(validateDiscoveryExtension(bazaar).valid, true);
    assert.equal(validateDiscoveryExtensionSpec(bazaar).valid, true);
    assert.deepEqual(bazaar.schema.properties.input.properties.queryParams.required, ["url"]);
    assert.deepEqual(bazaar.info.input, response.body.extensions.bazaar.info.input);
    assert.ok(response.body.extensions.bazaar.schema.properties.output.properties.example);
    assert.match(response.headers.link, /rel="service-desc"/);
    const mpp = Challenge.deserialize(response.headers["www-authenticate"]);
    assert.ok(mpp.id);
    assert.equal(mpp.realm, merchant);
    assert.equal(mpp.request.amount, quote.accepts[0].amount);
    t.diagnostic(`GET ${route}: HTTP ${response.status}, PAYMENT-REQUIRED value ${value.length} bytes, total headers ${response.bytes} bytes`);
  }
  const buyer = new x402Client().register("eip155:8453", new ExactEvmScheme({
    address: "0x" + "11".repeat(20),
    signTypedData: async () => "0x" + "0".repeat(130),
  }));
  const payment = await buyer.createPaymentPayload(emitted);
  const retry = await http(m.port, query, { "payment-signature": encodePaymentSignatureHeader(payment) });
  assert.equal(retry.status, 402);
  assert.equal(m.verification.length, 1);
  assert.deepEqual(m.verification[0].paymentRequirements, payment.accepted);
  assert.deepEqual(m.verification[0].paymentPayload.extensions, payment.extensions);
  assert.ok(m.facilitatorCalls.includes("GET /supported"));
  assert.ok(m.facilitatorCalls.every((call) => call === "GET /supported" || call === "POST /verify"));
});

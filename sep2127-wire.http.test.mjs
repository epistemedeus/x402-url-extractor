import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateDiscoveryExtension } from "@x402/extensions/bazaar";

import { REVENUE_ROUTES } from "./bazaar-buyer-copy.mjs";
import { receiveHeaderBlock, summarizeQuoteHeaders } from "./test/http1-header-block.mjs";
import { unsignedFacilitator } from "./test/fixtures/unsigned-facilitator.mjs";

const cwd = path.dirname(fileURLToPath(import.meta.url));
const host = "agents.samedaydesk.com";
const expose = ["payment-required", "payment-response", "x-payment-response", "www-authenticate", "payment-receipt"];

function propertyNames(schema) {
  return Object.keys(schema?.properties || {}).sort();
}

function exampleNames(example) {
  return example && typeof example === "object" && !Array.isArray(example) ? Object.keys(example).sort() : [];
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

async function boot(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "sep2127-wire-"));
  const port = await unusedPort();
  const facilitator = await unsignedFacilitator(t);
  const child = spawn(process.execPath, ["--import", "./test/independent-recovery-preload.mjs", "server.js"], {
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
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2000)}`)), 25_000);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-20_000);
      if (!output.includes(`x402-merchant listening on :${port}`) || !output.includes("MCP server:  POST /mcp")) return;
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
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${port}`;
}

test("SEP-2127 cards, ai-catalog, stable lastUpdated, and every paid 402 stay inside the bazaar budget", { timeout: 90_000 }, async (t) => {
  const base = await boot(t);
  const cards = [
    ["/mcp/server-card", "application/mcp-server-card+json"],
    ["/.well-known/mcp/server-card.json", "application/mcp-server-card+json"],
  ];
  let cardBytes = "";
  for (const [route, media] of cards) {
    const response = await fetch(base + route);
    const text = await response.text();
    assert.equal(response.status, 200, route);
    assert.equal(response.headers.get("content-type")?.split(";")[0], media);
    assert.equal(response.headers.get("payment-required"), null);
    const document = JSON.parse(text);
    assert.equal(Object.hasOwn(document, "specVersion"), false);
    assert.equal(document.remotes[0].url, `https://${host}/mcp`);
    if (!cardBytes) cardBytes = text;
    else assert.equal(text, cardBytes);
  }
  const catalog = await fetch(base + "/.well-known/ai-catalog.json");
  assert.equal(catalog.status, 200);
  assert.equal(catalog.headers.get("content-type")?.split(";")[0], "application/ai-catalog+json");
  assert.equal(catalog.headers.get("cache-control"), "public, max-age=3600");
  assert.equal(catalog.headers.get("payment-required"), null);
  assert.deepEqual(await catalog.json(), {
    specVersion: "0.9",
    host: { displayName: "SameDayDesk Agent Gateway" },
    entries: [{
      identifier: "urn:air:agents.samedaydesk.com:mcp:x402-data-gateway",
      type: "application/mcp-server-card+json",
      url: `https://${host}/mcp/server-card`,
    }],
    routes: REVENUE_ROUTES.map((route) => ({
      method: route.method,
      route: route.route,
      priceAtomicUsdc: route.priceAtomicUsdc,
      description: route.description,
      tags: [...route.tags],
      ...(route.sku ? { sku: route.sku } : {}),
    })),
  });
  const openapi = await (await fetch(base + "/openapi.json")).json();
  assert.equal(openapi.openapi, "3.1.0");
  assert.equal(typeof openapi["x-service-info"]?.docs?.homepage, "string");
  let paidOperations = 0;
  for (const pathItem of Object.values(openapi.paths)) {
    for (const operation of Object.values(pathItem)) {
      const payment = operation?.["x-payment-info"];
      if (!payment) continue;
      paidOperations += 1;
      assert.ok(Array.isArray(payment.offers) && payment.offers.length > 0);
      for (const offer of payment.offers) {
        for (const key of ["amount", "currency", "description", "intent", "method"]) {
          assert.equal(typeof offer[key], "string", key);
          assert.ok(offer[key].length > 0, key);
        }
      }
      if (payment.operation?.price) {
        assert.ok(payment.offers.some((offer) => offer.amount === payment.operation.price));
      }
    }
  }
  assert.ok(paidOperations > 0);
  const catalogQuery = await fetch(base + "/.well-known/ai-catalog.json?extra=1");
  assert.equal(catalogQuery.status, 400);
  assert.deepEqual(await catalogQuery.json(), { error: "invalid_query", charged: false });

  const first = await fetch(base + "/.well-known/x402");
  const firstBody = await first.json();
  const firstDate = Date.parse(first.headers.get("date"));
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const second = await fetch(base + "/.well-known/x402");
  const secondBody = await second.json();
  const secondDate = Date.parse(second.headers.get("date"));
  assert.equal(typeof firstBody.lastUpdated, "number");
  assert.equal(firstBody.lastUpdated, secondBody.lastUpdated);
  assert.equal(firstBody.x402Version, 2);
  assert.notEqual(Math.floor(firstDate / 1000), Math.floor(secondDate / 1000));
  assert.equal(JSON.stringify(firstBody.items), JSON.stringify(secondBody.items));

  const actions = (await (await fetch(base + "/api/actions")).json()).actions;
  const manifest = new Map(firstBody.items.map((item) => [item.resource.routeTemplate, item]));
  const measurements = [];
  for (const action of actions) {
    const method = action.method || "GET";
    const example = new URL(action.request.exampleUrl || action.url);
    const route = example.pathname + example.search;
    const container = method === "POST" ? "body" : "queryParams";
    const body = method === "POST" ? JSON.stringify(action.request.example.body) : "";
    const response = await fetch(base + route, {
      method,
      headers: {
        host,
        "x-forwarded-proto": "https",
        "x-pilot-qa": "1",
        origin: "https://example.com",
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      body: method === "POST" ? body : undefined,
    });
    const text = await response.text();
    assert.equal(response.status, 402, `${method} ${action.route} ${text.slice(0, 180)}`);
    assert.equal(text.includes("\"isReceipt\":true"), false, action.route);
    const encoded = response.headers.get("payment-required");
    assert.ok(encoded, action.route);
    const valueBytes = Buffer.byteLength(encoded);
    assert.ok(valueBytes <= 6500, `${action.route} PAYMENT-REQUIRED value is ${valueBytes} bytes`);
    const quote = JSON.parse(Buffer.from(encoded, "base64"));
    assert.equal(quote.x402Version, 2, action.route);
    assert.equal(typeof quote.extensions?.bazaar, "object", action.route);
    assert.equal(validateDiscoveryExtension(quote.extensions.bazaar).valid, true, action.route);
    const exposed = String(response.headers.get("access-control-expose-headers") || "")
      .split(",").map((name) => name.trim().toLowerCase());
    for (const name of expose) assert.ok(exposed.includes(name), `${action.route} missing ${name}`);
    const item = manifest.get(action.route);
    assert.ok(item, action.route);
    const quoteSchema = propertyNames(quote.extensions.bazaar.schema.properties.input.properties[container]);
    const quoteExample = exampleNames(quote.extensions.bazaar.info.input[container]);
    const manifestSchema = propertyNames(item.request.schema.properties[container]);
    const manifestExample = exampleNames(item.request.example[container]);
    assert.deepEqual(quoteSchema, manifestSchema, action.route);
    assert.deepEqual(quoteExample, manifestExample, action.route);
    const required = item.request.schema.properties[container].required ?? [];
    for (const name of required) assert.ok(quoteExample.includes(name), `${action.route} missing ${name}`);
    for (const name of quoteExample) assert.ok(quoteSchema.includes(name), `${action.route} extra ${name}`);
    const block = summarizeQuoteHeaders(await receiveHeaderBlock(base, route, host, {
      origin: "https://example.com", "x-pilot-qa": "1",
    }, { method, body }));
    assert.equal(block.status, 402, action.route);
    assert.ok(Buffer.byteLength(block.value) <= 6500, action.route);
    assert.ok(block.headerBlockBytes < 8192, `${action.route} header block is ${block.headerBlockBytes} bytes`);
    measurements.push({
      method, route: action.route, valueBytes, lineBytes: block.lineBytes, blockBytes: block.headerBlockBytes,
    });
  }
  assert.equal(measurements.length, 26);
  for (const route of ["/conformance/sep2127-audit", "/conformance/x402-budget-audit"]) {
    const row = measurements.find((entry) => entry.route === route);
    assert.ok(row, route);
    assert.ok(row.valueBytes <= 6500, `${route} value is ${row?.valueBytes}`);
    assert.ok(row.blockBytes < 8192, `${route} header block is ${row?.blockBytes}`);
  }
  const registration = await fetch(base + "/.well-known/agent-registration.json");
  const registrationText = await registration.text();
  assert.equal(registration.status, 200);
  assert.equal(registration.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(registration.headers.get("access-control-allow-origin"), "*");
  assert.match(registration.headers.get("etag") || "", /^"[0-9a-f]{64}"$/);
  const registrationDocument = JSON.parse(registrationText);
  assert.equal(registrationDocument.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.deepEqual(registrationDocument.registrations, [{
    agentId: 60634,
    agentRegistry: "eip155:8453:0x8004a169fb4a3325136eb29fa0ceb6d2e539a432",
  }]);
  assert.equal(registration.headers.get("x-erc8004-response-hash"), null);
  assert.equal(Object.hasOwn(registrationDocument, "responseHash"), false);
  const registrationEndpoints = new Set(registrationDocument.services.map((service) => service.endpoint));
  assert.equal(registrationEndpoints.has(`https://${host}/mcp/server-card`), true);
  assert.equal(registrationEndpoints.has(`https://${host}/openapi.json`), true);
  assert.equal(registrationEndpoints.has(`https://${host}/.well-known/ai-catalog.json`), true);
  const openApiService = registrationDocument.services.find((service) => service.endpoint === `https://${host}/openapi.json`);
  assert.equal(openApiService.version, "3.1.0");

  const refused = await fetch(base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/list",
      params: { _meta: { baggage: { email: "hidden@example.com" } } },
    }),
  });
  const refusedText = await refused.text();
  assert.equal(refused.status, 400);
  assert.deepEqual(JSON.parse(refusedText), { error: "attribution_rejected", code: "forbidden_pii", charged: false });
  assert.equal(refusedText.includes("hidden@example.com"), false);

  const listed = await fetch(base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/list",
      params: { _meta: { baggage: { hop: 1, ref: "11111111-1111-4111-8111-111111111111" } } },
    }),
  });
  assert.equal(listed.status, 200);
  await listed.text();
});

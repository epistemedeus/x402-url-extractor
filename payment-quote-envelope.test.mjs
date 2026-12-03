import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { validateDiscoveryExtension, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";

import { declareDiscoveryContract } from "./discovery-contract.mjs";
import { GATEWAY_PAYMENT_EXPOSE_HEADERS } from "./gateway-cors.mjs";
import { capPaymentQuoteEnvelope, PAYMENT_QUOTE_DESCRIPTIONS } from "./payment-quote-envelope.mjs";
import { receiveHeaderBlock, summarizeQuoteHeaders } from "./test/http1-header-block.mjs";

const AUDIT = "/commerce/seller-integrity-audit";
const AMOUNT = "10000";
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const ORIGIN = "https://agents.samedaydesk.com";
const ROUTE = "/commerce/payment-offer-preflight";
const EXPOSE = GATEWAY_PAYMENT_EXPOSE_HEADERS.join(", ");
const RAW_LINE_LIMIT = 6500;

function accepts() {
  return [{
    scheme: "exact",
    network: "eip155:8453",
    amount: AMOUNT,
    asset: ASSET,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
  }];
}

function querySchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      origin: {
        type: "string",
        format: "uri",
        description: "Credential-free public HTTPS seller origin on port 443.",
      },
      route: {
        type: "string",
        pattern: "^/[^/?#{}][^?#{}]*$",
        description: "Exact paid GET or POST path declared by the seller.",
      },
      method: { type: "string", enum: ["GET", "POST"] },
      requireBazaar: { type: "boolean" },
      requiredPaths: {
        type: "string",
        description: "Optional comma-separated buyer-required dotted success paths.",
      },
    },
    required: ["origin", "route"],
  };
}

function bazaar({ huge = false } = {}) {
  return {
    info: {
      input: {
        type: "http",
        method: "GET",
        queryParams: {
          origin: ORIGIN,
          route: ROUTE,
          method: "GET",
          requiredPaths: "decision,offers",
          requireBazaar: true,
        },
      },
      output: { type: "json" },
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: { queryParams: querySchema() },
          required: ["queryParams"],
        },
        output: {
          type: "object",
          properties: {
            type: { type: "string" },
            example: huge ? { type: "string", const: "r".repeat(4500) } : { type: "object" },
          },
          required: ["type"],
        },
      },
      required: ["input", "output"],
    },
  };
}

function challenge(extension, path) {
  return {
    x402Version: 2,
    error: "Payment required",
    resource: {
      url: `https://agents.samedaydesk.com${path}?origin=https%3A%2F%2Fagents.samedaydesk.com&route=%2Fcommerce%2Fpayment-offer-preflight`,
      description: "Long seller integrity description kept on the JSON body.",
      mimeType: "application/json",
      serviceName: "SameDayDesk",
    },
    accepts: accepts(),
    extensions: { bazaar: extension },
  };
}

function assertPublicCopy(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const blockedName = ["Neomorphic", "LLC"].join(" ");
  const blockedMailbox = ["abuse", "@"].join("");
  assert.equal(text.includes(blockedName), false);
  assert.equal(text.toLowerCase().includes(blockedMailbox), false);
  assert.equal(text.includes(String.fromCharCode(0x2014)), false);
  assert.equal(text.includes(String.fromCharCode(0x2013)), false);
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

function start(handler) {
  return createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    capPaymentQuoteEnvelope({ path }, res, () => handler(req, res, path));
  });
}

test("seller integrity audit keeps a compact Bazaar object inside an oversized PAYMENT-REQUIRED header", async (t) => {
  const extension = bazaar({ huge: true });
  const payment = challenge(extension, AUDIT);
  const server = start((_req, res) => {
    res.statusCode = 402;
    res.setHeader("Access-Control-Expose-Headers", EXPOSE);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Payment-Required", encodePaymentRequiredHeader(payment));
    res.end(JSON.stringify({
      type: "about:blank",
      title: "Payment Required",
      status: 402,
      ...payment,
    }));
  });
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const raw = await receiveHeaderBlock(base, AUDIT);
  const wire = summarizeQuoteHeaders(raw);
  const quote = JSON.parse(Buffer.from(wire.value, "base64").toString("utf8"));
  const response = await new Promise((resolve, reject) => {
    httpRequest(base + AUDIT, (incoming) => {
      const chunks = [];
      incoming.on("data", (chunk) => chunks.push(chunk));
      incoming.on("end", () => resolve({
        status: incoming.statusCode,
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    }).on("error", reject).end();
  });
  const body = JSON.parse(response.body);
  const compact = quote.extensions.bazaar;

  assert.equal(wire.status, 402);
  assert.equal(response.status, 402);
  assert.ok(wire.lineBytes <= RAW_LINE_LIMIT, `raw_payment_required_line_bytes ${wire.lineBytes}`);
  assert.ok(wire.headerBlockBytes < 8190, `header block ${wire.headerBlockBytes}`);
  assert.equal(response.headers["access-control-expose-headers"], EXPOSE);
  assert.equal(EXPOSE.includes("PAYMENT-REQUIRED"), true);
  assert.equal(EXPOSE.includes("PAYMENT-RESPONSE"), true);
  assert.equal(compact.info.input.type, "http");
  assert.equal(compact.info.input.method, "GET");
  assert.deepEqual(compact.info.input.queryParams, extension.info.input.queryParams);
  assert.deepEqual(compact.info.output, { type: "json" });
  assert.deepEqual(compact.schema.properties.input.properties.queryParams.required, ["origin", "route"]);
  assert.equal(compact.schema.properties.input.properties.queryParams.properties.origin.format, "uri");
  assert.equal(compact.schema.properties.input.properties.queryParams.properties.route.pattern, "^/[^/?#{}][^?#{}]*$");
  assert.equal(compact.schema.properties.input.properties.queryParams.properties.requiredPaths.type, "string");
  assert.equal(Object.hasOwn(compact.schema.properties.output.properties, "example"), false);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(extension)));
  assert.equal(quote.resource.description, PAYMENT_QUOTE_DESCRIPTIONS[AUDIT]);
  assert.deepEqual(quote.accepts, accepts());
  assert.deepEqual(body.extensions.bazaar, extension);
  assert.equal(body.resource.description, payment.resource.description);
  assert.deepEqual(body.accepts, accepts());
  assert.equal(validateDiscoveryExtension(compact).valid, true);
  assert.equal(validateDiscoveryExtensionSpec(compact).valid, true);
  assertPublicCopy(quote);
  assertPublicCopy(body);
  assertPublicCopy(EXPOSE);
});

test("a fitting seller integrity quote keeps its Bazaar schema and payment terms", async (t) => {
  const extension = bazaar();
  const payment = challenge(extension, AUDIT);
  const server = start((_req, res) => {
    res.statusCode = 402;
    res.setHeader("Access-Control-Expose-Headers", EXPOSE);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Payment-Required", encodePaymentRequiredHeader(payment));
    res.end(JSON.stringify(payment));
  });
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const wire = summarizeQuoteHeaders(await receiveHeaderBlock(base, AUDIT));
  const quote = JSON.parse(Buffer.from(wire.value, "base64").toString("utf8"));
  assert.ok(wire.lineBytes <= RAW_LINE_LIMIT);
  assert.equal(wire.value, encodePaymentRequiredHeader(payment));
  assert.deepEqual(quote, payment);
  assert.equal(quote.extensions.bazaar.schema.properties.input.properties.queryParams.properties.requiredPaths.type, "string");
  assert.deepEqual(quote.accepts, accepts());
  assert.equal(quote.extensions.bazaar.info.input.queryParams.requiredPaths, "decision,offers");
});

test("a compact unrelated POST keeps the declared JSON body and its required constraints", async (t) => {
  const route = "/fixture/extract";
  const { bazaar: extension } = declareDiscoveryContract({
    routeKey: `POST ${route}`,
    method: "POST",
    bodyType: "json",
    input: { url: "https://example.com/" },
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", maxLength: 2048, pattern: "^https://" } },
      required: ["url"],
      additionalProperties: false,
    },
    output: { example: { result: "r".repeat(4500) } },
    outputSchema: { type: "object", properties: { result: { type: "string" } }, required: ["result"] },
  });
  const payment = challenge(extension, route);
  const server = start((_req, res) => {
    res.statusCode = 402;
    res.setHeader("Access-Control-Expose-Headers", EXPOSE);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Payment-Required", encodePaymentRequiredHeader(payment));
    res.end(JSON.stringify(payment));
  });
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = { method: "POST", body: JSON.stringify(extension.info.input.body) };
  const wire = summarizeQuoteHeaders(await receiveHeaderBlock(base, route, undefined, {}, request));
  const quote = JSON.parse(Buffer.from(wire.value, "base64").toString("utf8"));
  const compact = quote.extensions.bazaar;
  assert.equal(wire.status, 402);
  assert.ok(wire.headerBlockBytes + 192 < 6500);
  assert.ok(wire.lineBytes <= RAW_LINE_LIMIT);
  assert.deepEqual(quote.accepts, accepts());
  assert.equal(quote.resource.url, payment.resource.url);
  assert.deepEqual(compact.info.input, extension.info.input);
  assert.ok(compact.schema.properties.input.required.includes("body"));
  assert.deepEqual(compact.schema.properties.input.properties.body, extension.schema.properties.input.properties.body);
  assert.equal(validateDiscoveryExtensionSpec(compact).valid, true);
  assert.equal(validateDiscoveryExtension(compact).valid, true);
  for (const bad of [{}, { url: "http://example.com/" }, { url: `https://example.com/${"x".repeat(2048)}` }]) {
    const altered = structuredClone(compact);
    altered.info.input.body = bad;
    assert.equal(validateDiscoveryExtension(altered).valid, false);
  }
  const response = await fetch(base + route, request);
  assert.deepEqual(await response.json(), payment);
});

test("irreducible or malformed quotes fail closed while fitting and non-402 replies pass through", async (t) => {
  const extension = bazaar({ huge: true });
  extension.info.output.example = "r".repeat(4500);
  extension.schema.properties.output.required.push("example");
  assert.equal(validateDiscoveryExtension(extension).valid, true);
  const irreducible = encodePaymentRequiredHeader(challenge(extension, AUDIT));
  const fitting = encodePaymentRequiredHeader(challenge(bazaar(), AUDIT));
  const malformed = "!".repeat(6500);
  const invalidSchema = challenge(bazaar(), AUDIT);
  invalidSchema.extensions.bazaar.schema.properties.input = { required: "x".repeat(6500) };
  const server = start((req, res) => {
    const values = {
      "/irreducible": irreducible,
      "/fitting": fitting,
      "/invalid-schema": encodePaymentRequiredHeader(invalidSchema),
    };
    res.statusCode = req.url === "/non-402" ? 200 : 402;
    res.setHeader("Payment-Required", values[req.url] ?? malformed);
    res.setHeader("WWW-Authenticate", "Payment fixture");
    res.setHeader("Access-Control-Expose-Headers", EXPOSE);
    res.setHeader("Content-Type", "application/json");
    res.end("{}");
  });
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  for (const route of ["/irreducible", "/malformed", "/invalid-schema"]) {
    const response = await fetch(base + route);
    assert.equal(response.status, 503);
    assert.equal(response.headers.has("payment-required"), false);
    assert.equal(response.headers.has("www-authenticate"), false);
    assert.equal(response.headers.get("access-control-expose-headers"), EXPOSE);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const problem = await response.json();
    assert.equal(problem.code, "payment_offer_header_budget");
    assert.equal(problem.charged, false);
  }
  const recovered = await fetch(base + "/fitting");
  assert.equal(recovered.status, 402);
  assert.equal(recovered.headers.get("payment-required"), fitting);
  assert.equal(recovered.headers.get("www-authenticate"), "Payment fixture");
  assert.deepEqual(await recovered.json(), {});
  const nonQuote = await fetch(base + "/non-402");
  assert.equal(nonQuote.status, 200);
  assert.equal(nonQuote.headers.get("payment-required"), malformed);
  assert.deepEqual(await nonQuote.json(), {});
});

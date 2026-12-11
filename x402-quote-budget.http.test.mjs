import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

import { x402Client } from "@x402/core/client";
import { encodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { CHAIN_CONFIGS } from "@circle-fin/x402-batching/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { extractDiscoveryInfo, validateDiscoveryExtension, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";
import { createOfferReceiptExtension, verifyOfferSignatureEIP712 } from "@x402/extensions/offer-receipt";
import { privateKeyToAccount } from "viem/accounts";
import { Challenge } from "mppx";
import { validateBazaarContract } from "agent-payment-integrity";
import express from "express";

import { receiveHeaderBlock, summarizeQuoteHeaders } from "./test/http1-header-block.mjs";
import { validatePaymentRequiredHeader } from "./bazaar-contract-audit.mjs";
import { declareDiscoveryContract } from "./discovery-contract.mjs";
import { capPaymentQuoteEnvelope } from "./payment-quote-envelope.mjs";
import { QuoteX402ResourceServer } from "./x402-legacy-body.mjs";
import { appendGatewayHelpLink } from "./caller-errors/gateway.mjs";
import { purchaseEvidenceHeaders } from "./purchase-evidence-manifest.mjs";

const cwd = fileURLToPath(new URL(".", import.meta.url));
const publicHost = "agents.samedaydesk.com";
const publicOrigin = `https://${publicHost}`;
const shortHost = "quote.example";
const network = "eip155:8453";
const zeroSignature = `0x${"00".repeat(65)}`;
const retryBudget = 7900;
const httpQuoteBudget = 6500;
const browserOrigin = "https://browser.example";
const fixtureMppSecret = "local-quote-budget-fixture-only-32chars";
// Deterministic test-only issuer. The merchant never sends a signed payment.
const fixtureTime = Date.now();
const fixtureIssuerKey = `0x${"11".repeat(32)}`;
const fixtureIssuerAddress = privateKeyToAccount(fixtureIssuerKey).address;

const extract = "/extract";
const audit = "/commerce/seller-integrity-audit";
const search = "/commerce/contract-qualified-search";
const surface = "/distribution/agent-surface-budget-audit";
const preflight = "/commerce/payment-offer-preflight";
const circlePreflight = "/gateway" + preflight;
const publishedPreflight = "/commerce/payment-offer-preflight?url=https%3A%2F%2Fagents.samedaydesk.com%2Fdefi%2Fmorpho-position%3Faddress%3D0x8ee9c15c3e5332cbc6ef39a2bb036c63c6549b6e";
const nearLimitTarget = `${publicOrigin}/catalog/${"a".repeat(1850)}`;
const searchQuery = "service domain ownership code provenance";
const target = `${publicOrigin}/extract?url=https%3A%2F%2Fexample.com`;
const resource = (route, query) => `${route}?${new URLSearchParams(query)}`;
const wave8Profiles = [
  { path: preflight, query: { url: `${publicOrigin}/read?url=https://example.com` },
    description: "x402 preflight and MPP 402 check for one HTTPS URL: inspect PAYMENT-REQUIRED, Bazaar metadata, CORS, price, network and payTo safety before paying.", outputFields: ["decision", "offerCount"], amount: "5000" },
  { path: audit, query: { origin: "https://ein.llc", route: "/mcp" },
    description: "Seller integrity audit: inspect 402 terms, Bazaar schema, CORS and response paths before the next paid retry.", outputFields: ["decision"], amount: "10000" },
  { path: "/chain/transaction-receipt",
    query: { transactionHash: "0xcfcbb367fecf27052db9ca855e5146e99cacbce1cab94f20f9f95a74170a8987" },
    description: "Base or Ethereum transaction receipt from one hash: check success or revert, block time, gas fees and ERC-20 or USDC transfers without signing or sending funds.", outputFields: ["decision", "transaction.status"], amount: "2000" },
  { path: search, query: { query: "page reader", requiredPaths: "markdown" },
    description: "Contract-qualified API search for x402 and MPP buyers: find paid routes with required JSON output paths, price limits and machine-buyable response contracts.", outputFields: ["decision"], amount: "10000" },
  { path: surface, query: { origin: "https://ein.llc" }, exactRoute: `${surface}?origin=https://ein.llc`,
    description: "MCP and OpenAPI context budget audit for one public service: measure discovery bytes, estimated tokens and selection contracts before calling or paying.", outputFields: ["decision"], amount: "10000" },
  { path: "/read", query: { url: "https://example.com" },
    description: "Fetch any public web page as clean LLM-ready Markdown from one URL. Returns bounded readable text, source status, and truncation details without JavaScript.", outputFields: ["url", "markdown"], amount: "50000" },
];
const complete = [
  ["extract", resource(extract, { url: "https://example.com" })],
  ["audit required inputs", resource(audit, { origin: publicOrigin, route: preflight })],
  ["audit", resource(audit, { origin: publicOrigin, route: preflight, requiredPaths: "decision,offers" })],
  ["search", resource(search, { query: searchQuery, requiredPaths: "data.sourceRepository", limit: 5 }), ["decision", "qualified"]],
  ["surface", resource(surface, { origin: publicOrigin, surfaceMode: "both", mcpPath: "/mcp", openApiPath: "/openapi.json" }), ["decision", "mcp", "openapi"]],
  ["preflight", resource(preflight, { url: target }), ["decision", "offers"]],
];
const longInputs = [
  ["audit long", resource(audit, { origin: publicOrigin, route: `/commerce/${"public-detail-".repeat(6)}result`, requiredPaths: "decision,offers" })],
  ["search long", resource(search, {
    query: `${searchQuery} with archived release tags`,
    requiredPaths: "data.sourceRepository,data.package.version", limit: 5,
  }), ["decision", "qualified"]],
  ["surface long", resource(surface, {
    origin: publicOrigin, surfaceMode: "both",
    mcpPath: "/services/mcp", openApiPath: "/public/api.json",
  }), ["decision", "mcp", "openapi"]],
  ["preflight long", resource(preflight, { url: `${publicOrigin}/catalog/${"public-".repeat(28)}index` }), ["decision", "offers"]],
];
const otherProjected = [
  ["/commerce/settlement-proof", ["decision", "settlement"]],
  ["/chain/transaction-receipt", ["decision", "transaction"]],
  ["/chain/solana-transaction-receipt", ["decision", "transaction"]],
  ["/data/careers-board", ["board", "outcome", "rows"]],
];

// With the fixed fixture signer and the same request examples, these
// combinations have insufficient room even for the essential declaration.
const heavyWalletExamples = [
  "POST /security/wallet-policy-conformance",
  "POST /security/stateful-wallet-policy-conformance",
];
const possibleBudgetRefusals = {
  "builder code": new Set(heavyWalletExamples),
  "signed offer": new Set([...heavyWalletExamples, "GET /distribution/agent-discoverability-audit"]),
  "both extensions": new Set([
    ...heavyWalletExamples,
    "GET /work/opportunity-preflight",
    "GET /distribution/agent-discoverability-audit",
    "GET /commerce/settlement-proof",
    "GET /commerce/contract-qualified-search",
    "POST /lockfile-pin-delta",
  ]),
};

const fixtureRetryHeaders = {
  "user-agent": "x402-quote-budget-fixture/1",
  accept: "application/json",
  "x-forwarded-for": "192.0.2.1",
  traceparent: "00-11111111111111111111111111111111-1111111111111111-01",
  cookie: `fixture=${"x".repeat(160)}`,
};

function request(base, route, headers = {}, { method = "GET", body = "", maxHeaderSize = 65536 } = {}) {
  return new Promise((resolve, reject) => {
    if (method === "POST") headers = { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body) };
    httpRequest(base + route, { method, headers, maxHeaderSize }, async (response) => {
      try {
        const chunks = await Array.fromAsync(response);
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() });
      } catch (error) {
        reject(error);
      }
    }).on("error", reject).end(body);
  });
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

function merchantHeaders(host) {
  return { host, "x-forwarded-proto": "https", connection: "close", origin: browserOrigin, "x-pilot-qa": "1" };
}

function requestBytes(route, headers, method = "GET") {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
  return Buffer.byteLength([`${method} ${route} HTTP/1.1`, ...lines, "", ""].join("\r\n"));
}

async function mount(t, { dualRail = false, builderCode = "bc_a", receiptSigning = true, fullCatalog = false } = {}) {
  const verified = [];
  const unexpected = [];
  const facilitator = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url === "/v1/x402/supported" && dualRail) {
      const { gatewayWallet, usdc } = CHAIN_CONFIGS.base;
      return res.end(JSON.stringify({ kinds: [{
        x402Version: 2, scheme: "exact", network,
        extra: { verifyingContract: gatewayWallet, assets: [{ symbol: "USDC", address: usdc }] },
      }], extensions: [], signers: {} }));
    }
    if (req.method === "GET" && req.url === "/supported") {
      return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network }], extensions: [], signers: {} }));
    }
    if (req.method === "POST" && req.url === "/verify") {
      verified.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
      return res.end(JSON.stringify({ isValid: false, invalidReason: "fixture_signature_refused" }));
    }
    if (req.headers["user-agent"] === "cursor-port-probe") {
      res.writeHead(404).end();
      return;
    }
    unexpected.push(`${req.method} ${req.url}`);
    res.writeHead(500).end("{}");
  });
  const fixture = await listen(facilitator);
  t.after(async () => {
    await close(facilitator);
    assert.deepEqual(unexpected, []);
  });

  const parser = createServer({ maxHeaderSize: 16384 }, (_req, res) => res.writeHead(204).end());
  const relaxedParser = await listen(parser);
  t.after(() => close(parser));

  const dir = await mkdtemp(path.join(tmpdir(), "x402-quote-budget-"));
  const careersScenario = path.join(dir, "careers.json");
  await writeFile(careersScenario, JSON.stringify({ mode: "acxiom-complete" }));
  const reservation = createServer();
  const base = await listen(reservation);
  const port = reservation.address().port;
  await close(reservation);

  const child = spawn(process.execPath, [
    "--max-http-header-size=8192", "--import", "./test/independent-recovery-preload.mjs",
    "--import", "./careers-board.fetch-hook.mjs", "server.js",
  ], { cwd, env: {
    PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port), PUBLIC_URL: publicOrigin,
    X402_BUILDER_CODE: builderCode, RECEIPT_SIGNING_PRIVATE_KEY: receiptSigning ? fixtureIssuerKey : "", MPP_SECRET_KEY: dualRail ? fixtureMppSecret : "",
    CIRCLE_GATEWAY_ENABLED: String(dualRail), CIRCLE_GATEWAY_FACILITATOR_URL: fixture,
    ...(fullCatalog ? { EXTRACT_BATCH_ENABLED: "1", LOCKFILE_PIN_DELTA_ENABLED: "1" } : {}),
    CAREERS_BOARD_SCENARIO_FILE: careersScenario,
    FACILITATOR: "xpay", FACILITATOR_URL: fixture, RECOVERY_FIXTURE_URL: fixture, COMMERCE_DATA_DIR: dir,
    COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000", RECOVERY_CLOCK_MS: String(fixtureTime),
  }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    let logs = "";
    const timer = setTimeout(() => reject(new Error(logs)), 15_000);
    const onData = (data) => {
      logs = (logs + data).slice(-12000);
      if (!logs.includes(`x402-merchant listening on :${port}`)) return;
      clearTimeout(timer);
      resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", () => { clearTimeout(timer); reject(new Error(logs)); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  return { base, relaxedParser, verified };
}

async function pythonQuotes(base, host, cases) {
  const python = process.env.AIOHTTP_QUOTE_PYTHON;
  if (!python) return [];
  const { stdout } = await promisify(execFile)(python, [
    "python/aiohttp-quote-budget.py", base, ...cases.map(([, route, , options]) => options
      ? JSON.stringify({ route, method: options.method,
        body: options.body ? JSON.parse(options.body) : undefined, headers: options.headers })
      : route),
  ], { cwd, env: { PATH: process.env.PATH, ...(host ? { AIOHTTP_QUOTE_HOST: host } : {}), AIOHTTP_QUOTE_ORIGIN: browserOrigin }, timeout: 15000 });
  return JSON.parse(stdout).responses;
}

function assertRequestProjection(header, full, quoteResource) {
  assert.equal(validateDiscoveryExtension(header).valid, true);
  const source = full.info.input;
  const actual = header.info.input;
  const indexed = wave8Profiles.find(profile => profile.description === quoteResource.description
    && profile.path === new URL(quoteResource.url).pathname);
  assert.equal(validateDiscoveryExtension({ ...full, info: { ...full.info, input: actual } }).valid, true);
  const withoutDescriptions = value => JSON.parse(JSON.stringify(value,
    (key, entry) => key === "description" && typeof entry === "string" ? undefined : entry));
  const inputSchema = header.schema.properties.input;
  const fullInputSchema = full.schema.properties.input;
  assert.equal(actual.type, source.type);
  assert.equal(actual.method, source.method);
  assert.equal(actual.bodyType, source.bodyType);
  assert.deepEqual(inputSchema.required, fullInputSchema.required);
  for (const container of ["queryParams", "body", "pathParams"]) {
    const sourceSchema = fullInputSchema.properties[container];
    if (!sourceSchema || !source[container]) continue;
    const schema = inputSchema.properties[container];
    assert.deepEqual(schema.required, sourceSchema.required);
    for (const [name, value] of Object.entries(actual[container])) {
      assert.ok(isDeepStrictEqual(value, source[container][name])
        || (container === "queryParams" && isDeepStrictEqual(value, indexed?.query[name])));
    }
    for (const [name, field] of Object.entries(schema.properties)) {
      assert.deepEqual(withoutDescriptions(field), withoutDescriptions(sourceSchema.properties[name]));
    }
  }
}

function assertWave8Header(quote, profile) {
  assert.equal(quote.resource.description, profile.description);
  const minimum = profile.path === audit ? 109 : 140;
  assert.match(quote.resource.description, new RegExp(`^[\\x20-\\x7e]{${minimum},170}$`));
  assert.equal(quote.accepts[0].amount, profile.amount);
  const extension = quote.extensions.bazaar;
  assert.deepEqual(validateDiscoveryExtensionSpec(extension), { valid: true });
  assert.deepEqual(validateDiscoveryExtension(extension), { valid: true });
  const schema = extension.schema.properties.output?.properties.example;
  for (const field of profile.outputFields) {
    const definition = field.split(".").reduce((parent, name) => parent?.properties?.[name], schema);
    assert.ok(definition?.type, `typed response field: ${field}`);
  }
}

function assertQuoteResource(header, body) {
  const path = typeof header.url === "string" ? new URL(header.url, publicOrigin).pathname : null;
  const profile = wave8Profiles.find(item => item.path === path);
  const { description: _description, iconUrl: icon, tags, mimeType, ...terms } = header;
  const { description: _bodyDescription, iconUrl: bodyIcon, tags: bodyTags, mimeType: bodyMimeType, ...bodyTerms } = body;
  assert.deepEqual(terms, bodyTerms);
  if (!profile || mimeType !== undefined) assert.equal(mimeType, bodyMimeType);
  if (icon !== undefined) assert.equal(icon, bodyIcon);
  assert.deepEqual(tags, profile && tags ? bodyTags.slice(0, tags.length) : bodyTags);
}

function configuredHeaderBytes(raw) {
  const automaticBytes = raw.toString("latin1").split("\r\n")
    .filter(line => /^(date|connection|keep-alive):/i.test(line))
    .reduce((bytes, line) => bytes + Buffer.byteLength(line, "latin1") + 2, 0);
  const remainingIngressBytes = 256 - automaticBytes;
  assert.ok(remainingIngressBytes >= 0);
  const configuredBytes = raw.length + remainingIngressBytes;
  assert.ok(configuredBytes <= 6500, `configured HTTP/1 header block: ${configuredBytes} bytes`);
  return { capturedBytes: raw.length, automaticBytes, remainingIngressBytes, configuredBytes };
}

function projectionName(extension, original) {
  if (extension.schema.$schema === undefined) return "essential";
  if (isDeepStrictEqual(extension, original)) return "full";
  const query = extension.schema.properties.input.properties.queryParams;
  const fullQuery = original.schema.properties.input.properties.queryParams;
  if (Object.keys(query?.properties ?? {}).length < Object.keys(fullQuery?.properties ?? {}).length) return "compact";
  return extension.info.output?.example ? "indexed" : "typed";
}

function assertDiscovery(quote, legacy, indexed, keys, action) {
  const bazaar = quote.extensions.bazaar;
  const fullBazaar = legacy.extensions.bazaar;
  assert.deepEqual(validateBazaarContract(fullBazaar), { valid: true, findings: [] });
  assert.deepEqual({ ...quote.extensions, bazaar: fullBazaar }, legacy.extensions);
  assert.deepEqual(indexed.discoveryInfo, bazaar.info);
  assertRequestProjection(bazaar, fullBazaar, quote.resource);
  const profile = wave8Profiles.find(item => item.path === new URL(quote.resource.url).pathname);
  if (profile) {
    assertWave8Header(quote, profile);
  } else if (keys && indexed.discoveryInfo.output?.example) {
    assert.deepEqual(Object.keys(indexed.discoveryInfo.output.example), keys);
    assert.equal(indexed.discoveryInfo.output.format, "partial-example");
  }
  if (keys) {
    assert.deepEqual(fullBazaar.info.output.example, action.response.example);
    assert.deepEqual(fullBazaar.schema.properties.output.properties.example, action.response.schema);
    assert.equal(legacy.accepts[0].outputSchema.output.format, undefined);
    assert.deepEqual(legacy.accepts[0].outputSchema.output.example, action.response.example);
  }
}

async function assertSignedOffer(quote) {
  const offers = quote.extensions["offer-receipt"].info.offers;
  assert.equal(offers.length, quote.accepts.length);
  for (const [acceptIndex, { scheme, network, asset, payTo, amount, maxTimeoutSeconds }] of quote.accepts.entries()) {
    const offer = offers[acceptIndex];
    assert.equal(offer.acceptIndex, acceptIndex);
    const { signer, payload } = await verifyOfferSignatureEIP712(offer);
    assert.equal(signer, fixtureIssuerAddress);
    assert.deepEqual(payload, { version: 1, resourceUrl: quote.resource.url,
      scheme, network, asset, payTo, amount, validUntil: Math.floor(fixtureTime / 1000) + maxTimeoutSeconds });
  }
}

function assertVerifiedPayment(actual, expected, body, quote) {
  const { extensions, ...credential } = actual;
  const { extensions: echoed, ...expectedCredential } = expected;
  assert.deepEqual(credential, expectedCredential);
  assert.deepEqual(extensions, { ...echoed, ...(echoed.bazaar ? {} : { bazaar: body.extensions.bazaar }) });
  assert.deepEqual(expected.accepted, quote.accepts[0]);
}

test("mounted x402 GET quotes and exact-EVM retries fit the two header budgets", { timeout: 60_000 }, async (t) => {
  const { base, relaxedParser, verified } = await mount(t);
  const { actions } = JSON.parse((await request(base, "/api/actions")).body);
  const client = new x402Client().register(network, new ExactEvmScheme({
    address: `0x${"1".repeat(40)}`,
    signTypedData: async () => zeroSignature,
  }));
  const buildRetry = (quote) => client.createPaymentPayload(quote);
  const toRoute = (action) => new URL(action.request.exampleUrl).pathname + new URL(action.request.exampleUrl).search;
  const cases = [...complete, ...longInputs, ...otherProjected.map(([name, keys]) => [
    name, toRoute(actions.find((action) => action.route === name)), keys,
  ])];
  const python = await pythonQuotes(base, publicHost, cases);
  const shortCase = ["preflight shorter origin", complete.at(-1)[1], complete.at(-1)[2]];
  const shortPython = await pythonQuotes(base, shortHost, [shortCase]);
  let preflightQuote;

  async function checkCase(subtest, [name, route, keys], host, pythonResult) {
    const headers = merchantHeaders(host);
    const response = await request(base, route, headers);
    assert.equal(response.status, 402);
    const encoded = response.headers["payment-required"];
    const quoteLine = Buffer.byteLength(`PAYMENT-REQUIRED: ${encoded}\r\n`);
    const quote = JSON.parse(Buffer.from(encoded, "base64"));
    const legacy = JSON.parse(response.body);
    const payment = await buildRetry(quote);
    const signature = encodePaymentSignatureHeader(payment);
    const retryHeaders = { ...headers, ...fixtureRetryHeaders, "PAYMENT-SIGNATURE": signature };
    const aggregate = requestBytes(route, retryHeaders);
    const before = verified.length;
    const response8192 = await request(base, route, retryHeaders);
    const response16384 = await request(relaxedParser, route, retryHeaders);
    subtest.diagnostic(JSON.stringify({
      name, nodeQuote: response.status, quoteValue: encoded.length, quoteLine, aiohttp: pythonResult,
      retryValue: signature.length, retryLine: Buffer.byteLength(`PAYMENT-SIGNATURE: ${signature}\r\n`),
      aggregate, parser8192: response8192.status, parser16384: response16384.status, verified: verified.length - before,
    }));

    assert.equal(response16384.status, 204);
    assert.equal(quote.resource.url, `https://${host}${route}`);
    assertQuoteResource(quote.resource, legacy.resource);
    assert.deepEqual(payment.extensions, quote.extensions);
    assert.deepEqual(payment.accepted, quote.accepts[0]);
    const pathOnly = route.split("?")[0];
    const action = actions.find((action) => action.route === pathOnly);
    const { scheme, network: chain, asset, amount, payTo } = payment.accepted;
    assert.equal(scheme, "exact");
    assert.equal(chain, network);
    assert.equal(asset.toLowerCase(), "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
    assert.equal(amount, action.priceAtomicUsdc);
    assert.equal(payTo.toLowerCase(), "0x8904df3de6dfee6a7c8cc38619d2f17806213cee");
    assert.equal(payment.payload.signature, zeroSignature);
    assert.equal(payment.payload.authorization.to, payTo);
    assert.equal(payment.payload.authorization.value, amount);
    await assertSignedOffer(quote);
    assert.equal(quote.extensions["builder-code"].info.a, "bc_a");
    assert.ok(quote.extensions["payment-identifier"]);
    assert.deepEqual(validatePaymentRequiredHeader(encoded), { valid: true, errors: [] });
    assertVerifiedPayment(verified.at(-1).paymentPayload, payment, legacy, quote);
    const receivedPayment = verified.at(-1).paymentPayload;
    const indexed = extractDiscoveryInfo(receivedPayment, receivedPayment.accepted);
    assert.equal(indexed.resourceUrl, `https://${host}${pathOnly}`);
    assert.equal(indexed.method, "GET");
    assertDiscovery(quote, legacy, indexed, keys, action);

    if (name === "preflight") preflightQuote = { quote, legacy, route };
    const { value: _, ...wire } = summarizeQuoteHeaders(await receiveHeaderBlock(base, route, host, { origin: browserOrigin }));
    assert.equal(wire.status, 402);
    assert.equal(wire.lineBytes, quoteLine);
    assert.ok(wire.headerBlockBytes < httpQuoteBudget, `Quote header block is ${wire.headerBlockBytes} bytes`);
    if (pythonResult) assert.deepEqual(pythonResult, wire);
    assert.ok(aggregate <= retryBudget, `retry head is ${aggregate} bytes`);
    assert.equal(response8192.status, 402);
    assert.equal(verified.length, before + 1);
    assert.deepEqual(verified.at(-1).paymentRequirements, payment.accepted);
  }

  for (const [index, scenario] of cases.entries()) {
    await t.test(scenario[0], (subtest) => checkCase(subtest, scenario, publicHost, python[index]));
  }
  await t.test(shortCase[0], (subtest) => checkCase(subtest, shortCase, shortHost, shortPython[0]));

  await t.test("full legacy echoes still validate and edited payment facts do not reach verification", async () => {
    assert.ok(preflightQuote);
    const { quote, legacy, route } = preflightQuote;
    const full = await buildRetry({ ...quote, extensions: legacy.extensions });
    const before = verified.length;
    // This check exercises the owning SDK's validation directly because the old
    // full echo overflows the 8192-byte mounted request parser.
    const { QuoteX402ResourceServer } = await import("./x402-legacy-body.mjs");
    const validation = new QuoteX402ResourceServer();
    assert.deepEqual(validation.validateExtensions({ ...quote, extensions: legacy.extensions }, full), { valid: true });
    for (const edit of [
      (value) => { value.extensions["builder-code"].info.a = "bc_b"; },
      (value) => { value.accepted.amount = "1"; },
      (value) => { value.extensions.bazaar.info.input.queryParams.url = "https://fixture.example/changed"; },
      (value) => { value.resource.url = `${value.resource.url}&changed=1`; },
    ]) {
      const changed = await buildRetry(quote);
      edit(changed);
      const denied = await request(base, route, { ...merchantHeaders(publicHost), "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(changed) });
      assert.equal(denied.status, 402);
      assert.equal(verified.length, before);
    }
  });
});


test("mounted dual-rail preflight bounds quotes before payment and preserves long targets in POST", { timeout: 45_000 }, async (t) => {
  const builderCode = "b".repeat(32);
  const { base, verified } = await mount(t, { dualRail: true, builderCode });
  const headers = merchantHeaders(publicHost);
  const client = new x402Client().register(network, new ExactEvmScheme({
    address: `0x${"1".repeat(40)}`,
    signTypedData: async () => zeroSignature,
  }));
  const targetWithin = (path, n) => resource(path, { url: `https://example.com/${"a".repeat(n)}` });
  const getBoundary = targetWithin(preflight, 222);
  const circleBoundary = targetWithin(circlePreflight, 214);
  assert.equal(Buffer.byteLength(getBoundary), 288);
  assert.equal(Buffer.byteLength(circleBoundary), 288);
  const rejected = [
    ["oversized", resource(preflight, { url: nearLimitTarget })],
    ["boundary plus one", targetWithin(preflight, 223)],
    ["percent encoded UTF-8", resource(preflight, { url: `https://example.com/${"é".repeat(40)}` })],
    ["Circle equivalent", targetWithin(circlePreflight, 215)],
  ];
  const maxLengthTarget = `https://example.com/${"b".repeat(2048 - "https://example.com/".length)}`;
  const body = { url: nearLimitTarget };
  const post = { method: "POST", body: JSON.stringify(body) };
  assert.equal(Buffer.byteLength(publicOrigin + publishedPreflight), 184);
  assert.equal(Buffer.byteLength(publishedPreflight), 154);
  const allowed = [
    ["exact published preflight", publishedPreflight],
    ["short GET", targetWithin(preflight, 1)],
    ["Circle at boundary", circleBoundary],
    ["POST recovery", preflight, undefined, post],
    ["POST at URL length limit", preflight, undefined, { method: "POST", body: JSON.stringify({ url: maxLengthTarget }) }],
  ];
  const python = await pythonQuotes(base, publicHost, [...rejected, ...allowed]);
  const issue = await request(base, publishedPreflight, headers);
  assert.equal(issue.status, 402);
  const payment = await client.createPaymentPayload(JSON.parse(Buffer.from(issue.headers["payment-required"], "base64")));
  const retry = { ...headers, ...fixtureRetryHeaders, "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payment) };
  for (const [index, [name, route]] of rejected.entries()) {
    const response = await request(base, route, headers);
    assert.equal(response.status, 400, name);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["payment-required"], undefined);
    assert.equal(response.headers["www-authenticate"], undefined);
    const problem = JSON.parse(response.body);
    assert.equal(problem.code, "preflight_request_target_too_long");
    assert.equal(problem.charged, false);
    assert.deepEqual(problem.retry, { method: "POST", path: preflight, contentType: "application/json" });
    const withCredential = await request(base, route, name === "oversized"
      ? { ...headers, "PAYMENT-SIGNATURE": "fixture-payment-shape" } : retry);
    assert.equal(withCredential.status, 400, name);
    assert.equal(withCredential.headers["payment-required"], undefined);
    assert.equal(withCredential.headers["www-authenticate"], undefined);
    if (python[index]) assert.deepEqual(python[index], {
      status: 400, code: problem.code, charged: false, paymentHeaders: 0,
    });
    t.diagnostic(JSON.stringify({ name, status: response.status, charged: problem.charged, aiohttp: python[index] }));
  }
  for (const [url, code] of [
    ["http://example.com", "invalid_url"],
    ["https://127.0.0.1/check", "ssrf_rejected"],
    ["https://example.com/?token=fixture-only", "credential_rejected"],
  ]) {
    const response = await request(base, resource(preflight, { url }), retry);
    assert.equal(response.status, 400);
    assert.equal(response.headers["payment-required"], undefined);
    assert.equal(response.headers["www-authenticate"], undefined);
    const problem = JSON.parse(response.body);
    assert.equal(problem.code, code);
    assert.equal(problem.charged, false);
    assert.doesNotMatch(response.body, /fixture-only/);
  }
  const crowded = await request(base, getBoundary, headers);
  assert.equal(crowded.status, 503);
  assert.equal(crowded.headers["cache-control"], "no-store");
  assert.equal(crowded.headers["payment-required"], undefined);
  assert.equal(crowded.headers["www-authenticate"], undefined);
  assert.equal(JSON.parse(crowded.body).code, "payment_offer_header_budget");
  assert.equal(JSON.parse(crowded.body).charged, false);
  const crowdedRaw = await receiveHeaderBlock(base, getBoundary, publicHost, { origin: browserOrigin });
  assert.match(crowdedRaw.toString(), /^HTTP\/1\.1 503 /);
  assert.ok(crowdedRaw.length + 192 < httpQuoteBudget);
  t.diagnostic(JSON.stringify({ name: "288-byte GET with full quote pressure", status: crowded.status,
    headerBlockBytes: crowdedRaw.length, charged: false }));
  const postWithQuery = await request(base, preflight + "?url=ignored", retry, post);
  assert.equal(postWithQuery.status, 400);
  assert.equal(postWithQuery.headers["payment-required"], undefined);
  assert.equal(postWithQuery.headers["www-authenticate"], undefined);
  assert.equal(JSON.parse(postWithQuery.body).charged, false);
  for (const invalid of [{ url: maxLengthTarget + "b" }, { catalog: {} }]) {
    const response = await request(base, preflight, headers, { method: "POST", body: JSON.stringify(invalid) });
    assert.equal(response.status, 400);
    assert.equal(response.headers["payment-required"], undefined);
    assert.equal(response.headers["www-authenticate"], undefined);
    assert.equal(JSON.parse(response.body).charged, false);
  }
  const head = await request(base, rejected[0][1], headers, { method: "HEAD" });
  assert.equal(head.status, 400);
  assert.equal(head.headers["payment-required"], undefined);
  assert.equal(head.headers["www-authenticate"], undefined);
  assert.equal(head.body, "");
  assert.deepEqual(verified, []);

  for (const [index, [name, route, , options]] of allowed.entries()) {
    const response = await request(base, route, headers, { ...options, maxHeaderSize: 8192 });
    assert.equal(response.status, 402, name);
    const encoded = response.headers["payment-required"];
    const quote = JSON.parse(Buffer.from(encoded, "base64"));
    const raw = await receiveHeaderBlock(base, route, publicHost, { origin: browserOrigin }, options);
    const { value: _, ...wire } = summarizeQuoteHeaders(raw);
    assert.ok(wire.headerBlockBytes < httpQuoteBudget, `${name}: ${wire.headerBlockBytes} header bytes`);
    assert.ok(wire.headerBlockBytes + 192 < httpQuoteBudget, name);
    assert.deepEqual(validatePaymentRequiredHeader(encoded), { valid: true, errors: [] });
    const pythonResult = python[rejected.length + index];
    if (pythonResult) assert.deepEqual(pythonResult, wire);
    const { network: chain, asset, amount, payTo, scheme } = quote.accepts[0];
    assert.equal(scheme, "exact");
    assert.equal(chain, network);
    assert.equal(asset.toLowerCase(), CHAIN_CONFIGS.base.usdc.toLowerCase());
    assert.equal(amount, "5000");
    assert.equal(payTo.toLowerCase(), "0x8904df3de6dfee6a7c8cc38619d2f17806213cee");
    assert.equal(quote.extensions["builder-code"].info.a, builderCode);
    await assertSignedOffer(quote);
    const legacy = JSON.parse(response.body);
    assertQuoteResource(quote.resource, legacy.resource);
    if (route !== circleBoundary) {
      assert.deepEqual({ ...quote.extensions, bazaar: legacy.extensions.bazaar }, legacy.extensions);
    }
    const discovery = quote.extensions.bazaar;
    const isPost = options?.method === "POST";
    const container = isPost ? "body" : "queryParams";
    const schema = discovery.schema.properties.input;
    assertRequestProjection(discovery, legacy.extensions.bazaar, quote.resource);
    assert.equal(discovery.info.input.method, isPost ? "POST" : "GET");
    if (isPost) assert.equal(discovery.info.input.bodyType, "json");
    assert.ok(schema.required.includes(container));
    assert.ok(schema.properties[container].required.includes("url"));
    assert.equal(schema.properties[container].properties.url.maxLength, 2048);
    assert.equal(schema.properties[container].properties.url.format, "uri");
    for (const missing of [container, "url"]) {
      const invalid = structuredClone(discovery);
      if (missing === container) delete invalid.info.input[container];
      else delete invalid.info.input[container].url;
      assert.equal(validateDiscoveryExtension(invalid).valid, false, missing);
    }
    if (route === circleBoundary) {
      assert.equal(quote.accepts[0].extra.verifyingContract, CHAIN_CONFIGS.base.gatewayWallet);
      t.diagnostic(JSON.stringify({ name, ...wire, aiohttp: pythonResult }));
      continue;
    }
    const challenge = Challenge.deserialize(response.headers["www-authenticate"]);
    assert.equal(challenge.method, "evm");
    assert.equal(challenge.intent, "charge");
    assert.equal(challenge.request.amount, amount);
    assert.equal(challenge.request.currency.toLowerCase(), asset.toLowerCase());
    assert.equal(challenge.request.recipient.toLowerCase(), payTo.toLowerCase());
    assert.equal(Challenge.verify(challenge, { secretKey: fixtureMppSecret }), true);
    const scope = JSON.parse(Buffer.from(challenge.opaque, "base64url"));
    assert.equal(scope._mppx_scope, `${isPost ? "POST" : "GET"} ${route}`);
    assert.equal(quote.resource.url, `${publicOrigin}${route}`);
    assert.ok(quote.extensions["payment-identifier"]);
    for (const key of ["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds"]) {
      assert.equal(legacy.accepts[0][key], quote.accepts[0][key], key);
    }
    if (route === publishedPreflight) {
      t.diagnostic(JSON.stringify({ name, status: response.status, ...wire,
        headerOnlyValidation: "PASS", method: discovery.info.input.method,
        requiredQueryKeys: schema.properties[container].required,
        extensionKeys: Object.keys(quote.extensions).sort(), paymentAmount: amount,
        resourceMatches: true, offerReceiptVerified: true, mppBindingVerified: true }));
    }
    assert.equal(quote.extensions["offer-receipt"].info.offers[0].payload.resourceUrl, quote.resource.url);
    const sdkPayload = await client.createPaymentPayload(quote);
    const signature = encodePaymentSignatureHeader(sdkPayload);
    const signed = { ...headers, ...fixtureRetryHeaders, "PAYMENT-SIGNATURE": signature };
    const requestHeaders = options ? { ...signed, "content-type": "application/json", "content-length": Buffer.byteLength(options.body) } : signed;
    const aggregate = requestBytes(route, requestHeaders, options?.method);
    assert.ok(aggregate < 8192, `${name}: ${aggregate} retry header bytes`);
    const before = verified.length;
    const challenged = await request(base, route, signed, { ...options, maxHeaderSize: 8192 });
    assert.equal(challenged.status, 402, name);
    const retryQuote = JSON.parse(Buffer.from(challenged.headers["payment-required"], "base64"));
    assert.equal(retryQuote.error, "fixture_signature_refused");
    assert.ok(JSON.parse(challenged.body).extensions.bazaar.info.input);
    assert.deepEqual(retryQuote.accepts, quote.accepts);
    assert.deepEqual(validatePaymentRequiredHeader(challenged.headers["payment-required"]), { valid: true, errors: [] });
    await assertSignedOffer(retryQuote);
    assert.equal(verified.length, before + 1);
    assertVerifiedPayment(verified.at(-1).paymentPayload, sdkPayload, legacy, quote);
    assert.deepEqual(verified.at(-1).paymentRequirements, sdkPayload.accepted);
    const payHeaders = { origin: browserOrigin, "PAYMENT-SIGNATURE": signature };
    const { value: _retry, ...retryWire } = summarizeQuoteHeaders(await receiveHeaderBlock(base, route, publicHost, payHeaders, options));
    assert.equal(retryWire.status, 402);
    assert.ok(retryWire.headerBlockBytes < httpQuoteBudget);
    const [retryPython] = await pythonQuotes(base, publicHost, [[name, route, undefined, { ...options, headers: payHeaders }]]);
    if (retryPython) assert.deepEqual(retryPython, retryWire);
    t.diagnostic(JSON.stringify({ name, ...wire, aiohttp: pythonResult, retryHeaderBytes: aggregate,
      refusedRetryResponseBytes: retryWire.headerBlockBytes, refusedRetryAiohttp: retryPython }));
  }
});

test("seller audit CORS exposes paid response headers and handles unpaid OPTIONS", { timeout: 30_000 }, async (t) => {
  const { base, verified } = await mount(t, { dualRail: true });
  const origin = "https://browser.example";
  const route = resource(audit, { origin: "https://example.com", route: "/paid", method: "GET" });
  const preflight = await request(base, route, {
    ...merchantHeaders(publicHost), origin,
    "access-control-request-method": "GET",
    "access-control-request-headers": "payment-signature, payment-required, payment-response",
  }, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.body, "");
  const allow = preflight.headers["access-control-allow-headers"].toLowerCase().split(/,\s*/);
  for (const name of ["payment-signature", "payment-required", "payment-response", "content-type", "authorization"]) {
    assert.ok(allow.includes(name), name);
  }
  assert.equal(preflight.headers["access-control-allow-origin"], "*");
  assert.equal(preflight.headers["access-control-allow-credentials"], undefined);
  const credentials = { ...merchantHeaders(publicHost), origin, "X-PAYMENT": "unusable-legacy-value" };
  const wrongMethod = await request(base, route, credentials, { method: "POST", body: "{}" });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers["access-control-allow-origin"], "*");
  assert.equal(wrongMethod.headers["payment-required"], undefined);
  const quote = await request(base, route, { ...merchantHeaders(publicHost), origin });
  assert.equal(quote.status, 402);
  const expose = quote.headers["access-control-expose-headers"].toLowerCase().split(/,\s*/);
  for (const name of ["payment-required", "payment-response"]) assert.ok(expose.includes(name), name);
  assert.equal(quote.headers["access-control-allow-origin"], "*");
  assert.equal(quote.headers["access-control-allow-credentials"], undefined);
  const encoded = quote.headers["payment-required"];
  const terms = JSON.parse(Buffer.from(encoded, "base64"));
  await assertSignedOffer(terms);
  assert.equal(terms.extensions["builder-code"].info.a, "bc_a");

  const malformed = await request(base, route, credentials);
  assert.equal(malformed.status, 402);
  const conflicting = await request(base, route, { ...credentials, authorization: "Payment fixture-invalid" });
  assert.equal(conflicting.status, 402);
  assert.match(conflicting.headers["www-authenticate"], /^Payment /);
  assert.equal(JSON.parse(conflicting.body).code, "unsupported_payment_header");
  assert.match(malformed.headers["content-type"], /^application\/problem\+json\b/);
  assert.match(malformed.headers["www-authenticate"], /^Payment /);
  assert.equal(malformed.headers["access-control-expose-headers"], quote.headers["access-control-expose-headers"]);
  assert.equal(JSON.parse(malformed.body).code, "unsupported_payment_header");
  assert.equal(JSON.parse(malformed.body).charged, false);
  const { value: _, ...wire } = summarizeQuoteHeaders(await receiveHeaderBlock(base, route, publicHost, { origin }));
  const { value: _refused, ...malformedWire } = summarizeQuoteHeaders(
    await receiveHeaderBlock(base, route, publicHost, { origin, "X-PAYMENT": credentials["X-PAYMENT"] }),
  );
  for (const capture of [wire, malformedWire]) assert.ok(capture.headerBlockBytes < httpQuoteBudget);
  const python = await pythonQuotes(base, publicHost, [
    ["seller audit", route],
    ["seller audit malformed credential", route, undefined, { headers: { "X-PAYMENT": credentials["X-PAYMENT"] } }],
  ]);
  if (python.length) assert.deepEqual(python, [wire, malformedWire]);
  for (const spec of ["/openapi.json", "/mpp-openapi.json"]) {
    const document = JSON.parse((await request(base, spec)).body);
    const item = document.paths[audit];
    assert.equal(item.get.responses["402"].headers["Access-Control-Expose-Headers"].schema.const.toLowerCase(), expose.join(", "));
    assert.equal(item.options.responses["204"].headers["Access-Control-Allow-Headers"].schema.const.toLowerCase(), allow.join(", "));
    assert.deepEqual(item.options.security, []);
  }
  t.diagnostic(JSON.stringify({ name: "seller integrity audit", ...wire, malformedBlockBytes: malformedWire.headerBlockBytes,
    aiohttp: python }));
  assert.deepEqual(verified, []);
});


test("a maximum GET is payable with either extension enabled independently", { timeout: 30_000 }, async (t) => {
  const route = resource(preflight, { url: `https://example.com/${"a".repeat(222)}` });
  for (const [name, flags] of [
    ["builder only", { builderCode: "b".repeat(32), receiptSigning: false }],
    ["signed receipt only", { builderCode: "", receiptSigning: true }],
  ]) {
    const { base, verified } = await mount(t, { dualRail: true, ...flags });
    const response = await request(base, route, merchantHeaders(publicHost), { maxHeaderSize: 8192 });
    const quote = JSON.parse(Buffer.from(response.headers["payment-required"], "base64"));
    assert.equal(response.status, 402);
    assert.equal(Boolean(quote.extensions["builder-code"]), Boolean(flags.builderCode));
    assert.equal(Boolean(quote.extensions["offer-receipt"]), flags.receiptSigning);
    if (flags.receiptSigning) await assertSignedOffer(quote);
    const { value: _, ...wire } = summarizeQuoteHeaders(await receiveHeaderBlock(base, route, publicHost, { origin: browserOrigin }));
    assert.ok(wire.headerBlockBytes < httpQuoteBudget);
    const [python] = await pythonQuotes(base, publicHost, [[name, route]]);
    if (python) assert.deepEqual(python, wire);
    assert.deepEqual(verified, []);
    t.diagnostic(JSON.stringify({ name, ...wire, aiohttp: python }));
  }
});


test("the common HTTP writer refuses an oversized required quote and serves the next usable quote", async (t) => {
  const server = createServer((req, res) => capPaymentQuoteEnvelope({ path: "/fixture" }, res, () => {
    const quote = {
      x402Version: 2,
      resource: { url: "https://seller.example/fixture", description: "Fixture", mimeType: "application/json" },
      accepts: [{
        scheme: "exact", network, amount: "1", asset: CHAIN_CONFIGS.base.usdc,
        payTo: "0x8904df3de6dfee6a7c8cc38619d2f17806213cee", maxTimeoutSeconds: 60,
        extra: req.url === "/oversized" ? { requiredTerm: "a".repeat(6500) } : {},
      }],
    };
    res.statusCode = 402;
    res.setHeader("Payment-Required", Buffer.from(JSON.stringify(quote)).toString("base64"));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({}));
  }));
  const base = await listen(server);
  t.after(() => close(server));
  const refused = await request(base, "/oversized");
  assert.equal(refused.status, 503);
  assert.equal(refused.headers["payment-required"], undefined);
  assert.equal(JSON.parse(refused.body).code, "payment_offer_header_budget");
  assert.equal(JSON.parse(refused.body).charged, false);
  const { value: _, ...recovered } = summarizeQuoteHeaders(await receiveHeaderBlock(base, "/usable"));
  assert.equal(recovered.status, 402);
  assert.ok(recovered.headerBlockBytes < httpQuoteBudget);
  const python = await pythonQuotes(base, null, [["unusable", "/oversized"], ["usable", "/usable"]]);
  if (python.length) assert.deepEqual(python, [
    { status: 503, code: "payment_offer_header_budget", charged: false, paymentHeaders: 0 },
    recovered,
  ]);
});

test("published examples give bounded header-only discovery or an uncharged budget refusal", { timeout: 75_000 }, async (t) => {
  for (const [profile, signing] of [
    ["both extensions", { builderCode: "b".repeat(32), receiptSigning: true }],
    ["builder code", { builderCode: "b".repeat(32), receiptSigning: false }],
    ["signed offer", { builderCode: "", receiptSigning: true }],
  ]) {
    await t.test(profile, async (testProfile) => {
      const { base, verified } = await mount(testProfile, { dualRail: true, fullCatalog: true, ...signing });
      const headers = merchantHeaders(publicHost);
      const discovery = await request(base, "/.well-known/x402", headers);
      assert.equal(discovery.status, 200);
      const manifest = JSON.parse(discovery.body);
      assert.equal(manifest.x402Version, 2);
      const publishedPaths = new Set(manifest.items.map(item => item.resource.routeTemplate));
      for (const required of [audit, preflight, circlePreflight, "/extract/batch", "/lockfile-pin-delta"]) {
        assert.ok(publishedPaths.has(required), required);
      }
      const cases = manifest.items.map((item) => {
        const operation = item.request;
        assert.ok(item.accepts.length > 0);
        assert.ok(operation.example);
        assert.equal(operation.method, operation.example.method);
        const url = new URL(operation.exampleUrl ?? operation.url);
        assert.equal(url.origin, publicOrigin);
        assert.equal(url.pathname, item.resource.routeTemplate);
        assert.equal(url.hash, "");
        if (operation.method === "GET") {
          assert.equal(url.href, item.resource.url);
          assert.ok(operation.exampleUrl, url.pathname);
        } else {
          assert.equal(operation.method, "POST");
          assert.equal(operation.example.bodyType, "json");
          assert.ok(Object.keys(operation.example.body).length > 0);
        }
        const options = operation.method === "POST" ? { method: "POST", body: JSON.stringify(operation.example.body) } : undefined;
        return [`${operation.method} ${url.pathname}`, url.pathname + url.search, item, options, url];
      });
      const python = await pythonQuotes(base, publicHost, cases);
      for (const [index, [name, route, item, options, url]] of cases.entries()) {
        await testProfile.test(name, async (example) => {
          const response = await request(base, route, headers, { ...options, maxHeaderSize: 8192 });
          const raw = await receiveHeaderBlock(base, route, publicHost, { origin: browserOrigin }, options);
          const body = JSON.parse(response.body);
          example.diagnostic(JSON.stringify({
            profile, name, target: route, status: response.status, bytes: raw.length, aiohttp: python[index],
            ...(response.status !== 402 ? { code: body.code ?? body.error, charged: body.charged } : {}),
          }));
          if (response.status === 503) {
            assert.ok(possibleBudgetRefusals[profile].has(name), `unexpected budget refusal: ${name}`);
            assert.equal(body.code, "payment_offer_header_budget");
            assert.equal(body.charged, false);
            assert.equal(response.headers["cache-control"], "no-store");
            assert.equal(response.headers["payment-required"], undefined);
            assert.equal(response.headers["www-authenticate"], undefined);
            assert.match(raw.toString(), /^HTTP\/1\.1 503 /);
            assert.ok(raw.length + 192 < httpQuoteBudget);
            if (python[index]) assert.deepEqual(python[index], {
              status: 503, code: body.code, charged: false, paymentHeaders: 0,
            });
            return;
          }
          assert.equal(response.status, 402);
          const { value, ...wire } = summarizeQuoteHeaders(raw);
          assert.equal(value, response.headers["payment-required"]);
          // Independent mounted-wire check with more than the measured ingress overhead.
          assert.ok(wire.headerBlockBytes + 192 < httpQuoteBudget, `${wire.headerBlockBytes} bytes before ingress`);
          if (python[index]) assert.deepEqual(python[index], wire);
          const quote = JSON.parse(Buffer.from(value, "base64"));
          assert.deepEqual(validatePaymentRequiredHeader(value), { valid: true, errors: [] });
          assert.equal(quote.extensions.bazaar.info.input.method, item.request.method);
          assertRequestProjection(quote.extensions.bazaar, body.extensions.bazaar, quote.resource);
          assert.equal(new URL(quote.resource.url, publicOrigin).href, url.href);
          if (url.pathname === audit) assert.equal(body.resource.description, item.resource.description);
          assert.equal(quote.accepts.length, item.accepts.length);
          for (const [offerIndex, offer] of quote.accepts.entries()) {
            const advertised = item.accepts[offerIndex];
            for (const term of ["scheme", "network", "amount", "asset", "payTo"]) {
              assert.equal(offer[term], advertised[term], term);
            }
          }
          const actualMpp = response.headers["www-authenticate"];
          const mppExpected = item.identity?.supportedRails.includes("mpp") ?? false;
          if (!item.identity) assert.equal(url.pathname, circlePreflight);
          assert.equal(Boolean(actualMpp), mppExpected);
          if (actualMpp) {
            const challenge = Challenge.deserialize(actualMpp);
            assert.equal(challenge.request.amount, quote.accepts[0].amount);
            assert.equal(challenge.request.recipient.toLowerCase(), quote.accepts[0].payTo.toLowerCase());
            const canonical = new URL(url);
            canonical.searchParams.sort();
            const scope = `${item.request.method} ${canonical.pathname}${canonical.search}`;
            const bodyBinding = url.pathname === "/extract/batch"
              ? `;body-sha256=${createHash("sha256").update(options.body).digest("hex")}`
              : "";
            assert.equal(Challenge.verify(challenge, { secretKey: fixtureMppSecret }), true);
            const signedScope = JSON.parse(Buffer.from(challenge.opaque, "base64url"));
            assert.equal(signedScope._mppx_scope, scope + bodyBinding);
          }
          assert.equal(quote.extensions["builder-code"]?.info?.a, signing.builderCode || undefined);
          assert.equal(Boolean(quote.extensions["offer-receipt"]), signing.receiptSigning);
          if (signing.receiptSigning) await assertSignedOffer(quote);

          assert.equal(response.headers["access-control-allow-origin"], "*");
          assert.equal(response.headers["access-control-allow-credentials"], undefined);
          const exposed = response.headers["access-control-expose-headers"].toLowerCase().split(/,\s*/);
          for (const header of ["payment-required", "payment-response"]) assert.ok(exposed.includes(header));
          const preflight = await request(base, route, {
            ...headers,
            "access-control-request-method": item.request.method,
            "access-control-request-headers": "payment-signature, payment-required, payment-response",
          }, { method: "OPTIONS" });
          assert.equal(preflight.status, 204);
          assert.equal(preflight.body, "");
          assert.equal(preflight.headers["payment-required"], undefined);
          assert.equal(preflight.headers["www-authenticate"], undefined);
          assert.equal(preflight.headers["access-control-allow-credentials"], undefined);
          const allowedHeaders = preflight.headers["access-control-allow-headers"].toLowerCase().split(/,\s*/);
          for (const header of ["payment-signature", "payment-required", "payment-response", "content-type", "authorization", "idempotency-key"]) {
            assert.ok(allowedHeaders.includes(header), header);
          }
          assert.ok(preflight.headers["access-control-allow-methods"].split(/,\s*/).includes(item.request.method));
        });
      }
      if (signing.builderCode && signing.receiptSigning) {
        await testProfile.test("manifest requests refuse invalid variants and recover with valid input", async () => {
          const [, auditRoute, , , auditUrl] = cases.find(([, , , , url]) => url.pathname === audit);
          const [, batchRoute, , batchRequest] = cases.find(([, , , , url]) => url.pathname === "/extract/batch");
          const invalidAudit = new URL(auditUrl);
          invalidAudit.searchParams.set("origin", "http://example.com");
          const longTarget = `https://example.com/${"é".repeat(80)}`;
          const oversizedPreflight = resource(preflight, { url: longTarget });
          const invalidRequests = [
            ["bad seller origin", invalidAudit.pathname + invalidAudit.search, undefined, undefined, 400],
            ["oversized encoded target", oversizedPreflight, undefined, undefined, 400],
            ["missing batch URLs", batchRoute, undefined, { method: "POST", body: "{}" }, 400],
            ["unsupported seller method", auditRoute, undefined, { method: "POST", body: "{}" }, 405],
          ];
          const pythonRefusals = await pythonQuotes(base, publicHost, invalidRequests);
          for (const [index, [name, route, , options, status]] of invalidRequests.entries()) {
            const receipt = await request(base, route, headers, options);
            assert.equal(receipt.status, status, name);
            assert.equal(JSON.parse(receipt.body).charged, false, name);
            assert.equal(receipt.headers["payment-required"], undefined, name);
            assert.equal(receipt.headers["www-authenticate"], undefined, name);
            if (pythonRefusals[index]) {
              assert.equal(pythonRefusals[index].status, status, name);
              assert.equal(pythonRefusals[index].charged, false, name);
              assert.equal(pythonRefusals[index].paymentHeaders, 0, name);
            }
          }

          const smallerAudit = resource(audit, { origin: publicOrigin, route: preflight, requiredPaths: "decision,offers" });
          const opportunity = resource("/work/opportunity-preflight", { rewardUsd: 10, hours: 1, hourlyCostUsd: 2 });
          for (const [route, options] of [[smallerAudit], [opportunity], [batchRoute, batchRequest]]) {
            const recovered = await request(base, route, headers, options);
            assert.equal(recovered.status, 402);
            const wire = summarizeQuoteHeaders(await receiveHeaderBlock(base, route, publicHost, { origin: browserOrigin }, options));
            assert.ok(wire.headerBlockBytes + 192 < httpQuoteBudget);
          }
        });
      }
      assert.deepEqual(verified, []);
    });
  }
});

// Use the SDK's real offer-receipt schema and production-sized fields without
// generating any signature or calling a payment endpoint.
async function receiptSizeFixture(quote) {
  const extension = createOfferReceiptExtension({
    issueOffer: async (resourceUrl, terms) => {
      const { acceptIndex, offerValiditySeconds, ...payment } = terms;
      return {
        format: "eip712", acceptIndex,
        payload: { version: 1, resourceUrl, ...payment, validUntil: 1796320000 + offerValiditySeconds },
        signature: zeroSignature,
      };
    },
  });
  return extension.enrichPaymentRequiredResponse({}, { paymentRequiredResponse: quote, requirements: quote.accepts });
}

test("Lane B eight unsigned examples expose typed Bazaar output without changing payment terms", { timeout: 45_000 }, async (t) => {
  const { base, verified } = await mount(t, {
    dualRail: true, fullCatalog: true, builderCode: "b".repeat(11), receiptSigning: false,
  });
  const qa = { "user-agent": "SameDayDesk-Pilot-QA/1.0", "x-pilot-qa": "1", origin: browserOrigin };
  const headers = { ...merchantHeaders(publicHost), ...qa };
  const catalogResponse = await request(base, "/.well-known/x402", headers);
  assert.equal(catalogResponse.status, 200);
  const catalog = JSON.parse(catalogResponse.body).items;
  const { actions } = JSON.parse((await request(base, "/api/actions", headers)).body);
  const cases = [
    ["payment preflight", preflight, ["decision"], undefined, 5000],
    ["seller audit", resource(audit, { origin: "https://ein.llc", route: "/mcp" }), ["decision"], undefined, 10000],
    ["chain receipt", "/chain/transaction-receipt", ["decision", "transaction"], undefined, 2000],
    ["contract search", search, ["decision"], undefined, 10000],
    ["surface audit", surface, ["decision"], undefined, 10000],
    ["company enrichment", resource("/enrich", { domain: "stripe.com" }), ["domain", "company"], undefined, 250000],
    ["deep audit", resource("/deep-audit", { domain: "stripe.com" }), ["summary"], undefined, 250000],
    ["web reading", resource("/read", { url: "https://example.com/" }), ["url", "markdown"], undefined, 50000],
  ];
  const python = await pythonQuotes(base, publicHost, cases);
  const retry = new QuoteX402ResourceServer();
  const legacyQuoteFields = {
    [preflight]: { decision: true, offers: ["protocol", "network", "amountAtomic", "valid"] },
    "/chain/transaction-receipt": { decision: true, transaction: ["status", "blockNumber"] },
    [search]: { decision: true, qualified: ["route", "guaranteedPaths"] },
    [surface]: { decision: true, mcp: ["bytes", "withinBudget"], openapi: ["bytes", "withinBudget"] },
  };
  const received = new Map();
  const replay = express();
  replay.use((req, res, next) => req.get("x-fixture-without-help") === "1"
    ? next() : appendGatewayHelpLink(req, res, next));
  replay.use(capPaymentQuoteEnvelope);
  replay.use(purchaseEvidenceHeaders({
    origin: publicOrigin,
    paidRoutes: cases.map(([, route]) => new URL(route, publicOrigin).pathname),
  }));
  replay.use((req, res) => {
    const { pathname, search } = new URL(req.url, publicOrigin);
    const fixture = received.get(`${req.method} ${pathname}${search}`);
    if (!fixture) return res.writeHead(404).end();
    res.statusCode = 402;
    for (const [name, value] of Object.entries(fixture.headers)) res.setHeader(name, value);
    res.setHeader("Payment-Required", encodePaymentRequiredHeader(fixture.quote));
    res.end(fixture.body);
  });
  const replayServer = createServer(replay);
  const replayBase = await listen(replayServer);
  t.after(() => close(replayServer));
  async function receiveWithReceiptSize(route, method, options, response, quote, body) {
    const sizeQuote = { ...quote, resource: { ...quote.resource, ...body.resource },
      extensions: { ...quote.extensions, ...body.extensions } };
    sizeQuote.extensions["offer-receipt"] = await receiptSizeFixture(sizeQuote);
    const replayHeaders = Object.fromEntries(Object.entries(response.headers).filter(([name]) =>
      ["access-control-allow-origin", "access-control-expose-headers", "cache-control", "content-length", "content-type", "etag", "www-authenticate"].includes(name)));
    received.set(`${method} ${route}`, { quote: sizeQuote, headers: replayHeaders, body: response.body });
    const raw = await receiveHeaderBlock(replayBase, route, publicHost, qa, options);
    return { sizeQuote, raw };
  }
  const measured = [];
  const projections = new Set();
  for (const [index, [name, route, responseFields, options, amount]] of cases.entries()) {
    await t.test(name, async (subtest) => {
      const method = options?.method ?? "GET";
      const raw = await receiveHeaderBlock(base, route, publicHost, qa, options);
      const response = await request(base, route, headers, { ...options, maxHeaderSize: 8192 });
      subtest.diagnostic(JSON.stringify({ route, request: options, method, status: response.status, headerBytes: raw.length,
        python: python[index], ...(response.status !== 402 ? { body: JSON.parse(response.body) } : {}) }));
      assert.equal(response.status, 402);
      const { value, ...wire } = summarizeQuoteHeaders(raw);
      assert.ok(wire.headerBlockBytes + 192 <= 6500);
      assert.ok(wire.lineBytes <= 8190);
      if (python[index]) assert.deepEqual(python[index], wire);
      assert.deepEqual(validatePaymentRequiredHeader(value), { valid: true, errors: [] });
      const quote = JSON.parse(Buffer.from(value, "base64"));
      const body = JSON.parse(response.body);
      const url = new URL(route, publicOrigin);
      url.searchParams.sort();
      const item = catalog.find(entry => entry.request.method === method && entry.resource.routeTemplate === url.pathname);
      assert.ok(item);
      const action = actions.find(entry => entry.request.method === method && entry.route === url.pathname);
      assert.ok(action);
      const bodyType = item.request.example.bodyType;
      // The replay middleware and retry class run in this process, while
      // the mounted Gateway owns its own declaration registry.
      declareDiscoveryContract({
        routeKey: `${method} ${url.pathname}`, method, bodyType,
        input: item.request.example[bodyType ? "body" : "queryParams"],
        inputSchema: item.request.schema.properties[bodyType ? "body" : "queryParams"],
        output: { example: action.response.example }, outputSchema: action.response.schema,
        quoteOutputFields: legacyQuoteFields[url.pathname],
        publishOutputExample: url.pathname !== audit,
      });
      const extension = quote.extensions.bazaar;
      assert.deepEqual(validateDiscoveryExtensionSpec(extension), { valid: true });
      assert.deepEqual(validateDiscoveryExtension(extension), { valid: true });
      assert.equal(extension.info.input.method, method);
      for (const container of ["queryParams", "body"]) {
        assert.deepEqual(body.extensions.bazaar.schema.properties.input.properties[container], item.request.schema.properties[container]);
      }
      assertRequestProjection(extension, body.extensions.bazaar, quote.resource);
      const output = extension.schema.properties.output.properties.example;
      for (const field of responseFields) assert.ok(output?.properties[field]?.type, `typed response field: ${field}`);
      assert.equal(quote.resource.url, url.href);
      assert.equal(body.resource.url, quote.resource.url);
      for (const term of ["scheme", "network", "asset", "payTo", "amount"]) assert.equal(quote.accepts[0][term], item.accepts[0][term]);
      assert.equal(quote.accepts[0].amount, String(amount));
      for (const [key, ext] of Object.entries(quote.extensions)) {
        if (key !== "bazaar") assert.deepEqual(ext, body.extensions[key]);
      }
      assert.match(response.headers["access-control-expose-headers"], /PAYMENT-RECEIPT/i);
      const mpp = Challenge.deserialize(response.headers["www-authenticate"]);
      assert.equal(Challenge.verify(mpp, { secretKey: fixtureMppSecret }), true);
      assert.equal(mpp.request.amount, String(amount));
      const bodyBinding = options ? `;body-sha256=${createHash("sha256").update(options.body).digest("hex")}` : "";
      assert.equal(JSON.parse(Buffer.from(mpp.opaque, "base64url"))._mppx_scope, `${method} ${url.pathname}${url.search}${bodyBinding}`);
      const unsignedEcho = { x402Version: 2, extensions: quote.extensions };
      assert.deepEqual(retry.validateExtensions(body, unsignedEcho), { valid: true });
      const changedEcho = structuredClone(unsignedEcho);
      changedEcho.extensions.bazaar.info.input.method = method === "POST" ? "GET" : "POST";
      assert.equal(retry.validateExtensions(body, changedEcho).invalidReason, "extension_echo_mismatch");

      const { sizeQuote, raw: replayRaw } = await receiveWithReceiptSize(route, method, options, response, quote, body);
      const { value: replayValue, ...replayWire } = summarizeQuoteHeaders(replayRaw);
      measured[index] = replayWire;
      assert.ok(replayWire.headerBlockBytes + 192 <= 6500);
      assert.ok(replayWire.lineBytes <= 8190);
      assert.deepEqual(validatePaymentRequiredHeader(replayValue), { valid: true, errors: [] });
      const replayQuote = JSON.parse(Buffer.from(replayValue, "base64"));
      for (const [key, ext] of Object.entries(sizeQuote.extensions)) {
        if (key !== "bazaar") assert.deepEqual(replayQuote.extensions[key], ext);
      }
      assert.equal(replayQuote.resource.url, sizeQuote.resource.url);
      assert.deepEqual(replayQuote.accepts, sizeQuote.accepts);
      const sizedExtension = replayQuote.extensions.bazaar;
      projections.add(projectionName(sizedExtension, body.extensions.bazaar));
      assertRequestProjection(sizedExtension, body.extensions.bazaar, replayQuote.resource);
      for (const field of responseFields) assert.ok(sizedExtension.schema.properties.output?.properties.example?.properties[field]?.type,
        `typed response field with receipt: ${field}`);
      const outputWitness = structuredClone(sizedExtension);
      outputWitness.info.output.example = structuredClone(action.response.example);
      assert.deepEqual(validateDiscoveryExtension(outputWitness), { valid: true });
      outputWitness.info.output.example[responseFields[0]] = false;
      assert.equal(validateDiscoveryExtension(outputWitness).valid, false);
      assert.equal(retry.validateExtensions(sizeQuote, { x402Version: 2, extensions: replayQuote.extensions }).valid, true);
      subtest.diagnostic(JSON.stringify({
        exactResource: replayQuote.resource.url, method, amountAtomic: String(amount), ...replayWire,
        inputExample: sizedExtension.info.input, inputSchema: sizedExtension.schema.properties.input,
        outputSchema: sizedExtension.schema.properties.output.properties.example,
      }));
    });
  }
  const replayPython = await pythonQuotes(replayBase, publicHost, cases);
  if (replayPython.length) assert.deepEqual(replayPython, measured);

  await t.test("Wave8 public purchase inputs retain the route description and typed quote", async (subtest) => {
    const refresh = wave8Profiles.map(profile => ({ ...profile, route: profile.exactRoute ?? resource(profile.path, profile.query) }));
    const measuredRefresh = [];
    for (const profile of refresh) {
      const { path, route, description } = profile;
      await subtest.test(path, async (example) => {
        const response = await request(base, route, headers);
        assert.equal(response.status, 402);
        const body = JSON.parse(response.body);
        const quote = JSON.parse(Buffer.from(response.headers["payment-required"], "base64"));
        const { sizeQuote, raw } = await receiveWithReceiptSize(route, "GET", undefined, response, quote, body);
        const { value, ...wire } = summarizeQuoteHeaders(raw);
        measuredRefresh.push(wire);
        const exact = JSON.parse(Buffer.from(value, "base64"));
        const extension = exact.extensions.bazaar;
        const outputSchema = extension.schema.properties.output?.properties.example;
        const projection = projectionName(extension, body.extensions.bazaar);
        projections.add(projection);
        const { bazaar: _declaration, ...financial } = exact.extensions;
        example.diagnostic(JSON.stringify({
          refreshResource: exact.resource.url, ...wire, ...configuredHeaderBytes(raw), projection, description: exact.resource.description,
          amountAtomic: exact.accepts[0].amount, method: extension.info.input.method, inputExample: extension.info.input,
          inputSchema: extension.schema.properties.input, outputSchema, infoOutput: extension.info.output,
          rawHeaderSha256: createHash("sha256").update(raw).digest("hex"),
          bodySha256: createHash("sha256").update(response.body).digest("hex"),
          financialSha256: createHash("sha256").update(JSON.stringify(financial)).digest("hex"),
        }));
        assertWave8Header(quote, profile);
        assertWave8Header(exact, profile);
        assert.equal(exact.resource.url, publicOrigin + route);
        assert.deepEqual(exact.accepts, sizeQuote.accepts);
        assert.ok(wire.headerBlockBytes + 192 <= 6500);
        assert.ok(wire.lineBytes <= 8190);
        assert.deepEqual(validatePaymentRequiredHeader(value), { valid: true, errors: [] });
        assertRequestProjection(extension, body.extensions.bazaar, exact.resource);
        for (const [key, ext] of Object.entries(sizeQuote.extensions)) {
          if (key !== "bazaar") assert.deepEqual(exact.extensions[key], ext);
        }
        const staged = await request(replayBase, route, headers);
        assert.equal(staged.headers["www-authenticate"], response.headers["www-authenticate"]);
        assert.equal(staged.headers["access-control-expose-headers"], response.headers["access-control-expose-headers"]);
        assert.deepEqual(JSON.parse(staged.body), body);

        const client = x402Client.fromConfig({
          schemes: [{ network, client: {
            scheme: "exact",
            createPaymentPayload: async (x402Version) => ({ x402Version, payload: { fixture: true } }),
          } }],
          spendControls: { allowedAssets: [{ network, asset: CHAIN_CONFIGS.base.usdc, maxAmountPerPayment: profile.amount }] },
        });
        const echo = await client.createPaymentPayload(exact);
        const extracted = extractDiscoveryInfo(echo, exact.accepts[0]);
        assert.equal(extracted.description, description);
        assert.equal(extracted.resourceUrl, publicOrigin + path);
        assert.equal(extracted.method, "GET");
        assert.deepEqual(extracted.discoveryInfo.output, extension.info.output);
        assert.deepEqual(retry.validateExtensions(sizeQuote, echo), { valid: true });
        const changed = structuredClone(echo);
        changed.extensions.bazaar.info.output.example = { changed: true };
        assert.equal(retry.validateExtensions(sizeQuote, changed).invalidReason, "extension_echo_mismatch");
        const changedInput = structuredClone(echo);
        const query = changedInput.extensions.bazaar.info.input.queryParams;
        query[Object.keys(query)[0]] = "https://example.org";
        assert.equal(retry.validateExtensions(sizeQuote, changedInput).invalidReason, "extension_echo_mismatch");
        const changedResource = { ...echo, resource: { ...echo.resource, url: `${exact.resource.url}&different=1` } };
        assert.equal(retry.validateExtensions(sizeQuote, changedResource).invalidReason, "payment_resource_mismatch");
      });
    }
    const parsed = await pythonQuotes(replayBase, publicHost, refresh.map(({ route }) => ["refresh", route]));
    if (parsed.length) assert.deepEqual(parsed, measuredRefresh);
  });

  await t.test("legal request variations preserve their exact resource, terms and typed output", async subtest => {
    const variants = [
      [preflight, { url: "https://ein.llc/skill.md?view=agent%20docs" }],
      [audit, { origin: "https://ein.llc", route: "/mcp", method: "POST", requiredPaths: "result.tools" }],
      ["/chain/transaction-receipt", { transactionHash: `0x${"a8".repeat(32)}`, network: "ethereum" }],
      [search, { query: "machine readable page summaries and source document inspection", requiredPaths: "data.markdown,data.title" }],
      [surface, { origin: "https://ein.llc", surfaceMode: "both", mcpPath: "/mcp", openApiPath: "/api/agent/v1/openapi.json" }],
      ["/read", { url: "https://example.com/docs/agents/reference?format=source%20markdown" }],
    ];
    for (const [path, query] of variants) {
      const route = resource(path, query);
      const response = await request(base, route, headers);
      assert.equal(response.status, 402, route);
      const body = JSON.parse(response.body);
      const quote = JSON.parse(Buffer.from(response.headers["payment-required"], "base64"));
      const { sizeQuote, raw } = await receiveWithReceiptSize(route, "GET", undefined, response, quote, body);
      const { value, ...wire } = summarizeQuoteHeaders(raw);
      const exact = JSON.parse(Buffer.from(value, "base64"));
      assertWave8Header(exact, wave8Profiles.find(item => item.path === path));
      const projection = projectionName(exact.extensions.bazaar, body.extensions.bazaar);
      projections.add(projection);
      assertRequestProjection(exact.extensions.bazaar, body.extensions.bazaar, exact.resource);
      assert.equal(exact.resource.url, publicOrigin + route);
      assert.deepEqual(exact.accepts, sizeQuote.accepts);
      const { bazaar, ...financial } = sizeQuote.extensions;
      assert.deepEqual({ ...exact.extensions, bazaar }, sizeQuote.extensions);
      const recovered = await request(replayBase, route, headers);
      assert.equal(recovered.body, response.body);
      assert.equal(recovered.headers["www-authenticate"], response.headers["www-authenticate"]);
      assert.deepEqual(recovered.headers["access-control-expose-headers"].split(",").map(name => name.trim()),
        response.headers["access-control-expose-headers"].split(",").map(name => name.trim()));
      assert.ok(retry.validateExtensions(sizeQuote, { x402Version: 2, resource: exact.resource, extensions: exact.extensions }).valid);
      subtest.diagnostic(JSON.stringify({ variedResource: exact.resource.url, ...wire, ...configuredHeaderBytes(raw), projection,
        bodySha256: createHash("sha256").update(response.body).digest("hex"),
        financialSha256: createHash("sha256").update(JSON.stringify(financial)).digest("hex") }));
    }
  });

  await t.test("configured surface-budget JSON envelope keeps typed decision on the literal EIN request", async (subtest) => {
    const route = `${surface}?origin=https://ein.llc`;
    const response = await request(base, route, headers);
    const body = JSON.parse(response.body);
    const receivedQuote = JSON.parse(Buffer.from(response.headers["payment-required"], "base64"));
    const { sizeQuote } = await receiveWithReceiptSize(route, "GET", undefined, response, receivedQuote, body);
    const fixture = received.get(`GET ${route}`);
    // Reproduce the configured SDK's pre-help response. The lighter mounted
    // quote already converted to problem+json, which is seven bytes shorter.
    fixture.headers["content-type"] = "application/json; charset=utf-8";
    const { value, ...wire } = summarizeQuoteHeaders(await receiveHeaderBlock(replayBase, route, publicHost, qa));
    const quote = JSON.parse(Buffer.from(value, "base64"));
    const { info, schema } = quote.extensions.bazaar;
    const decision = schema.properties.output?.properties?.example?.properties?.decision;
    subtest.diagnostic(JSON.stringify({ ...wire, ingressAllowance: 256, preHelpContentTypeBytes: 31,
      resourceDescription: quote.resource.description, input: info.input, output: info.output, decision,
      financialExtensionBytes: Object.fromEntries(Object.entries(sizeQuote.extensions).filter(([name]) => name !== "bazaar")
        .map(([name, extension]) => [name, Buffer.byteLength(JSON.stringify(extension))])),
    }));
    assert.equal(quote.resource.description, wave8Profiles.find(profile => profile.path === surface).description);
    assert.deepEqual(decision, { type: "string" });
    assert.ok(wire.headerBlockBytes + 256 <= 6500);
    assert.deepEqual(info.input, { type: "http", method: "GET", queryParams: { origin: "https://ein.llc" } });
    assert.equal(schema.properties.input.properties.queryParams.properties.origin.format, "uri");
    assert.equal(quote.resource.url, publicOrigin + route);
    assert.deepEqual(quote.accepts, sizeQuote.accepts);
    for (const [name, extension] of Object.entries(sizeQuote.extensions)) {
      if (name !== "bazaar") assert.deepEqual(quote.extensions[name], extension);
    }
    assert.deepEqual(validatePaymentRequiredHeader(value), { valid: true, errors: [] });
    const echoed = { x402Version: 2, extensions: quote.extensions };
    assert.deepEqual(retry.validateExtensions(sizeQuote, echoed), { valid: true });
    const changed = structuredClone(echoed);
    changed.extensions.bazaar.info.input.queryParams.origin = "https://example.com";
    assert.equal(retry.validateExtensions(sizeQuote, changed).invalidReason, "extension_echo_mismatch");
    const full = await request(replayBase, route, headers);
    assert.equal(full.headers["www-authenticate"], response.headers["www-authenticate"]);
    assert.equal(full.headers["access-control-expose-headers"], response.headers["access-control-expose-headers"]);
    const discoveryLinks = header => header.split(/,\s*(?=<)/).filter(link => !link.endsWith('rel="help"'));
    assert.deepEqual(discoveryLinks(full.headers.link), discoveryLinks(response.headers.link));
    assert.deepEqual(JSON.parse(full.body), body);
  });

  await t.test("the two published original GET examples remain valid with receipts", async (subtest) => {
    for (const path of [preflight, audit]) {
      const item = catalog.find(entry => entry.resource.routeTemplate === path && entry.request.method === "GET");
      const url = new URL(item.resource.url);
      const route = url.pathname + url.search;
      const response = await request(base, route, headers);
      assert.equal(response.status, 402);
      const quote = JSON.parse(Buffer.from(response.headers["payment-required"], "base64"));
      const { raw } = await receiveWithReceiptSize(route, "GET", undefined, response, quote, JSON.parse(response.body));
      const { value, ...wire } = summarizeQuoteHeaders(raw);
      assert.deepEqual(validatePaymentRequiredHeader(value), { valid: true, errors: [] });
      const exact = JSON.parse(Buffer.from(value, "base64"));
      assert.equal(exact.resource.url, url.href);
      assertWave8Header(exact, wave8Profiles.find(item => item.path === path));
      assert.ok(wire.headerBlockBytes + 192 <= 6500);
      assert.ok(wire.lineBytes <= 8190);
      subtest.diagnostic(JSON.stringify({ originalPublishedExample: url.href, ...wire, ...configuredHeaderBytes(raw) }));
    }
  });

  await t.test("late credential refusal delivers exact Commons help alongside the complete quote", async (subtest) => {
    const item = catalog.find(entry => entry.resource.routeTemplate === audit && entry.request.method === "GET");
    const url = new URL(item.resource.url);
    const route = url.pathname + url.search;
    const invalid = { ...headers, "payment-signature": "not-base64" };
    const before = await request(base, route, headers);
    const refusal = await request(base, route, invalid);
    const recovered = await request(base, route, headers);
    const rawRefusal = await receiveHeaderBlock(base, route, publicHost, { ...qa, "payment-signature": "not-base64" });
    const body = JSON.parse(refusal.body);
    const quote = JSON.parse(Buffer.from(refusal.headers["payment-required"], "base64"));
    const help = '<https://api.neomorphic.io/api/v1/knowledge/ku_3e6b3d2ce3a16ec8d2f05811e8197afa>; rel="help"';
    const { sizeQuote, raw } = await receiveWithReceiptSize(route, "GET", undefined, refusal, quote, body);
    const sized = await request(replayBase, route, invalid);
    const priorRaw = await receiveHeaderBlock(replayBase, route, publicHost, { ...qa, "x-fixture-without-help": "1" });
    const prior = await request(replayBase, route, { ...invalid, "x-fixture-without-help": "1" });
    const wire = summarizeQuoteHeaders(raw);
    const helpLinks = response => response.headers.link?.match(/<[^>]+>; rel="help"/g) ?? [];
    subtest.diagnostic(JSON.stringify({ priorReceiptSizedHeaderBytes: priorRaw.length, mountedHeaderBytes: rawRefusal.length,
      ...configuredHeaderBytes(raw), mountedHelp: helpLinks(refusal), receiptSizedHelp: helpLinks(sized),
      bodySha256: createHash("sha256").update(sized.body).digest("hex") }));

    for (const response of [refusal, sized]) {
      assert.equal(response.status, 402);
      const problem = JSON.parse(response.body);
      assert.equal(problem.code, "invalid_payment_signature");
      assert.equal(problem.error, "PAYMENT-SIGNATURE must contain a readable x402 version 2 credential.");
      assert.equal(problem.charged, false);
      assert.deepEqual(problem.help, body.help);
      assert.ok(!response.body.includes("not-base64"));
      assert.match(response.headers["content-type"], /^application\/problem\+json\b/);
      assert.equal(response.headers["access-control-allow-origin"], "*");
      assert.match(response.headers["access-control-expose-headers"], /PAYMENT-RECEIPT/i);
      assert.equal(response.headers["www-authenticate"], refusal.headers["www-authenticate"]);
      assert.deepEqual(helpLinks(response), [help]);
    }
    const otherLinks = response => response.headers.link?.split(/,\s*(?=<)/).filter(link => !link.endsWith('rel="help"'));
    assert.deepEqual(otherLinks(sized), otherLinks(prior));
    assert.deepEqual(otherLinks(prior), otherLinks(refusal));
    assert.deepEqual(otherLinks(refusal), otherLinks(before));
    assert.deepEqual(JSON.parse(sized.body), JSON.parse(prior.body));
    assert.deepEqual(JSON.parse(sized.body), body);
    assert.ok(rawRefusal.length < 6500 && wire.headerBlockBytes < 6500);
    assert.ok(wire.headerBlockBytes + 192 <= 6500);
    assert.deepEqual(validatePaymentRequiredHeader(wire.value), { valid: true, errors: [] });
    const sizedQuote = JSON.parse(Buffer.from(wire.value, "base64"));
    const priorQuote = JSON.parse(Buffer.from(summarizeQuoteHeaders(priorRaw).value, "base64"));
    const auditProfile = wave8Profiles.find(profile => profile.path === audit);
    assertWave8Header(quote, auditProfile);
    assertWave8Header(sizedQuote, auditProfile);
    assertWave8Header(priorQuote, auditProfile);
    assert.equal(sizedQuote.resource.url, url.href);
    assert.deepEqual(sizedQuote.accepts, sizeQuote.accepts);
    assert.equal(priorQuote.resource.url, url.href);
    assert.deepEqual(priorQuote.accepts, sizeQuote.accepts);
    assert.deepEqual(sized.headers["access-control-expose-headers"].split(",").map(name => name.trim()),
      refusal.headers["access-control-expose-headers"].split(",").map(name => name.trim()));
    for (const [key, extension] of Object.entries(sizeQuote.extensions)) {
      if (key !== "bazaar") {
        assert.deepEqual(sizedQuote.extensions[key], extension);
        assert.deepEqual(priorQuote.extensions[key], extension);
      }
    }
    assert.equal(retry.validateExtensions(sizeQuote, { x402Version: 2, extensions: sizedQuote.extensions }).valid, true);
    assert.equal(Challenge.verify(Challenge.deserialize(sized.headers["www-authenticate"]), { secretKey: fixtureMppSecret }), true);
    assert.equal(before.status, 402);
    assert.equal(recovered.status, 402);
    assert.equal(recovered.headers["payment-required"], before.headers["payment-required"]);
    assert.deepEqual(verified, []);
  });

  await t.test("full discovery and infeasible envelopes follow the same receiver and recover", async subtest => {
    const profile = wave8Profiles.find(item => item.path === "/read");
    const route = resource(profile.path, profile.query);
    const fixture = received.get(`GET ${route}`);
    // A configured instance without offer signing has no offer receipt.
    const { "offer-receipt": _receipt, ...withoutReceipt } = fixture.quote.extensions;
    const original = fixture.quote.extensions;
    fixture.quote.extensions = withoutReceipt;
    const raw = await receiveHeaderBlock(replayBase, route, publicHost, qa);
    const full = JSON.parse(Buffer.from(summarizeQuoteHeaders(raw).value, "base64"));
    assertWave8Header(full, profile);
    assert.deepEqual(full.extensions, withoutReceipt);
    assert.equal(full.resource.url, publicOrigin + route);
    const projection = projectionName(full.extensions.bazaar, withoutReceipt.bazaar);
    assert.equal(projection, "full");
    projections.add(projection);
    subtest.diagnostic(JSON.stringify({ forcedProjection: projection, ...configuredHeaderBytes(raw) }));

    fixture.quote.extensions = original;
    fixture.headers["X-Fixture-Wire-Pressure"] = "x".repeat(3000);
    const refusedRaw = await receiveHeaderBlock(replayBase, route, publicHost, qa);
    const refused = await request(replayBase, route, headers);
    assert.equal(refused.status, 503);
    assert.equal(refused.headers["payment-required"], undefined);
    assert.equal(refused.headers["www-authenticate"], undefined);
    assert.equal(JSON.parse(refused.body).charged, false);
    assert.equal(JSON.parse(refused.body).code, "payment_offer_header_budget");
    delete fixture.headers["X-Fixture-Wire-Pressure"];
    const recovered = await receiveHeaderBlock(replayBase, route, publicHost, qa);
    const recoveredQuote = JSON.parse(Buffer.from(summarizeQuoteHeaders(recovered).value, "base64"));
    assertWave8Header(recoveredQuote, profile);
    assert.equal(recoveredQuote.resource.url, full.resource.url);
    assert.deepEqual(recoveredQuote.accepts, full.accepts);
    subtest.diagnostic(JSON.stringify({ budgetRefusal: refused.status, refusedRawBytes: refusedRaw.length,
      charged: false, recovery: configuredHeaderBytes(recovered) }));
    assert.deepEqual([...projections].sort(), ["compact", "essential", "full", "indexed", "typed"]);
  });

  await t.test("a long preflight request uses its normal JSON POST alternative", async (subtest) => {
    const options = { method: "POST", body: JSON.stringify({ url: nearLimitTarget }) };
    const response = await request(base, resource(preflight, { url: nearLimitTarget }), headers);
    assert.equal(response.status, 400);
    const refusal = JSON.parse(response.body);
    assert.equal(refusal.charged, false);
    assert.equal(response.headers["payment-required"], undefined);
    assert.equal(response.headers["www-authenticate"], undefined);
    assert.deepEqual(refusal.retry, { method: "POST", path: preflight, contentType: "application/json" });
    const post = await request(base, preflight, headers, options);
    assert.equal(post.status, 402);
    const quote = JSON.parse(Buffer.from(post.headers["payment-required"], "base64"));
    const { raw } = await receiveWithReceiptSize(preflight, "POST", options, post, quote, JSON.parse(post.body));
    const { value, ...wire } = summarizeQuoteHeaders(raw);
    assert.deepEqual(validatePaymentRequiredHeader(value), { valid: true, errors: [] });
    const receivedPost = JSON.parse(Buffer.from(value, "base64"));
    assert.equal(receivedPost.extensions.bazaar.info.input.method, "POST");
    assert.equal(receivedPost.extensions.bazaar.info.input.bodyType, "json");
    assert.equal(receivedPost.resource.url, publicOrigin + preflight);
    assert.equal(receivedPost.accepts[0].amount, "5000");
    assert.ok(wire.headerBlockBytes + 192 <= 6500);
    assert.ok(wire.lineBytes <= 8190);
    const [pythonPost] = await pythonQuotes(replayBase, publicHost, [["POST", preflight, null, options]]);
    if (pythonPost) assert.deepEqual(pythonPost, wire);
    subtest.diagnostic(JSON.stringify({ refused: 400, code: refusal.code, charged: false, alternative: wire }));
  });

  await t.test("HEAD remains a distinct unsigned method", async (subtest) => {
    const options = { method: "HEAD" };
    const response = await request(base, publishedPreflight, headers, options);
    assert.equal(response.status, 402);
    assert.equal(response.body, "");
    const { value, ...wire } = summarizeQuoteHeaders(await receiveHeaderBlock(base, publishedPreflight, publicHost, qa, options));
    const received = JSON.parse(Buffer.from(value, "base64"));
    assertWave8Header(received, wave8Profiles.find(item => item.path === preflight));
    assert.equal(received.extensions.bazaar.info.input.method, "HEAD");
    assert.deepEqual(validatePaymentRequiredHeader(value), { valid: true, errors: [] });
    assert.ok(wire.headerBlockBytes + 192 <= 6500);
    const [pythonHead] = await pythonQuotes(base, publicHost, [["HEAD", publishedPreflight, null, options]]);
    if (pythonHead) assert.deepEqual(pythonHead, wire);
    subtest.diagnostic(JSON.stringify(wire));
  });

  const invalid = await request(base, resource(search, { query: "API discovery", requiredPaths: "bad path" }), headers);
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.body).charged, false);
  assert.equal(invalid.headers["payment-required"], undefined);
  assert.equal(invalid.headers["www-authenticate"], undefined);
  const recovered = await request(base, resource(search, { query: "API discovery", requiredPaths: "data.id" }), headers);
  assert.equal(recovered.status, 402);
  assert.deepEqual(validatePaymentRequiredHeader(recovered.headers["payment-required"]), { valid: true, errors: [] });
  const missingAuditInput = await request(base, resource(audit, { origin: "https://ein.llc" }), headers);
  assert.equal(missingAuditInput.status, 400);
  assert.equal(JSON.parse(missingAuditInput.body).charged, false);
  assert.equal(missingAuditInput.headers["payment-required"], undefined);
  assert.equal(missingAuditInput.headers["www-authenticate"], undefined);
  t.diagnostic(JSON.stringify({ invalidSearch: 400, missingAuditInputs: 400, charged: false, searchRecovery: 402, verifyCalls: verified.length }));
  assert.deepEqual(verified, []);
});

function compactInputAnnotations(schema) {
  if (schema === undefined) return undefined;
  return JSON.parse(JSON.stringify(schema, (key, value) => key === "description" ? undefined : value));
}

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { receiveHeaderBlock, receiveHttp1Response, summarizeQuoteHeaders } from "./test/http1-header-block.mjs";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { validateDiscoveryExtension, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";

const cwd = path.dirname(fileURLToPath(import.meta.url));
const ADDRESS = `0x${"1".repeat(40)}`;
const HASH = `0x${"2".repeat(64)}`;
const SOLANA_SIGNATURE = "GKYyX4foVCLRN4b8b7qBTXXf9iEAtrdqzez4U1rwgEhUt99cmyXwPQ4JhsEu4PFbWFNj3ZKZbxTVNwHJKK17ahc";
const AUDIT = "/commerce/seller-integrity-audit";
const SCOPED_HEADER_BUDGET_BYTES = 6500;
const REQUIRED_BEFORE_OFFER = new Set(["/extract", "/enrich"]);
const BARE_DISCOVERY = [
  [AUDIT, "10000", ["origin", "route"], "decision"],
  ["/read", "50000", ["url"], "markdown"],
  ["/commerce/ein-intake-precheck", "1000", ["service", "formed", "hasEin"], "stateFeeCents"],
];
const GATEWAY_HOST = "agents.samedaydesk.com";
const QA_HEADERS = {
  "X-Pilot-QA": "1",
  "Origin": "https://example.com",
  "Host": GATEWAY_HOST,
  "X-Forwarded-Proto": "https",
};

const ROUTES = [
  { path: "/extract", invalid: "?url=not-a-url", valid: "?url=https%3A%2F%2Fexample.com" },
  { path: "/read", invalid: "?url=file%3A%2F%2F%2Ftmp%2Fsecret", valid: "?url=https%3A%2F%2Fexample.com" },
  { path: "/scan", invalid: "?repo=not-a-repository", valid: "?repo=octocat%2FHello-World" },
  { path: "/schemaforge", invalid: "?site=not-a-url", valid: "?site=https%3A%2F%2Fexample.com" },
  { path: "/enrich", invalid: "?domain=not%20a%20domain", valid: "?domain=example.com" },
  { path: "/wallet-enrich", invalid: "?address=not-an-address", valid: `?address=${ADDRESS}` },
  { path: "/deep-audit", invalid: "?domain=not%20a%20domain", valid: "?domain=example.com" },
  { path: "/defi/morpho-position", invalid: "?address=not-an-address", valid: `?address=${ADDRESS}` },
  { path: "/defi/morpho-protection", invalid: "?address=not-an-address", valid: `?address=${ADDRESS}` },
  { path: "/defi/morpho-market-underwrite", invalid: "?marketId=not-a-market", valid: `?marketId=${HASH}` },
  { path: "/defi/morpho-preliquidation-replay", invalid: "?transactionHash=not-a-transaction", valid: `?transactionHash=${HASH}` },
  {
    path: "/work/opportunity-preflight",
    invalid: "?rewardUsd=10",
    valid: "?rewardUsd=10&hours=0.25&hourlyCostUsd=4",
  },
  {
    path: "/distribution/agent-discoverability-audit",
    invalid: "?origin=https%3A%2F%2Fexample.com",
    valid: "?origin=https%3A%2F%2Fexample.com&intent=extract%20public%20website%20structured%20metadata%20for%20an%20autonomous%20buyer",
  },
  {
    path: "/commerce/payment-offer-preflight",
    invalid: "?url=not-a-url",
    valid: "?url=https%3A%2F%2Fexample.com%2Fpaid",
  },
  {
    path: "/commerce/settlement-proof",
    invalid: `?transactionHash=${HASH}`,
    valid: `?transactionHash=${HASH}&recipient=${ADDRESS}&amountAtomic=10000`,
  },
  { path: "/chain/transaction-receipt", invalid: "?transactionHash=not-a-transaction", valid: `?transactionHash=${HASH}` },
  { path: "/chain/solana-transaction-receipt", invalid: "?signature=not-a-signature", valid: `?signature=${SOLANA_SIGNATURE}` },
  {
    path: "/commerce/seller-integrity-audit",
    invalid: "?origin=https%3A%2F%2Fexample.com",
    valid: "?origin=https%3A%2F%2Fexample.com&route=%2Fpaid&method=GET",
  },
  {
    path: "/commerce/contract-qualified-search",
    invalid: "?query=short",
    valid: "?query=service%20domain%20ownership&requiredPaths=result.id",
  },
  {
    path: "/distribution/agent-surface-budget-audit",
    invalid: "?origin=not-a-url",
    valid: "?origin=https%3A%2F%2Fexample.com&surfaceMode=openapi",
  },
  { path: "/data/careers-board", invalid: "?board=not-a-board", valid: "?board=acxiom" },
];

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
  const calls = [];
  const server = createHttpServer((req, res) => {
    // Cursor cloud VMs probe every new listener. That scanner is not a facilitator client.
    if (req.headers["user-agent"] === "cursor-port-probe") {
      res.writeHead(404).end();
      return;
    }
    if (req.method === "GET" && req.url === "/supported") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        kinds: [{ network: "eip155:8453", scheme: "exact", x402Version: 2 }],
        extensions: [],
        signers: {},
      }));
      return;
    }
    calls.push({ method: req.method, url: req.url });
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "facilitator must not receive a rejected request" }));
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

async function startMerchant({ dataDir, facilitatorUrl, fixtureEnvelope = false }) {
  const port = await unusedPort();
  const preload = ["--import", "./test/independent-recovery-preload.mjs"];
  if (fixtureEnvelope) preload.push("--import", "./test/fixtures/wave8-unsigned-offer-preload.mjs");
  const child = spawn(process.execPath, [...preload, "server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: dataDir,
      PORT: String(port),
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      FACILITATOR: "xpay",
      FACILITATOR_URL: facilitatorUrl,
      RECOVERY_FIXTURE_URL: facilitatorUrl,
      MPP_SECRET_KEY: "test-secret-key-test-secret-key-32",
      PUBLIC_URL: "https://agents.samedaydesk.com",
      EXTRACT_BATCH_ENABLED: "1",
      ...(fixtureEnvelope ? { X402_BUILDER_CODE: "b".repeat(11) } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2000)}`)), 20_000);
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
    child.once("error", reject);
  });
  return { base: `http://127.0.0.1:${port}`, child };
}

async function stopChild(child) {
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", resolve);
    setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2_000).unref();
  });
}

function stableMppChallenge(value) {
  assert.match(value || "", /^Payment /);
  return value.replace(/ id="[^"]*"/, "").replace(/, expires="[^"]*"/, "");
}

function offerClockError(reason) {
  const error = new Error(reason);
  error.code = reason;
  return error;
}

function finitePositiveTimestamp(value) {
  return Number.isInteger(value) && value > 0;
}

// Read the clocks first. Callers zero them only after the checks below pass.
function readOfferClocks(header) {
  const quote = structuredClone(decodePaymentRequiredHeader(header));
  const offers = quote?.extensions?.["offer-receipt"]?.info?.offers;
  if (!Array.isArray(offers) || offers.length === 0) throw offerClockError("missing");
  const validUntil = offers.map((offer) => {
    if (!offer?.payload || !Object.hasOwn(offer.payload, "validUntil")) throw offerClockError("missing");
    return offer.payload.validUntil;
  });
  if (validUntil.some((until) => !finitePositiveTimestamp(until))) throw offerClockError("invalid");
  return { quote, validUntil };
}

function maxOfferClockSkewSeconds(requestStartedMs, requestFinishedMs) {
  if (!Number.isFinite(requestStartedMs) || !Number.isFinite(requestFinishedMs) || requestFinishedMs < requestStartedMs) {
    throw offerClockError("invalid");
  }
  return Math.floor((requestFinishedMs - requestStartedMs) / 1000) + 1;
}

function assertMatchingOfferQuotes(headHeader, getHeader, { requestStartedMs, requestFinishedMs }) {
  const head = readOfferClocks(headHeader);
  const getQuote = readOfferClocks(getHeader);
  const startedSeconds = Math.floor(requestStartedMs / 1000);
  const maxSkewSeconds = maxOfferClockSkewSeconds(requestStartedMs, requestFinishedMs);
  assert.equal(head.validUntil.length, getQuote.validUntil.length);
  for (let index = 0; index < head.validUntil.length; index += 1) {
    if (head.validUntil[index] < startedSeconds || getQuote.validUntil[index] < startedSeconds) {
      throw offerClockError("stale");
    }
    const skew = Math.abs(head.validUntil[index] - getQuote.validUntil[index]);
    if (skew > maxSkewSeconds) throw offerClockError("excessive_skew");
    head.quote.extensions["offer-receipt"].info.offers[index].payload.validUntil = 0;
    getQuote.quote.extensions["offer-receipt"].info.offers[index].payload.validUntil = 0;
  }
  assert.deepEqual(head.quote, getQuote.quote);
}

const OFFER_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OFFER_PAY_TO = `0x${"ab".repeat(20)}`;

function offerHeader({ validUntil, amount = "50000", payTo = OFFER_PAY_TO, decimals = 6, includeValidUntil = true } = {}) {
  const payload = {
    version: 1,
    resourceUrl: "https://agents.samedaydesk.com/read",
    scheme: "exact",
    network: "eip155:8453",
    asset: OFFER_ASSET,
    payTo,
    amount,
  };
  if (includeValidUntil) payload.validUntil = validUntil;
  return encodePaymentRequiredHeader({
    x402Version: 2,
    resource: { url: "https://agents.samedaydesk.com/read", mimeType: "application/json" },
    accepts: [{
      scheme: "exact",
      network: "eip155:8453",
      amount,
      asset: OFFER_ASSET,
      payTo,
      maxTimeoutSeconds: 300,
      extra: { name: "USD Coin", version: "2", decimals },
    }],
    extensions: {
      "offer-receipt": {
        info: {
          offers: [{
            format: "eip712",
            acceptIndex: 0,
            signature: `0x${"0".repeat(130)}`,
            payload,
          }],
        },
      },
    },
  });
}

test("offer clock rejects a missing validUntil", () => {
  assert.throws(() => readOfferClocks(offerHeader({ includeValidUntil: false })), (error) => error.code === "missing");
});

test("offer clock rejects an invalid validUntil", () => {
  for (const validUntil of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1700000300"]) {
    assert.throws(
      () => readOfferClocks(offerHeader({ validUntil })),
      (error) => error.code === "invalid",
      `validUntil ${String(validUntil)}`,
    );
  }
});

test("offer clock rejects a stale validUntil", () => {
  const requestStartedMs = 1_700_000_000_000;
  const validUntil = Math.floor(requestStartedMs / 1000) - 1;
  assert.throws(
    () => assertMatchingOfferQuotes(
      offerHeader({ validUntil }),
      offerHeader({ validUntil }),
      { requestStartedMs, requestFinishedMs: requestStartedMs + 200 },
    ),
    (error) => error.code === "stale",
  );
});

test("offer clock rejects excessive validUntil skew", () => {
  const requestStartedMs = 1_700_000_000_000;
  const validUntil = Math.floor(requestStartedMs / 1000) + 300;
  assert.throws(
    () => assertMatchingOfferQuotes(
      offerHeader({ validUntil }),
      offerHeader({ validUntil: validUntil + 2 }),
      { requestStartedMs, requestFinishedMs: requestStartedMs + 200 },
    ),
    (error) => error.code === "excessive_skew",
  );
});

test("offer clock rejects a changed payment field", () => {
  const requestStartedMs = 1_700_000_000_000;
  const validUntil = Math.floor(requestStartedMs / 1000) + 300;
  assert.throws(
    () => assertMatchingOfferQuotes(
      offerHeader({ validUntil, amount: "50000" }),
      offerHeader({ validUntil, amount: "50001" }),
      { requestStartedMs, requestFinishedMs: requestStartedMs + 200 },
    ),
    (error) => error instanceof assert.AssertionError,
  );
});

test("offer clock accepts one-second skew inside the request window and keeps decimals 6", () => {
  const requestStartedMs = 1_700_000_000_000;
  const validUntil = Math.floor(requestStartedMs / 1000) + 300;
  const header = offerHeader({ validUntil });
  assert.equal(readOfferClocks(header).quote.accepts[0].extra.decimals, 6);
  assertMatchingOfferQuotes(
    header,
    offerHeader({ validUntil: validUntil + 1 }),
    { requestStartedMs, requestFinishedMs: requestStartedMs + 200 },
  );
});

async function assertBareHeadChallenge(get, route, getResponse, requestStartedMs) {
  const head = await get(route, 402, { method: "HEAD" });
  assert.equal(head.body, "");
  assertMatchingOfferQuotes(
    head.response.headers.get("payment-required"),
    getResponse.headers.get("payment-required"),
    { requestStartedMs, requestFinishedMs: Date.now() },
  );
  const authenticate = head.response.headers.get("www-authenticate");
  assert.match(authenticate || "", / id="[^"]+"/);
  assert.match(authenticate || "", /expires="[^"]+"/);
  // MPP binds a fresh id to the expiry. The charge, realm, and GET scope match.
  assert.equal(stableMppChallenge(authenticate), stableMppChallenge(getResponse.headers.get("www-authenticate")));
  const quote = decodePaymentRequiredHeader(head.response.headers.get("payment-required"));
  assert.equal(quote.extensions.bazaar.info.input.method, "GET");
  for (const options of [
    { method: "HEAD", headers: { "payment-signature": "malformed-fixture" } },
    { method: "HEAD", headers: { authorization: "Payment malformed-fixture" } },
  ]) {
    const refused = await get(route, 400, options);
    assert.equal(refused.body, "");
    assert.equal(refused.response.headers.get("payment-required"), null);
    assert.equal(refused.response.headers.get("www-authenticate"), null);
  }
  const queried = await get(`${route}?unused=1`, 400, { method: "HEAD" });
  assert.equal(queried.body, "");
  assert.equal(queried.response.headers.get("payment-required"), null);
  assert.equal(queried.response.headers.get("www-authenticate"), null);
}

async function expectStatus(base, route, status, init) {
  const response = init?.headers?.Host
    ? await receiveHttp1Response(`${base}${route}`, init)
    : await fetch(`${base}${route}`, init);
  const body = await response.text();
  assert.equal(response.status, status, `${route} returned ${response.status}: ${body}`);
  return { body, response };
}

function duplicateFirstScalar(valid, parameters) {
  const query = new URLSearchParams(valid.slice(1));
  const scalar = parameters.find((parameter) => (
    parameter.in === "query" && parameter.schema?.type !== "array" && query.has(parameter.name)
  ));
  assert.ok(scalar, "paid GET route has no supplied scalar query parameter");
  const value = query.get(scalar.name);
  query.append(scalar.name, value);
  return `?${query.toString()}`;
}

test("required inputs precede offers and malformed requests never reach a rail", { timeout: 120_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "samedaydesk-discovery-probe-"));
  const facilitator = await startFakeFacilitator();
  let merchant;
  t.after(async () => {
    if (merchant) await stopChild(merchant.child);
    await facilitator.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  merchant = await startMerchant({ dataDir, facilitatorUrl: facilitator.url });

  assert.equal(ROUTES.length, 21);
  const openapi = await fetch(`${merchant.base}/openapi.json`).then((response) => response.json());
  for (const route of ROUTES) {
    if (REQUIRED_BEFORE_OFFER.has(route.path)) {
      const bare = await expectStatus(merchant.base, route.path, 400);
      assert.equal(JSON.parse(bare.body).charged, false);
      assert.equal(bare.response.headers.get("payment-required"), null);
      assert.equal(bare.response.headers.get("www-authenticate"), null);
      const head = await expectStatus(merchant.base, route.path, 400, { method: "HEAD" });
      assert.equal(head.response.headers.get("payment-required"), null);
    } else {
      const bare = await expectStatus(merchant.base, route.path, 402, { headers: QA_HEADERS });
      assert.ok(bare.response.headers.get("payment-required"), `${route.path} omitted x402 terms`);
      assert.match(bare.response.headers.get("www-authenticate") || "", /^Payment /, `${route.path} omitted MPP terms`);
    }

    const invalid = await expectStatus(merchant.base, `${route.path}${route.invalid}`, 400);
    assert.equal(JSON.parse(invalid.body).charged, false, `${route.path} invalid input lacked uncharged evidence`);
    const complete = await expectStatus(merchant.base, `${route.path}${route.valid}`, 402);
    assert.equal(decodePaymentRequiredHeader(complete.response.headers.get("payment-required")).x402Version, 2);
    assert.match(complete.response.headers.get("www-authenticate") || "", /^Payment /);

    for (const headers of [
      { "payment-signature": "opaque-x402-credential" },
      { authorization: "Payment opaque-mpp-credential" },
    ]) {
      for (const suffix of ["", route.invalid]) {
        const rejected = await expectStatus(merchant.base, `${route.path}${suffix}`, 400, { headers });
        assert.equal(JSON.parse(rejected.body).charged, false, `${route.path}${suffix} lacked uncharged evidence`);
      }
    }

    const duplicate = duplicateFirstScalar(route.valid, openapi.paths[route.path].get.parameters || []);
    const duplicateResponse = await expectStatus(merchant.base, `${route.path}${duplicate}`, 400);
    assert.equal(JSON.parse(duplicateResponse.body).charged, false, `${route.path} duplicate scalar lacked uncharged evidence`);
  }

  const audit = ROUTES.find(({ path }) => path === AUDIT);
  const quoteRoutes = ROUTES.filter(({ path }) => REQUIRED_BEFORE_OFFER.has(path) || BARE_DISCOVERY.some(([route]) => route === path)).map(({ path, valid }) => path + valid);
  const raw = await Promise.all(quoteRoutes.map(async route => {
    const { value, ...wire } = summarizeQuoteHeaders(await receiveHeaderBlock(merchant.base, route));
    assert.equal(decodePaymentRequiredHeader(value).x402Version, 2);
    assert.equal(wire.status, 402);
    assert.ok(wire.headerBlockBytes < SCOPED_HEADER_BUDGET_BYTES, `${route} header block ${wire.headerBlockBytes}B`);
    return wire;
  }));
  t.diagnostic(`Complete dual-rail HTTP/1 quotes: ${JSON.stringify(raw)}`);
  if (process.env.AIOHTTP_QUOTE_PYTHON) {
    const { stdout } = await promisify(execFile)(process.env.AIOHTTP_QUOTE_PYTHON,
      ["python/aiohttp-quote-budget.py", merchant.base, ...quoteRoutes], { cwd, timeout: 15000 });
    assert.deepEqual(JSON.parse(stdout).responses, raw);
  }

  for (const [headers, code] of [
    [{ "payment-signature": "opaque-x402-credential" }, "invalid_payment_signature"],
    [{ "payment-signature": encodePaymentSignatureHeader({ x402Version: 1 }) }, "unsupported_x402_version"],
    [{ "x-payment": "opaque-legacy-credential" }, "unsupported_payment_header"],
  ]) {
    const { response, body } = await expectStatus(merchant.base, AUDIT + audit.valid, 402, { headers });
    assert.match(response.headers.get("content-type"), /^application\/problem\+json\b/);
    assert.equal(response.headers.get("payment-response"), null);
    const problem = JSON.parse(body);
    assert.equal(problem.type, "about:blank");
    assert.equal(problem.status, 402);
    assert.equal(problem.code, code);
    assert.match(problem.detail, /PAYMENT-SIGNATURE/);
    assert.equal(problem.charged, false);
    const wire = summarizeQuoteHeaders(await receiveHeaderBlock(merchant.base, AUDIT + audit.valid, undefined, headers));
    assert.equal(wire.status, 402);
    assert.equal(wire.value, response.headers.get("payment-required"));
    assert.equal(decodePaymentRequiredHeader(wire.value).x402Version, 2);
    assert.ok(wire.headerBlockBytes < SCOPED_HEADER_BUDGET_BYTES, `${code} header block ${wire.headerBlockBytes}B`);
    t.diagnostic(`${code} complete header block: ${wire.headerBlockBytes}B`);
  }
  const corrected = await expectStatus(merchant.base, AUDIT + audit.valid, 402);
  assert.equal(JSON.parse(corrected.body).x402Version, 2);
  assert.match(corrected.response.headers.get("www-authenticate"), /^Payment /);

  for (const [route, method, allow] of [[AUDIT, "POST", "GET"], ["/extract", "POST", "GET"], ["/extract/batch", "GET", "POST"]]) {
    const { response, body } = await expectStatus(merchant.base, route, 405, { method });
    assert.equal(response.headers.get("allow"), allow);
    assert.equal(response.headers.get("payment-required"), null);
    const common = { error: "method_not_allowed", next: "/.well-known/x402", charged: false };
    if (route === AUDIT) {
      assert.match(response.headers.get("content-type"), /^application\/problem\+json\b/);
      assert.deepEqual(JSON.parse(body), {
        type: "about:blank", title: "Method Not Allowed", status: 405,
        detail: "Use GET with the origin and route of the seller to audit.", ...common,
      });
    } else assert.deepEqual(JSON.parse(body), common);
  }
  const unknown = await expectStatus(merchant.base, "/unlisted-agent-action", 404);
  assert.deepEqual(JSON.parse(unknown.body), { error: "not_found", next: "/.well-known/x402", charged: false });
  const malformedJson = { method: "POST", headers: { "content-type": "application/json" }, body: "{" };
  const invalidMethod = await expectStatus(merchant.base, AUDIT, 405, malformedJson);
  assert.equal(invalidMethod.response.headers.get("allow"), "GET");
  assert.equal(JSON.parse(invalidMethod.body).next, "/.well-known/x402");
  const invalidPath = await expectStatus(merchant.base, "/unlisted-agent-action", 404, malformedJson);
  assert.equal(JSON.parse(invalidPath.body).next, "/.well-known/x402");
  const invalidBatch = await expectStatus(merchant.base, "/extract/batch", 400, malformedJson);
  assert.equal(JSON.parse(invalidBatch.body).error, "invalid_json");
  const discovery = await expectStatus(merchant.base, "/.well-known/x402", 200);
  assert.ok(JSON.parse(discovery.body).items.some(({ resource }) => new URL(resource.url).pathname === AUDIT));

  assert.deepEqual(facilitator.calls, [], `rejected requests reached facilitator: ${JSON.stringify(facilitator.calls)}`);
});

test("canonical bare discovery preserves complete request schemas before execution validation", { timeout: 45_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "samedaydesk-bare-discovery-"));
  const facilitator = await startFakeFacilitator();
  let merchant;
  t.after(async () => {
    if (merchant) await stopChild(merchant.child);
    await facilitator.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  merchant = await startMerchant({ dataDir, facilitatorUrl: facilitator.url, fixtureEnvelope: true });
  const get = (route, status, options = {}) => expectStatus(merchant.base, route, status, {
    ...options,
    headers: { ...QA_HEADERS, ...options.headers },
  });
  const manifest = JSON.parse((await get("/.well-known/x402", 200)).body);
  const commonHeaders = { "X-Pilot-QA": "1", Origin: QA_HEADERS.Origin };
  for (const [route, amount, required, output] of BARE_DISCOVERY) {
    const requestStartedMs = Date.now();
    const { body, response } = await get(route, 402);
    const { value, headerBlockBytes } = summarizeQuoteHeaders(await receiveHeaderBlock(
      merchant.base, route, GATEWAY_HOST, commonHeaders,
    ));
    const quote = decodePaymentRequiredHeader(value);
    const legacy = JSON.parse(body);
    const resource = `https://${GATEWAY_HOST}${route}`;
    assert.equal(quote.resource.url, resource);
    assert.equal(legacy.resource.url, resource);
    assert.equal(quote.resource.mimeType, "application/json");
    assert.equal(quote.resource.tags.length, 5);
    assert.equal(new Set(quote.resource.tags).size, 5);
    assert.match(quote.resource.description, route === AUDIT ? /^.{109,160}$/ : /^.{147,160}$/);
    assert.equal(quote.accepts[0].amount, amount);
    assert.equal(quote.extensions["offer-receipt"].info.offers[0].payload.resourceUrl, resource);
    assert.equal(quote.extensions["builder-code"].info.a, "b".repeat(11));
    assert.match(response.headers.get("www-authenticate") || "", /^Payment /);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.ok(response.headers.get("access-control-expose-headers")?.toLowerCase().includes("payment-required"));
    assert.ok(headerBlockBytes + 192 <= SCOPED_HEADER_BUDGET_BYTES, `${route} has ${headerBlockBytes}B plus ingress`);
    t.diagnostic(`${route} bare quote ${headerBlockBytes}B plus 192B ingress allowance`);

    const bazaar = quote.extensions.bazaar;
    assert.equal(validateDiscoveryExtensionSpec(bazaar).valid, true);
    assert.equal(validateDiscoveryExtension(bazaar).valid, true);
    assert.equal(bazaar.schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.ok(bazaar.schema.properties.input.required.includes("queryParams"));
    const query = bazaar.schema.properties.input.properties.queryParams;
    const fullQuery = legacy.extensions.bazaar.schema.properties.input.properties.queryParams;
    const withoutDescriptions = contract => Object.fromEntries(Object.entries(contract).map(([field, { description, ...schema }]) => [field, schema]));
    assert.deepEqual(query.required, required);
    assert.deepEqual(withoutDescriptions(query.properties), withoutDescriptions(fullQuery.properties));
    assert.equal(query.additionalProperties, fullQuery.additionalProperties);
    assert.ok(bazaar.schema.properties.output.properties.example.properties[output]?.type);

    const entries = manifest.items.filter(({ resource }) => resource.routeTemplate === route);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].resource.tags, quote.resource.tags);
    const example = new URL(entries[0].request.exampleUrl);
    assert.equal(example.origin, `https://${GATEWAY_HOST}`);
    assert.equal(example.pathname, route);
    for (const field of required) assert.equal(bazaar.info.input.queryParams[field], example.searchParams.get(field));

    for (const [suffix, options] of [
      ["?unused=1", {}],
      ["", { headers: { "payment-signature": "malformed-fixture" } }],
      ["", { headers: { "authorization": "Payment malformed-fixture" } }],
      ["", { headers: { "authorization": "Basic malformed-fixture" } }],
      ["", { headers: { "Host": "other.example" } }],
    ]) {
      const refused = await get(route + suffix, 400, options);
      assert.equal(JSON.parse(refused.body).charged, false);
      assert.equal(refused.response.headers.get("payment-required"), null);
      assert.equal(refused.response.headers.get("www-authenticate"), null);
    }
    if (route === "/read") await assertBareHeadChallenge(get, route, response, requestStartedMs);
    else {
      const head = await get(route, route.includes("ein-intake-precheck") ? 405 : 400, { method: "HEAD" });
      assert.equal(head.response.headers.get("payment-required"), null);
    }
    const complete = await get(example.pathname + example.search, 402);
    const exactQuote = decodePaymentRequiredHeader(complete.response.headers.get("payment-required"));
    assert.equal(exactQuote.resource.url, example.href);
    assert.equal(exactQuote.extensions["offer-receipt"].info.offers[0].payload.resourceUrl, example.href);
    assert.equal(exactQuote.accepts[0].amount, amount);
  }
  for (const [route, amount] of [["/extract", "50000"], ["/enrich", "250000"]]) {
    const requestStartedMs = Date.now();
    const { response } = await get(route, 402);
    const { value, headerBlockBytes } = summarizeQuoteHeaders(await receiveHeaderBlock(
      merchant.base, route, GATEWAY_HOST, commonHeaders,
    ));
    const quote = decodePaymentRequiredHeader(value);
    assert.equal(quote.resource.url, `https://${GATEWAY_HOST}${route}`);
    assert.equal(quote.accepts[0].amount, amount);
    assert.equal(quote.resource.tags.length, 5);
    assert.equal(new Set(quote.resource.tags).size, 5);
    assert.equal(validateDiscoveryExtensionSpec(quote.extensions.bazaar).valid, true);
    assert.equal(validateDiscoveryExtension(quote.extensions.bazaar).valid, true);
    assert.equal(quote.extensions.bazaar.info.input.method, "GET");
    assert.ok(headerBlockBytes + 192 <= SCOPED_HEADER_BUDGET_BYTES, `${route} has ${headerBlockBytes}B plus ingress`);
    assert.match(response.headers.get("www-authenticate") || "", /^Payment /);
    t.diagnostic(`${route} canonical bare quote ${headerBlockBytes}B plus 192B ingress allowance`);
    await assertBareHeadChallenge(get, route, response, requestStartedMs);
    const refused = await get(route, 400, { headers: { "payment-signature": "malformed-fixture" } });
    assert.equal(JSON.parse(refused.body).charged, false);
    assert.equal(refused.response.headers.get("payment-required"), null);
    const queried = await get(`${route}?unused=1`, 400);
    assert.equal(JSON.parse(queried.body).charged, false);
    assert.equal(queried.response.headers.get("payment-required"), null);
  }
  for (const route of ["/commerce/payment-offer-preflight", "/chain/transaction-receipt",
    "/commerce/contract-qualified-search", "/distribution/agent-surface-budget-audit"]) {
    const { value, headerBlockBytes } = summarizeQuoteHeaders(await receiveHeaderBlock(merchant.base, route, GATEWAY_HOST, commonHeaders));
    const quote = decodePaymentRequiredHeader(value);
    assert.equal(quote.resource.url, `https://${GATEWAY_HOST}${route}`);
    assert.ok(quote.extensions.bazaar);
    assert.ok(headerBlockBytes + 192 <= SCOPED_HEADER_BUDGET_BYTES, `${route} has ${headerBlockBytes}B plus ingress`);
    t.diagnostic(`${route} unchanged bare quote ${headerBlockBytes}B plus 192B ingress allowance`);
  }
  assert.deepEqual(facilitator.calls, []);
});

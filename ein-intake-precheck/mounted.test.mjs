import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { extractDiscoveryInfo, validateDiscoveryExtension, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { Challenge } from "mppx";
import { receiveHeaderBlock, summarizeQuoteHeaders } from "../test/http1-header-block.mjs";
import { EIN_PRECHECK_PATH as path, prepareEinPrecheck } from "./index.mjs";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const host = "agents.samedaydesk.com";
const publicUrl = `https://${host}`;
const network = "eip155:8453";
const payer = "0x0000000000000000000000000000000000000042";
const owner = "synthetic-owner-precheck-fixture-only";
const buyerHeaders = {
  host, "x-forwarded-proto": "https", origin: "https://fixture.example",
  accept: "application/json", "user-agent": "SameDayDesk-Pilot-QA/1.0", "x-pilot-qa": "1",
};
const newLlc = `${path}?service=llc-ein-399&formed=no&hasEin=no&state=Wyoming`;
const existing = `${path}?service=ein-only&formed=yes&hasEin=no`;
const tx = `0x${"3".repeat(64)}`;
const fixtureBeforeExpiry = Date.UTC(2026, 11, 31, 23, 59, 59);
const calls = [];
let child, base, dataDir, facilitator;

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ein-precheck-"));
  facilitator = createServer(async (req, res) => {
    const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && req.url === "/supported") {
      return send(200, { kinds: [{ network, scheme: "exact", x402Version: 2 }], extensions: [], signers: {} });
    }
    if (req.method !== "POST" || !["/verify", "/settle"].includes(req.url)) return send(405, {});
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    calls.push({ path: req.url, body });
    return send(200, req.url === "/verify" ? { isValid: true, payer } : { success: true, payer, transaction: tx, network });
  });
  facilitator.listen(0, "127.0.0.1");
  await once(facilitator, "listening");
  await startMerchant(fixtureBeforeExpiry);
});

async function startMerchant(now) {
  const upstream = `http://127.0.0.1:${facilitator.address().port}`;
  child = fork("server.js", [], {
    cwd, execArgv: ["--import", "./test/fixtures/internal-owner-paid-intent-preload.mjs"],
    env: {
      PORT: "0", PUBLIC_URL: publicUrl, NETWORK: network,
      FACILITATOR: "xpay", FACILITATOR_URL: upstream, RECOVERY_FIXTURE_URL: upstream,
      RECOVERY_CLOCK_MS: String(now), COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000", COMMERCE_INTERNAL_TOKEN: owner,
      MPP_SECRET_KEY: "synthetic-mpp-precheck-fixture-only", X402_BUILDER_CODE: "b".repeat(32),
      // Test issuer only. This never signs a buyer authorization or a real settlement.
      RECEIPT_SIGNING_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let diagnostics = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  }
  const signal = AbortSignal.timeout(15000);
  const [ready] = await Promise.race([
    once(child, "message", { signal }),
    once(child, "exit", { signal }).then(([code]) => assert.fail(`Gateway exited ${code}: ${diagnostics}`)),
  ]);
  base = `http://127.0.0.1:${ready.fixturePort}`;
}

async function stopMerchant() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const completed = once(child, "exit");
    child.kill("SIGTERM");
    await completed;
  }
}

after(async () => {
  await stopMerchant();
  if (facilitator) {
    facilitator.closeAllConnections();
    await new Promise(resolve => facilitator.close(resolve));
  }
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function send(route, { headers, method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const port = new URL(base).port;
    const req = request({ hostname: "127.0.0.1", port, path: route, method, headers: { ...buyerHeaders, ...headers } }, async res => {
      try {
        const raw = Buffer.concat(await Array.fromAsync(res)).toString();
        resolve({ status: res.statusCode, headers: res.headers, body: raw ? JSON.parse(raw) : null });
      } catch (error) { reject(error); }
    });
    req.setTimeout(5000, () => req.destroy(new Error("Gateway fixture request timed out")));
    req.on("error", reject).end(body);
  });
}

function assertQuote(response) {
  assert.equal(response.status, 402);
  const quote = decodePaymentRequiredHeader(response.headers["payment-required"]);
  const signedTerms = ({ scheme, network, asset, amount, payTo, maxTimeoutSeconds, extra: { name, version } }) =>
    ({ scheme, network, asset, amount, payTo, maxTimeoutSeconds, name, version });
  assert.deepEqual(quote.accepts.map(signedTerms), response.body.accepts.map(signedTerms));
  assert.equal(quote.resource.url, publicUrl + path);
  assert.equal(quote.resource.serviceName, "EIN.LLC");
  assert.equal(quote.resource.iconUrl, "https://ein.llc/apple-touch-icon.png");
  assert.deepEqual(quote.resource.tags, ["company-formation", "ein-filing", "state-filing-fee"]);
  assert.equal(quote.accepts[0].amount, "1000");
  assert.equal(quote.accepts[0].network, network);
  assert.equal(quote.accepts[0].scheme, "exact");
  assert.equal(quote.extensions["builder-code"].info.a, "b".repeat(32));
  assert.ok(quote.extensions["offer-receipt"]);
  assert.equal(quote.extensions.bazaar.info.input.method, "GET");
  assert.equal(validateDiscoveryExtension(quote.extensions.bazaar).valid, true);
  assert.equal(validateDiscoveryExtensionSpec(quote.extensions.bazaar).valid, true);
  assert.equal(quote.extensions.bazaar.schema.properties.output.properties.example.properties.stateFeeCents.type, "number");
  const challenge = Challenge.deserialize(response.headers["www-authenticate"]);
  assert.equal(challenge.intent, "charge");
  assert.equal(challenge.method, "evm");
  assert.equal(challenge.request.amount, "1000");
  assert.equal(challenge.request.methodDetails.chainId, 8453);
  assert.equal(challenge.request.currency.toLowerCase(), quote.accepts[0].asset.toLowerCase());
  assert.equal(challenge.request.recipient.toLowerCase(), quote.accepts[0].payTo.toLowerCase());
  assert.equal(response.headers["access-control-allow-origin"], "*");
  assert.match(response.headers["access-control-expose-headers"], /Payment-Receipt/i);
  return quote;
}

test("mounted Base quote and both OpenAPI profiles agree with the actionable Bazaar example", async t => {
  for (const [label, route] of [["Wyoming formation", newLlc], ["EIN-only", existing],
    ["Tennessee formation", newLlc.replace("Wyoming", "Tennessee&memberCount=20")]]) {
    const raw = summarizeQuoteHeaders(await receiveHeaderBlock(base, route, host, {
      "X-Pilot-QA": "1", "User-Agent": buyerHeaders["user-agent"], Origin: buyerHeaders.origin,
    }));
    t.diagnostic(JSON.stringify({ label, headerBlockBytes: raw.headerBlockBytes, paymentRequiredLineBytes: raw.lineBytes, ingressAllowance: 256 }));
    assert.ok(raw.headerBlockBytes + 256 <= 6500, `quote ${raw.headerBlockBytes}B + 256B allowance`);
  }
  const quote = assertQuote(await send(newLlc));
  const openApi = (await send("/openapi.json")).body.paths[path].get;
  const mpp = (await send("/openapi.mpp.json")).body.paths[path].get;
  assert.deepEqual(openApi["x-payment-info"].operation, mpp["x-payment-info"].operation);
  assert.deepEqual(openApi["x-payment-info"].operation.supportedRails, ["x402", "mpp"]);
  assert.equal(openApi["x-payment-info"].operation.price, "1000");
  const input = quote.extensions.bazaar.info.input.queryParams;
  assert.deepEqual(input, { service: "llc-ein-399", formed: "no", hasEin: "no", state: "Wyoming" });
  assert.equal((await send(`${path}?${new URLSearchParams(input)}`)).status, 402);
  const model = openApi.responses["200"].content["application/json"];
  assert.equal(model.schema.properties.estimatedTotalCents.type, "integer");
  assert.equal(model.example.estimatedTotalCents, 39900);
  assert.doesNotMatch(JSON.stringify({ quote, openApi }), /order-payments|passport|uploadUrl|claimToken|subjectId/i);
  const preflight = await send(path, { method: "OPTIONS", headers: { "access-control-request-method": "GET", "access-control-request-headers": "payment-signature, authorization" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-methods"], "GET, OPTIONS");
  assert.match(preflight.headers["access-control-allow-headers"], /payment-signature,.*authorization/i);
  assert.equal(preflight.headers["payment-required"], undefined);
});

test("missing, unsupported and ambiguous inputs stop before either rail and can recover", async () => {
  const before = calls.length;
  for (const route of [path, `${path}?service=unknown`, `${existing}&hasEin=yes`, `${existing}&formed=unknown`,
    `${existing}&state=Wyoming`, `${newLlc}&customerData=synthetic-value`, `${newLlc}&__proto__=synthetic-value`,
    newLlc.replace("Wyoming", "Ontario"), newLlc.replace("Wyoming", "Tennessee"),
    newLlc.replace("Wyoming", "Tennessee&memberCount=21"), newLlc.replace(path, "/commerce/%65in-intake-precheck"),
    newLlc.replace(path, `/ignored/..${path}`), newLlc.replace(path, `${path}/`),
  ]) {
    const response = await send(route, { headers: { "payment-signature": "invalid-fixture", authorization: "Payment invalid-fixture" } });
    assert.equal(response.status, 400, route);
    assert.equal(response.body.charged, false);
    assert.equal(response.headers["payment-required"], undefined);
    assert.equal(response.headers["www-authenticate"], undefined);
    assert.equal(response.headers["payment-response"], undefined);
    assert.doesNotMatch(JSON.stringify(response.body), /synthetic-value|invalid-fixture/);
  }
  const bodyRefusal = await send(existing, { headers: { "content-type": "application/json", "content-length": "1" }, body: "{" });
  assert.equal(bodyRefusal.status, 400);
  assert.equal(bodyRefusal.body.charged, false);
  const head = await send(existing, { method: "HEAD", headers: { "payment-signature": "invalid-fixture" } });
  assert.equal(head.status, 405);
  assert.equal(head.headers["payment-required"], undefined);
  const corrected = newLlc.replace("Wyoming", "Tennessee&memberCount=20");
  assertQuote(await send(corrected));
  const rejectedMpp = await send(corrected, { headers: { authorization: "Payment invalid-fixture" } });
  assert.equal(rejectedMpp.status, 402);
  assert.equal(rejectedMpp.headers["payment-receipt"], undefined);
  assert.equal(calls.length, before);
  assert.equal(prepareEinPrecheck({ service: "llc-ein-399", formed: "no", hasEin: "no", state: "Tennessee", memberCount: "20" }).result.stateFeeCents, 100000);
});

test("authorized owner opt-in reaches the ordinary 402 and existing unmarked internal delivery stays free", async () => {
  const internal = { "x-samedaydesk-internal": owner };
  const paid = { ...internal, "X-SameDayDesk-Owner-Payment": "required" };
  const ordinary = assertQuote(await send(newLlc));
  assert.deepEqual(assertQuote(await send(newLlc, { headers: paid })).accepts, ordinary.accepts);
  assert.deepEqual(assertQuote(await send(newLlc, { headers: internal })).accepts, ordinary.accepts);
  const oldRoute = "/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4";
  const oldInternal = await send(oldRoute, { headers: internal });
  assert.equal(oldInternal.status, 200);
  assert.equal(oldInternal.body.delivery.upstreamAuthenticated, true);
  assert.equal(oldInternal.headers["payment-required"], undefined);
  const oldPaid = await send(oldRoute, { headers: paid });
  assert.equal(oldPaid.status, 402);
  assert.equal(decodePaymentRequiredHeader(oldPaid.headers["payment-required"]).accepts[0].amount, "50000");
});

test("mocked x402 delivery returns EIN-only and formation estimates with canonical CDP metadata and one settle each", async t => {
  const cases = [[existing, 14900, 0], [newLlc, 29900, 10000]];
  const retained = [];
  for (const [i, [route, serviceCents, stateFeeCents]] of cases.entries()) {
    const quote = assertQuote(await send(route));
    const accepted = quote.accepts[0];
    // Deliberately unauthentic bytes. Only the loopback stub can accept them.
    const signature = encodePaymentSignatureHeader({
      x402Version: 2, accepted,
      payload: {
        signature: `0x${"00".repeat(65)}`,
        authorization: { from: payer, to: accepted.payTo, value: accepted.amount, validAfter: "0",
          validBefore: String(fixtureBeforeExpiry / 1000 + 300), nonce: `0x${String(i + 1).repeat(64)}` },
      },
      extensions: {
        "payment-identifier": { info: { id: `ein_precheck_fixture_000${i}`, required: false } },
        ...(i === 1 && { bazaar: quote.extensions.bazaar }),
      },
    });
    const from = calls.length;
    const paid = await send(route, { headers: { "payment-signature": signature } });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.scope, "precheck_only");
    assert.equal(paid.body.skillUrl, "https://ein.llc/skill.md");
    assert.equal(paid.body.serviceCents, serviceCents);
    assert.equal(paid.body.stateFeeCents, stateFeeCents);
    assert.equal(paid.body.estimatedTotalCents, serviceCents + stateFeeCents);
    assert.match(paid.body.serviceTerms, /149 USD.*299 USD plus state fee/);
    assert.match(paid.body.nextSteps.join(" "), /owner|verified email/i);
    assert.equal(paid.headers["cache-control"], "no-store, private");
    const settled = decodePaymentResponseHeader(paid.headers["payment-response"]);
    assert.equal(settled.transaction, tx);
    assert.ok(settled.extensions?.["offer-receipt"]);
    const acceptedCalls = calls.slice(from);
    assert.deepEqual(acceptedCalls.map(call => call.path), ["/verify", "/settle"]);
    for (const { body } of acceptedCalls) {
      assert.equal(body.paymentPayload.resource.url, publicUrl + path);
      assert.equal(body.paymentPayload.resource.serviceName, "EIN.LLC");
      assert.equal(body.paymentRequirements.amount, "1000");
      assert.equal(body.paymentRequirements.payTo, accepted.payTo);
      assert.ok(extractDiscoveryInfo(body.paymentPayload, body.paymentRequirements, true));
    }
    const recovered = await send(route, { headers: { "payment-signature": signature } });
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.body, paid.body);
    assert.equal(recovered.headers["x-payment-replay"], "hit");
    const changedRequest = await send(route === existing ? newLlc : existing, { headers: { "payment-signature": signature } });
    assert.equal(changedRequest.status, 409);
    assert.equal(changedRequest.body.charged, false);
    assert.equal(calls.length, from + 2);
    retained.push({ route, signature, body: paid.body });
  }
  await stopMerchant();
  await startMerchant(fixtureBeforeExpiry + 1000);
  const total = calls.length;
  const stale = await send(newLlc);
  assert.equal(stale.status, 503);
  assert.equal(stale.body.code, "precheck_terms_expired");
  assert.equal(stale.body.charged, false);
  assert.equal(stale.headers["payment-required"], undefined);
  assert.equal(stale.headers["www-authenticate"], undefined);
  const freshCredential = decodePaymentSignatureHeader(retained[1].signature);
  freshCredential.extensions["payment-identifier"].info.id = "ein_precheck_fixture_expired";
  freshCredential.payload.authorization.nonce = `0x${"f".repeat(64)}`;
  const stalePayment = await send(newLlc, { headers: { "payment-signature": encodePaymentSignatureHeader(freshCredential) } });
  assert.equal(stalePayment.status, 503);
  assert.equal(stalePayment.body.charged, false);
  assert.equal(stalePayment.headers["payment-response"], undefined);
  for (const { route, signature, body } of retained) {
    const recovered = await send(route, { headers: { "payment-signature": signature } });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers["x-payment-replay"], "hit");
    assert.deepEqual(recovered.body, body);
  }
  assert.equal(calls.length, total);
  t.diagnostic(JSON.stringify({ loopbackVerify: 2, loopbackSettle: 2, paidReplayExtraSettlements: 0 }));
});

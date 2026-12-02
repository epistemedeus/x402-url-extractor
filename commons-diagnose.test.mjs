import assert from "node:assert/strict";
import test from "node:test";

import { encodePaymentRequiredHeader } from "@x402/core/http";
import { Challenge } from "mppx";

import { createCommonsDiagnose } from "./commons-diagnose.mjs";
import { PaymentOfferPreflightError } from "./payment-offer-preflight.mjs";

const ORIGIN = "https://merchant.example";
const TARGET = `${ORIGIN}/paid`;
const NOW = Date.parse("2026-12-02T11:00:00Z");
const CARD = {
  name: "Merchant",
  supportedInterfaces: [{ protocolVersion: "1.0", protocolBinding: "HTTP+JSON", url: `${ORIGIN}/a2a` }],
  skills: [{ id: "paid" }],
  signatures: [{ signature: "fixture-signature" }],
};
const OPENAPI = {
  openapi: "3.1.0",
  paths: { "/paid": { get: { responses: { "2XX": { content: { "application/json": { schema: false } } } } }, post: {} } },
};

function x402(overrides = {}) {
  return encodePaymentRequiredHeader({
    x402Version: 2,
    resource: { url: TARGET },
    accepts: [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "usdc", payTo: "merchant", maxTimeoutSeconds: 60 }],
    extensions: { bazaar: { info: {} } },
    ...overrides,
  });
}

function mpp(overrides = {}) {
  return Challenge.serialize(Challenge.from({
    id: "fixture-payment-id", realm: "merchant.example", method: "stripe", intent: "charge",
    request: { amount: "5000", currency: "usd" }, ...overrides,
  }));
}

function response(status, headers) {
  return { status, headers: new Headers(headers) };
}

function readFixture(url) {
  if (url === `${ORIGIN}/openapi.json`) return OPENAPI;
  if (url === `${ORIGIN}/.well-known/agent-card.json`) return CARD;
  throw new Error(`Unexpected document ${url}`);
}

test("reads unsigned offers and fixed discovery documents while preserving unknown outcomes", async () => {
  const reads = [];
  const diagnose = createCommonsDiagnose({
    now: () => NOW,
    readHeaders: async (url) => {
      reads.push(url.href);
      return response(402, { "payment-required": x402(), "www-authenticate": `Bearer realm="merchant", ${mpp()}` });
    },
    readJson: async (url) => {
      reads.push(url);
      return readFixture(url);
    },
  });
  const report = await diagnose({ url: TARGET });
  assert.equal(report.ok, true);
  assert.deepEqual(reads, [TARGET, `${ORIGIN}/openapi.json`, `${ORIGIN}/.well-known/agent-card.json`]);
  assert.equal(report.observations.httpStatus, 402);
  assert.equal(report.observations.x402.sdkShape, true);
  assert.equal(report.observations.x402.bazaarDeclared, true);
  assert.deepEqual(report.observations.x402.offers, [{ network: "eip155:8453", amountAtomic: "5000" }]);
  assert.deepEqual(report.observations.mpp, { paymentAdvertised: true, bearerAdvertised: true, parseable: true, expired: null });
  assert.deepEqual(report.observations.openapi, {
    status: "read", version: "3.1.0", exactGetDeclared: true, exactPostDeclared: true, jsonSuccessSchemaDeclared: true,
  });
  assert.equal(report.observations.agentCard.endpointDeclared, true);
  assert.equal(report.observations.agentCard.signatureCount, 1);
  assert.deepEqual(report.findings, []);
  assert.ok(report.limitations.every(({ status }) => status === "not_observable_with_this_probe"));
  for (const family of [2, 3, 4, 5, 7, 13, 14, 16, 18, 19, 20]) {
    assert.ok(report.limitations.some(({ families }) => families.includes(family)), `Unknown outcome for family ${family}`);
  }
  assert.equal(report.help.recordURL, null);
  assert.equal(report.sellerClaim.status, "unresolved");
  assert.doesNotMatch(JSON.stringify(report), /fixture-payment-id|fixture-signature/);
});

test("reports the observed header size, network format and malformed Payment declaration", async () => {
  const header = x402({ accepts: [{ ...JSON.parse(Buffer.from(x402(), "base64")).accepts[0], network: "base" }], error: "x".repeat(4_096) });
  const diagnose = createCommonsDiagnose({
    readHeaders: async () => response(402, {
      "payment-required": header, "www-authenticate": 'Bearer realm="example", Payment id="broken"',
    }),
    readJson: readFixture,
  });
  const report = await diagnose({ url: TARGET });
  assert.deepEqual(report.findings.map(({ code }) => code), ["payment_required_large", "x402_network_format", "mpp_challenge_shape"]);
  assert.equal(report.observations.x402.headerBytes, Buffer.byteLength(header));
  assert.deepEqual(report.recordMatches.map(({ family, status }) => [family, status]), [[1, "unresolved"], [8, "unresolved"], [12, "unresolved"]]);
  assert.match(report.detail, /Move verbose examples/);
});

test("malformed input and corrected declarations recover with changed input and after cache expiry", async () => {
  let calls = 0;
  let time = NOW;
  let repaired = false;
  const diagnose = createCommonsDiagnose({
    now: () => time,
    readHeaders: async () => {
      calls++;
      return response(402, { "payment-required": repaired ? x402() : "bad!", "www-authenticate": 'Bearer realm="Auth, Payment example"' });
    },
    readJson: readFixture,
  });
  assert.equal((await diagnose({ url: 123 })).error, "invalid_url");
  assert.equal(calls, 0);
  const [broken, cached] = await Promise.all([diagnose({ url: TARGET }), diagnose({ url: TARGET })]);
  assert.deepEqual(broken, cached);
  assert.equal(calls, 1);
  assert.equal(broken.findings[0].code, "x402_malformed");
  assert.equal(broken.observations.mpp.paymentAdvertised, false);
  repaired = true;
  const changed = await diagnose({ url: `${TARGET}?revision=2` });
  assert.equal(changed.observations.x402.sdkShape, true);
  assert.equal(calls, 2);
  assert.equal((await diagnose({ url: TARGET })).checkedAt, broken.checkedAt);
  time += 30_001;
  assert.deepEqual((await diagnose({ url: TARGET })).findings, []);
  assert.equal(calls, 3);
});

test("keeps 405 distinct from an unavailable endpoint and reports a recoverable header overflow", async () => {
  let reads = 0;
  const diagnose = createCommonsDiagnose({
    readHeaders: async () => {
      if (++reads === 1) throw new PaymentOfferPreflightError("Parse Error: Header overflow", { code: "target_fetch_failed" });
      return response(405);
    },
    readJson: readFixture,
  });
  const overflow = await diagnose({ url: TARGET });
  assert.equal(overflow.observations.httpStatus, null);
  assert.equal(overflow.findings[0].code, "response_header_overflow");
  assert.match(overflow.detail, /PAYMENT-REQUIRED size is unknown/);
  const method = await diagnose({ url: TARGET });
  assert.deepEqual(method.findings.map(({ code }) => code), ["get_not_supported"]);
  assert.equal(method.observations.openapi.exactPostDeclared, true);
  assert.equal(reads, 2);
});

test("reports an unavailable URL and malformed discovery without assuming a signing failure", async () => {
  const diagnose = createCommonsDiagnose({
    readHeaders: async () => response(404),
    readJson: async (url) => {
      if (url.endsWith("openapi.json")) throw new PaymentOfferPreflightError("bad JSON", { code: "surface_json_invalid" });
      return { name: "Merchant", signatures: [{}] };
    },
  });
  const report = await diagnose({ url: TARGET });
  assert.deepEqual(report.findings.map(({ code }) => code), ["endpoint_unavailable", "discovery_json_invalid", "agent_card_fields_missing"]);
  assert.equal(report.observations.agentCard.signatureCount, 1);
  assert.match(report.help.nextCheck, /ingress or upstream logs/);
  assert.deepEqual(report.recordMatches, [{ family: 6, status: "unresolved", records: [] }]);
});

test("joins an owner-admitted native knowledge unit without caching publication or inventing a URL", async () => {
  const unit = {
    id: `ku_${"a".repeat(32)}`, version: 3, tier: "public", domains: ["x402"],
    insight: { summary: "Fixture only", detail: "Header uses a legacy version", action: "Use the intended SDK version" },
    extensions: { "fixture:status": { state: "published" } },
  };
  const privateUnit = { ...unit, id: `ku_${"b".repeat(32)}`, tier: "private" };
  const recordURL = "https://commons.example/a-published-fixture";
  let curated = [{ unit: privateUnit }];
  let reads = 0;
  const diagnose = createCommonsDiagnose({
    readHeaders: async () => {
      reads++;
      return response(402, { "payment-required": x402({ x402Version: 1 }) });
    },
    readJson: readFixture,
    lookupPublishedRecords: async (family) => {
      assert.equal(family, 8);
      return curated;
    },
  });
  assert.equal((await diagnose({ url: TARGET })).recordMatches[0].status, "unresolved");
  curated = [{ unit }];
  assert.equal((await diagnose({ url: TARGET })).recordMatches[0].records[0].recordURL, null);
  curated = [{ unit, recordURL }];
  const report = await diagnose({ url: TARGET });
  assert.equal(report.observations.x402.version, 1);
  assert.deepEqual(report.recordMatches, [{ family: 8, status: "matched", records: [{ unit, recordURL }] }]);
  assert.ok(report.detail.endsWith(recordURL));
  assert.equal(report.help.recordURL, recordURL);
  assert.equal(reads, 1);
});

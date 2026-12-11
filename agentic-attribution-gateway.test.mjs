import assert from "node:assert/strict";
import test from "node:test";
import express from "express";

import {
  applyStripeCheckoutAttribution,
  AttributionError,
  BAGGAGE_ALLOWLIST,
  ed25519JwkThumbprint,
  FORBIDDEN_PII_KEYS,
  readDirectoryJwks,
} from "./agentic-attribution.mjs";
import {
  agenticAttributionMiddleware,
  attributionErrorHandler,
  attributionLedger,
  recordVerifiedX402Settlement,
} from "./agentic-attribution-gateway.mjs";

const ref = "11111111-1111-4111-8111-111111111111";

function app() {
  const gateway = express();
  gateway.use(express.json());
  gateway.use(agenticAttributionMiddleware);
  gateway.use(attributionErrorHandler);
  gateway.post("/echo", (req, res) => {
    res.json({
      isReceipt: req.attribution.isReceipt,
      partition: req.attribution.partition,
      qaExcluded: req.attribution.qaExcluded,
      buyerMetrics: req.attribution.buyerMetrics,
      baggage: req.attribution.baggage,
      charged: false,
    });
  });
  gateway.get("/quote", (_req, res) => {
    res.status(402).json({ error: "Payment required", charged: false });
  });
  return gateway;
}

async function listen(gateway) {
  const server = await new Promise((resolve) => {
    const listening = gateway.listen(0, "127.0.0.1", () => resolve(listening));
  });
  return { base: `http://127.0.0.1:${server.address().port}`, server };
}

async function send(base, path, { method = "POST", headers = {}, body } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) : null };
}

test("unpaid quotes stay non-receipts and forbidden attribution keys fail closed", async (t) => {
  assert.deepEqual([...BAGGAGE_ALLOWLIST], ["hop", "ref"]);
  const gateway = app();
  const { base, server } = await listen(gateway);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const paymentShaped = await send(base, "/echo", { body: { payTo: "0xabc", nonce: "1", payer: "hidden-at-top-level" } });
  assert.equal(paymentShaped.status, 200);
  assert.equal(paymentShaped.json.isReceipt, false);
  assert.equal(paymentShaped.json.buyerMetrics, false);

  const allowed = await send(base, "/echo", { body: { _meta: { baggage: { hop: 1, ref } } } });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.json.baggage, { hop: 1, ref });

  const unknown = await send(base, "/echo", { body: { _meta: { baggage: { hop: 1, campaign: "spring" } } } });
  assert.equal(unknown.status, 400);
  assert.deepEqual(unknown.json, { error: "attribution_rejected", code: "baggage_unknown_key", charged: false });
  assert.equal(unknown.text.includes("spring"), false);

  for (const key of FORBIDDEN_PII_KEYS) {
    const metadata = await send(base, "/echo", { body: { metadata: { [key]: "secret-value" } } });
    assert.equal(metadata.status, 400, key);
    assert.equal(metadata.json.code, "forbidden_pii");
    assert.equal(metadata.text.includes("secret-value"), false);
    const baggage = await send(base, "/echo", { body: { _meta: { baggage: { [key]: "secret-value" } } } });
    assert.equal(baggage.status, 400, key);
    assert.equal(baggage.json.code, "forbidden_pii");
  }

  const claimed = await send(base, "/echo", { body: { httpStatus: 402, isReceipt: true } });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.json.isReceipt, false);
  assert.equal(claimed.json.stage === undefined || claimed.json.isReceipt === false, true);

  const qa = await send(base, "/echo", { headers: { "x-pilot-qa": "1" }, body: {} });
  assert.equal(qa.json.partition, "qa");
  assert.equal(qa.json.qaExcluded, true);
  assert.equal(qa.json.buyerMetrics, false);
  assert.equal(qa.json.isReceipt, false);

  const quote = await send(base, "/quote", { method: "GET" });
  assert.equal(quote.status, 402);
  assert.equal(quote.text.includes("\"isReceipt\":true"), false);
  assert.equal(attributionLedger().buyerMetrics().length, 0);
});

test("only a verified settlement is a receipt, and QA settlements stay out of buyer metrics", () => {
  const tx = `0x${"ab".repeat(32)}`;
  const qaTx = `0x${"cd".repeat(32)}`;
  assert.equal(recordVerifiedX402Settlement({ success: false, transaction: tx }), null);
  assert.equal(recordVerifiedX402Settlement({ success: true, verified: false, transaction: tx }), null);
  assert.equal(recordVerifiedX402Settlement({ success: true }), null);
  const live = recordVerifiedX402Settlement({ success: true, verified: true, transaction: tx });
  assert.equal(live.isReceipt, true);
  assert.equal(live.buyerMetrics, true);
  assert.equal(live.partition, "live");
  const qa = recordVerifiedX402Settlement({ success: true, verified: true, transaction: qaTx }, { "x-pilot-qa": "1" });
  assert.equal(qa.isReceipt, true);
  assert.equal(qa.buyerMetrics, false);
  assert.equal(qa.partition, "qa");
  assert.equal(attributionLedger().buyerMetrics().some((row) => row.tx_hash === qaTx), false);
  assert.equal(attributionLedger().buyerMetrics().some((row) => row.tx_hash === tx), true);
  assert.equal(attributionLedger().qaRows().some((row) => row.tx_hash === qaTx && row.isReceipt === true), true);
  assert.equal(JSON.stringify(live).includes("payTo"), false);
});

test("directory keys, attribution aliases, and checkout metadata fail closed", () => {
  const publicJwk = { kty: "OKP", crv: "Ed25519", x: "A".repeat(43) };
  for (const field of ["d", "p", "q", "dp", "dq", "qi", "oth", "k"]) {
    const directory = readDirectoryJwks({ keys: [{ ...publicJwk, [field]: "secret" }] });
    assert.equal(directory.ok, false);
    assert.equal(directory.reason, "jwk_private_field");
    assert.throws(() => ed25519JwkThumbprint({ ...publicJwk, x: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", [field]: "secret" }),
      (error) => error instanceof AttributionError && error.code === "jwk_private_field");
  }

  const fields = { attr_first: "landing", hop: "1", ref };
  for (const [key, value] of [
    ["user_Id", "abc"],
    ["from_address", "abc"],
    ["user-id", "abc"],
    ["from-address", "abc"],
    ["pay_to", "abc"],
    ["to_address", "abc"],
  ]) {
    assert.throws(() => applyStripeCheckoutAttribution({ mode: "payment" }, { ...fields, [key]: value }),
      (error) => error instanceof AttributionError && error.code === "forbidden_pii");
  }
  for (const value of ["buyer@example.com", "buyer\uFF20example.com", "203.0.113.10", `0x${"ab".repeat(20)}`]) {
    assert.throws(() => applyStripeCheckoutAttribution({ mode: "payment" }, { ...fields, attr_landing: value }),
      (error) => error instanceof AttributionError && error.code === "attribution_value_pii");
  }

  const checkout = applyStripeCheckoutAttribution({
    mode: "payment",
    payment_intent_data: { transfer_group: "order-7", metadata: { order_id: "order-7", receipt: "kept" } },
    invoice_creation: { invoice_data: { metadata: { invoice_note: "kept" } } },
    subscription_data: { metadata: { plan: "annual" } },
  }, fields);
  assert.equal(checkout.payment_intent_data.transfer_group, "order-7");
  assert.equal(checkout.payment_intent_data.metadata.order_id, "order-7");
  assert.equal(checkout.payment_intent_data.metadata.receipt, "kept");
  assert.equal(checkout.payment_intent_data.metadata.attr_first, "landing");
  assert.equal(checkout.payment_intent_data.metadata.hop, "1");
  assert.equal(checkout.invoice_creation.invoice_data.metadata.invoice_note, "kept");
  assert.equal(checkout.invoice_creation.invoice_data.metadata.attr_first, "landing");
  const subscription = applyStripeCheckoutAttribution({
    mode: "subscription",
    subscription_data: { metadata: { seat_count: "3" } },
  }, fields);
  assert.equal(subscription.subscription_data.metadata.seat_count, "3");
  assert.equal(subscription.subscription_data.metadata.ref, ref);

  const planted = ["buyer@example.com", "buyer\uFF20example.com", "203.0.113.10", `0x${"ab".repeat(20)}`];
  for (const value of planted) {
    assert.throws(() => applyStripeCheckoutAttribution({
      mode: "payment",
      metadata: { order_id: "buyer@example.com", attr_landing: value },
    }, fields), (error) => error instanceof AttributionError && error.code === "attribution_value_pii");
    assert.throws(() => applyStripeCheckoutAttribution({
      mode: "payment",
      payment_intent_data: { metadata: { finding_id: "kept", attr_first: value } },
    }, fields), (error) => error instanceof AttributionError && error.code === "attribution_value_pii");
  }
  const kept = applyStripeCheckoutAttribution({
    mode: "payment",
    metadata: {
      order_id: "buyer@example.com",
      invoice_note: "203.0.113.10",
      sds_care_order: "kept",
      finding_id: `0x${"ab".repeat(20)}`,
      sds_hosted_order: "kept",
      journey_session: "buyer\uFF20example.com",
    },
  }, fields);
  assert.equal(kept.metadata.order_id, "buyer@example.com");
  assert.equal(kept.metadata.invoice_note, "203.0.113.10");
  assert.equal(kept.metadata.sds_care_order, "kept");
  assert.equal(kept.metadata.finding_id, `0x${"ab".repeat(20)}`);
  assert.equal(kept.metadata.sds_hosted_order, "kept");
  assert.equal(kept.metadata.journey_session, "buyer\uFF20example.com");
  assert.equal(kept.metadata.attr_first, "landing");
});

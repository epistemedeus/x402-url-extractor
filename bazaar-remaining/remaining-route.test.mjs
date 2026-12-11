import assert from "node:assert/strict";
import test from "node:test";
import {
  ADMISSION,
  ALREADY_PAID_ATOMIC,
  HISTORICAL_CAREERS,
  REMAINING_CALLS,
  REMAINING_CAP,
  classifyPriorReceipt,
  countPaidOnce,
  paidBeforeOriginal,
  qualifyRemainingCall,
} from "./remaining-route.mjs";

const join = {
  purpose: HISTORICAL_CAREERS.purpose,
  target: HISTORICAL_CAREERS.target,
  amountAtomic: HISTORICAL_CAREERS.amountAtomic,
  attemptSha256: HISTORICAL_CAREERS.attemptSha256,
  sendSha256: HISTORICAL_CAREERS.sendSha256,
  resultSha256: HISTORICAL_CAREERS.resultSha256,
  classification: "known_no_settlement",
  receiveOnly: true,
  replay: false,
  permanent: true,
};
const commitments = { unresolved: [], knownNoSettlement: [join] };
const historicalReceipt = {
  purpose: HISTORICAL_CAREERS.purpose,
  target: HISTORICAL_CAREERS.target,
  amountAtomic: HISTORICAL_CAREERS.amountAtomic,
  state: "receive_original_no_replay",
  automaticReplay: false,
  id: "careers-board",
};

function quoteFor(row, over = {}) {
  return {
    preflightVerified: true,
    target: row.resource,
    amountAtomic: row.amountAtomic,
    payTo: "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    network: "eip155:8453",
    scheme: "exact",
    extra: { name: "USD Coin", version: "2" },
    schemaAccepted: true,
    source: ADMISSION.source,
    deployment: ADMISSION.deployment,
    walletAccessed: false,
    paymentSigned: false,
    paymentSent: false,
    ...over,
  };
}

test("the three remaining calls sum to 105000 and use a new LiveRamp operation", () => {
  assert.equal(REMAINING_CALLS.reduce((sum, row) => sum + BigInt(row.amountAtomic), 0n), REMAINING_CAP);
  assert.equal(ALREADY_PAID_ATOMIC, 575000n);
  const liveramp = REMAINING_CALLS.find((row) => row.id === "careers-board-liveramp");
  assert.equal(liveramp.resource.endsWith("board=liveramp"), true);
  assert.notEqual(liveramp.purpose, HISTORICAL_CAREERS.purpose);
  assert.notEqual(liveramp.directory, HISTORICAL_CAREERS.directory);
  assert.equal(ADMISSION.source, "466ac64292578ebd0922567db88820bf1ef8a14d");
  assert.equal(ADMISSION.deployment, "3d3f0e18-f6e7-4181-b3e9-af230b46d8c5");
  assert.equal(ADMISSION.candidateAdopted, false);
});

test("the second consumer paidBefore bug throws, and the hash join classifies that historical zero only", () => {
  assert.throws(() => paidBeforeOriginal(historicalReceipt), /prior_unknown_receive_only/);
  assert.deepEqual(classifyPriorReceipt(historicalReceipt, commitments.knownNoSettlement), { kind: "historical_zero", amountAtomic: 0n });
  assert.throws(() => classifyPriorReceipt(historicalReceipt, []), /prior_unknown_receive_only/);
  assert.throws(() => classifyPriorReceipt(historicalReceipt, [{ ...join, attemptSha256: "f".repeat(64) }]), /prior_unknown_receive_only/);
  assert.throws(() => classifyPriorReceipt({ ...historicalReceipt, charged: false, purpose: "other" }, commitments.knownNoSettlement), /prior_unknown_receive_only/);
  assert.throws(() => classifyPriorReceipt({ id: "other", ageSeconds: 100000, state: "settlement_unknown" }, commitments.knownNoSettlement), /prior_unknown_receive_only/);
  const paid = { id: "enrich", amountAtomic: "50000", result: { state: "paid_response_received" }, signedTransports: 1 };
  const counted = countPaidOnce([paid, { ...paid }, historicalReceipt], commitments.knownNoSettlement);
  assert.equal(counted.alreadyPaid, 50000n);
  assert.equal(counted.remainingPaid, 0n);
});

test("a fresh quote for each remaining call qualifies before any wallet read or send", () => {
  for (const row of REMAINING_CALLS) {
    const got = qualifyRemainingCall({ id: row.id, quote: quoteFor(row), commitments, receipts: [historicalReceipt] });
    assert.equal(got.action, "preflight_qualified");
    assert.equal(got.target, row.resource);
    assert.equal(got.purpose, row.purpose);
    assert.equal(got.walletRead, false);
    assert.equal(got.signed, false);
    assert.equal(got.sent, false);
    assert.equal(got.source, ADMISSION.source);
  }
});

test("wrong source, price, recipient, domain, schema, another unknown send, a duplicate operation, and over cap refuse first", () => {
  const row = REMAINING_CALLS[0];
  const base = { id: row.id, quote: quoteFor(row), commitments, receipts: [historicalReceipt] };
  assert.throws(() => qualifyRemainingCall({ ...base, admission: { ...ADMISSION, source: "9a8d817f1176d484233b77d03cd8e89362957b1f" } }), /stale_source/);
  assert.throws(() => qualifyRemainingCall({ ...base, quote: quoteFor(row, { amountAtomic: "50001" }) }), /quote_price/);
  assert.throws(() => qualifyRemainingCall({ ...base, quote: quoteFor(row, { payTo: "0x0000000000000000000000000000000000000001" }) }), /quote_recipient/);
  assert.throws(() => qualifyRemainingCall({ ...base, quote: quoteFor(row, { extra: { name: "GatewayWalletBatched", version: "1" } }) }), /quote_domain/);
  assert.throws(() => qualifyRemainingCall({ ...base, quote: quoteFor(row, { schemaAccepted: false }) }), /schema_refused/);
  assert.throws(() => qualifyRemainingCall({ ...base, quote: quoteFor(row, { schemaRequiresCandidatePolicy: true }) }), /schema_not_adopted/);
  assert.throws(() => qualifyRemainingCall({ ...base, commitments: { unresolved: [{ purpose: "other-signed-unknown-blocked" }], knownNoSettlement: [join] } }), /unresolved_owner_attempt_receive_before_any_new_send/);
  assert.throws(() => qualifyRemainingCall({ ...base, exists: (directory) => directory === row.directory }), /original_operation_receive_only/);
  assert.throws(() => qualifyRemainingCall({ ...base, id: "enrich" }), /not_remaining_call/);
  const paidOpportunity = { id: "opportunity-preflight", amountAtomic: "100000", result: { state: "paid_response_received" }, signedTransports: 1 };
  assert.throws(() => qualifyRemainingCall({ ...base, id: "agent-discoverability-audit", quote: quoteFor(REMAINING_CALLS[1]), receipts: [paidOpportunity, historicalReceipt] }), /round_ceiling/);
});

test("recovery qualifies a fresh LiveRamp operation and does not rerun the Acxiom purpose", () => {
  const liveramp = REMAINING_CALLS.find((row) => row.id === "careers-board-liveramp");
  assert.throws(() => qualifyRemainingCall({
    id: "careers-board",
    quote: quoteFor(liveramp),
    commitments,
    receipts: [historicalReceipt],
  }), /not_remaining_call/);
  const got = qualifyRemainingCall({
    id: liveramp.id,
    quote: quoteFor(liveramp),
    commitments,
    receipts: [historicalReceipt],
  });
  assert.equal(got.purpose, "bazaar-careers-board-liveramp-20261211-v2");
  assert.equal(got.directory, "careers-board-liveramp");
  assert.equal(got.signed, false);
  assert.equal(got.sent, false);
});

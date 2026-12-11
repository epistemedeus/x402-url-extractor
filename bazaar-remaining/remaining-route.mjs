/**
 * Source gate for the three remaining calls. It does not read a key, sign, or send.
 * Main adopts runOwnerCanary after this gate. The historical Acxiom operation stays receive-only.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const ADMISSION = Object.freeze(JSON.parse(readFileSync(join(here, "remaining-admission.json"), "utf8")));

export const PAY_TO = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
export const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const REMAINING_CAP = 105000n;
export const ALREADY_PAID_ATOMIC = 575000n;
export const STALE_SOURCE = "9a8d817f1176d484233b77d03cd8e89362957b1f";
export const STALE_DEPLOYMENT = "008468c8-3ff3-437c-b95d-6fb18e71fa5f";

export const HISTORICAL_CAREERS = Object.freeze({
  purpose: "bazaar-careers-board-20261211-v1",
  target: "https://agents.samedaydesk.com/data/careers-board?board=acxiom",
  amountAtomic: "5000",
  directory: "careers-board",
  attemptSha256: "f7be43e6eb96151cf49a18aca441893875d51b9ecbdd5c7c371353a627b9f491",
  sendSha256: "a6eadb30a437e40c4c8b0f516bbd1b4510d22663381907ffc93b7dd8403547bb",
  resultSha256: "c27e937c31e1d8a8f06a45dfd23a02d980d0505647378ca34726b31b2df145d5",
});

export const REMAINING_CALLS = Object.freeze([
  Object.freeze({
    id: "opportunity-preflight",
    amountAtomic: "50000",
    purpose: "bazaar-opportunity-preflight-20261211-v1",
    directory: "opportunity-preflight",
    resource: "https://agents.samedaydesk.com/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4",
    required: Object.freeze(["rewardUsd", "hours", "hourlyCostUsd"]),
  }),
  Object.freeze({
    id: "agent-discoverability-audit",
    amountAtomic: "50000",
    purpose: "bazaar-agent-discoverability-audit-20261211-v1",
    directory: "agent-discoverability-audit",
    resource: "https://agents.samedaydesk.com/distribution/agent-discoverability-audit?origin=https%3A%2F%2Fsamedaydesk.com&intent=extract%20a%20public%20web%20page%20into%20structured%20JSON",
    required: Object.freeze(["origin", "intent"]),
  }),
  Object.freeze({
    id: "careers-board-liveramp",
    amountAtomic: "5000",
    purpose: "bazaar-careers-board-liveramp-20261211-v2",
    directory: "careers-board-liveramp",
    resource: "https://agents.samedaydesk.com/data/careers-board?board=liveramp",
    required: Object.freeze(["board"]),
  }),
]);

const ALREADY_PAID_IDS = new Set(["extract", "enrich", "scan", "schemaforge", "wallet-enrich", "morpho-position"]);

function check(value, code) {
  if (!value) throw new Error(code);
}

function same(left, right) {
  return String(left || "").toLowerCase() === String(right || "").toLowerCase();
}

export function historicalZeroJoin(knownNoSettlement) {
  return (knownNoSettlement || []).find((join) => join
    && join.purpose === HISTORICAL_CAREERS.purpose
    && join.target === HISTORICAL_CAREERS.target
    && join.amountAtomic === HISTORICAL_CAREERS.amountAtomic
    && join.attemptSha256 === HISTORICAL_CAREERS.attemptSha256
    && join.sendSha256 === HISTORICAL_CAREERS.sendSha256
    && join.resultSha256 === HISTORICAL_CAREERS.resultSha256
    && join.classification === "known_no_settlement"
    && join.receiveOnly === true
    && join.replay === false
    && join.permanent === true) || null;
}

function isHistoricalReceipt(record) {
  return record?.purpose === HISTORICAL_CAREERS.purpose
    && record?.target === HISTORICAL_CAREERS.target
    && record?.amountAtomic === HISTORICAL_CAREERS.amountAtomic
    && record?.state === "receive_original_no_replay"
    && record?.automaticReplay === false;
}

/** The second consumer refused any unknown PAID-ORIGINAL before the no-settlement join. */
export function paidBeforeOriginal(record) {
  check(record?.result?.state === "paid_response_received", "prior_unknown_receive_only");
  return BigInt(record.amountAtomic);
}

/**
 * Classify one prior receipt. The historical Acxiom unknown is zero only when the
 * commitments knownNoSettlement join matches its purpose, target, amount, and hashes.
 */
export function classifyPriorReceipt(record, knownNoSettlement) {
  if (isHistoricalReceipt(record)) {
    check(historicalZeroJoin(knownNoSettlement), "prior_unknown_receive_only");
    return { kind: "historical_zero", amountAtomic: 0n };
  }
  if (record?.charged === false || record?.ageSeconds != null) {
    check(record?.result?.state === "paid_response_received", "prior_unknown_receive_only");
  }
  check(record?.result?.state === "paid_response_received" && record.signedTransports === 1, "prior_unknown_receive_only");
  return { kind: "paid", id: record.id, amountAtomic: BigInt(record.amountAtomic) };
}

export function countPaidOnce(receipts, knownNoSettlement) {
  let remainingPaid = 0n;
  let alreadyPaid = 0n;
  const seen = new Set();
  for (const record of receipts || []) {
    const classified = classifyPriorReceipt(record, knownNoSettlement);
    if (classified.kind === "historical_zero") continue;
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    if (ALREADY_PAID_IDS.has(record.id)) alreadyPaid += classified.amountAtomic;
    else remainingPaid += classified.amountAtomic;
  }
  return { remainingPaid, alreadyPaid };
}

function assertAdmission(admission, quote) {
  check(admission?.status === "SUCCESS" && admission.facilitator === "cdp", "admission_incomplete");
  check(admission.source && admission.deployment, "admission_incomplete");
  check(admission.source !== STALE_SOURCE && admission.deployment !== STALE_DEPLOYMENT, "stale_source");
  check(quote.source === admission.source && quote.deployment === admission.deployment, "source_mismatch");
  check(admission.candidateAdopted === false, "candidate_policy_not_adopted");
  check(admission.adoptedPolicySha256 === ADMISSION.adoptedPolicySha256, "adopted_policy_changed");
  check(admission.reviewedCandidatePolicySha256 === ADMISSION.reviewedCandidatePolicySha256, "candidate_policy_changed");
}

function assertQuote(row, quote) {
  check(quote?.preflightVerified === true, "preflight_unverified");
  check(quote.target === row.resource, "quote_target");
  check(quote.amountAtomic === row.amountAtomic, "quote_price");
  check(same(quote.payTo, PAY_TO), "quote_recipient");
  check(same(quote.asset, ASSET), "quote_asset");
  check(quote.network === "eip155:8453" && quote.scheme === "exact", "quote_network");
  check(quote.extra?.name === "USD Coin" && quote.extra?.version === "2", "quote_domain");
  check(quote.schemaAccepted === true, "schema_refused");
  check(quote.schemaRequiresCandidatePolicy !== true, "schema_not_adopted");
  check(quote.walletAccessed !== true && quote.paymentSigned !== true && quote.paymentSent !== true, "quote_already_signed");
}

export function qualifyRemainingCall({ id, admission = ADMISSION, quote, commitments, receipts = [], exists = () => false }) {
  check((commitments?.unresolved || []).length === 0, "unresolved_owner_attempt_receive_before_any_new_send");
  const row = REMAINING_CALLS.find((item) => item.id === id);
  check(row, "not_remaining_call");
  check(row.purpose !== HISTORICAL_CAREERS.purpose && row.directory !== HISTORICAL_CAREERS.directory, "historical_operation_reused");
  check(REMAINING_CALLS.reduce((sum, item) => sum + BigInt(item.amountAtomic), 0n) === REMAINING_CAP, "remaining_cap_changed");
  const paid = countPaidOnce(receipts, commitments?.knownNoSettlement);
  check(paid.remainingPaid + BigInt(row.amountAtomic) <= REMAINING_CAP, "round_ceiling");
  check(!exists(row.directory), "original_operation_receive_only");
  assertAdmission(admission, quote);
  assertQuote(row, quote);
  return {
    action: "preflight_qualified",
    id: row.id,
    purpose: row.purpose,
    directory: row.directory,
    target: row.resource,
    amountAtomic: row.amountAtomic,
    required: row.required,
    source: admission.source,
    deployment: admission.deployment,
    paidBeforeRemainingAtomic: paid.remainingPaid.toString(),
    alreadyPaidAtomic: paid.alreadyPaid.toString(),
    remainingCapAtomic: REMAINING_CAP.toString(),
    walletRead: false,
    signed: false,
    sent: false,
    automaticReplay: false,
  };
}

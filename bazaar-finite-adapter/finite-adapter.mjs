/**
 * Route-input and receipt adapter around the maintained owner-canary signer.
 * It does not load a wallet, sign, settle, or replay an unknown send.
 * The signer remains enrolled self-settle-v2.mjs. The unknown-send journal
 * remains owner-canary-attempt.mjs.
 */

const ORIGIN = "https://agents.samedaydesk.com";
const NETWORK = "eip155:8453";
const ASSET = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const PAY_TO = "0x8904df3de6dfee6a7c8cc38619d2f17806213cee";
const BAZAAR_STATUSES = new Set(["processing", "success", "rejected"]);

function sameAddress(left, right) {
  return String(left || "").toLowerCase() === String(right || "").toLowerCase();
}

function plainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (plainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name) || headers.get(name.toLowerCase()) || headers.get(name.toUpperCase());
  }
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return found ? headers[found] : null;
}

/**
 * Structural gate for one fresh unpaid challenge. The maintained policy lock
 * still has to accept the same object before any signature. This function
 * does not freeze a previous challenge digest: offer expiry changes every read.
 */
export function selectFiniteRoute({ requestUrl, paymentRequired, expectedAmountAtomic }) {
  let url;
  try { url = new URL(requestUrl); }
  catch { throw new Error("finite_route_url_invalid"); }
  if (url.protocol !== "https:" || url.origin !== ORIGIN || url.username || url.password || url.hash || url.port) {
    throw new Error("finite_route_url_invalid");
  }
  if (url.toString() !== requestUrl) throw new Error("finite_route_url_not_canonical");
  if (!plainObject(paymentRequired)) throw new Error("finite_route_challenge_invalid");
  const resourceUrl = paymentRequired.resource?.url;
  if (typeof resourceUrl !== "string" || resourceUrl !== requestUrl) throw new Error("finite_route_resource_not_absolute_request");
  const bazaar = paymentRequired.extensions?.bazaar;
  if (!plainObject(bazaar)) throw new Error("finite_route_bazaar_missing");
  const accepts = paymentRequired.accepts;
  if (!Array.isArray(accepts) || accepts.length !== 1) throw new Error("finite_route_offer_count");
  const offer = accepts[0];
  if (offer.scheme !== "exact" || offer.network !== NETWORK) throw new Error("finite_route_offer_rail");
  if (!sameAddress(offer.asset, ASSET) || !sameAddress(offer.payTo, PAY_TO)) throw new Error("finite_route_offer_destination");
  if (offer.extra?.name !== "USD Coin" || offer.extra?.version !== "2") throw new Error("finite_route_eip712_domain");
  if (String(offer.amount) !== String(expectedAmountAtomic)) throw new Error("finite_route_amount_drift");
  const timeout = offer.maxTimeoutSeconds;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 900) throw new Error("finite_route_timeout");
  return {
    method: "GET",
    resource: requestUrl,
    amountAtomic: String(offer.amount),
    network: NETWORK,
    asset: offer.asset,
    payTo: offer.payTo,
    maxTimeoutSeconds: timeout,
    bazaarPresent: true,
    signatures: 0,
  };
}

/**
 * Admit one transport only when the signer echoed both indexing fields.
 * Returns no payment payload and no signature.
 */
export function admitIndexingEcho({ payload, challenge, requestUrl }) {
  if (!plainObject(payload) || payload.x402Version !== 2) throw new Error("resource_not_propagated");
  if (payload.resource?.url !== requestUrl || challenge?.resource?.url !== requestUrl) {
    throw new Error("resource_not_propagated");
  }
  const echoed = payload.extensions?.bazaar;
  const declared = challenge.extensions?.bazaar;
  if (!plainObject(echoed) || !plainObject(declared) || canonicalJson(echoed) !== canonicalJson(declared)) {
    throw new Error("bazaar_extension_not_propagated");
  }
  return {
    admitted: true,
    method: "GET",
    resource: requestUrl,
    bazaarPropagated: true,
    signedTransports: 1,
    signatureStored: false,
  };
}

/**
 * Read the CDP settle/verify EXTENSION-RESPONSES header from the merchant
 * response the maintained transport already received. Missing means discovery
 * was not submitted. This does not settle.
 */
export function readExtensionResponses(headers) {
  const raw = headerValue(headers, "extension-responses");
  if (raw == null || raw === "") return { submitted: false, status: null, rejectedReason: null };
  let decoded;
  try { decoded = JSON.parse(Buffer.from(String(raw), "base64").toString("utf8")); }
  catch { throw new Error("extension_responses_unreadable"); }
  const bazaar = decoded?.bazaar;
  if (!plainObject(bazaar)) return { submitted: false, status: null, rejectedReason: null };
  if (!BAZAAR_STATUSES.has(bazaar.status)) throw new Error("bazaar_status_unrecognized");
  if (bazaar.status === "rejected") {
    if (typeof bazaar.rejectedReason !== "string" || !bazaar.rejectedReason) throw new Error("rejected_reason_required");
    return { submitted: true, status: "rejected", rejectedReason: bazaar.rejectedReason };
  }
  return { submitted: true, status: bazaar.status, rejectedReason: null };
}

/**
 * An unknown send stays receive-only. The caller must keep the original
 * attempt, send, and result journals. This function has no send callback.
 */
export const SETTLED_PATHS = new Set([
  "/commerce/payment-offer-preflight",
  "/commerce/seller-integrity-audit",
  "/chain/transaction-receipt",
  "/commerce/contract-qualified-search",
  "/distribution/agent-surface-budget-audit",
  "/read",
  "/commerce/ein-intake-precheck",
  "/extract",
  "/enrich",
  "/scan",
  "/schemaforge",
  "/wallet-enrich",
  "/defi/morpho-position",
]);

/** Acxiom careers returned 503 before settlement. Do not resend that request. */
export const RECEIVE_ONLY_PATHS = new Set([
  "/data/careers-board",
]);

export const MAIN_HELD_INPUTS = Object.freeze([
  "balanceAtomic",
  "balanceReadAt",
  "now",
  "purposeId",
  "receiptSigner",
  "walletFile",
  "internalToken",
  "requestUrl",
  "paymentRequired",
  "expectedAmountAtomic",
  "lockChallenge",
  "outstandingUnknownSends",
]);

const PURPOSE = /^[A-Za-z0-9._~-]{16,128}$/;
const BALANCE_MAX_AGE_MS = 300000;

function missingInputs(input, keys) {
  return keys.filter((key) => {
    const value = input?.[key];
    if (key === "outstandingUnknownSends") return !Array.isArray(value);
    if (key === "now") return typeof value !== "number";
    if (key === "lockChallenge") return typeof value !== "function";
    return value === undefined || value === null || value === "";
  });
}

/**
 * When the manifest example returns 503 payment_offer_header_budget, keep the
 * candidate whose live 402 resource URL is absolute and matches the request.
 * Prefer a query URL over a bare path when both are payable.
 */
export function recoverHeaderChallenge(candidates) {
  if (!Array.isArray(candidates) || !candidates.length) throw new Error("header_budget_no_payable_challenge");
  const payable = candidates.filter((row) => row?.httpStatus === 402 && plainObject(row.paymentRequired));
  const ready = payable.filter((row) => row.paymentRequired.resource?.url === row.requestUrl && row.requestUrl.startsWith("https://"));
  if (!ready.length) throw new Error("header_budget_no_payable_challenge");
  const withQuery = ready.filter((row) => new URL(row.requestUrl).search);
  const chosen = withQuery[0] || ready[0];
  return {
    requestUrl: chosen.requestUrl,
    paymentRequired: chosen.paymentRequired,
    ignoredHeaderBudget: candidates
      .filter((row) => row?.httpStatus === 503)
      .map((row) => row.requestUrl),
  };
}

/**
 * Deterministic admission. Does not read a balance, open a wallet, sign, or send.
 * `lockChallenge` is the corrected owner-canary policy lock Main binds beside the signer.
 */
export function authorizeFiniteCall(input) {
  const missing = missingInputs(input, MAIN_HELD_INPUTS);
  if (missing.length) {
    const error = new Error(`main_inputs_required:${missing.join(",")}`);
    error.missing = missing;
    throw error;
  }
  if (input.replay === true || input.automaticReplay === true) throw new Error("replay_refused");
  let pathname;
  try { pathname = new URL(input.requestUrl).pathname; }
  catch { throw new Error("finite_route_url_invalid"); }
  if (SETTLED_PATHS.has(pathname)) throw new Error("settled_route_unpaid");
  if (RECEIVE_ONLY_PATHS.has(pathname)) throw new Error("receive_only_source_failure");
  if (input.outstandingUnknownSends.some((row) => row?.state === "settlement_unknown")) {
    throw new Error("unknown_send_receive_only");
  }
  const readAt = Date.parse(input.balanceReadAt);
  if (!Number.isFinite(readAt) || input.now < readAt || input.now - readAt > BALANCE_MAX_AGE_MS) {
    throw new Error("balance_aged");
  }
  if (!/^[0-9]+$/.test(String(input.balanceAtomic))) throw new Error("balance_unreadable");
  if (BigInt(input.balanceAtomic) < BigInt(input.expectedAmountAtomic)) throw new Error("balance_short");
  if (!PURPOSE.test(String(input.purposeId))) throw new Error("purpose_invalid");
  if (typeof input.walletFile !== "string" || !input.walletFile.startsWith("/")) throw new Error("wallet_file_required");
  if (Buffer.byteLength(String(input.internalToken)) < 32) throw new Error("internal_token_required");
  const selected = selectFiniteRoute({
    requestUrl: input.requestUrl,
    paymentRequired: input.paymentRequired,
    expectedAmountAtomic: input.expectedAmountAtomic,
  });
  const locked = input.lockChallenge({
    paymentRequired: input.paymentRequired,
    target: input.requestUrl,
    expectedAsset: selected.asset,
    expectedAmountAtomic: selected.amountAtomic,
    expectedRecipient: selected.payTo,
    expectedTimeoutSeconds: selected.maxTimeoutSeconds,
  });
  if (!locked || typeof locked.schemaDigest !== "string" || !/^[a-f0-9]{64}$/.test(locked.schemaDigest)) {
    throw new Error("lock_digest_required");
  }
  return {
    authorized: true,
    signatures: 1,
    automaticReplay: false,
    replay: false,
    resource: selected.resource,
    amountAtomic: selected.amountAtomic,
    network: selected.network,
    asset: selected.asset,
    payTo: selected.payTo,
    schemaDigest: locked.schemaDigest,
    env: {
      OWNER_CANARY_URL: selected.resource,
      OWNER_CANARY_EXPECTED_AMOUNT_ATOMIC: selected.amountAtomic,
      OWNER_CANARY_EXPECTED_RECIPIENT: selected.payTo,
      OWNER_CANARY_EXPECTED_TIMEOUT_SECONDS: String(selected.maxTimeoutSeconds),
      OWNER_CANARY_EXPECTED_RECEIPT_SIGNER: input.receiptSigner,
      OWNER_CANARY_EXPECTED_SCHEMA_SHA256: locked.schemaDigest,
      OWNER_CANARY_PURPOSE_ID: input.purposeId,
      BUYER_WALLET_FILE: input.walletFile,
      COMMERCE_INTERNAL_TOKEN: input.internalToken,
    },
  };
}

/**
 * Calls the existing signer once. A thrown signer is not retried.
 * Tests pass a signer that does not sign. This function does not open the wallet file.
 */
export async function executeFiniteCall(input) {
  const decision = authorizeFiniteCall(input);
  if (typeof input.runOwnerCanary !== "function") throw new Error("existing_signer_required");
  const result = await input.runOwnerCanary({
    env: decision.env,
    fetchImpl: input.fetchImpl,
    loadSigner: input.loadSigner,
    now: () => input.now,
  });
  return { decision, result, replay: false };
}

export function recoverUnknownSend(sendJournal) {
  if (!plainObject(sendJournal) || sendJournal.schemaVersion !== "samedaydesk.owner-canary-send.v1" || sendJournal.state !== "settlement_unknown") {
    throw new Error("unknown_send_journal_required");
  }
  return {
    action: "receive_only",
    replay: false,
    automaticReplay: false,
    purposeId: sendJournal.purposeId,
  };
}

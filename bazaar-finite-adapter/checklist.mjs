/**
 * Route table for the deployed GET offers.
 * 722000 atomic is the last admitted read. It is not a fresh balance after the
 * 575000 paid-once set, and it is not a settlement.
 * scopeFiniteRound does not sign or send. readyForMain stays false.
 */

import { executeFiniteCall } from "./finite-adapter.mjs";

export const HISTORICAL_DEPLOYMENT = Object.freeze({
  deployment: "7e8271a4",
  source: "0217bd22e9283b14722594faae102c44cd754aee",
  removed: true,
  finiteAtomic: "680000",
});

export const SOURCE_FACT = Object.freeze({
  deployment: "008468c8-3ff3-437c-b95d-6fb18e71fa5f",
  deploymentSucceededAt: "2026-12-11T15:32:34Z",
  source: "9a8d817f1176d484233b77d03cd8e89362957b1f",
  sourceBranch: "master",
  mergedPullRequest: 321,
  facilitator: "cdp",
  facilitatorUrl: "https://api.cdp.coinbase.com/platform/v2/x402",
  balanceAtomic: "722000",
  balanceAdmission: "last_read_until_fresh",
  ethAtomic: "0",
  unresolvedSends: 0,
  signedCalls: 0,
  paidCalls: 0,
  internalQaTokenPresent: true,
  balanceIsSettlement: false,
});

/** Present on 9a8d817. Not part of the already-authorized round. */
export const EXCLUDED_NEW_OFFERS = Object.freeze([
  { route: "/conformance/sep2127-audit", amountAtomic: "50000", price: "$0.05", required: ["url"] },
  { route: "/conformance/x402-budget-audit", amountAtomic: "50000", price: "$0.05", required: ["url"] },
]);

export const FACILITATOR = SOURCE_FACT.facilitatorUrl;
export const NETWORK = "eip155:8453";
export const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const PAY_TO = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";

const common = {
  method: "GET",
  network: NETWORK,
  asset: ASSET,
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  signatures: 1,
  automaticReplay: false,
  facilitator: FACILITATOR,
};

/**
 * Sixteen paid GETs with no receipt in the settled seven. Resources are the
 * deployed validator's required query, not catalog placeholders.
 * extract requires url (assertPublicHttpUrl). enrich requires domain or url
 * (public origin). scan requires repo (parseRepo). schemaforge requires site.
 */
export const UNPAID_ROUTES = Object.freeze([
  { id: "extract", amountAtomic: "5000", signer: "receive_only", required: ["url"], finite: false, reason: "paid_once_receive_only", resource: "https://agents.samedaydesk.com/extract?url=https%3A%2F%2Fsamedaydesk.com" },
  { id: "scan", amountAtomic: "200000", signer: "receive_only", required: ["repo"], finite: false, reason: "paid_once_receive_only", resource: "https://agents.samedaydesk.com/scan?repo=epistemedeus%2Fx402-url-extractor" },
  { id: "schemaforge", amountAtomic: "250000", signer: "receive_only", required: ["site"], finite: false, reason: "paid_once_receive_only", resource: "https://agents.samedaydesk.com/schemaforge?site=https%3A%2F%2Frefineaesthetics.com&vertical=med-spas&city=Austin" },
  { id: "enrich", amountAtomic: "50000", signer: "receive_only", required: ["domain"], finite: false, reason: "paid_once_receive_only", resource: "https://agents.samedaydesk.com/enrich?domain=stripe.com" },
  { id: "wallet-enrich", amountAtomic: "50000", signer: "receive_only", required: ["address"], finite: false, reason: "paid_once_receive_only", resource: "https://agents.samedaydesk.com/wallet-enrich?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  { id: "deep-audit", amountAtomic: "250000", signer: "admit", required: ["domain"], finite: false, reason: "exceeds_balance_after_explicit_subset", resource: "https://agents.samedaydesk.com/deep-audit?city=San+Francisco&domain=stripe.com&vertical=fintech" },
  { id: "morpho-position", amountAtomic: "20000", signer: "receive_only", required: ["address"], finite: false, reason: "paid_once_receive_only", resource: "https://agents.samedaydesk.com/defi/morpho-position?address=0x4352Cc849b33a936Ad93bB109aFDec1c89653b4f&shocks=-10%2C-20%2C-30" },
  { id: "morpho-protection", amountAtomic: "100000", signer: "admit", required: ["address"], finite: false, reason: "exceeds_balance_after_explicit_subset", resource: "https://agents.samedaydesk.com/defi/morpho-protection?address=0x4352Cc849b33a936Ad93bB109aFDec1c89653b4f&executionBufferBps=25&protectAgainstShockPct=-10&targetHealthFactor=1.25" },
  { id: "morpho-market-underwrite", amountAtomic: "250000", signer: "admit", required: ["marketId"], finite: false, reason: "exceeds_balance_after_explicit_subset", resource: "https://agents.samedaydesk.com/defi/morpho-market-underwrite?marketId=0xbd9754505799c229af1b85a02e4f5cda74603411ba7edb585025eefd7ef9e5f4" },
  { id: "morpho-preliquidation-replay", amountAtomic: "100000", signer: "admit", required: ["transactionHash"], finite: false, reason: "exceeds_balance_after_explicit_subset", resource: "https://agents.samedaydesk.com/defi/morpho-preliquidation-replay?transactionHash=0xa8d73ec64db7a9e801ab78956133db0799e54e1a9c4a58231cd31ec3b90d9dc6" },
  { id: "opportunity-preflight", amountAtomic: "50000", signer: "admit", required: ["rewardUsd", "hours", "hourlyCostUsd"], resource: "https://agents.samedaydesk.com/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4" },
  { id: "agent-discoverability-audit", amountAtomic: "50000", signer: "admit", required: ["origin", "intent"], resource: "https://agents.samedaydesk.com/distribution/agent-discoverability-audit?origin=https%3A%2F%2Fsamedaydesk.com&intent=extract%20a%20public%20web%20page%20into%20structured%20JSON" },
  { id: "settlement-proof", amountAtomic: "5000", signer: "admit", required: ["transactionHash", "recipient", "amountAtomic"], finite: false, reason: "required_query_exceeds_payment_header", resource: "https://agents.samedaydesk.com/commerce/settlement-proof" },
  { id: "solana-transaction-receipt", amountAtomic: "2000", signer: "admit", required: ["signature"], finite: false, reason: "signature_not_a_verified_public_transaction", resource: "https://agents.samedaydesk.com/chain/solana-transaction-receipt?mint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&signature=3CjY38avdggKZbKfu2BmFYN4MUTiiNX27c8dHzPW79PrAx3huB9Pa6AfwW6sT4biax3y22z8toyLzmjtCc2QGNZn" },
  { id: "careers-board", amountAtomic: "5000", signer: "receive_only", required: ["board"], finite: false, reason: "source_failure_receive_only", resource: "https://agents.samedaydesk.com/data/careers-board?board=acxiom" },
  { id: "gateway-payment-offer-preflight", amountAtomic: "5000", signer: "refuse", reason: "circle_domain", resource: "https://agents.samedaydesk.com/gateway/commerce/payment-offer-preflight" },
].map((row) => Object.freeze({ ...common, finite: row.finite !== false && row.signer === "admit", ...row })));

/**
 * Remaining unsigned calls after the paid-once set. Not a Main authorization.
 * Acxiom stays receive-only. LiveRamp's Ashby board answered HTTP 200 with jobs
 * and is not added as a finite request.
 */
export const USEFUL_FINITE_IDS = Object.freeze([
  "opportunity-preflight",
  "agent-discoverability-audit",
]);

export const PAID_ONCE_ATOMIC = "575000";
export const READY_FOR_MAIN = false;

export function atomicSum(rows) {
  return rows.reduce((sum, row) => sum + BigInt(row.amountAtomic), 0n).toString();
}

const SETTLED_PATHS = new Set([
  "/commerce/payment-offer-preflight",
  "/commerce/seller-integrity-audit",
  "/chain/transaction-receipt",
  "/commerce/contract-qualified-search",
  "/distribution/agent-surface-budget-audit",
  "/read",
  "/commerce/ein-intake-precheck",
]);

/**
 * Explicit useful subset. Gateway and the seven settled routes are absent.
 * The sum is checked against the balance. Order is not a spending rule.
 */
export function scopeFiniteRound(fact = SOURCE_FACT) {
  if (fact.balanceIsSettlement !== false) throw new Error("balance_is_not_a_settlement");
  if (fact.signedCalls !== 0 || fact.paidCalls !== 0) throw new Error("no_signature_or_payment");
  if (fact.unresolvedSends !== 0) throw new Error("unresolved_sends_present");
  if (fact.facilitator !== "cdp") throw new Error("facilitator_not_cdp");
  if (fact.balanceAdmission !== "last_read_until_fresh") throw new Error("balance_needs_fresh_admission");
  if (UNPAID_ROUTES.length !== 16) throw new Error("unpaid_route_count");
  const signerScope = UNPAID_ROUTES.filter((row) => row.signer === "admit");
  const refused = UNPAID_ROUTES.filter((row) => row.signer === "refuse");
  const receiveOnly = UNPAID_ROUTES.filter((row) => row.signer === "receive_only");
  if (atomicSum(receiveOnly.filter((row) => row.reason === "paid_once_receive_only")) !== PAID_ONCE_ATOMIC) {
    throw new Error("paid_once_total");
  }
  const finiteSubset = USEFUL_FINITE_IDS.map((id) => {
    const row = UNPAID_ROUTES.find((item) => item.id === id);
    if (!row || row.signer !== "admit" || row.finite !== true) throw new Error("finite_subset_route_missing");
    if (SETTLED_PATHS.has(new URL(row.resource).pathname)) throw new Error("settled_route_unpaid");
    return row;
  });
  const finiteAtomic = atomicSum(finiteSubset);
  if (BigInt(finiteAtomic) > BigInt(fact.balanceAtomic)) throw new Error("finite_subset_exceeds_balance");
  return {
    deployment: fact.deployment,
    deploymentSucceededAt: fact.deploymentSucceededAt,
    source: fact.source,
    historicalDeployment: HISTORICAL_DEPLOYMENT,
    signedCalls: 0,
    paidCalls: 0,
    excludedNewOffers: EXCLUDED_NEW_OFFERS,
    facilitator: fact.facilitator,
    balanceAtomic: fact.balanceAtomic,
    ethAtomic: fact.ethAtomic,
    balanceIsSettlement: false,
    unresolvedSends: 0,
    routes: UNPAID_ROUTES,
    routeCount: UNPAID_ROUTES.length,
    notYetSettledAtomic: atomicSum(UNPAID_ROUTES),
    signerScope,
    signerCount: signerScope.length,
    signerAtomic: atomicSum(signerScope),
    finiteSubset,
    finiteCount: finiteSubset.length,
    finiteAtomic,
    paidOnceAtomic: PAID_ONCE_ATOMIC,
    readyForMain: READY_FOR_MAIN,
    receiveOnly,
    refused,
    signatures: finiteSubset.length,
    automaticReplay: false,
  };
}

export function plan(fact = SOURCE_FACT) {
  const scope = scopeFiniteRound(fact);
  return {
    calls: scope.finiteSubset,
    callCount: scope.finiteCount,
    eligibleAtomic: scope.finiteAtomic,
    signerAtomic: scope.signerAtomic,
    notYetSettledAtomic: scope.notYetSettledAtomic,
    settledAtomic: "618000",
    settledReplay: false,
    balanceIsSettlement: false,
  };
}

export async function execute(input) {
  const scope = scopeFiniteRound(input?.sourceFact || SOURCE_FACT);
  const call = scope.finiteSubset.find((row) => row.resource === input?.requestUrl);
  if (!call) throw new Error("outside_finite_subset");
  if (call.amountAtomic !== String(input.expectedAmountAtomic)) throw new Error("finite_route_amount_drift");
  return executeFiniteCall(input);
}

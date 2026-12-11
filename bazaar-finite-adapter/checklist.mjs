/**
 * Sixteen unpaid GET routes, the signer subset, and the balance prefix.
 * 722000 atomic is the current payer balance. It is not a settlement.
 * scopeFiniteRound does not sign or send. executeFiniteCall does that only
 * when Main passes the existing signer.
 */

import { executeFiniteCall } from "./finite-adapter.mjs";

export const SOURCE_FACT = Object.freeze({
  deployment: "7e8271a4",
  source: "0217bd22e9283b14722594faae102c44cd754aee",
  facilitator: "cdp",
  facilitatorUrl: "https://api.cdp.coinbase.com/platform/v2/x402",
  balanceAtomic: "722000",
  ethAtomic: "0",
  unresolvedSends: 0,
  internalQaTokenPresent: true,
  balanceIsSettlement: false,
});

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

/** Manifest order of the 16 paid GETs with no receipt in the seven-route round. */
export const UNPAID_ROUTES = Object.freeze([
  { id: "extract", amountAtomic: "5000", signer: "admit", resource: "https://agents.samedaydesk.com/extract?url=https%3A%2F%2Fexample.com" },
  { id: "scan", amountAtomic: "200000", signer: "admit", resource: "https://agents.samedaydesk.com/scan?repo=owner%2Fname" },
  { id: "schemaforge", amountAtomic: "250000", signer: "admit", resource: "https://agents.samedaydesk.com/schemaforge?city=Austin&site=https%3A%2F%2Fexample-clinic.com&vertical=med-spas" },
  { id: "enrich", amountAtomic: "50000", signer: "admit", resource: "https://agents.samedaydesk.com/enrich?domain=stripe.com" },
  { id: "wallet-enrich", amountAtomic: "50000", signer: "admit", resource: "https://agents.samedaydesk.com/wallet-enrich?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  { id: "deep-audit", amountAtomic: "250000", signer: "admit", resource: "https://agents.samedaydesk.com/deep-audit?city=San+Francisco&domain=stripe.com&vertical=fintech" },
  { id: "morpho-position", amountAtomic: "20000", signer: "admit", resource: "https://agents.samedaydesk.com/defi/morpho-position?address=0x4352Cc849b33a936Ad93bB109aFDec1c89653b4f&shocks=-10%2C-20%2C-30" },
  { id: "morpho-protection", amountAtomic: "100000", signer: "admit", resource: "https://agents.samedaydesk.com/defi/morpho-protection?address=0x4352Cc849b33a936Ad93bB109aFDec1c89653b4f&executionBufferBps=25&protectAgainstShockPct=-10&targetHealthFactor=1.25" },
  { id: "morpho-market-underwrite", amountAtomic: "250000", signer: "admit", resource: "https://agents.samedaydesk.com/defi/morpho-market-underwrite?marketId=0xbd9754505799c229af1b85a02e4f5cda74603411ba7edb585025eefd7ef9e5f4" },
  { id: "morpho-preliquidation-replay", amountAtomic: "100000", signer: "admit", resource: "https://agents.samedaydesk.com/defi/morpho-preliquidation-replay?transactionHash=0xa8d73ec64db7a9e801ab78956133db0799e54e1a9c4a58231cd31ec3b90d9dc6" },
  { id: "opportunity-preflight", amountAtomic: "50000", signer: "admit", resource: "https://agents.samedaydesk.com/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4" },
  { id: "agent-discoverability-audit", amountAtomic: "50000", signer: "admit", resource: "https://agents.samedaydesk.com/distribution/agent-discoverability-audit" },
  { id: "settlement-proof", amountAtomic: "5000", signer: "admit", resource: "https://agents.samedaydesk.com/commerce/settlement-proof" },
  { id: "solana-transaction-receipt", amountAtomic: "2000", signer: "admit", resource: "https://agents.samedaydesk.com/chain/solana-transaction-receipt?mint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&signature=3CjY38avdggKZbKfu2BmFYN4MUTiiNX27c8dHzPW79PrAx3huB9Pa6AfwW6sT4biax3y22z8toyLzmjtCc2QGNZn" },
  { id: "careers-board", amountAtomic: "5000", signer: "admit", resource: "https://agents.samedaydesk.com/data/careers-board?board=acxiom" },
  { id: "gateway-payment-offer-preflight", amountAtomic: "5000", signer: "refuse", reason: "circle_domain_relative_resource", resource: "https://agents.samedaydesk.com/gateway/commerce/payment-offer-preflight" },
].map((row) => Object.freeze({ ...common, ...row })));

export function atomicSum(rows) {
  return rows.reduce((sum, row) => sum + BigInt(row.amountAtomic), 0n).toString();
}

/**
 * Ordered prefix. The next signer-admitted amount that does not fit stops the
 * round. Later smaller routes are not pulled forward. Gateway is never a call.
 */
export function scopeFiniteRound(fact = SOURCE_FACT) {
  if (fact.balanceIsSettlement !== false) throw new Error("balance_is_not_a_settlement");
  if (fact.unresolvedSends !== 0) throw new Error("unresolved_sends_present");
  if (fact.facilitator !== "cdp") throw new Error("facilitator_not_cdp");
  const signerScope = UNPAID_ROUTES.filter((row) => row.signer === "admit");
  const refused = UNPAID_ROUTES.filter((row) => row.signer !== "admit");
  const balance = BigInt(fact.balanceAtomic);
  const balanceScope = [];
  let spent = 0n;
  for (const row of signerScope) {
    const amount = BigInt(row.amountAtomic);
    if (spent + amount > balance) break;
    balanceScope.push(row);
    spent += amount;
  }
  return {
    deployment: fact.deployment,
    source: fact.source,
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
    balanceScope,
    balanceCount: balanceScope.length,
    balanceAtomicScope: spent.toString(),
    refused,
    signatures: balanceScope.length,
    automaticReplay: false,
  };
}

export function plan(fact = SOURCE_FACT) {
  const scope = scopeFiniteRound(fact);
  return {
    calls: scope.balanceScope,
    callCount: scope.balanceCount,
    eligibleAtomic: scope.balanceAtomicScope,
    signerAtomic: scope.signerAtomic,
    notYetSettledAtomic: scope.notYetSettledAtomic,
    settledAtomic: "43000",
    settledReplay: false,
    balanceIsSettlement: false,
  };
}

export async function execute(input) {
  const scope = scopeFiniteRound(input?.sourceFact || SOURCE_FACT);
  const call = scope.balanceScope.find((row) => row.resource === input?.requestUrl);
  if (!call) throw new Error("outside_balance_scope");
  if (call.amountAtomic !== String(input.expectedAmountAtomic)) throw new Error("finite_route_amount_drift");
  return executeFiniteCall(input);
}

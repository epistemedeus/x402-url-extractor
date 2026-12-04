import { createHash } from "node:crypto";
import { knownPaymentClass, paidHttpWalletBinding } from "./commerce-events.mjs";
import { BASE_USDC } from "./settlement-proof.mjs";

const MAX_FINALITY_RECEIPTS = 256;

function proofIndex(receipts, source, start, end) {
  const byDigest = new Map();
  if (!/^[a-f0-9]{40}$/.test(source || "") || !Array.isArray(receipts) || receipts.length > MAX_FINALITY_RECEIPTS) return byDigest;
  for (const receipt of receipts) {
    // Already received by Pilot's private merchant reader. The caller of
    // this local projection owns its receipt file and source admission.
    const data = receipt?.data;
    if (receipt?.schema !== "pilot.merchant-read-receipt.v1" || receipt.mode !== "original"
      || receipt.state !== "received" || receipt.source !== source || receipt.start !== start || receipt.end !== end
      || receipt.readOnly !== true || receipt.observationEffect !== "none" || receipt.signer !== false || receipt.payment !== false
      || typeof receipt.referenceDigest !== "string" || !/^[a-f0-9]{64}$/.test(receipt.referenceDigest)
      || data?.schema !== "pilot.merchant-read.v1" || data.source !== source || data.mode !== "original"
      || data.window?.start !== start || data.window?.end !== end || data.window?.exhaustive !== false
      || data.status !== "received" || data.reason !== "original_received"
      || data.join?.state !== "exact" || data.join?.count !== 1 || data.report?.violations !== 0
      || data.chain?.state !== "verified" || data.chain?.finality !== "finalized"
      || data.replay?.state !== "received" || data.replay?.records !== 1
      || !knownPaymentClass(data.replay.paymentClass)
      || !["matched_request_pseudonym", "onchain_only"].includes(data.replay.continuity)) continue;
    const stamp = { payerClass: data.replay.paymentClass, continuity: data.replay.continuity };
    const prior = byDigest.get(receipt.referenceDigest);
    if (prior === undefined) byDigest.set(receipt.referenceDigest, stamp);
    else if (prior && (prior.payerClass !== stamp.payerClass || prior.continuity !== stamp.continuity)) {
      byDigest.set(receipt.referenceDigest, null);
    }
  }
  return byDigest;
}

export function summarizeAttributionCohorts(candidates, events, { receipts, source, start, end }) {
  const proofs = proofIndex(receipts, source, start, end);
  const originals = new Map();
  const byRef = new Map();
  if (proofs.size) {
    const candidateIds = new Set(candidates.map(({ settlement }) => settlement.sourceEventId));
    const candidateRefs = new Set(candidates.map(({ settlement }) => settlement.settlementReference));
    for (const event of events) {
      const ref = typeof event?.settlementReference === "string" ? event.settlementReference.toLowerCase() : null;
      if (candidateRefs.has(ref) && event.result === "paid_success") byRef.set(ref, (byRef.get(ref) || 0) + 1);
      if (candidateIds.has(event?.id)) originals.set(event.id, originals.has(event.id) ? null : event);
    }
  }
  const cohorts = new Map();
  const usedReferences = new Set();
  const usedIds = new Set();
  let withheld = proofs.size ? 0 : candidates.length;
  for (const { settlement, paid } of proofs.size ? candidates : []) {
    const { settlementReference: reference, sourceEventId: id, paymentClass, network, asset, amountAtomic } = settlement;
    const original = originals.get(id);
    const proof = proofs.get(createHash("sha256").update(reference).digest("hex"));
    if (!proof || !original || byRef.get(reference) !== 1
      || usedReferences.has(reference) || usedIds.has(id) || proof.payerClass !== paymentClass
      || original.result !== "paid_success" || original.replayed === true
      || original.settlementReference?.toLowerCase() !== reference || original.route !== settlement.route
      || original.paymentProtocol !== settlement.protocol || original.ts !== settlement.sourceEventTimestamp
      || network !== "eip155:8453" || typeof asset !== "string" || asset.toLowerCase() !== BASE_USDC.toLowerCase()
      || !/^[1-9]\d{0,77}$/.test(amountAtomic)
      || original.settlementAmountAtomic !== amountAtomic || original.settlementNetwork !== network
      || typeof original.settlementCurrency !== "string" || original.settlementCurrency.toLowerCase() !== asset.toLowerCase()) {
      withheld++;
      continue;
    }
    usedReferences.add(reference);
    usedIds.add(id);
    const clientFamily = paid?.clientFamily || null;
    const unit = asset.toLowerCase();
    const key = JSON.stringify([network, unit, paymentClass, clientFamily]);
    if (!cohorts.has(key)) cohorts.set(key, { network, asset: unit, paymentClass, clientFamily,
      settlements: 0, grossAtomic: 0n, unboundWalletSettlements: 0, wallets: new Map() });
    const cohort = cohorts.get(key);
    const wallet = proof.continuity === "matched_request_pseudonym" ? paidHttpWalletBinding(original) : null;
    cohort.settlements++;
    cohort.grossAtomic += BigInt(amountAtomic);
    if (wallet) {
      const scope = wallet.epoch + ":" + wallet.payer;
      cohort.wallets.set(scope, (cohort.wallets.get(scope) || 0) + 1);
    } else {
      cohort.unboundWalletSettlements++;
    }
  }
  return {
    schema: "pilot_attr_v1",
    population: "bounded_finalized_ordinary_delivery_joins",
    finality: proofs.size ? "received_for_supplied_references" : "not_received",
    refundCoverage: "no_canonical_refund_join",
    lifetimeValue: null,
    netAtomic: null,
    withheld,
    cohorts: [...cohorts].sort(([a], [b]) => a.localeCompare(b)).map(([, { wallets, grossAtomic, ...data }]) => ({
      ...data, grossAtomic: grossAtomic.toString(), unit: "asset_atomic",
      boundedWalletPseudonyms: wallets.size, repeatWalletPseudonyms: [...wallets.values()].filter(count => count > 1).length,
    })),
  };
}

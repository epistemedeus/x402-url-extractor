import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { assertPublicHttpUrl } from "../extract-batch-c1/url-guard.mjs";
import { admitIndexingEcho, authorizeFiniteCall, readExtensionResponses, recoverHeaderChallenge, recoverUnknownSend, selectFiniteRoute, SETTLED_PATHS } from "./finite-adapter.mjs";
import { SOURCE_FACT, UNPAID_ROUTES, execute, plan, scopeFiniteRound } from "./checklist.mjs";
import { beginOwnerCanaryAttempt, recordOwnerCanarySend } from "./owner-canary-attempt.mjs";

const JOURNAL_SHA = "5aff5554b9121d2be601eb1c0dd82f08f1c308aa13400b55e3d34f26efbe3d65";
const challenge = {
  x402Version: 2,
  resource: { url: UNPAID_ROUTES[0].resource },
  accepts: [{
    scheme: "exact",
    network: "eip155:8453",
    amount: "5000",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    payTo: "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
  }],
  extensions: { bazaar: { info: { input: { type: "http", method: "GET", queryParams: { url: "https://example.com" } } } } },
};

test("journal bytes stay the enrolled unknown-send journal", () => {
  const bytes = readFileSync(new URL("./owner-canary-attempt.mjs", import.meta.url));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), JOURNAL_SHA);
});

test("route input keeps the absolute request and refuses a relative or over-timeout challenge", () => {
  const selected = selectFiniteRoute({
    requestUrl: challenge.resource.url,
    paymentRequired: challenge,
    expectedAmountAtomic: "5000",
  });
  assert.equal(selected.signatures, 0);
  assert.equal(selected.resource, challenge.resource.url);
  assert.throws(() => selectFiniteRoute({
    requestUrl: "https://agents.samedaydesk.com/gateway/commerce/payment-offer-preflight",
    paymentRequired: {
      ...challenge,
      resource: { url: "/gateway/commerce/payment-offer-preflight" },
      accepts: [{ ...challenge.accepts[0], maxTimeoutSeconds: 604900 }],
    },
    expectedAmountAtomic: "5000",
  }), /finite_route_url_not_canonical|finite_route_resource_not_absolute_request|finite_route_timeout/);
});

test("indexing echo admits resource plus bazaar and stores no signature", () => {
  const payload = {
    x402Version: 2,
    resource: { url: challenge.resource.url },
    extensions: { bazaar: structuredClone(challenge.extensions.bazaar) },
    payload: { signature: "0xsecret" },
  };
  const admitted = admitIndexingEcho({ payload, challenge, requestUrl: challenge.resource.url });
  assert.equal(admitted.bazaarPropagated, true);
  assert.equal(admitted.signatureStored, false);
  assert.equal(JSON.stringify(admitted).includes("0xsecret"), false);
  assert.throws(() => admitIndexingEcho({
    payload: { ...payload, resource: undefined },
    challenge,
    requestUrl: challenge.resource.url,
  }), /resource_not_propagated/);
  assert.throws(() => admitIndexingEcho({
    payload: { ...payload, extensions: {} },
    challenge,
    requestUrl: challenge.resource.url,
  }), /bazaar_extension_not_propagated/);
});

test("extension responses keep processing, success, and rejectedReason", () => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
  assert.deepEqual(readExtensionResponses({}), { submitted: false, status: null, rejectedReason: null });
  assert.equal(readExtensionResponses({ "EXTENSION-RESPONSES": encode({ bazaar: { status: "processing" } }) }).status, "processing");
  assert.equal(readExtensionResponses({ "extension-responses": encode({ bazaar: { status: "success" } }) }).status, "success");
  assert.equal(readExtensionResponses({
    "extension-responses": encode({ bazaar: { status: "rejected", rejectedReason: "info failed schema validation" } }),
  }).rejectedReason, "info failed schema validation");
  assert.throws(() => readExtensionResponses({
    "extension-responses": encode({ bazaar: { status: "rejected" } }),
  }), /rejected_reason_required/);
});

test("unknown send is receive-only and the journal refuses a second send", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "finite-unknown-"));
  try {
    const purposeId = "adapter-unknown-send-01";
    const started = beginOwnerCanaryAttempt({
      purposeId,
      attemptDir: dir,
      target: challenge.resource.url,
      network: "eip155:8453",
      asset: challenge.accepts[0].asset,
      amountAtomic: "5000",
      recipient: challenge.accepts[0].payTo,
      challengeDigest: "a".repeat(64),
    });
    const sendPath = recordOwnerCanarySend({ attemptPath: started.attemptPath });
    const sendJournal = JSON.parse(readFileSync(sendPath, "utf8"));
    let sends = 0;
    const recovery = recoverUnknownSend(sendJournal);
    assert.deepEqual(recovery, {
      action: "receive_only",
      replay: false,
      automaticReplay: false,
      purposeId,
    });
    assert.equal(sends, 0);
    assert.throws(() => recordOwnerCanarySend({ attemptPath: started.attemptPath }), /EEXIST|exists/);
    assert.throws(() => recoverUnknownSend({ ...sendJournal, state: "paid_response_received" }), /unknown_send_journal_required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function held(overrides = {}) {
  return {
    balanceAtomic: SOURCE_FACT.balanceAtomic,
    balanceReadAt: "2026-12-11T14:45:00.000Z",
    now: Date.parse("2026-12-11T14:45:00.000Z"),
    purposeId: "scope-extract-call-01",
    receiptSigner: "0x299418332bC95c6Cd0122f63A271a04365314902",
    walletFile: "/main/held/wallet.json",
    internalToken: "a".repeat(32),
    requestUrl: UNPAID_ROUTES[0].resource,
    paymentRequired: challenge,
    expectedAmountAtomic: "5000",
    lockChallenge: () => ({ schemaDigest: "b".repeat(64) }),
    outstandingUnknownSends: [],
    sourceFact: SOURCE_FACT,
    ...overrides,
  };
}

test("explicit useful subset stays inside 722000 and drops placeholders", () => {
  const scope = scopeFiniteRound();
  assert.equal(scope.routeCount, 16);
  assert.equal(scope.notYetSettledAtomic, "1392000");
  assert.equal(scope.signerCount, 8);
  assert.equal(scope.signerAtomic, "807000");
  assert.equal(scope.finiteCount, 2);
  assert.equal(scope.finiteAtomic, "100000");
  assert.equal(scope.paidOnceAtomic, "575000");
  assert.equal(scope.readyForMain, false);
  assert.equal(BigInt(scope.finiteAtomic) <= BigInt(scope.balanceAtomic), true);
  assert.deepEqual(scope.finiteSubset.map((row) => row.id), [
    "opportunity-preflight", "agent-discoverability-audit",
  ]);
  assert.deepEqual(scope.receiveOnly.filter((row) => row.reason === "paid_once_receive_only").map((row) => row.id), [
    "extract", "scan", "schemaforge", "enrich", "wallet-enrich", "morpho-position",
  ]);
  assert.equal(scope.receiveOnly.find((row) => row.id === "careers-board").reason, "source_failure_receive_only");
  assert.equal(scope.refused.map((row) => row.id).join(","), "gateway-payment-offer-preflight");
  const joined = scope.routes.map((row) => row.resource).join(" ");
  assert.equal(joined.includes("owner/name") || joined.includes("example-clinic.com") || joined.includes("example.com"), false);
  assert.equal(scope.finiteSubset.some((row) => SETTLED_PATHS.has(new URL(row.resource).pathname)), false);
  assert.equal(plan().settledAtomic, "618000");
  assert.equal(scope.balanceIsSettlement, false);
  assert.equal(scope.deployment, "008468c8-3ff3-437c-b95d-6fb18e71fa5f");
  assert.equal(scope.source, "9a8d817f1176d484233b77d03cd8e89362957b1f");
  assert.equal(scope.historicalDeployment.removed, true);
  assert.equal(scope.historicalDeployment.deployment, "7e8271a4");
  assert.equal(scope.signedCalls, 0);
  assert.equal(scope.paidCalls, 0);
  assert.equal(scope.excludedNewOffers.map((row) => row.route).join(","), "/conformance/sep2127-audit,/conformance/x402-budget-audit");
  assert.equal(scope.routes.some((row) => row.resource.includes("/conformance/")), false);
  assert.equal(scope.finiteSubset.some((row) => row.resource.includes("/conformance/")), false);
});

function opportunityHeld(overrides = {}) {
  const row = UNPAID_ROUTES.find((item) => item.id === "opportunity-preflight");
  return held({
    requestUrl: row.resource,
    expectedAmountAtomic: row.amountAtomic,
    paymentRequired: {
      ...challenge,
      resource: { url: row.resource },
      accepts: [{ ...challenge.accepts[0], amount: row.amountAtomic }],
    },
    ...overrides,
  });
}

test("existing signer is called once only inside the remaining unsigned subset", async () => {
  const row = UNPAID_ROUTES.find((item) => item.id === "opportunity-preflight");
  let calls = 0;
  const ran = await execute(opportunityHeld({
    runOwnerCanary: async ({ env }) => {
      calls += 1;
      assert.equal(env.OWNER_CANARY_URL, row.resource);
      assert.equal(env.OWNER_CANARY_EXPECTED_AMOUNT_ATOMIC, "50000");
      return { paymentSigned: false, paymentSent: false };
    },
  }));
  assert.equal(calls, 1);
  assert.equal(ran.result.paymentSigned, false);
  assert.equal(ran.replay, false);
  await assert.rejects(() => execute(held({
    requestUrl: UNPAID_ROUTES.find((item) => item.id === "deep-audit").resource,
    expectedAmountAtomic: "250000",
  })), /outside_finite_subset/);
  await assert.rejects(() => execute(held()), /outside_finite_subset/);
  await assert.rejects(() => execute(opportunityHeld()), /existing_signer_required/);
});

test("settled routes, wrong money, unknown sends, and Circle stay refused", () => {
  const readUrl = "https://agents.samedaydesk.com/read?url=https%3A%2F%2Fexample.com";
  assert.throws(() => authorizeFiniteCall(held({
    requestUrl: readUrl,
    paymentRequired: { ...challenge, resource: { url: readUrl } },
  })), /settled_route_unpaid/);
  const extractUrl = UNPAID_ROUTES.find((row) => row.id === "extract").resource;
  assert.throws(() => authorizeFiniteCall(held({
    requestUrl: extractUrl,
    paymentRequired: { ...challenge, resource: { url: extractUrl } },
  })), /settled_route_unpaid/);
  const careersUrl = UNPAID_ROUTES.find((row) => row.id === "careers-board").resource;
  assert.throws(() => authorizeFiniteCall(held({
    requestUrl: careersUrl,
    expectedAmountAtomic: "5000",
    paymentRequired: { ...challenge, resource: { url: careersUrl } },
  })), /receive_only_source_failure/);
  assert.throws(() => authorizeFiniteCall(opportunityHeld({
    paymentRequired: {
      ...opportunityHeld().paymentRequired,
      accepts: [{ ...opportunityHeld().paymentRequired.accepts[0], payTo: "0x0000000000000000000000000000000000000001" }],
    },
  })), /finite_route_offer_destination/);
  assert.throws(() => authorizeFiniteCall(opportunityHeld({ expectedAmountAtomic: "1" })), /finite_route_amount_drift/);
  assert.throws(() => authorizeFiniteCall(opportunityHeld({
    outstandingUnknownSends: [{ state: "settlement_unknown", schemaVersion: "samedaydesk.owner-canary-send.v1" }],
  })), /unknown_send_receive_only/);
  assert.throws(() => selectFiniteRoute({
    requestUrl: "https://agents.samedaydesk.com/gateway/commerce/payment-offer-preflight",
    expectedAmountAtomic: "5000",
    paymentRequired: {
      ...challenge,
      resource: { url: "https://agents.samedaydesk.com/gateway/commerce/payment-offer-preflight" },
      accepts: [{ ...challenge.accepts[0], extra: { name: "GatewayWalletBatched", version: "1" }, maxTimeoutSeconds: 300 }],
    },
  }), /finite_route_eip712_domain/);
});

function parseRepoFromDeployedSource(input) {
  const source = readFileSync(new URL("../scan.mjs", import.meta.url), "utf8");
  const start = source.indexOf("export function parseRepo");
  const end = source.indexOf("\nasync function gh");
  return new Function(`${source.slice(start, end).replace("export function parseRepo", "function parseRepo")}\nreturn parseRepo;`)()(input);
}

test("finite inputs match the deployed required validators", () => {
  const byId = Object.fromEntries(UNPAID_ROUTES.map((row) => [row.id, row]));
  assert.equal(assertPublicHttpUrl("https://samedaydesk.com").protocol, "https:");
  assert.equal(assertPublicHttpUrl("https://stripe.com").hostname, "stripe.com");
  assert.equal(assertPublicHttpUrl("https://refineaesthetics.com").protocol, "https:");
  assert.deepEqual(parseRepoFromDeployedSource("epistemedeus/x402-url-extractor"), {
    owner: "epistemedeus", repo: "x402-url-extractor", ref: null,
  });
  assert.equal(byId.extract.required.join(","), "url");
  assert.equal(byId.enrich.required.join(","), "domain");
  assert.equal(byId.scan.required.join(","), "repo");
  assert.equal(byId.schemaforge.required.join(","), "site");
  assert.match(byId.extract.resource, /url=https%3A%2F%2Fsamedaydesk\.com$/);
  assert.match(byId.enrich.resource, /domain=stripe\.com$/);
  assert.match(byId.scan.resource, /repo=epistemedeus%2Fx402-url-extractor$/);
  assert.match(byId.schemaforge.resource, /site=https%3A%2F%2Frefineaesthetics\.com/);
});

test("header recovery keeps the payable 402 and drops the 503 example", () => {
  const bare = "https://agents.samedaydesk.com/distribution/agent-discoverability-audit";
  const recovered = recoverHeaderChallenge([
    { requestUrl: `${bare}?origin=https%3A%2F%2Fagents.samedaydesk.com&intent=too-long`, httpStatus: 503, code: "payment_offer_header_budget" },
    { requestUrl: bare, httpStatus: 402, paymentRequired: { ...challenge, resource: { url: bare } } },
  ]);
  assert.equal(recovered.requestUrl, bare);
  assert.equal(recovered.ignoredHeaderBudget.length, 1);
});

test("corrected policy locks the measured challenges and still refuses amount drift", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "finite-policy-"));
  try {
    cpSync(new URL("./owner-canary-policy.mjs", import.meta.url), path.join(dir, "owner-canary-policy.mjs"));
    symlinkSync("/tmp/bazaar-recon/policy-deps/node_modules", path.join(dir, "node_modules"));
    const { lockOwnerCanaryChallenge } = await import(pathToFileURL(path.join(dir, "owner-canary-policy.mjs")).href);
    const root = new URL("./originals/challenges/", import.meta.url);
    const names = [
      "exact-defi-morpho-position.json",
      "exact-defi-morpho-protection.json",
      "example-work-opportunity-preflight.json",
      "bare-distribution-agent-discoverability-audit.json",
      "bare-commerce-settlement-proof.json",
      "exact-chain-solana-transaction-receipt.json",
      "live-work-opportunity-preflight.json",
      "live-distribution-agent-discoverability-audit.json",
    ];
    for (const name of names) {
      const pr = JSON.parse(readFileSync(new URL(name, root), "utf8"));
      const offer = pr.accepts[0];
      const locked = lockOwnerCanaryChallenge({
        paymentRequired: pr,
        target: pr.resource.url,
        expectedAsset: offer.asset,
        expectedAmountAtomic: String(offer.amount),
        expectedRecipient: offer.payTo,
        expectedTimeoutSeconds: offer.maxTimeoutSeconds,
      });
      assert.match(locked.schemaDigest, /^[a-f0-9]{64}$/);
      assert.throws(() => lockOwnerCanaryChallenge({
        paymentRequired: pr,
        target: pr.resource.url,
        expectedAsset: offer.asset,
        expectedAmountAtomic: "1",
        expectedRecipient: offer.payTo,
        expectedTimeoutSeconds: offer.maxTimeoutSeconds,
      }), /amount drifted/);
    }
    const gateway = JSON.parse(readFileSync(new URL("exact-gateway-commerce-payment-offer-preflight.json", root), "utf8"));
    assert.throws(() => lockOwnerCanaryChallenge({
      paymentRequired: gateway,
      target: gateway.resource.url,
      expectedAsset: gateway.accepts[0].asset,
      expectedAmountAtomic: gateway.accepts[0].amount,
      expectedRecipient: gateway.accepts[0].payTo,
      expectedTimeoutSeconds: gateway.accepts[0].maxTimeoutSeconds,
    }), /absolute URL/);
    const liveOpportunity = JSON.parse(readFileSync(new URL("live-work-opportunity-preflight.json", root), "utf8"));
    const driftedHost = structuredClone(liveOpportunity);
    driftedHost.resource.url = liveOpportunity.resource.url.replace("https://agents.samedaydesk.com", "https://evil.example");
    assert.throws(() => lockOwnerCanaryChallenge({
      paymentRequired: driftedHost,
      target: driftedHost.resource.url,
      expectedAsset: liveOpportunity.accepts[0].asset,
      expectedAmountAtomic: String(liveOpportunity.accepts[0].amount),
      expectedRecipient: liveOpportunity.accepts[0].payTo,
      expectedTimeoutSeconds: liveOpportunity.accepts[0].maxTimeoutSeconds,
    }), /owned internal-token origin/);
    const driftedDomain = structuredClone(liveOpportunity);
    driftedDomain.accepts = [{ ...liveOpportunity.accepts[0], extra: { ...liveOpportunity.accepts[0].extra, name: "GatewayWalletBatched" } }];
    assert.throws(() => lockOwnerCanaryChallenge({
      paymentRequired: driftedDomain,
      target: liveOpportunity.resource.url,
      expectedAsset: liveOpportunity.accepts[0].asset,
      expectedAmountAtomic: String(liveOpportunity.accepts[0].amount),
      expectedRecipient: liveOpportunity.accepts[0].payTo,
      expectedTimeoutSeconds: liveOpportunity.accepts[0].maxTimeoutSeconds,
    }), /EIP-712 domain drifted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

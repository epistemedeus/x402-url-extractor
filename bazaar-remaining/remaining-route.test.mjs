import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  ALREADY_PAID,
  ALREADY_PAID_ATOMIC,
  B064_POLICY,
  CANDIDATE_POLICY,
  HISTORICAL_CAREERS,
  MAIN_BINDINGS,
  countReceipts,
  paidBeforeOriginal,
} from "./remaining-route.mjs";
import { receiveDirectory } from "./receive-approved.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const route = path.join(here, "remaining-route.mjs");
const admissionBase = JSON.parse(readFileSync(path.join(here, "remaining-admission.json"), "utf8"));
const root = mkdtempSync(path.join(tmpdir(), "bazaar-remaining-"));
const logs = [];
let serial = 0;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const ORIGINAL_PAID = {
  at: "2026-12-11T15:56:33.669Z",
  deployment: "008468c8-3ff3-437c-b95d-6fb18e71fa5f",
  source: "9a8d817f1176d484233b77d03cd8e89362957b1f",
  target: "https://agents.samedaydesk.com/extract?url=https%3A%2F%2Fsamedaydesk.com",
  amountAtomic: "5000",
  state: "paid_response_received",
  signedReceiptVerified: true,
  receiptTransactionBound: true,
  chainTransferVerified: false,
  usefulDeliveryVerified: false,
  httpStatus: 200,
  bodySha256: "ac8b8f5775d9d009006a9c2ec45f7dbbd7fcb280386fb3fd29e871b29859dfc0",
  bodyBytes: 7962,
  transaction: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};
const ORIGINAL_CHAIN = {
  at: "2026-12-11T15:58:20.503Z",
  transaction: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  amountAtomic: "5000",
  payer: "0x1111111111111111111111111111111111111111",
  payee: "0x8904df3de6dfee6a7c8cc38619d2f17806213cee",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  network: "eip155:8453",
  chainTransferVerified: true,
  uniqueMatchingTransfers: 1,
  originalSendNonceSaved: false,
  nonceComparison: "not claimed; original wrapper did not persist nonce",
  block: "69071090",
  finalizedBlock: "69067286",
  finalized: false,
  usefulDeliveryVerified: true,
  requestedUrl: "https://samedaydesk.com/",
  resultUrl: "https://samedaydesk.com/",
  resultTextBytes: 1209,
  internalQa: true,
  outsideDemand: false,
  additionalSignedTransports: 0,
  indexing: "not yet received; do not pay again",
};
const ORIGINAL_FINAL = {
  ...ORIGINAL_CHAIN,
  finalizedBlock: "69153722",
  finalized: true,
};
const ROW_AMOUNTS = {
  "opportunity-preflight": "50000",
  "agent-discoverability-audit": "50000",
  "careers-board-liveramp": "5000",
};
const b064File = path.join(root, "policy-b064.mjs");
writeFileSync(b064File, execFileSync("git", ["-C", repo, "cat-file", "blob", "7c22c884d3cf93f06ec1306855dc97c88c59a044"]));
const candidateFile = path.join(repo, "bazaar-finite-adapter", "owner-canary-policy.mjs");
assert.equal(sha256(readFileSync(b064File)), B064_POLICY);
assert.equal(sha256(readFileSync(candidateFile)), CANDIDATE_POLICY);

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

writeFileSync(path.join(root, "round.mjs"), `import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
const trace = (event) => appendFileSync(process.env.TRACE, event + "\\n");
export const NETWORK = "eip155:8453";
export const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const pins = {
  payer: "0x6e031d550e5d2ee9b2ee3518ac823000f4c2b54b",
  recipient: "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
  receiptSigner: "0x299418332bC95c6Cd0122f63A271a04365314902",
};
const historical = ${JSON.stringify(join)};
export function commitments() {
  trace("commitments");
  if (process.env.SCENARIO === "unresolved") return { unresolved: [{ id: "other-signed-attempt" }], knownNoSettlement: [] };
  if (process.env.SCENARIO === "nojoin") return { unresolved: [], knownNoSettlement: [] };
  return { unresolved: [], knownNoSettlement: [historical], liveCommitmentAtomic: "0" };
}
export function codeState(expected) {
  trace("code-state");
  const digest = createHash("sha256").update(readFileSync(process.env.POLICY_FILE)).digest("hex");
  if (digest !== expected) throw new Error("enrolled_policy_hash_changed");
  return { "owner-canary-policy.mjs": digest };
}
export function balance() {
  trace("balance");
  return { at: new Date().toISOString(), usdcAtomic: "147000", adequate: true, walletRead: false };
}
export function scopedPayer() {
  trace("scoped-payer");
  return { walletFile: process.env.WALLET_FILE, safe: { payer: pins.payer, network: NETWORK, walletLoaded: false } };
}
`);

writeFileSync(path.join(root, "provider.mjs"), `import { appendFileSync } from "node:fs";
const trace = (event) => appendFileSync(process.env.TRACE, event + "\\n");
const token = "injected-transport-token-not-a-key";
export async function readDeployment() {
  trace("provider-deployment");
  return {
    id: process.env.LIVE_DEPLOYMENT,
    status: "SUCCESS",
    facilitator: "cdp",
    meta: { commitHash: process.env.LIVE_SOURCE },
    internalToken: token,
    payerClass: "internal",
  };
}
export async function readQuote(row) {
  trace("provider-quote");
  const quote = {
    target: row.resource,
    amountAtomic: row.amountAtomic,
    payTo: "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    network: "eip155:8453",
    scheme: "exact",
    extra: { name: "USD Coin", version: "2" },
    maxTimeoutSeconds: 300,
    source: process.env.LIVE_SOURCE,
    deployment: process.env.LIVE_DEPLOYMENT,
    schemaKeys: ["type", "properties", "required"],
    schemaPatterns: [],
    walletAccessed: false,
    paymentSigned: false,
    paymentSent: false,
  };
  if (process.env.QUOTE_MODE === "price") quote.amountAtomic = "1";
  if (process.env.QUOTE_MODE === "recipient") quote.payTo = "0x0000000000000000000000000000000000000001";
  if (process.env.QUOTE_MODE === "domain") quote.extra = { name: "GatewayWalletBatched", version: "1" };
  if (process.env.QUOTE_MODE === "network") quote.network = "eip155:1";
  if (process.env.QUOTE_MODE === "default") quote.schemaKeys = ["type", "properties", "required", "default"];
  if (process.env.QUOTE_MODE === "multipleOf") quote.schemaKeys = ["multipleOf"];
  if (process.env.QUOTE_MODE === "pattern") quote.schemaPatterns = ["^/[^?#]*$"];
  if (process.env.QUOTE_MODE === "source") quote.source = "9a8d817f1176d484233b77d03cd8e89362957b1f";
  return quote;
}
`);

writeFileSync(path.join(root, "http.mjs"), `import { appendFileSync } from "node:fs";
export async function fetch() {
  appendFileSync(process.env.TRACE, "http\\n");
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}
`);

writeFileSync(path.join(root, "railway-exec.mjs"), `import { appendFileSync } from "node:fs";
export async function exec(args) {
  appendFileSync(process.env.TRACE, (args[0] === "deployment" ? "railway-deployment" : "railway-variable") + "\\n");
  if (args[0] === "deployment") {
    const row = { id: process.env.LIVE_DEPLOYMENT, status: process.env.DEPLOY_STATUS || "SUCCESS", meta: { commitHash: process.env.LIVE_SOURCE } };
    if (process.env.DEPLOY_STATUS === "FAILED") return [row, { id: process.env.LIVE_DEPLOYMENT, status: "SUCCESS", meta: { commitHash: process.env.LIVE_SOURCE } }];
    return [row];
  }
  return {
    FACILITATOR: process.env.FACILITATOR || "cdp",
    COMMERCE_INTERNAL_TOKEN: "injected-transport-token-not-a-key",
    COMMERCE_PAYER_CLASSES: JSON.stringify([{ address: "0x6e031d550e5d2ee9b2ee3518ac823000f4c2b54b", class: "internal" }]),
  };
}
`);

writeFileSync(path.join(root, "quote-http.mjs"), `import { appendFileSync } from "node:fs";
export async function fetch(url) {
  appendFileSync(process.env.TRACE, "quote-http\\n");
  const accept = {
    scheme: "exact",
    network: "eip155:8453",
    amount: process.env.QUOTE_AMOUNT,
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    payTo: process.env.QUOTE_PAYTO,
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
    outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  };
  const body = { x402Version: 2, resource: { url }, accepts: [accept] };
  return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(body)).toString("base64") } });
}
`);

writeFileSync(path.join(root, "canary.mjs"), `import { appendFileSync, existsSync } from "node:fs";
import { ASSET, NETWORK, pins } from "./round.mjs";
const trace = (event) => appendFileSync(process.env.TRACE, event + "\\n");
export async function runOwnerCanary({ env, fetchImpl }) {
  if (env.BUYER_WALLET_FILE && existsSync(env.BUYER_WALLET_FILE)) trace("wallet-opened");
  if (env.OWNER_CANARY_PREFLIGHT_ONLY === "1") {
    trace("canary-preflight");
    return { preflightVerified: true, schemaSha256: "${"ab".repeat(32)}", walletAccessed: false, paymentSigned: false, paymentSent: false };
  }
  trace("canary-execute");
  if (process.env.CANARY_MODE === "throw") throw new Error("upstream_unavailable");
  const headers = {
    "x-samedaydesk-internal": env.COMMERCE_INTERNAL_TOKEN,
    "x-samedaydesk-owner-payment": "required",
    "x-pilot-qa": "1",
    "user-agent": "SameDayDesk-Pilot-QA/1.0",
  };
  await fetchImpl(env.OWNER_CANARY_URL, { method: "GET", redirect: "error", headers });
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    x402Version: 2,
    resource: { url: env.OWNER_CANARY_URL },
    accepted: {
      scheme: "exact", network: NETWORK, asset: ASSET, payTo: pins.recipient,
      amount: env.OWNER_CANARY_EXPECTED_AMOUNT_ATOMIC, maxTimeoutSeconds: 300,
      extra: { name: "USD Coin", version: "2" },
    },
    payload: { authorization: {
      from: pins.payer, to: pins.recipient, value: env.OWNER_CANARY_EXPECTED_AMOUNT_ATOMIC,
      validAfter: "0", validBefore: String(now + 60), nonce: "0x${"11".repeat(32)}",
    } },
  };
  await fetchImpl(env.OWNER_CANARY_URL, {
    method: "GET", redirect: "error",
    headers: { ...headers, "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64"), "x-samedaydesk-validation-marker": env.OWNER_CANARY_PURPOSE_ID },
  });
  if (process.env.CANARY_MODE === "timeout") throw new Error("send_timeout");
  return { state: "paid_response_received", transaction: "0x${"22".repeat(32)}", httpStatus: 200 };
}
`);

function admit(overrides = {}) {
  const file = path.join(root, `admission-${++serial}.json`);
  writeFileSync(file, JSON.stringify({ ...admissionBase, ...overrides }));
  return file;
}

function paidReceipt(id, tx, amount) {
  return {
    id,
    purpose: `bazaar-${id}-extra`,
    target: "https://agents.samedaydesk.com/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4",
    amountAtomic: amount,
    signedTransports: 1,
    result: { state: "paid_response_received", transaction: tx },
  };
}

function settledRecord(row, index) {
  const tx = index === 0
    ? "0x0b1381924e46a1f30cf7966930813db50eebd340b2ac66681bee3a4e309dd090"
    : `0x${(index + 1).toString(16).padStart(64, "0")}`;
  return {
    at: "2026-12-11T16:00:00.000Z",
    purpose: `bazaar-${row.id}-20261211-v1`,
    id: row.id,
    target: row.resource,
    amountAtomic: row.amountAtomic,
    result: { state: "paid_response_received", transaction: tx, httpStatus: 200 },
    signedTransports: 1,
    requests: [{ signed: false, status: 402 }, { signed: true, status: 200 }],
    signatureStored: false,
    additionalSignedTransports: 0,
    indexing: "receive separately; do not pay again",
  };
}

function writeExtractPair(parent, overrides = {}) {
  const paid = { ...ORIGINAL_PAID, ...overrides.paid };
  const chain = { ...ORIGINAL_CHAIN, ...overrides.chain };
  const finalReceipt = { ...ORIGINAL_FINAL, ...overrides.final };
  if (!overrides.omitPaid) writeFileSync(path.join(parent, "EXTRACT-PAID-R1-ORIGINAL.json"), JSON.stringify(paid));
  if (!overrides.omitChain || !overrides.omitFinal) mkdirSync(path.join(parent, "extract-20261211t1557-r1"), { recursive: true });
  if (!overrides.omitChain) writeFileSync(path.join(parent, "extract-20261211t1557-r1", "CHAIN-AND-DELIVERY-RECEIVED.json"), JSON.stringify(chain));
  if (!overrides.omitFinal) writeFileSync(path.join(parent, "extract-20261211t1557-r1", "FINAL-CHAIN-RECEIVED.json"), JSON.stringify(finalReceipt));
}

function seedAuthoritative(dir, layout = "pair") {
  ALREADY_PAID.forEach((row, index) => {
    if (row.id === "extract") return;
    seedPaid(dir, row.directory, settledRecord(row, index));
  });
  const acxiom = path.join(dir, "careers-board");
  mkdirSync(acxiom, { recursive: true });
  const originals = path.join(repo, "bazaar-received-proof", "originals");
  copyFileSync(path.join(originals, "PAID-ORIGINAL.json"), path.join(acxiom, "PAID-ORIGINAL.json"));
  copyFileSync(path.join(originals, "SIGNED-TRANSPORT-ADMISSION.json"), path.join(acxiom, "SIGNED-TRANSPORT-ADMISSION.json"));
  const parent = path.dirname(dir);
  if (layout === "pair" || layout === "duplicate") writeExtractPair(parent);
  if (layout === "cross-tx") writeExtractPair(parent, { final: { transaction: `0x${"bb".repeat(32)}` } });
  if (layout === "cross-payer") writeExtractPair(parent, { final: { payer: `0x${"2".repeat(40)}` } });
  if (layout === "cross-block") writeExtractPair(parent, { final: { block: "1" } });
  if (layout === "transfers") writeExtractPair(parent, { chain: { uniqueMatchingTransfers: 2 }, final: { uniqueMatchingTransfers: 2 } });
  if (layout === "finalized") writeExtractPair(parent, { chain: { finalized: true } });
  if (layout === "paid-only") writeExtractPair(parent, { omitChain: true, omitFinal: true });
  if (layout === "chain-only") writeExtractPair(parent, { omitPaid: true, omitFinal: true });
  if (layout === "no-final") writeExtractPair(parent, { omitFinal: true });
  if (layout === "unfinal") writeExtractPair(parent, { final: { finalized: false, finalizedBlock: "69067286" } });
  if (layout === "early-final") writeExtractPair(parent, { final: { finalizedBlock: "69067286" } });
  if (layout === "synthetic" || layout === "duplicate") seedPaid(dir, "extract", settledRecord(ALREADY_PAID[0], 0));
}

function seedPaid(dir, folder, record) {
  mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, folder, "PAID-ORIGINAL.json"), JSON.stringify(record));
}

function run(args, extra = {}) {
  const id = ++serial;
  let round = extra.round;
  if (!round) {
    const parent = path.join(root, `case-${id}`);
    round = path.join(parent, "approved-round-20261211");
    mkdirSync(round, { recursive: true });
    if (!extra.skipSettled) seedAuthoritative(round, extra.layout || "pair");
  }
  if (extra.seed) extra.seed(round);
  const trace = path.join(root, `trace-${id}`);
  writeFileSync(trace, "");
  const wallet = path.join(root, "missing-wallet.json");
  const env = {
    PATH: "/usr/bin:/bin",
    BAZAAR_ROUND_DIR: round,
    BAZAAR_ROUND_COMMON: path.join(root, "round.mjs"),
    BAZAAR_OWNER_CANARY: path.join(root, "canary.mjs"),
    BAZAAR_HTTP: path.join(root, "http.mjs"),
    BAZAAR_ADMISSION: extra.admission || admit(),
    POLICY_FILE: extra.policy || b064File,
    QUOTE_AMOUNT: extra.quoteAmount || ROW_AMOUNTS[args[1]] || "50000",
    QUOTE_PAYTO: extra.payTo || "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
    FACILITATOR: extra.facilitator || "cdp",
    DEPLOY_STATUS: extra.deployStatus || "SUCCESS",
    LIVE_SOURCE: extra.liveSource || admissionBase.source,
    LIVE_DEPLOYMENT: extra.liveDeployment || admissionBase.deployment,
    QUOTE_MODE: extra.quote || "fit",
    CANARY_MODE: extra.canary || "ok",
    SCENARIO: extra.scenario || "ok",
    TRACE: trace,
    WALLET_FILE: wallet,
  };
  if (extra.adoption) env.BAZAAR_ADOPTION_RECEIPT = extra.adoption;
  if (extra.shipped) {
    env.BAZAAR_RAILWAY_EXEC = path.join(root, "railway-exec.mjs");
    env.BAZAAR_QUOTE_HTTP = path.join(root, "quote-http.mjs");
  } else env.BAZAAR_PROVIDER = path.join(root, "provider.mjs");
  const result = spawnSync(process.execPath, [route, ...args], { env, encoding: "utf8" });
  const traceBody = readFileSync(trace, "utf8");
  logs.push([`# ${extra.label || args.join(" ")}`, `$ node remaining-route.mjs ${args.join(" ")}`, `exit ${result.status}`, result.stdout.trim(), result.stderr.trim(), `trace\n${traceBody.trim()}`].filter((line) => line !== "").join("\n"));
  return { ...result, trace: traceBody, round, wallet };
}

function code(result) {
  return JSON.parse(result.stderr).code;
}

after(() => writeFileSync(path.join(here, "test-logs.txt"), `${logs.join("\n\n")}\n`));

test("receipt identity counts a second transaction and ignores a repeated transaction", () => {
  const txA = `0x${"aa".repeat(32)}`;
  const txB = `0x${"bb".repeat(32)}`;
  const first = paidReceipt("opportunity-preflight", txA, "40000");
  const extra = paidReceipt("opportunity-preflight", txB, "40000");
  const duplicate = paidReceipt("fake-extra", txA, "40000");
  assert.equal(countReceipts([first, extra, duplicate], [join]).paid, 80000n);
  assert.equal(countReceipts([first, duplicate], [join]).paid, 40000n);
  const historical = JSON.parse(readFileSync(path.join(repo, "bazaar-received-proof", "originals", "PAID-ORIGINAL.json"), "utf8"));
  const settled = ALREADY_PAID.map((row, index) => settledRecord(row, index));
  const joined = countReceipts([...settled, historical, first, extra], [join]);
  assert.equal(joined.alreadyPaid, ALREADY_PAID_ATOMIC);
  assert.equal(joined.paid, 80000n);
  assert.equal(joined.settledIds, 6);
  assert.throws(() => paidBeforeOriginal({ ...HISTORICAL_CAREERS, state: "receive_original_no_replay", automaticReplay: false }), /prior_unknown_receive_only/);
  assert.throws(() => countReceipts([{ purpose: "other", target: "https://agents.samedaydesk.com/x", amountAtomic: "1", charged: false, ageSeconds: 9, state: "receive_original_no_replay", automaticReplay: false }], [join]), /prior_unknown_receive_only/);
  assert.throws(() => countReceipts([{ purpose: "other-signed", target: "https://agents.samedaydesk.com/x", amountAtomic: "1", state: "receive_original_no_replay", automaticReplay: false, signedTransports: 1 }], [join]), /prior_unknown_receive_only/);
});

test("the caller source reaches runOwnerCanary and does not decide adoption", () => {
  const source = readFileSync(route, "utf8");
  assert.equal(source.includes("runOwnerCanary"), true);
  assert.equal(source.includes("scopedPayer"), true);
  assert.equal(source.includes("commitments"), true);
  assert.equal(source.includes("codeState"), true);
  assert.equal(source.includes("candidateAdopted"), false);
  assert.equal(source.includes("execFile"), false);
  assert.equal(source.includes(MAIN_BINDINGS.ownerCanary), true);
  assert.equal(source.includes(MAIN_BINDINGS.providerModule), true);
  const providerSource = readFileSync(path.join(here, "gateway-provider.mjs"), "utf8");
  assert.equal(providerSource.includes("39cd108e-7036-40cd-97a7-8a86efa1cfd0"), true);
  assert.equal(providerSource.includes("008468c8-3ff3-437c-b95d-6fb18e71fa5f"), false);
  assert.equal(providerSource.includes("9a8d817f1176d484233b77d03cd8e89362957b1f"), false);
  assert.equal(admissionBase.candidateAdopted, undefined);
  assert.equal(admissionBase.source, "466ac64292578ebd0922567db88820bf1ef8a14d");
  assert.equal(admissionBase.deployment, "3d3f0e18-f6e7-4181-b3e9-af230b46d8c5");
  assert.equal(admissionBase.adoptedPolicySha256, B064_POLICY);
});

test("positive preflight and execute use the injected transports once", () => {
  const preflight = run(["preflight", "opportunity-preflight"], { label: "POSITIVE preflight" });
  assert.equal(preflight.status, 0);
  const preflightBody = JSON.parse(preflight.stdout);
  assert.equal(preflightBody.purpose, "bazaar-opportunity-preflight-20261211-v1");
  assert.equal(preflightBody.signed, false);
  assert.equal(preflightBody.sent, false);
  assert.equal(preflightBody.walletAccessed, false);
  assert.equal(preflightBody.alreadyPaidAtomic, "575000");
  assert.equal(preflightBody.remainingPaidAtomic, "0");
  assert.equal(preflightBody.roundMaximumAtomic, "680000");
  assert.equal(preflight.trace.includes("canary-preflight"), true);
  assert.equal(preflight.trace.includes("scoped-payer"), false);
  assert.equal(preflight.trace.includes("http"), false);
  assert.equal(existsSync(preflight.wallet), false);
  const executed = run(["execute", "opportunity-preflight"], { label: "POSITIVE execute", round: preflight.round, admission: admit() });
  assert.equal(executed.status, 0, executed.stderr);
  const body = JSON.parse(executed.stdout);
  assert.equal(body.signedTransports, 1);
  assert.equal(body.signatureStored, false);
  assert.equal(body.result.state, "paid_response_received");
  assert.equal(body.requests.filter((item) => item.signed).length, 1);
  assert.equal(existsSync(path.join(executed.round, "opportunity-preflight", "PAID-ORIGINAL.json")), true);
  assert.equal(existsSync(path.join(executed.round, "opportunity-preflight", "SIGNED-TRANSPORT-ADMISSION.json")), true);
  const admission = JSON.parse(readFileSync(path.join(executed.round, "opportunity-preflight", "SIGNED-TRANSPORT-ADMISSION.json"), "utf8"));
  assert.equal(admission.signatureStored, false);
  assert.equal(admission.ordinal, 1);
  assert.equal(executed.trace.includes("wallet-opened"), false);
  assert.equal(existsSync(executed.wallet), false);
  assert.equal(executed.stdout.includes("injected-transport-token-not-a-key"), false);
});

test("wrong price, recipient, domain, network, source, and schema refuse before the wallet transport", () => {
  for (const [quote, expected] of [["price", "quote_price"], ["recipient", "quote_recipient"], ["domain", "quote_domain"], ["network", "quote_network"], ["source", "source_mismatch"], ["default", "schema_refused"], ["multipleOf", "schema_refused"], ["pattern", "schema_refused"]]) {
    const result = run(["preflight", "careers-board-liveramp"], { label: `FAILURE ${quote}`, quote });
    assert.equal(result.status, 1, quote);
    assert.equal(code(result), expected, result.stderr);
    assert.equal(result.trace.includes("canary-preflight"), false);
    assert.equal(result.trace.includes("scoped-payer"), false);
    assert.equal(result.trace.includes("wallet-opened"), false);
  }
  const stale = run(["preflight", "careers-board-liveramp"], { label: "FAILURE stale deployment", liveDeployment: "008468c8-3ff3-437c-b95d-6fb18e71fa5f" });
  assert.equal(code(stale), "deployment_changed");
  const reviewed = path.join(root, "reviewed-only.json");
  writeFileSync(reviewed, JSON.stringify({ state: "REVIEWED", afterPolicySha256: CANDIDATE_POLICY, candidateAdopted: true }));
  const unadopted = run(["preflight", "opportunity-preflight"], {
    label: "FAILURE 22a008 without adoption receipt",
    admission: admit({ adoptedPolicySha256: CANDIDATE_POLICY }),
    policy: candidateFile,
    quote: "default",
    adoption: reviewed,
  });
  assert.equal(code(unadopted), "schema_not_adopted");
  assert.equal(unadopted.trace.includes("canary-preflight"), false);
});

test("an adoption receipt and the file digest allow the candidate vocabulary", () => {
  const receipt = path.join(root, "adoption-receipt.json");
  writeFileSync(receipt, JSON.stringify({ state: "POLICY_ADOPTED_SOURCE_ONLY", afterPolicySha256: CANDIDATE_POLICY }));
  const result = run(["preflight", "agent-discoverability-audit"], {
    label: "POSITIVE adopted 22a008",
    admission: admit({ adoptedPolicySha256: CANDIDATE_POLICY }),
    policy: candidateFile,
    quote: "default",
    adoption: receipt,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).purpose, "bazaar-agent-discoverability-audit-20261211-v1");
});

test("another signed unknown, a missing historical join, and a duplicate operation block", () => {
  const unresolved = run(["preflight", "opportunity-preflight"], { label: "FAILURE other signed unknown", scenario: "unresolved" });
  assert.equal(code(unresolved), "unresolved_owner_attempt_receive_before_any_new_send");
  assert.equal(unresolved.trace.includes("provider-deployment"), false);
  const historical = {
    purpose: HISTORICAL_CAREERS.purpose,
    target: HISTORICAL_CAREERS.target,
    amountAtomic: HISTORICAL_CAREERS.amountAtomic,
    state: "receive_original_no_replay",
    automaticReplay: false,
  };
  const missing = run(["preflight", "careers-board-liveramp"], {
    label: "FAILURE historical without join",
    scenario: "nojoin",
    seed: (dir) => seedPaid(dir, "careers-board", historical),
  });
  assert.equal(code(missing), "prior_unknown_receive_only");
  assert.equal(missing.trace.includes("provider-deployment"), false);
  const held = run(["preflight", "careers-board-liveramp"], {
    label: "POSITIVE historical zero",
    seed: (dir) => seedPaid(dir, "careers-board", historical),
  });
  assert.equal(held.status, 0, held.stderr);
  assert.equal(JSON.parse(held.stdout).purpose, "bazaar-careers-board-liveramp-20261211-v2");
  assert.equal(JSON.parse(held.stdout).directory, "careers-board-liveramp");
});

test("a second transaction with the same id stays inside the cap", () => {
  const txA = `0x${"a1".repeat(32)}`;
  const txB = `0x${"b2".repeat(32)}`;
  const over = run(["preflight", "agent-discoverability-audit"], {
    label: "FAILURE extra receipt stays in cap",
    seed: (dir) => {
      seedPaid(dir, "fake-a", paidReceipt("opportunity-preflight", txA, "40000"));
      seedPaid(dir, "fake-b", paidReceipt("opportunity-preflight", txB, "40000"));
    },
  });
  assert.equal(code(over), "round_ceiling");
  assert.equal(over.trace.includes("provider-deployment"), false);
  const once = run(["preflight", "agent-discoverability-audit"], {
    label: "POSITIVE same transaction counted once",
    seed: (dir) => {
      seedPaid(dir, "fake-a", paidReceipt("opportunity-preflight", txA, "40000"));
      seedPaid(dir, "fake-b", paidReceipt("fake-extra", txA, "40000"));
    },
  });
  assert.equal(once.status, 0, once.stderr);
});

test("execute failure stays receive-only and recovery is the other remaining call", () => {
  const prepared = run(["preflight", "opportunity-preflight"], { label: "FAILURE setup preflight" });
  const broken = run(["execute", "opportunity-preflight"], { label: "FAILURE execute", canary: "throw", round: prepared.round });
  assert.equal(broken.status, 1);
  assert.equal(code(broken), "original_operation_unqualified_receive_only");
  const journal = JSON.parse(readFileSync(path.join(prepared.round, "opportunity-preflight", "PAID-ORIGINAL.json"), "utf8"));
  assert.equal(journal.state, "receive_original_no_replay");
  assert.equal(journal.automaticReplay, false);
  assert.equal(journal.signedTransports, 0);
  assert.equal(existsSync(path.join(prepared.round, "opportunity-preflight", "SIGNED-TRANSPORT-ADMISSION.json")), false);
  const again = run(["execute", "opportunity-preflight"], { label: "FAILURE original directory", round: prepared.round });
  assert.equal(code(again), "original_operation_receive_only");
  const journals = readFileSync(path.join(prepared.round, "opportunity-preflight", "PAID-ORIGINAL.json"), "utf8").match(/receive_original_no_replay/g);
  assert.equal(journals.length, 1);
  const recovery = run(["preflight", "careers-board-liveramp"], { label: "RECOVERY fresh liveramp", round: prepared.round });
  assert.equal(recovery.status, 0, recovery.stderr);
  const body = JSON.parse(recovery.stdout);
  assert.equal(body.purpose, "bazaar-careers-board-liveramp-20261211-v2");
  assert.equal(body.directory, "careers-board-liveramp");
  assert.equal(body.target.includes("board=liveramp"), true);
  assert.equal(body.purpose === HISTORICAL_CAREERS.purpose, false);
  assert.equal(body.alreadyPaidAtomic, "575000");
  assert.equal(prepared.status, 0);
});

test("the three remaining calls fit beside the six settled records", () => {
  const first = run(["preflight", "opportunity-preflight"], { label: "POSITIVE first remaining call" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).alreadyPaidAtomic, "575000");
  const discoverability = run(["preflight", "agent-discoverability-audit"], { label: "POSITIVE discoverability beside settled", round: first.round });
  const liveramp = run(["preflight", "careers-board-liveramp"], { label: "POSITIVE liveramp beside settled", round: first.round });
  assert.equal(discoverability.status, 0, discoverability.stderr);
  assert.equal(liveramp.status, 0, liveramp.stderr);
  assert.equal(JSON.parse(liveramp.stdout).remainingPaidAtomic, "0");
});

test("Main bindings name the provider, fetch, canary, and admission without reading them", () => {
  const result = run(["bindings"], { label: "BINDINGS" });
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.roundDir.endsWith(MAIN_BINDINGS.roundDir), true);
  assert.equal(body.roundCommon.endsWith(MAIN_BINDINGS.roundCommon), true);
  assert.equal(body.ownerCanary.endsWith(MAIN_BINDINGS.ownerCanary), true);
  assert.equal(body.http, "global fetch");
  assert.equal(body.provider.command, "/opt/homebrew/bin/railway");
  assert.equal(body.source, admissionBase.source);
  assert.equal(body.deployment, admissionBase.deployment);
  assert.equal(body.credentialRead, false);
  assert.equal(result.trace.includes("provider-deployment"), false);
  assert.equal(result.trace.includes("canary-preflight"), false);
  assert.equal(result.trace.includes("wallet-opened"), false);
  assert.equal(existsSync(result.wallet), false);
});

test("Liveramp is received on its own directory and the Acxiom nonce stays put", () => {
  assert.equal(receiveDirectory("careers-board"), "careers-board");
  assert.equal(receiveDirectory("careers-board-liveramp"), "careers-board-liveramp");
  const base = path.join(root, "receive-base");
  const round = path.join(base, "approved-round-20261211");
  const acxiom = path.join(round, "careers-board");
  const liveramp = path.join(round, "careers-board-liveramp");
  mkdirSync(acxiom, { recursive: true });
  mkdirSync(liveramp, { recursive: true });
  const originals = path.join(repo, "bazaar-received-proof", "originals");
  copyFileSync(path.join(originals, "PAID-ORIGINAL.json"), path.join(acxiom, "PAID-ORIGINAL.json"));
  copyFileSync(path.join(originals, "SIGNED-TRANSPORT-ADMISSION.json"), path.join(acxiom, "SIGNED-TRANSPORT-ADMISSION.json"));
  const acxiomPaid = sha256(readFileSync(path.join(acxiom, "PAID-ORIGINAL.json")));
  const acxiomSigned = sha256(readFileSync(path.join(acxiom, "SIGNED-TRANSPORT-ADMISSION.json")));
  const acxiomNonce = JSON.parse(readFileSync(path.join(acxiom, "SIGNED-TRANSPORT-ADMISSION.json"), "utf8")).nonce;
  const liverampNonce = `0x${"ab".repeat(32)}`;
  const liverampTx = `0x${"cd".repeat(32)}`;
  const target = "https://agents.samedaydesk.com/data/careers-board?board=liveramp";
  writeFileSync(path.join(liveramp, "PAID-ORIGINAL.json"), JSON.stringify({
    purpose: "bazaar-careers-board-liveramp-20261211-v2", id: "careers-board-liveramp", target, amountAtomic: "5000",
    result: { state: "paid_response_received", transaction: liverampTx }, signedTransports: 1,
  }));
  writeFileSync(path.join(liveramp, "SIGNED-TRANSPORT-ADMISSION.json"), JSON.stringify({ target, amountAtomic: "5000", nonce: liverampNonce }));
  writeFileSync(path.join(liveramp, "PAID-INTENT.json"), JSON.stringify({ balance: { usdcAtomic: "147000" } }));
  writeFileSync(path.join(liveramp, "BODY.private.json"), JSON.stringify({ ok: true }));
  writeFileSync(path.join(root, "keccak.mjs"), `const topics = new Map([
  ["Transfer(address,address,uint256)", "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"],
  ["AuthorizationUsed(address,bytes32)", "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5"],
]);
export const toBytes = (value) => value;
export const keccak256 = (value) => { const topic = topics.get(String(value)); if (!topic) throw new Error("topic"); return topic; };
`);
  writeFileSync(path.join(root, "receive-round.mjs"), `export const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const pins = { payer: "0x6e031d550e5d2ee9b2ee3518ac823000f4c2b54b", recipient: "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee" };
const pad = (value) => "0x" + String(value).slice(2).toLowerCase().padStart(64, "0");
export function rpc() {
  const amount = BigInt(process.env.LOG_AMOUNT || "5000").toString(16).padStart(64, "0");
  return (id) => {
    if (id === 1) return "0x2105";
    if (id === 3) return { number: "0x20" };
    return {
      status: "0x1", transactionHash: process.env.LOG_TX, blockNumber: "0x10",
      logs: [
        { address: ASSET, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad(pins.payer), pad(pins.recipient)], data: "0x" + amount },
        { address: ASSET, topics: ["0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5", pad(pins.payer), process.env.LOG_NONCE], data: "0x" },
      ],
    };
  };
}
export function balance() { return { usdcAtomic: process.env.BALANCE_AFTER }; }
`);
  const spawnReceive = (id, env) => {
    const result = spawnSync(process.execPath, [path.join(here, "receive-approved.mjs"), id], {
      cwd: repo,
      env: { PATH: "/usr/bin:/bin", BAZAAR_RECEIVE_BASE: base, BAZAAR_ROUND_COMMON: path.join(root, "receive-round.mjs"), BAZAAR_KECCAK: path.join(root, "keccak.mjs"), ...env },
      encoding: "utf8",
    });
    logs.push([`# RECEIVE ${id}`, `$ node receive-approved.mjs ${id}`, `exit ${result.status}`, result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n"));
    return result;
  };
  const received = spawnReceive("careers-board-liveramp", { LOG_TX: liverampTx, LOG_NONCE: liverampNonce, LOG_AMOUNT: "5000", BALANCE_AFTER: "142000" });
  assert.equal(received.status, 0, received.stderr);
  const out = JSON.parse(received.stdout);
  assert.equal(out.id, "careers-board-liveramp");
  assert.equal(out.directory, "careers-board-liveramp");
  assert.equal(out.nonce, liverampNonce);
  assert.equal(out.nonce === acxiomNonce, false);
  assert.equal(out.signedReceiptVerified, true);
  assert.equal(out.chainTransferVerified, true);
  assert.equal(out.authorizationNonceVerified, true);
  assert.equal(sha256(readFileSync(path.join(acxiom, "PAID-ORIGINAL.json"))), acxiomPaid);
  assert.equal(sha256(readFileSync(path.join(acxiom, "SIGNED-TRANSPORT-ADMISSION.json"))), acxiomSigned);
  const old = spawnReceive("careers-board", { LOG_TX: liverampTx, LOG_NONCE: acxiomNonce, LOG_AMOUNT: "5000", BALANCE_AFTER: "142000" });
  assert.equal(old.status, 1);
  assert.equal(JSON.parse(old.stderr).code, "original_payment_binding");
  assert.equal(sha256(readFileSync(path.join(acxiom, "PAID-ORIGINAL.json"))), acxiomPaid);
  assert.equal(existsSync(path.join(acxiom, "RECONCILED-RECEIVED.json")), false);
});

test("the two receipt layouts join extract once and reject fixture failures", () => {
  const joined = run(["preflight", "opportunity-preflight"], { label: "POSITIVE two-layout join" });
  assert.equal(joined.status, 0, joined.stderr);
  const body = JSON.parse(joined.stdout);
  assert.equal(body.alreadyPaidAtomic, "575000");
  assert.equal(body.remainingPaidAtomic, "0");
  assert.equal(body.roundMaximumAtomic, "680000");
  const parent = path.dirname(joined.round);
  const paid = JSON.parse(readFileSync(path.join(parent, "EXTRACT-PAID-R1-ORIGINAL.json"), "utf8"));
  const chainPath = path.join(parent, "extract-20261211t1557-r1", "CHAIN-AND-DELIVERY-RECEIVED.json");
  const chainBefore = readFileSync(chainPath);
  const chain = JSON.parse(chainBefore.toString("utf8"));
  assert.equal(paid.id, undefined);
  assert.equal(paid.result, undefined);
  assert.equal(paid.transaction, ORIGINAL_PAID.transaction);
  assert.equal(paid.state, "paid_response_received");
  assert.equal(paid.signedReceiptVerified, true);
  assert.equal(paid.receiptTransactionBound, true);
  assert.equal(chain.id, undefined);
  assert.equal(chain.target, undefined);
  assert.equal(chain.uniqueMatchingTransfers, 1);
  assert.equal(chain.requestedUrl, "https://samedaydesk.com/");
  assert.equal(chain.finalized, false);
  assert.equal(existsSync(path.join(joined.round, "extract", "PAID-ORIGINAL.json")), false);
  const synthetic = run(["preflight", "opportunity-preflight"], { label: "FAILURE synthetic sixth subdirectory", layout: "synthetic" });
  assert.equal(code(synthetic), "already_paid_join");
  const five = run(["preflight", "opportunity-preflight"], { label: "FAILURE five settled rows", layout: "five" });
  assert.equal(code(five), "already_paid_join");
  for (const [layout, expected] of [["paid-only", "extract_proof_missing"], ["chain-only", "extract_proof_missing"], ["no-final", "extract_finality_missing"], ["unfinal", "extract_finality_missing"], ["early-final", "extract_finality_missing"], ["cross-tx", "extract_cross_link"], ["cross-payer", "extract_cross_link"], ["cross-block", "extract_cross_link"], ["transfers", "duplicate_transfer"], ["duplicate", "duplicate_transfer"], ["finalized", "extract_snapshot_finality"]]) {
    const result = run(["preflight", "careers-board-liveramp"], { label: `FAILURE extract ${layout}`, layout });
    assert.equal(result.status, 1, layout);
    assert.equal(code(result), expected, result.stderr);
    assert.equal(result.trace.includes("provider-deployment"), false);
    assert.equal(result.trace.includes("canary-preflight"), false);
  }
  assert.equal(readFileSync(chainPath).equals(chainBefore), true);
});

test("missing and cross-linked finality refuse, then the original shapes recover", () => {
  const missing = run(["preflight", "opportunity-preflight"], { label: "FAILURE missing finality receipt", layout: "no-final" });
  assert.equal(code(missing), "extract_finality_missing");
  assert.equal(missing.trace.includes("commitments"), true);
  assert.equal(missing.trace.includes("canary-preflight"), false);
  const parent = path.dirname(missing.round);
  const chainPath = path.join(parent, "extract-20261211t1557-r1", "CHAIN-AND-DELIVERY-RECEIVED.json");
  const snapshot = readFileSync(chainPath);
  writeFileSync(path.join(parent, "extract-20261211t1557-r1", "FINAL-CHAIN-RECEIVED.json"), JSON.stringify(ORIGINAL_FINAL));
  const recovered = run(["preflight", "opportunity-preflight"], { label: "RECOVERY after finality receipt", round: missing.round });
  assert.equal(recovered.status, 0, recovered.stderr);
  const body = JSON.parse(recovered.stdout);
  assert.equal(body.alreadyPaidAtomic, "575000");
  assert.equal(body.remainingPaidAtomic, "0");
  assert.equal(body.roundMaximumAtomic, "680000");
  assert.equal(readFileSync(chainPath).equals(snapshot), true);
  assert.equal(JSON.parse(snapshot.toString("utf8")).finalized, false);
  const crossed = run(["preflight", "agent-discoverability-audit"], { label: "FAILURE cross-linked finality", layout: "cross-tx" });
  assert.equal(code(crossed), "extract_cross_link");
  writeFileSync(path.join(path.dirname(crossed.round), "extract-20261211t1557-r1", "FINAL-CHAIN-RECEIVED.json"), JSON.stringify(ORIGINAL_FINAL));
  const again = run(["preflight", "agent-discoverability-audit"], { label: "RECOVERY after cross-link", round: crossed.round });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).alreadyPaidAtomic, "575000");
  assert.equal(JSON.parse(again.stdout).roundMaximumAtomic, "680000");
});

test("the shipped provider stubs command and quote boundaries", () => {
  const providerSource = readFileSync(path.join(here, "gateway-provider.mjs"), "utf8");
  assert.equal(providerSource.includes("console.log"), false);
  const ok = run(["preflight", "agent-discoverability-audit"], { label: "POSITIVE shipped provider", shipped: true });
  assert.equal(ok.status, 0, ok.stderr);
  const okBody = JSON.parse(ok.stdout);
  assert.equal(okBody.alreadyPaidAtomic, "575000");
  assert.equal(okBody.remainingPaidAtomic, "0");
  assert.equal(okBody.roundMaximumAtomic, "680000");
  assert.equal(ok.trace.includes("railway-deployment"), true);
  assert.equal(ok.trace.includes("railway-variable"), true);
  assert.equal(ok.trace.includes("quote-http"), true);
  assert.equal(ok.trace.includes("canary-preflight"), true);
  assert.equal(ok.stdout.includes("injected-transport-token-not-a-key"), false);
  const latest = run(["preflight", "careers-board-liveramp"], { label: "POSITIVE latest successful deploy", shipped: true, deployStatus: "FAILED" });
  assert.equal(latest.status, 0, latest.stderr);
  assert.equal(JSON.parse(latest.stdout).alreadyPaidAtomic, "575000");
  const drift = run(["preflight", "agent-discoverability-audit"], { label: "FAILURE deployment drift", shipped: true, liveDeployment: "008468c8-3ff3-437c-b95d-6fb18e71fa5f" });
  assert.equal(code(drift), "deployment_changed");
  const facilitator = run(["preflight", "agent-discoverability-audit"], { label: "FAILURE facilitator drift", shipped: true, facilitator: "other" });
  assert.equal(code(facilitator), "configured_facilitator");
  assert.equal(facilitator.trace.includes("canary-preflight"), false);
  const recipient = run(["preflight", "agent-discoverability-audit"], { label: "FAILURE incorrect recipient", shipped: true, payTo: "0x0000000000000000000000000000000000000001" });
  assert.equal(code(recipient), "quote_recipient");
  const terms = run(["preflight", "agent-discoverability-audit"], { label: "FAILURE changed payment terms", shipped: true, quoteAmount: "1" });
  assert.equal(code(terms), "quote_price");
  const prepared = run(["preflight", "opportunity-preflight"], { label: "TIMEOUT setup", shipped: true });
  const timed = run(["execute", "opportunity-preflight"], { label: "FAILURE timeout after send", shipped: true, canary: "timeout", round: prepared.round });
  assert.equal(code(timed), "original_operation_unqualified_receive_only");
  const journal = JSON.parse(readFileSync(path.join(prepared.round, "opportunity-preflight", "PAID-ORIGINAL.json"), "utf8"));
  assert.equal(journal.automaticReplay, false);
  assert.equal(journal.signedTransports, 1);
  assert.equal(journal.state, "receive_original_no_replay");
  const replay = run(["execute", "opportunity-preflight"], { label: "FAILURE timeout replay", shipped: true, round: prepared.round });
  assert.equal(code(replay), "prior_unknown_receive_only");
  assert.equal(replay.trace.includes("railway-deployment"), false);
  assert.equal(replay.trace.includes("canary-execute"), false);
  const still = readFileSync(path.join(prepared.round, "opportunity-preflight", "PAID-ORIGINAL.json"), "utf8");
  assert.equal(still.match(/receive_original_no_replay/g).length, 1);
});

test("the bare CLI refuses instead of exiting without work", () => {
  const bare = run([], { label: "FAILURE bare CLI" });
  assert.equal(bare.status, 1);
  assert.equal(code(bare), "arguments");
  const settled = run(["execute", "extract"], { label: "FAILURE settled route" });
  assert.equal(code(settled), "not_remaining_call");
  assert.equal(settled.trace.includes("provider-deployment"), false);
});

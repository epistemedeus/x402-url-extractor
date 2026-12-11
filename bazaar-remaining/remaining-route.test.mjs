import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  B064_POLICY,
  CANDIDATE_POLICY,
  HISTORICAL_CAREERS,
  countReceipts,
  paidBeforeOriginal,
} from "./remaining-route.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const route = path.join(here, "remaining-route.mjs");
const admissionBase = JSON.parse(readFileSync(path.join(here, "remaining-admission.json"), "utf8"));
const root = mkdtempSync(path.join(tmpdir(), "bazaar-remaining-"));
const logs = [];
let serial = 0;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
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

function seedPaid(dir, folder, record) {
  mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, folder, "PAID-ORIGINAL.json"), JSON.stringify(record));
}

function run(args, extra = {}) {
  const id = ++serial;
  const round = extra.round || path.join(root, `round-${id}`);
  if (!extra.round) mkdirSync(round, { recursive: true });
  if (extra.seed) extra.seed(round);
  const trace = path.join(root, `trace-${id}`);
  writeFileSync(trace, "");
  const wallet = path.join(root, "missing-wallet.json");
  const env = {
    PATH: "/usr/bin:/bin",
    BAZAAR_ROUND_DIR: round,
    BAZAAR_ROUND_COMMON: path.join(root, "round.mjs"),
    BAZAAR_OWNER_CANARY: path.join(root, "canary.mjs"),
    BAZAAR_PROVIDER: path.join(root, "provider.mjs"),
    BAZAAR_HTTP: path.join(root, "http.mjs"),
    BAZAAR_ADMISSION: extra.admission || admit(),
    POLICY_FILE: extra.policy || b064File,
    LIVE_SOURCE: extra.liveSource || admissionBase.source,
    LIVE_DEPLOYMENT: extra.liveDeployment || admissionBase.deployment,
    QUOTE_MODE: extra.quote || "fit",
    CANARY_MODE: extra.canary || "ok",
    SCENARIO: extra.scenario || "ok",
    TRACE: trace,
    WALLET_FILE: wallet,
  };
  if (extra.adoption) env.BAZAAR_ADOPTION_RECEIPT = extra.adoption;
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
  assert.equal(source.includes("railway"), false);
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
  assert.equal(prepared.status, 0);
});

test("the bare CLI refuses instead of exiting without work", () => {
  const bare = run([], { label: "FAILURE bare CLI" });
  assert.equal(bare.status, 1);
  assert.equal(code(bare), "arguments");
  const settled = run(["execute", "extract"], { label: "FAILURE settled route" });
  assert.equal(code(settled), "not_remaining_call");
  assert.equal(settled.trace.includes("provider-deployment"), false);
});

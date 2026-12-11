/**
 * Main caller for the three remaining calls. Adapted from approved-route.mjs.
 * Tests inject provider, wallet, and HTTP transports. This process does not read a key.
 * receive-approved.mjs is the same receiver, with Liveramp on its own directory.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PAY_TO = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
export const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const REMAINING_CAP = 105000n;
export const ALREADY_PAID_ATOMIC = 575000n;
export const ROUND_CAP = 680000n;
export const MAIN_BINDINGS = Object.freeze({
  roundDir: "id/mail-review-20261211/BAZAAR-EXECUTION/approved-round-20261211",
  roundCommon: "tmp/grand-closeout/reviewed-paths-20261203t2250/PAYER-FINITE-PATTERNS0120/MAIN-CONTROL/ROUND-QA/round-common.mjs",
  ownerCanary: "id/ae90-root-coordination/root5790-owner-canary-runtime/self-settle-v2.mjs",
  provider: Object.freeze({
    command: "/opt/homebrew/bin/railway",
    args: Object.freeze(["deployment", "list", "--project", "39cd108e-7036-40cd-97a7-8a86efa1cfd0", "--service", "1c51e546-ce5f-4d54-9ff9-ef9603674b01", "--environment", "02b78d43-d0f3-48b0-91ed-a2763ef8d2bd", "--limit", "2", "--json"]),
    session: "pilot-bazaar-settlement-20261211",
  }),
  providerModule: "bazaar-remaining/gateway-provider.mjs",
  http: "global fetch",
  admission: "bazaar-remaining/remaining-admission.json",
  receiveApproved: "bazaar-remaining/receive-approved.mjs",
  receiveBase: "id/mail-review-20261211/BAZAAR-EXECUTION",
});
export const B064_POLICY = "b064f1366dc8eb87fef26124da6a2b2ad02ebde6143ea186ed62cc6c3dae8791";
export const CANDIDATE_POLICY = "22a008f60775c1ec08a01c6f0f06d86d3b1a2a9281e3e8e3888dbce6879a8dde";
const EXTRA_KEYS = new Set(["default", "multipleOf"]);
const EXTRA_PATTERN = "^/[^?#]*$";

export const HISTORICAL_CAREERS = Object.freeze({
  purpose: "bazaar-careers-board-20261211-v1",
  target: "https://agents.samedaydesk.com/data/careers-board?board=acxiom",
  amountAtomic: "5000",
  directory: "careers-board",
  attemptSha256: "f7be43e6eb96151cf49a18aca441893875d51b9ecbdd5c7c371353a627b9f491",
  sendSha256: "a6eadb30a437e40c4c8b0f516bbd1b4510d22663381907ffc93b7dd8403547bb",
  resultSha256: "c27e937c31e1d8a8f06a45dfd23a02d980d0505647378ca34726b31b2df145d5",
});

export const ALREADY_PAID = Object.freeze([
  Object.freeze({ id: "extract", directory: "extract", amountAtomic: "5000", resource: "https://agents.samedaydesk.com/extract?url=https%3A%2F%2Fsamedaydesk.com" }),
  Object.freeze({ id: "enrich", directory: "enrich", amountAtomic: "50000", resource: "https://agents.samedaydesk.com/enrich?domain=stripe.com" }),
  Object.freeze({ id: "scan", directory: "scan", amountAtomic: "200000", resource: "https://agents.samedaydesk.com/scan?repo=epistemedeus%2Fx402-url-extractor" }),
  Object.freeze({ id: "schemaforge", directory: "schemaforge", amountAtomic: "250000", resource: "https://agents.samedaydesk.com/schemaforge?site=https%3A%2F%2Frefineaesthetics.com&vertical=med-spas&city=Austin" }),
  Object.freeze({ id: "wallet-enrich", directory: "wallet-enrich", amountAtomic: "50000", resource: "https://agents.samedaydesk.com/wallet-enrich?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }),
  Object.freeze({ id: "morpho-position", directory: "morpho-position", amountAtomic: "20000", resource: "https://agents.samedaydesk.com/defi/morpho-position?address=0x4352Cc849b33a936Ad93bB109aFDec1c89653b4f&shocks=-10%2C-20%2C-30" }),
]);

export const REMAINING_CALLS = Object.freeze([
  Object.freeze({
    id: "opportunity-preflight",
    amountAtomic: "50000",
    purpose: "bazaar-opportunity-preflight-20261211-v1",
    directory: "opportunity-preflight",
    resource: "https://agents.samedaydesk.com/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4",
    required: Object.freeze(["rewardUsd", "hours", "hourlyCostUsd"]),
    maxTimeoutSeconds: 300,
  }),
  Object.freeze({
    id: "agent-discoverability-audit",
    amountAtomic: "50000",
    purpose: "bazaar-agent-discoverability-audit-20261211-v1",
    directory: "agent-discoverability-audit",
    resource: "https://agents.samedaydesk.com/distribution/agent-discoverability-audit?origin=https%3A%2F%2Fsamedaydesk.com&intent=extract%20a%20public%20web%20page%20into%20structured%20JSON",
    required: Object.freeze(["origin", "intent"]),
    maxTimeoutSeconds: 300,
  }),
  Object.freeze({
    id: "careers-board-liveramp",
    amountAtomic: "5000",
    purpose: "bazaar-careers-board-liveramp-20261211-v2",
    directory: "careers-board-liveramp",
    resource: "https://agents.samedaydesk.com/data/careers-board?board=liveramp",
    required: Object.freeze(["board"]),
    maxTimeoutSeconds: 300,
  }),
]);

const sha = (value) => createHash("sha256").update(value).digest("hex");
const check = (value, code) => { if (!value) throw new Error(code); };
const lower = (value) => String(value ?? "").toLowerCase();

function needsCandidate(quote) {
  return (quote.schemaKeys || []).some((key) => EXTRA_KEYS.has(key)) || (quote.schemaPatterns || []).includes(EXTRA_PATTERN);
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

/** Exact check from approved-route.mjs. It rejects the Acxiom unknown before the join. */
export function paidBeforeOriginal(record) {
  check(record?.result?.state === "paid_response_received", "prior_unknown_receive_only");
  return BigInt(record.amountAtomic);
}

export function receiptIdentity(record, knownNoSettlement) {
  if (isHistoricalReceipt(record)) {
    check(historicalZeroJoin(knownNoSettlement), "prior_unknown_receive_only");
    return { kind: "historical_zero", key: `journal:${HISTORICAL_CAREERS.purpose}`, amountAtomic: 0n };
  }
  const tx = record?.result?.transaction;
  if (record?.result?.state === "paid_response_received" && record.signedTransports === 1 && /^0x[0-9a-f]{64}$/i.test(tx || "")) {
    return { kind: "paid", key: `tx:${lower(tx)}`, id: record.id, amountAtomic: BigInt(record.amountAtomic) };
  }
  if (record?.state === "receive_original_no_replay" && record.automaticReplay === false && record.signedTransports === 0 && record.charged === undefined && record.ageSeconds === undefined && !record.result) {
    return { kind: "closed_unsigned", key: `closed:${record.purpose}`, amountAtomic: 0n };
  }
  check(false, "prior_unknown_receive_only");
}

function settledRow(record) {
  return ALREADY_PAID.find((row) => row.id === record?.id && row.amountAtomic === String(record.amountAtomic) && row.resource === record.target);
}

function remainingRow(record) {
  return REMAINING_CALLS.find((row) => row.id === record?.id && row.amountAtomic === String(record.amountAtomic) && row.resource === record.target);
}

export function countReceipts(records, knownNoSettlement) {
  let alreadyPaid = 0n;
  let remainingPaid = 0n;
  let extraPaid = 0n;
  const seen = new Set();
  const settledSeen = new Set();
  for (const record of records || []) {
    const identity = receiptIdentity(record, knownNoSettlement);
    if (identity.kind === "historical_zero" || identity.kind === "closed_unsigned") continue;
    if (seen.has(identity.key)) continue;
    seen.add(identity.key);
    const settled = settledRow(record);
    if (settled && !settledSeen.has(settled.id)) {
      settledSeen.add(settled.id);
      alreadyPaid += identity.amountAtomic;
    } else if (remainingRow(record)) remainingPaid += identity.amountAtomic;
    else extraPaid += identity.amountAtomic;
  }
  return { alreadyPaid, remainingPaid, extraPaid, paid: remainingPaid + extraPaid, identities: seen.size, settledIds: settledSeen.size };
}

function assertQuote(row, quote) {
  const query = new URL(row.resource).searchParams;
  for (const name of row.required) check(query.get(name), "query_missing");
  check(quote?.target === row.resource, "quote_target");
  check(quote.amountAtomic === row.amountAtomic, "quote_price");
  check(lower(quote.payTo) === lower(PAY_TO), "quote_recipient");
  check(lower(quote.asset) === lower(ASSET), "quote_asset");
  check(quote.network === "eip155:8453" && quote.scheme === "exact", "quote_network");
  check(quote.extra?.name === "USD Coin" && quote.extra?.version === "2", "quote_domain");
  check(quote.maxTimeoutSeconds === row.maxTimeoutSeconds, "quote_timeout");
  check(quote.walletAccessed !== true && quote.paymentSigned !== true && quote.paymentSent !== true, "quote_already_signed");
}

const EXTRACT_TARGET = "https://agents.samedaydesk.com/extract?url=https%3A%2F%2Fsamedaydesk.com";

function extractLayout(roundDirectory) {
  const parent = path.dirname(roundDirectory);
  const folder = path.join(parent, "extract-20261211t1557-r1");
  return {
    paidPath: path.join(parent, "EXTRACT-PAID-R1-ORIGINAL.json"),
    chainPath: path.join(folder, "CHAIN-AND-DELIVERY-RECEIVED.json"),
    finalPath: path.join(folder, "FINAL-CHAIN-RECEIVED.json"),
  };
}

function sameText(left, right) {
  return lower(left) === lower(right) && String(left ?? "") !== "";
}

function normalizeExtract(paid, chain, finalReceipt) {
  const transaction = paid?.transaction;
  check(paid?.target === EXTRACT_TARGET && paid?.state === "paid_response_received", "extract_proof_missing");
  check(paid?.signedReceiptVerified === true && paid?.receiptTransactionBound === true, "extract_proof_missing");
  check(String(paid?.amountAtomic) === "5000" && typeof transaction === "string" && /^0x[0-9a-f]{64}$/i.test(transaction), "extract_proof_missing");
  check(chain?.finalized === false, "extract_snapshot_finality");
  check(chain?.chainTransferVerified === true && chain?.additionalSignedTransports === 0, "extract_proof_missing");
  check(typeof chain?.requestedUrl === "string" && chain.requestedUrl.length > 0, "extract_proof_missing");
  check(chain?.uniqueMatchingTransfers === 1, chain?.uniqueMatchingTransfers > 1 ? "duplicate_transfer" : "extract_proof_missing");
  check(finalReceipt, "extract_finality_missing");
  check(finalReceipt.finalized === true && finalReceipt.chainTransferVerified === true && finalReceipt.additionalSignedTransports === 0, "extract_finality_missing");
  check(finalReceipt.uniqueMatchingTransfers === 1, finalReceipt.uniqueMatchingTransfers > 1 ? "duplicate_transfer" : "extract_finality_missing");
  for (const field of ["transaction", "amountAtomic", "payer", "payee", "asset", "network", "block"]) {
    check(sameText(chain[field], finalReceipt[field]), "extract_cross_link");
  }
  check(sameText(chain.requestedUrl, finalReceipt.requestedUrl), "extract_cross_link");
  check(sameText(chain.transaction, transaction) && String(chain.amountAtomic) === "5000", "extract_cross_link");
  check(sameText(chain.payee, PAY_TO) && sameText(chain.asset, ASSET) && chain.network === "eip155:8453", "extract_cross_link");
  check(/^0x[0-9a-f]{40}$/i.test(chain.payer), "extract_cross_link");
  let block = 0n;
  let finalizedBlock = 0n;
  try {
    block = BigInt(finalReceipt.block);
    finalizedBlock = BigInt(finalReceipt.finalizedBlock);
  } catch {
    check(false, "extract_finality_missing");
  }
  check(finalizedBlock >= block, "extract_finality_missing");
  return {
    id: "extract",
    target: EXTRACT_TARGET,
    amountAtomic: "5000",
    result: { state: "paid_response_received", transaction },
    signedTransports: 1,
    additionalSignedTransports: 0,
  };
}

function loadReceipts(dir) {
  const receipts = [];
  let syntheticExtract = false;
  if (existsSync(dir)) {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const file = path.join(dir, name.name, "PAID-ORIGINAL.json");
      if (!existsSync(file)) continue;
      const record = JSON.parse(readFileSync(file, "utf8"));
      if (name.name === "extract" || record?.id === "extract") {
        syntheticExtract = true;
        continue;
      }
      receipts.push(record);
    }
  }
  const { paidPath, chainPath, finalPath } = extractLayout(dir);
  const paidExists = existsSync(paidPath);
  const chainExists = existsSync(chainPath);
  if (!paidExists && !chainExists) return receipts;
  check(paidExists && chainExists, "extract_proof_missing");
  check(!syntheticExtract, "duplicate_transfer");
  const snapshot = readFileSync(chainPath);
  const paid = JSON.parse(readFileSync(paidPath, "utf8"));
  const chain = JSON.parse(snapshot.toString("utf8"));
  check(existsSync(finalPath), "extract_finality_missing");
  const finalReceipt = JSON.parse(readFileSync(finalPath, "utf8"));
  const normalized = normalizeExtract(paid, chain, finalReceipt);
  check(!receipts.some((record) => lower(record?.result?.transaction) === lower(normalized.result.transaction)), "duplicate_transfer");
  receipts.push(normalized);
  check(readFileSync(chainPath).equals(snapshot) && chain.finalized === false, "extract_snapshot_finality");
  return receipts;
}

function loadAdmission() {
  const file = process.env.BAZAAR_ADMISSION || path.join(path.dirname(fileURLToPath(import.meta.url)), "remaining-admission.json");
  return JSON.parse(readFileSync(file, "utf8"));
}

function adoptionReceipt() {
  const file = process.env.BAZAAR_ADOPTION_RECEIPT;
  if (!file) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

async function loadRound() {
  const file = process.env.BAZAAR_ROUND_COMMON;
  check(file, "round_common_unbound");
  return import(pathToFileURL(file).href);
}

async function loadCanary() {
  const file = process.env.BAZAAR_OWNER_CANARY;
  check(file, "owner_canary_unbound");
  return import(pathToFileURL(file).href);
}

async function loadProvider() {
  const file = process.env.BAZAAR_PROVIDER || fileURLToPath(new URL("./gateway-provider.mjs", import.meta.url));
  return import(pathToFileURL(file).href);
}

async function loadHttp() {
  const file = process.env.BAZAAR_HTTP;
  if (!file) return { fetch: globalThis.fetch };
  return import(pathToFileURL(file).href);
}

function roundDir() {
  return process.env.BAZAAR_ROUND_DIR || path.join(process.cwd(), MAIN_BINDINGS.roundDir);
}

function commandBindings(admission) {
  const root = process.cwd();
  return {
    roundDir: path.join(root, MAIN_BINDINGS.roundDir),
    roundCommon: path.join(root, MAIN_BINDINGS.roundCommon),
    ownerCanary: path.join(root, MAIN_BINDINGS.ownerCanary),
    provider: MAIN_BINDINGS.provider,
    http: MAIN_BINDINGS.http,
    admission: path.join(root, MAIN_BINDINGS.admission),
    source: admission.source,
    deployment: admission.deployment,
    adoptedPolicySha256: admission.adoptedPolicySha256,
    alreadyPaidAtomic: admission.alreadyPaidAtomic,
    remainingAtomic: admission.remainingAtomic,
    receiveApproved: path.join(root, MAIN_BINDINGS.receiveApproved),
    receiveBase: path.join(root, MAIN_BINDINGS.receiveBase),
    credentialRead: false,
  };
}

function saveNew(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

export async function main(argv = process.argv.slice(2)) {
  const [mode, id, ...rest] = argv;
  if (mode === "bindings" && !id && !rest.length) {
    const admission = loadAdmission();
    const out = commandBindings(admission);
    console.log(JSON.stringify(out));
    return out;
  }
  check(["preflight", "execute"].includes(mode) && !rest.length, "arguments");
  const row = REMAINING_CALLS.find((item) => item.id === id);
  check(row, "not_remaining_call");
  check(row.purpose !== HISTORICAL_CAREERS.purpose && row.directory !== HISTORICAL_CAREERS.directory, "historical_operation_reused");
  check(REMAINING_CALLS.reduce((sum, item) => sum + BigInt(item.amountAtomic), 0n) === REMAINING_CAP, "remaining_cap_changed");
  check(ALREADY_PAID.reduce((sum, item) => sum + BigInt(item.amountAtomic), 0n) === ALREADY_PAID_ATOMIC, "already_paid_join");
  check(ALREADY_PAID_ATOMIC + REMAINING_CAP === ROUND_CAP, "remaining_cap_changed");
  const dir = path.join(roundDir(), row.directory);
  const pre = path.join(roundDir(), `UNSIGNED-${id}.json`);
  const round = await loadRound();
  const commitments = round.commitments();
  check((commitments.unresolved || []).length === 0, "unresolved_owner_attempt_receive_before_any_new_send");
  const counted = countReceipts(loadReceipts(roundDir()), commitments.knownNoSettlement);
  check(counted.alreadyPaid === ALREADY_PAID_ATOMIC && counted.settledIds === ALREADY_PAID.length, "already_paid_join");
  const openPaid = counted.remainingPaid + counted.extraPaid;
  check(openPaid + BigInt(row.amountAtomic) <= REMAINING_CAP, "round_ceiling");
  check(counted.alreadyPaid + openPaid + BigInt(row.amountAtomic) <= ROUND_CAP, "round_ceiling");
  check(!existsSync(dir), "original_operation_receive_only");
  const provider = await loadProvider();
  const deployment = await provider.readDeployment();
  const quote = await provider.readQuote(row);
  const admission = loadAdmission();
  check(admission.source && admission.deployment && admission.adoptedPolicySha256, "admission_unbound");
  check(BigInt(admission.alreadyPaidAtomic) + REMAINING_CAP === ROUND_CAP, "remaining_cap_changed");
  check(admission.signed === false && admission.sent === false, "admission_unbound");
  check(deployment.status === "SUCCESS" && deployment.facilitator === "cdp", "deployment_changed");
  check(deployment.meta?.commitHash === admission.source && deployment.id === admission.deployment, "deployment_changed");
  check(quote.source === admission.source && quote.deployment === admission.deployment, "source_mismatch");
  const digest = round.codeState(admission.adoptedPolicySha256);
  assertPolicy(quote, admission, digest["owner-canary-policy.mjs"], adoptionReceipt());
  assertQuote(row, quote);
  const canary = await loadCanary();
  const secret = deployment.internalToken;
  check(typeof secret === "string" && secret.length >= 32 && deployment.payerClass === "internal", "configured_facilitator");
  const env = {
    OWNER_CANARY_URL: row.resource,
    OWNER_CANARY_EXPECTED_AMOUNT_ATOMIC: row.amountAtomic,
    OWNER_CANARY_EXPECTED_TIMEOUT_SECONDS: String(row.maxTimeoutSeconds),
    OWNER_CANARY_EXPECTED_RECIPIENT: round.pins.recipient,
    OWNER_CANARY_EXPECTED_RECEIPT_SIGNER: round.pins.receiptSigner,
    COMMERCE_INTERNAL_TOKEN: secret,
  };
  if (mode === "preflight") {
    if (existsSync(pre)) {
      const old = JSON.parse(readFileSync(pre, "utf8"));
      check(old.target === row.resource && old.amountAtomic === row.amountAtomic && Date.now() - Date.parse(old.at) > 240000, "fresh_preflight_receive_only");
      renameSync(pre, pre.replace(".json", `.historical-${Date.parse(old.at)}.json`));
    }
    const result = await canary.runOwnerCanary({ env: { ...env, OWNER_CANARY_PREFLIGHT_ONLY: "1" } });
    check(result.preflightVerified === true && result.walletAccessed === false && result.paymentSigned === false && result.paymentSent === false, "preflight_boundary");
    mkdirSync(roundDir(), { recursive: true, mode: 0o700 });
    saveNew(pre, { at: new Date().toISOString(), id, purpose: row.purpose, target: row.resource, amountAtomic: row.amountAtomic, source: admission.source, deployment: admission.deployment, ...result });
    const out = {
      id, purpose: row.purpose, directory: row.directory, target: row.resource, ...result, signed: false, sent: false,
      alreadyPaidAtomic: counted.alreadyPaid.toString(), remainingPaidAtomic: openPaid.toString(), roundMaximumAtomic: ROUND_CAP.toString(),
    };
    console.log(JSON.stringify(out));
    return out;
  }
  check(existsSync(pre), "preflight_stale_or_changed");
  const http = await loadHttp();
  const prior = JSON.parse(readFileSync(pre, "utf8"));
  check(prior.target === row.resource && prior.amountAtomic === row.amountAtomic && prior.preflightVerified === true && Date.now() - Date.parse(prior.at) < 300000, "preflight_stale_or_changed");
  const funds = round.balance(REMAINING_CAP - counted.paid);
  const payerScope = round.scopedPayer();
  check(payerScope.safe?.walletLoaded === false, "wallet_loaded");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  saveNew(path.join(dir, "PAID-INTENT.json"), {
    at: new Date().toISOString(), purpose: row.purpose, id, target: row.resource, amountAtomic: row.amountAtomic,
    paidBeforeAtomic: openPaid.toString(), alreadyPaidAtomic: counted.alreadyPaid.toString(), roundMaximumAtomic: ROUND_CAP.toString(), balance: funds, source: admission.source, deployment: admission.deployment,
    payer: payerScope.safe, maximumSignedTransports: 1, automaticReplay: false,
  });
  let signed = 0;
  const requests = [];
  try {
    const result = await canary.runOwnerCanary({
      env: {
        ...env,
        OWNER_CANARY_EXPECTED_SCHEMA_SHA256: prior.schemaSha256,
        BUYER_WALLET_FILE: payerScope.walletFile,
        OWNER_CANARY_PURPOSE_ID: row.purpose,
        OWNER_CANARY_ATTEMPT_DIR: dir,
        OWNER_CANARY_BODY_OUTPUT: path.join(dir, "BODY.private.json"),
        OWNER_CANARY_RECEIPT_OUTPUT: path.join(dir, "PROOF.private.json"),
      },
      fetchImpl: async (url, options) => {
        check(url === row.resource && options.method === "GET" && options.redirect === "error", "exact_transport");
        const headers = new Headers(options.headers);
        const encoded = headers.get("payment-signature");
        check(headers.get("x-samedaydesk-internal") === secret && headers.get("x-samedaydesk-owner-payment") === "required" && headers.get("x-pilot-qa") === "1" && headers.get("user-agent") === "SameDayDesk-Pilot-QA/1.0", "internal_headers");
        if (encoded) {
          check(++signed === 1 && encoded.length <= 87384 && headers.get("x-samedaydesk-validation-marker") === row.purpose, "single_signed_transport");
          const payload = JSON.parse(Buffer.from(encoded, "base64"));
          const accepted = payload.accepted;
          const auth = payload.payload?.authorization;
          const now = Math.floor(Date.now() / 1000);
          check(payload.x402Version === 2 && payload.resource?.url === row.resource && accepted.scheme === "exact" && accepted.network === round.NETWORK && lower(accepted.asset) === lower(round.ASSET) && lower(accepted.payTo) === lower(round.pins.recipient) && accepted.amount === row.amountAtomic && accepted.maxTimeoutSeconds === row.maxTimeoutSeconds && accepted.extra?.name === "USD Coin" && accepted.extra.version === "2", "signed_terms");
          check(lower(auth?.from) === lower(round.pins.payer) && lower(auth?.to) === lower(round.pins.recipient) && String(auth?.value) === row.amountAtomic && /^0x[0-9a-f]{64}$/i.test(auth?.nonce ?? "") && String(auth.validAfter) === "0" && Number(auth.validBefore) > now && Number(auth.validBefore) <= now + row.maxTimeoutSeconds, "authorization_binding");
          check(Date.now() - Date.parse(funds.at) < 300000, "balance_stale");
          saveNew(path.join(dir, "SIGNED-TRANSPORT-ADMISSION.json"), {
            at: new Date().toISOString(), purpose: row.purpose, target: row.resource, payer: round.pins.payer, payee: round.pins.recipient,
            asset: round.ASSET, network: round.NETWORK, amountAtomic: row.amountAtomic, nonce: auth.nonce, validBefore: String(auth.validBefore), signatureStored: false, ordinal: 1,
          });
        }
        const response = await http.fetch(url, options);
        requests.push({ signed: Boolean(encoded), status: response.status });
        return response;
      },
    });
    check(signed === 1 && result?.state === "paid_response_received" && /^0x[0-9a-f]{64}$/i.test(result.transaction || ""), "single_signed_transport");
    const record = {
      at: new Date().toISOString(), purpose: row.purpose, id, target: row.resource, amountAtomic: row.amountAtomic,
      result, signedTransports: signed, requests, signatureStored: false, additionalSignedTransports: 0,
      indexing: "receive separately; do not pay again",
    };
    saveNew(path.join(dir, "PAID-ORIGINAL.json"), record);
    console.log(JSON.stringify(record));
    return record;
  } catch (error) {
    saveNew(path.join(dir, "PAID-ORIGINAL.json"), {
      at: new Date().toISOString(), purpose: row.purpose, id, target: row.resource, amountAtomic: row.amountAtomic,
      state: "receive_original_no_replay", errorSha256: sha(String(error.message)), signedTransports: signed, requests, automaticReplay: false,
    });
    throw new Error("original_operation_unqualified_receive_only");
  }
}

function assertPolicy(quote, admission, digest, adoption) {
  check(digest === admission.adoptedPolicySha256, "policy_receipt_mismatch");
  if (digest === CANDIDATE_POLICY) {
    check(adoption?.state === "POLICY_ADOPTED_SOURCE_ONLY" && adoption.afterPolicySha256 === CANDIDATE_POLICY, "schema_not_adopted");
    return;
  }
  check(digest === B064_POLICY && !needsCandidate(quote), "schema_refused");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(JSON.stringify({ state: "refused_or_receive_original", code: /^[a-z0-9_]+$/.test(error.message) ? error.message : "safe_failure", automaticReplay: false }));
    process.exitCode = 1;
  });
}

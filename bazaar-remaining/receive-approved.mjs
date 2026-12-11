/**
 * Same receiving path as the supplied receive-approved.mjs.
 * careers-board stays the Acxiom directory and nonce.
 * careers-board-liveramp is a distinct row and is received with the same checks.
 * This process does not read a wallet or a provider credential.
 */
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RECEIVE_DIRECTORIES = Object.freeze({
  enrich: "enrich",
  scan: "scan",
  schemaforge: "schemaforge",
  "wallet-enrich": "wallet-enrich",
  "morpho-position": "morpho-position",
  "opportunity-preflight": "opportunity-preflight",
  "agent-discoverability-audit": "agent-discoverability-audit",
  "careers-board": "careers-board",
  "careers-board-liveramp": "careers-board-liveramp",
});

const lower = (value) => String(value ?? "").toLowerCase();
const pad = (value) => `0x${String(value).slice(2).toLowerCase().padStart(64, "0")}`;

export function receiveDirectory(id) {
  const directory = RECEIVE_DIRECTORIES[id];
  if (!directory) throw new Error("route");
  return directory;
}

async function loadKeccak(workspace) {
  if (process.env.BAZAAR_KECCAK) return import(pathToFileURL(process.env.BAZAAR_KECCAK).href);
  const require = createRequire(path.join(workspace, "id/ae90-root-coordination/root5790-owner-canary-runtime/package.json"));
  return import(pathToFileURL(require.resolve("viem")).href);
}

export async function receiveApproved(id = process.argv[2]) {
  const directory = receiveDirectory(id);
  const workspace = process.cwd();
  const base = process.env.BAZAAR_RECEIVE_BASE || path.join(workspace, "id/mail-review-20261211/BAZAAR-EXECUTION");
  const dir = path.join(base, "approved-round-20261211", directory);
  const read = (name) => JSON.parse(readFileSync(path.join(dir, name), "utf8"));
  const record = read("PAID-ORIGINAL.json");
  const signed = read("SIGNED-TRANSPORT-ADMISSION.json");
  if (record.result?.state !== "paid_response_received" || record.signedTransports !== 1 || signed.target !== record.target || signed.amountAtomic !== record.amountAtomic) {
    throw new Error("original_payment_binding");
  }
  const intent = read("PAID-INTENT.json");
  const report = read("BODY.private.json");
  const roundFile = process.env.BAZAAR_ROUND_COMMON || path.join(workspace, "tmp/grand-closeout/reviewed-paths-20261203t2250/PAYER-FINITE-PATTERNS0120/MAIN-CONTROL/ROUND-QA/round-common.mjs");
  const round = await import(pathToFileURL(roundFile).href);
  const { keccak256, toBytes } = await loadKeccak(workspace);
  const transaction = record.result.transaction;
  const get = round.rpc([
    { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
    { jsonrpc: "2.0", id: 2, method: "eth_getTransactionReceipt", params: [transaction] },
    { jsonrpc: "2.0", id: 3, method: "eth_getBlockByNumber", params: ["finalized", false] },
  ]);
  const tx = get(2);
  if (get(1) !== "0x2105" || tx?.status !== "0x1" || tx.transactionHash !== transaction) throw new Error("chain");
  const logs = (name) => tx.logs.filter((item) => lower(item.address) === lower(round.ASSET) && item.topics[0] === keccak256(toBytes(name)) && item.topics[1] === pad(round.pins.payer));
  const all = logs("Transfer(address,address,uint256)");
  const matches = all.filter((item) => item.topics[2] === pad(round.pins.recipient) && BigInt(item.data) === BigInt(record.amountAtomic));
  const auth = logs("AuthorizationUsed(address,bytes32)").filter((item) => lower(item.topics[2]) === lower(signed.nonce));
  if (all.length !== 1 || matches.length !== 1 || auth.length !== 1) throw new Error("exact_transfer_nonce");
  const balance = round.balance(0n);
  if (BigInt(balance.usdcAtomic) !== BigInt(intent.balance.usdcAtomic) - BigInt(record.amountAtomic)) throw new Error("balance_delta");
  const out = {
    at: new Date().toISOString(),
    purpose: record.purpose,
    id,
    directory,
    target: record.target,
    amountAtomic: record.amountAtomic,
    transaction,
    signedReceiptVerified: true,
    chainTransferVerified: true,
    authorizationNonceVerified: true,
    nonce: signed.nonce,
    uniqueMatchingTransfers: 1,
    uniqueMatchingAuthorizations: 1,
    block: BigInt(tx.blockNumber).toString(),
    finalizedBlock: BigInt(get(3).number).toString(),
    finalized: BigInt(get(3).number) >= BigInt(tx.blockNumber),
    balanceBeforeAtomic: intent.balance.usdcAtomic,
    balanceAfterAtomic: balance.usdcAtomic,
    responseJsonReceived: true,
    responseKeys: Object.keys(report),
    usefulDeliveryVerified: report.ok === true,
    providerReportOk: report.ok ?? null,
    classification: "internal_owner_qa_not_external_revenue",
    indexing: "receive separately; never pay again",
    additionalSignedTransports: 0,
  };
  writeFileSync(path.join(dir, "RECONCILED-RECEIVED.json"), `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(path.join(dir, "TRANSACTION-ORIGINAL.private.json"), `${JSON.stringify(tx, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(out));
  return out;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  receiveApproved().catch((error) => {
    console.error(JSON.stringify({ state: "receive_refused", code: /^[a-z0-9_]+$/.test(error.message) ? error.message : "safe_failure", automaticReplay: false }));
    process.exitCode = 1;
  });
}

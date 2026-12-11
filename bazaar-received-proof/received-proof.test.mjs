import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync,cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

const here = path.dirname(new URL(import.meta.url).pathname);
const originals = path.join(here, 'originals');
const names = {
  attempt: 'bazaar-careers-board-20261211-v1.attempt.json',
  send: 'bazaar-careers-board-20261211-v1.send.json',
  result: 'bazaar-careers-board-20261211-v1.result.json',
  proof: 'NO-SETTLEMENT-RECEIVED.json',
  rpc: 'NO-SETTLEMENT-RPC-ORIGINAL.private.json',
  admission: 'SIGNED-TRANSPORT-ADMISSION.json',
  paid: 'PAID-ORIGINAL.json',
  body: 'BODY.private.json',
};
const payer = '0x6e031d550e5d2ee9b2ee3518ac823000f4c2b54b';
const recipient = '0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee';
const asset = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const hx = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const load = () => Object.fromEntries(Object.entries(names).map(([key, name]) => [key, readFileSync(path.join(originals, name))]));
function parts(over = {}) {
  const raw = load();
  return {
    attemptRaw: raw.attempt, sendRaw: raw.send, resultRaw: raw.result, proofRaw: raw.proof, rpcRaw: raw.rpc,
    admissionRaw: raw.admission, paidOriginalRaw: raw.paid, bodyRaw: raw.body, ...over,
  };
}
function mutate(raw, edit) {
  const value = JSON.parse(raw.toString());
  edit(value);
  return Buffer.from(JSON.stringify(value));
}
let decoder;
test.before(async () => {
  const env = layout();
  const loaded = await loadCommitments(env.roundQa, env.workspace);
  decoder = loaded.receiveExpiredUnusedCareersProof;
  rmSync(env.root, {recursive: true, force: true});
});
function refuses(input, code) {
  assert.throws(() => decoder(input), new RegExp(code));
}
function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value));
  return readFileSync(file);
}
function installOriginals(workspace) {
  const base = path.join(workspace, 'id/mail-review-20261211/BAZAAR-EXECUTION/approved-round-20261211/careers-board');
  mkdirSync(base, {recursive: true, mode: 0o700});
  for (const name of Object.values(names)) {
    const dest = path.join(base, name);
    writeFileSync(dest, readFileSync(path.join(originals, name)), {mode: 0o600});
    chmodSync(dest, 0o600);
  }
  return base;
}
function otherUnknown(workspace) {
  const dir = path.join(workspace, 'id/other-signed-unknown');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const attempt = {
    schemaVersion: 'samedaydesk.owner-canary-attempt.v1',
    purposeId: 'other-signed-unknown-blocked',
    state: 'attempt_started',
    startedAt: '2020-01-01T00:00:00.000Z',
    target: 'https://agents.samedaydesk.com/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4',
    network: 'eip155:8453', asset, amountAtomic: '50000', recipient,
  };
  const send = {schemaVersion: 'samedaydesk.owner-canary-send.v1', purposeId: attempt.purposeId, state: 'settlement_unknown'};
  for (const [name, value] of [['other-signed-unknown-blocked.attempt.json', attempt], ['other-signed-unknown-blocked.send.json', send]]) {
    const dest = path.join(dir, name);
    writeFileSync(dest, JSON.stringify(value), {mode: 0o600});
    chmodSync(dest, 0o600);
  }
}
function historicalFixtures(workspace, roundQa) {
  const fix = path.join(workspace, 'fixtures');
  mkdirSync(fix, {recursive: true});
  const files = {};
  const put = (name, value) => {
    const rel = `fixtures/${name}`;
    const raw = writeJson(path.join(workspace, rel), value);
    files[name] = {file: rel, bytes: raw.length, sha256: sha(raw)};
    return raw;
  };
  const qa = {
    source: 'c1f52d9c06b8b0c2ae1bcea3f57e22f98f5bc6c7',
    storedInternalPaidEventsQualified: true, outsideDemandEligible: false, independentRevenueEligible: false,
    matches: ['seller', 'preflight'].flatMap((name, index) => {
      const tx = hx(index + 1);
      const route = name === 'seller' ? '/commerce/seller-integrity-audit' : '/commerce/payment-offer-preflight';
      const id = `${name}-event`;
      return [
        {file: 'commerce-events-2026.ndjson', id, settlementReference: tx, route, kind: 'paid', status: 200, paymentPresent: true, originClass: 'internal'},
        {file: 'commerce-paid-success-evidence.ndjson', id, settlementReference: tx, originClass: 'internal', payerClass: 'internal'},
      ];
    }),
  };
  put('TWO-QA-EXCLUSION-RECEIVED.json', qa);
  for (const [name, route] of [['SELLER', '/commerce/seller-integrity-audit'], ['PREFLIGHT', '/commerce/payment-offer-preflight']]) {
    const tx = name === 'SELLER' ? hx(1) : hx(2);
    const nonce = name === 'SELLER' ? hx(11) : hx(12);
    const purpose = `historical-${name.toLowerCase()}-purpose`;
    put(`${name}-RECONCILED-RECEIVED.json`, {
      purpose, amountAtomic: '1000', network: 'eip155:8453', payer, payee: recipient,
      signedReceiptVerified: true, receiptTransactionBound: true, chainTransferVerified: true,
      authorizationNonceVerified: true, currentStrictVerifierPassed: true, additionalSignedTransports: 0, transaction: tx,
    });
    put(`${name}-SIGNED-TRANSPORT-ADMISSION.json`, {purpose, amountAtomic: '1000', nonce, resource: `https://agents.samedaydesk.com${route}`});
  }
  const manifest = {files};
  writeFileSync(path.join(roundQa, 'HISTORICAL-RECONCILIATIONS.json'), JSON.stringify(manifest));

  const sixFiles = {};
  const sixPut = (name, value) => {
    const rel = `fixtures/six-${name}.json`;
    const raw = writeJson(path.join(workspace, rel), value);
    sixFiles[name] = {file: rel, bytes: raw.length, sha256: sha(raw)};
    return {raw, sha256: sha(raw)};
  };
  sixPut('buyerSource', {source: '246e2d78fd5823c95b5af2c61fe3edccccc845c3', entryBlob: 'bebd52b5cc3259638056de5ecfe05275b062820d', activationSuccessful: true, scopeUnchanged: true});
  const rows = [];
  const experiments = [];
  const startedAt = '2026-01-01T00:00:00.000Z';
  for (const key of ['canary', 'unused', 'agent', 'wallet', 'ein', 'neo']) {
    const target = key === 'canary' ? 'https://agents.samedaydesk.com/read?url=https%3A%2F%2Fexample.com' : `https://agents.samedaydesk.com/orders/${key}`;
    const amount = key === 'canary' ? '5000' : '10000';
    const purpose = key === 'canary' ? 'historical-canary-purpose' : `owner-order-${sha(target)}`;
    const attempt = {schemaVersion: 'samedaydesk.owner-canary-attempt.v1', purposeId: purpose, target, amountAtomic: amount, startedAt, network: 'eip155:8453', asset, recipient};
    const attemptRaw = writeJson(path.join(workspace, `fixtures/six-${key}Attempt.json`), attempt);
    const attemptSha256 = sha(attemptRaw);
    sixFiles[`${key}Attempt`] = {file: `fixtures/six-${key}Attempt.json`, bytes: attemptRaw.length, sha256: attemptSha256};
    const nonce = hx(30 + rows.length);
    const requestKey = `request-${key}`;
    const send = {schemaVersion: 'samedaydesk.owner-canary-send.v1', purposeId: purpose, state: 'settlement_unknown', attemptSha256, orderRequest: {key: requestKey, nonce, version: '1', payer}};
    const sendRaw = writeJson(path.join(workspace, `fixtures/six-${key}Send.json`), send);
    sixFiles[`${key}Send`] = {file: `fixtures/six-${key}Send.json`, bytes: sendRaw.length, sha256: sha(sendRaw)};
    const terminal = {schemaVersion: 'samedaydesk.owner-canary-result.v1', purposeId: purpose, attemptSha256, state: 'settlement_unknown'};
    const terminalRaw = writeJson(path.join(workspace, `fixtures/six-${key}Terminal.json`), terminal);
    sixFiles[`${key}Terminal`] = {file: `fixtures/six-${key}Terminal.json`, bytes: terminalRaw.length, sha256: sha(terminalRaw)};
    const tx = hx(40 + rows.length);
    const refund = hx(50 + rows.length);
    const blockHash = hx(60 + rows.length);
    const row = {key, purpose, target, amount, startedAt, payer, attemptSha256, sendSha256: sha(sendRaw), nonce, requestKey, version: '1', canonicalExperiment: `experiment-${key}`, source: '246e2d78fd5823c95b5af2c61fe3edccccc845c3', transaction: tx, refund, financialOutcome: key === 'canary' ? 'finalized_transfer_delivery_unreceived' : key === 'unused' ? 'expired_unused' : 'paid_refunded', deliveryReceiptReceived: false, usefulDeliveryAccepted: false};
    rows.push(row);
    if (key === 'canary') {
      sixPut('canaryTransfer', {purpose, clientAttemptAt: startedAt, network: 'eip155:8453', asset, transferFrom: payer, transferTo: recipient, amountAtomicUsdc: amount, oneExactCanonicalTransfer: true, transactionStatus: 'success', removed: false, transaction: tx, blockNumber: '1', blockHash});
      sixPut('canaryFinality', {schema: 'pilot.owner-qa-finality-receiving.v1', transaction: tx, blockNumber: '1', blockHash, finalized: true, sameCanonicalBlockHashReceivedAgain: true, finalizedThrough: '2', amountAtomicUsdc: amount, newSignature: false, newBroadcast: false, originalUnknownClientJournalPreserved: true, clientBodyOrSignedDeliveryReceiptReceived: false});
      sixPut('canaryResult', {purpose, source: row.source, state: 'settlement_unknown'});
      experiments.push({id: row.canonicalExperiment, ownerPurchase: {purpose, state: 'finalized_transfer_delivery_unreceived'}, finalizedOwnerPurchaseTransfer: {transaction: tx, finalized: true, blockHash, amountAtomicUsdc: amount}});
    } else if (key === 'unused') {
      const unused = sixPut('unused', {order: key, state: 'held', reason: 'authorization_expired_unused', authorizationUsed: false, providerTransaction: null, nonce, payer, transfers: 0, signatureSubmissionCount: 1, finalizedTimestamp: '20', authorizationValidBefore: '10', finalizedBlockHash: blockHash});
      experiments.push({id: row.canonicalExperiment, orderAttempts: [{paymentReference: key, receivedState: 'held', authorizationUsed: false, transfers: 0, evidence: unused && `fixtures/six-unused.json`}]});
    } else {
      experiments.push({id: row.canonicalExperiment, paymentReference: key, paymentTransaction: tx, refundTransaction: refund, refundReceived: true, customerRevenue: false});
      if (key === 'agent') {
        sixPut('agentQa', {agent: target, paymentReference: key, version: '1'});
        sixPut('agentPaid', {schema: 'pilot.protected-owner-order-receiving.v1', source: row.source, entrySha256: '07d2afecbdc21740bcfdb7f477369bb84a1ec5580b13d87d283b3fd3ced9d8c6', mode: '--receive', receiverExit: 0, result: {order: key, state: 'paid', agentSendMatched: true, transaction: tx}});
        sixPut('agentComplete', {site: {paymentReference: key, state: 'refunded', original: tx, refund, amountAtomic: amount, payer}, protectedBuyerReceive: {agentSendMatched: true, state: 'refunded'}, buyerSource: '246e2d78fd5823c95b5af2c61fe3edccccc845c3'});
      } else if (key === 'wallet') {
        sixPut('walletReceiving', {originalNonce: nonce, originalRequestKey: requestKey, originalTransfer: {sendJournalSha256: sha(sendRaw), transaction: {hash: tx}}, finalizedPaid: true, site: {paymentReference: key, state: 'refunded', amountAtomic: amount, payer}});
        sixPut('walletFinal', {order: key, state: 'refunded', agentSendMatched: true, transaction: tx, refund});
        sixPut('walletComplete', {paymentReference: key, refundTransaction: refund, normalBuyerState: 'refunded'});
      } else {
        sixPut(`${key}Paid`, {state: 'paid_canonical_received', paymentReference: key, transaction: tx, nonce, amountAtomic: amount, payer, recipient, requestKey, block: '1', finalizedBlock: '2', siteReceipt: {nonce, asset, amount: amount, recipient, transaction: tx}});
        sixPut(`${key}Complete`, {paymentReference: key, incomingTransaction: tx, refundTransaction: refund, amountAtomic: amount, payer, gatewayState: 'refunded', siteState: 'refunded', normalBuyerState: 'refunded', usefulDeliveryAccepted: false});
        sixPut(`${key}FinalBuyer`, {order: key, state: 'refunded', agentSendMatched: true, transaction: tx, refund});
      }
    }
  }
  const ledgerRaw = writeJson(path.join(workspace, 'fixtures/ledger.json'), {schema: 'pilot/experiment-return-ledger/v1', baseCurrency: 'USDC', experiments});
  writeFileSync(path.join(roundQa, 'HISTORICAL-SIX-FINANCIAL-JOINS.json'), JSON.stringify({schema: 'pilot.six-received-historical-financial-outcomes.v1', rows, files: sixFiles, canonicalLedger: 'fixtures/ledger.json'}));
  return ledgerRaw.length;
}
function layout() {
  const root = mkdtempSync(path.join(tmpdir(), 'careers-reader-'));
  const roundQa = path.join(root, 'ROUND-QA');
  mkdirSync(roundQa, {mode: 0o700});
  cpSync(path.join(here, 'round-common.mjs'), path.join(roundQa, 'round-common.mjs'));
  cpSync(path.join(here, 'historical-financial-joins.mjs'), path.join(roundQa, 'historical-financial-joins.mjs'));
  writeFileSync(path.join(root, 'common.mjs'), `import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
export {fs,path,spawnSync};
export const dir=fileURLToPath(new URL('./ROUND-QA/', import.meta.url));
export const workspace=process.env.READER_WORKSPACE;
export const root=path.join(workspace,'root');
export const pins={payer:'${payer}',recipient:'${recipient}',entryBlob:'bebd52b5cc3259638056de5ecfe05275b062820d'};
export const sha=b=>createHash('sha256').update(b).digest('hex');
export const fact=(v,s)=>{if(!v)throw Error(s);};
export function read(file,max=1048576){const s=fs.lstatSync(file);fact(s.isFile()&&!s.isSymbolicLink()&&s.size<=max,'bounded_regular_file_required');return fs.readFileSync(file);}
export const json=file=>JSON.parse(read(file));
export function save(){throw Error('journal_write_refused');}
export function codeState(){throw Error('unused');}
export function adoption(){throw Error('unused');}
export function configured(){throw Error('unused');}
export function unsignedResult(){throw Error('unused');}
`);
  const workspace = path.join(root, 'workspace');
  mkdirSync(path.join(workspace, 'tmp/grand-closeout/demand-expansion-20261203t1915/payer-adoption'), {recursive: true, mode: 0o700});
  historicalFixtures(workspace, roundQa);
  installOriginals(workspace);
  return {root, roundQa, workspace};
}
async function loadCommitments(roundQa, workspace) {
  process.env.READER_WORKSPACE = workspace;
  return import(`${pathToFileURL(path.join(roundQa, 'round-common.mjs')).href}?run=${Date.now()}-${Math.random()}`);
}

test('age alone and charged false alone stay refused', () => {
  refuses({ageSeconds: 100000}, 'age_alone_not_a_received_proof');
  refuses({providerCharged: false}, 'charged_false_alone_not_a_received_proof');
});

test('a changed nonce, hash, or chain stays refused', () => {
  refuses(parts({proofRaw: mutate(parts().proofRaw, (value) => { value.nonce = `0x${'ab'.repeat(32)}`; })}), 'expired_unused_nonce_changed');
  refuses(parts({attemptRaw: mutate(parts().attemptRaw, (value) => { value.startedAt = '2020-01-01T00:00:00.000Z'; })}), 'expired_unused_journal_hash_changed');
  refuses(parts({rpcRaw: mutate(parts().rpcRaw, (value) => { value.block.hash = `0x${'11'.repeat(32)}`; })}), 'expired_unused_chain_changed');
});

test('a used authorization or a pre-expiry block stays refused', () => {
  refuses(parts({rpcRaw: mutate(parts().rpcRaw, (value) => { value.results[0] = `0x${'0'.repeat(63)}1`; })}), 'used_authorization_refused');
  refuses(parts({rpcRaw: mutate(parts().rpcRaw, (value) => { value.block.timestamp = `0x${BigInt('1797006044').toString(16)}`; })}), 'pre_expiry_block_refused');
});

test('commitments returns only the historical known_no_settlement join', async () => {
  const env = layout();
  try {
    const before = load();
    const {commitments} = await loadCommitments(env.roundQa, env.workspace);
    const got = commitments();
    assert.equal(got.knownNoSettlement.length, 1);
    assert.equal(got.knownNoSettlement[0].classification, 'known_no_settlement');
    assert.equal(got.knownNoSettlement[0].receiveOnly, true);
    assert.equal(got.knownNoSettlement[0].replay, false);
    assert.equal(got.knownNoSettlement[0].permanent, true);
    assert.equal(got.knownNoSettlement[0].freshApprovedCalls, undefined);
    assert.equal(got.qualifiedOriginalSuccessors.some((row) => row.purpose === 'bazaar-careers-board-20261211-v1'), false);
    assert.equal(got.unresolved.length, 0);
    const result = readFileSync(path.join(originals, names.result));
    const stored = readFileSync(path.join(env.workspace, 'id/mail-review-20261211/BAZAAR-EXECUTION/approved-round-20261211/careers-board', names.result));
    assert.equal(sha(stored), sha(before.result));
    assert.equal(JSON.parse(stored.toString()).state, 'settlement_unknown');
    assert.equal(sha(result), sha(before.result));
  } finally {
    rmSync(env.root, {recursive: true, force: true});
  }
});

test('another signed unknown attempt stays blocked', async () => {
  const env = layout();
  try {
    otherUnknown(env.workspace);
    const {commitments} = await loadCommitments(env.roundQa, env.workspace);
    assert.throws(() => commitments(), (error) => {
      assert.equal(error.message, 'unresolved_owner_attempt_receive_before_any_new_send');
      assert.deepEqual(error.unresolved.map((row) => row.purpose), ['other-signed-unknown-blocked']);
      return true;
    });
  } finally {
    rmSync(env.root, {recursive: true, force: true});
  }
});

test('recovery restores the original proof and commitments joins it again', async () => {
  const env = layout();
  const proofPath = path.join(env.workspace, 'id/mail-review-20261211/BAZAAR-EXECUTION/approved-round-20261211/careers-board', names.proof);
  const original = readFileSync(path.join(originals, names.proof));
  try {
    const broken = mutate(original, (value) => { value.nonce = `0x${'cd'.repeat(32)}`; });
    writeFileSync(proofPath, broken, {mode: 0o600});
    const refused = await loadCommitments(env.roundQa, env.workspace);
    assert.throws(() => refused.commitments(), /expired_unused_nonce_changed/);
    writeFileSync(proofPath, original, {mode: 0o600});
    const restored = await loadCommitments(env.roundQa, env.workspace);
    const got = restored.commitments();
    assert.equal(got.knownNoSettlement[0].classification, 'known_no_settlement');
    assert.equal(got.knownNoSettlement[0].replay, false);
    assert.equal(sha(readFileSync(path.join(env.workspace, 'id/mail-review-20261211/BAZAAR-EXECUTION/approved-round-20261211/careers-board', names.result))), sha(readFileSync(path.join(originals, names.result))));
  } finally {
    rmSync(env.root, {recursive: true, force: true});
  }
});

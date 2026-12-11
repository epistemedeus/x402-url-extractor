import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,chmodSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {noteCareersReceivedProof,receiveExpiredUnusedCareersProof} from './round-common.mjs';

const src='/tmp/bazaar-recon/round/files';
const names={
  attempt:'bazaar-careers-board-20261211-v1.attempt.json',
  send:'bazaar-careers-board-20261211-v1.send.json',
  result:'bazaar-careers-board-20261211-v1.result.json',
  proof:'NO-SETTLEMENT-RECEIVED.json',
  rpc:'NO-SETTLEMENT-RPC-ORIGINAL.private.json',
  admission:'SIGNED-TRANSPORT-ADMISSION.json',
  paid:'PAID-ORIGINAL.json',
  body:'BODY.private.json'
};
const review={
  source:'9a8d817f1176d484233b77d03cd8e89362957b1f',
  deployment:'008468c8-3ff3-437c-b95d-6fb18e71fa5f',
  policySha256:'22a008f60775c1ec08a01c6f0f06d86d3b1a2a9281e3e8e3888dbce6879a8dde'
};
const settled=['extract','enrich','scan','schemaforge','wallet-enrich','morpho-position'];
const load=()=>Object.fromEntries(Object.entries(names).map(([key,name])=>[key,readFileSync(path.join(src,name))]));
const sha=b=>createHash('sha256').update(b).digest('hex');
function parts(over={}){
  const raw=load();
  return {
    attemptRaw:raw.attempt,sendRaw:raw.send,resultRaw:raw.result,proofRaw:raw.proof,rpcRaw:raw.rpc,
    admissionRaw:raw.admission,paidOriginalRaw:raw.paid,bodyRaw:raw.body,review:{...review},...over
  };
}
function mutate(raw,edit){
  const value=JSON.parse(raw.toString());
  edit(value);
  return Buffer.from(JSON.stringify(value));
}
function refuses(input,code){
  assert.throws(()=>receiveExpiredUnusedCareersProof(input),new RegExp(code));
}

test('positive received proof is receive-only and unlocks only the two reviewed calls',()=>{
  const before=load();
  const got=receiveExpiredUnusedCareersProof(parts());
  assert.equal(got.receiveOnly,true);
  assert.equal(got.replay,false);
  assert.equal(got.permanent,true);
  assert.equal(got.classification,'known_no_settlement');
  assert.deepEqual(got.freshApprovedCalls.map(call=>call.id),['opportunity-preflight','agent-discoverability-audit']);
  assert.equal(got.freshApprovedCalls.some(call=>settled.includes(call.id)||call.id==='careers-board'),false);
  for(const [key,name] of Object.entries(names))assert.equal(sha(readFileSync(path.join(src,name))),sha(before[key]));
});

test('age alone, charged false alone, and a changed nonce, hash, chain, use, or pre-expiry block stay refused',()=>{
  refuses({ageSeconds:100000},'age_alone_not_a_received_proof');
  refuses({providerCharged:false},'charged_false_alone_not_a_received_proof');
  refuses(parts({proofRaw:mutate(parts().proofRaw,value=>{value.nonce='0x'+'ab'.repeat(32);})}),'expired_unused_nonce_changed');
  refuses(parts({attemptRaw:mutate(parts().attemptRaw,value=>{value.startedAt='2020-01-01T00:00:00.000Z';})}),'expired_unused_journal_hash_changed');
  refuses(parts({rpcRaw:mutate(parts().rpcRaw,value=>{value.block.hash='0x'+'11'.repeat(32);})}),'expired_unused_chain_changed');
  refuses(parts({rpcRaw:mutate(parts().rpcRaw,value=>{value.results[0]='0x'+'0'.repeat(63)+'1';})}),'used_authorization_refused');
  refuses(parts({rpcRaw:mutate(parts().rpcRaw,value=>{value.block.timestamp='0x'+BigInt('1797006044').toString(16);})}),'pre_expiry_block_refused');
  refuses(parts({review:{...review,source:'12347599ddf4651723b8fe84cb49967904668322'}}),'unsigned_source_deployment_or_policy_unreviewed');
});

test('recovery replays the original proof after a refused mutation',()=>{
  assert.throws(()=>receiveExpiredUnusedCareersProof(parts({proofRaw:mutate(parts().proofRaw,value=>{value.nonce='0x'+'cd'.repeat(32);})})),/expired_unused_nonce_changed/);
  const got=receiveExpiredUnusedCareersProof(parts());
  assert.equal(got.receiveOnly,true);
  assert.equal(got.replay,false);
  assert.deepEqual(got.freshApprovedCalls.map(call=>call.id),['opportunity-preflight','agent-discoverability-audit']);
});

test('normal reader replay after adoption keeps the original journals and the same receive-only result',()=>{
  const root=process.env.READER_WORKSPACE;
  const base=path.join(root,'id/mail-review-20261211/BAZAAR-EXECUTION/approved-round-20261211/careers-board');
  mkdirSync(base,{recursive:true,mode:0o700});
  for(const name of Object.values(names)){
    const dest=path.join(base,name);
    writeFileSync(dest,readFileSync(path.join(src,name)),{mode:0o600});
    chmodSync(dest,0o600);
  }
  writeFileSync(path.join(base,'UNSIGNED-SOURCE-DEPLOYMENT-POLICY.json'),JSON.stringify(review),{mode:0o600});
  const attempt=readFileSync(path.join(src,names.attempt));
  const send=readFileSync(path.join(src,names.send));
  const result=readFileSync(path.join(src,names.result));
  const got=noteCareersReceivedProof(attempt,send,result);
  assert.equal(got.purpose,'bazaar-careers-board-20261211-v1');
  assert.equal(got.receiveOnly,true);
  assert.equal(got.replay,false);
  assert.equal(JSON.parse(result.toString()).state,'settlement_unknown');
  assert.equal(sha(readFileSync(path.join(base,names.attempt))),sha(attempt));
  assert.equal(sha(readFileSync(path.join(base,names.send))),sha(send));
  assert.equal(sha(readFileSync(path.join(base,names.result))),sha(result));
  assert.deepEqual(got.freshApprovedCalls.map(call=>[call.id,call.amountAtomic]),[['opportunity-preflight','50000'],['agent-discoverability-audit','50000']]);
});

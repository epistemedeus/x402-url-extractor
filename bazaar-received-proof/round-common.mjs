import {constants,openSync,fstatSync,closeSync,readFileSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {receivedHistoricalFinancialJoins} from './historical-financial-joins.mjs';
import {fs,path,spawnSync,dir,workspace,root,pins,sha,fact,read,json,save,codeState,adoption,configured,unsignedResult} from '../common.mjs';
export {fs,path,workspace,root,pins,sha,fact,read,json,save,codeState,adoption,configured,unsignedResult,pathToFileURL,createRequire};
export const here=fileURLToPath(new URL('./',import.meta.url));
export const ASSET='0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const NETWORK='eip155:8453',MAXIMUM=43000n;
export const lower=x=>typeof x==='string'?x.toLowerCase():'';
export const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function durable(file,value){save(file,value);const fd=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
export function parse(required){const argv=process.argv.slice(2),out={};fact(argv.length===required.length*2,'explicit_arguments_required');for(let i=0;i<argv.length;i+=2){fact(required.includes(argv[i])&&!Object.hasOwn(out,argv[i]),'unknown_duplicate_argument');out[argv[i]]=argv[i+1];}fact(required.every(k=>out[k]),'missing_argument');if(out['--purpose'])fact(/^[A-Za-z0-9][A-Za-z0-9_-]{15,80}$/.test(out['--purpose']),'fresh_bounded_purpose_required');return out;}
export function gates(adoptFile,unsignedFile,negativeFile){
  for(const p of [adoptFile,unsignedFile,negativeFile])fact(path.isAbsolute(p),'absolute_receipt_required');
  const a=adoption(adoptFile),u=json(unsignedFile),n=json(negativeFile);
  fact(u.schema==='pilot.seven-normal-unsigned.v1'&&u.normalCli===true&&u.entryBlob===pins.entryBlob&&u.policySha256===pins.candidateSha256&&u.walletRead===false&&u.signed===false&&u.sent===false,'seven_normal_unsigned_required');
  fact(u.gateway.source===pins.gateway.source&&u.gateway.deployment===pins.gateway.deployment&&u.adoption.purpose===a.purpose&&u.receipts?.length===7,'unsigned_source_or_adoption_mismatch');
  u.receipts.forEach((r,i)=>{fact(r.resource===pins.rows[i].resource&&r.amount===pins.rows[i].amount&&r.timeout===pins.rows[i].timeout&&r.id===pins.rows[i].id,'unsigned_exact_target_mismatch');unsignedResult(r.result);});
  fact(n.schema==='pilot.actual-entry-inert-negatives.v1'&&n.entryBlob===pins.entryBlob&&n.policySha256===pins.candidateSha256&&n.realWalletRead===false&&n.signed===false&&n.sent===false&&n.results?.length===2,'inert_negative_receipt_required');
  for(const name of ['wrong-path','wrong-signer']){const r=n.results.find(x=>x.name===name);fact(r?.passed===true&&r.refused===true&&r.realWalletRead===false&&r.signedFetches===0&&r.signCalls===0&&r.clientCalls===0&&r.signed===false&&r.sent===false,'negative_boundary_unreceived');}
  fact(pins.rows.reduce((s,r)=>s+BigInt(r.amount),0n)===MAXIMUM,'round_sum_changed');
  const quoteFile=path.join(workspace,'tmp/grand-closeout/reviewed-paths-20261203t2250/P1-GATEWAY-HEADER0008/INSTALLED-721/QUOTE-RECEIVED.json'),quoteRaw=read(quoteFile),quote=JSON.parse(quoteRaw);fact(sha(quoteRaw)===pins.quoteReceiptSha256&&quote.source===pins.gateway.source&&quote.providerDeployment===pins.gateway.deployment&&quote.rows?.length===7,'installed_seven_header_receipt_changed');quote.rows.forEach((r,i)=>fact(r.url===pins.rows[i].resource&&r.passed===true&&r.exit===0&&r.rawHeaderBlockBytes<=6500&&r.descriptionChars>=140&&r.descriptionChars<=170&&r.descriptionExact===true&&r.infoAndSchemaPresent===true&&r.resourceUrlExact===true&&Object.values(r.typedOutputFields).every(Boolean),'installed_seven_header_gate_unreceived'));
  return {unsigned:u,refs:{adoption:{file:adoptFile,sha256:sha(read(adoptFile))},unsigned:{file:unsignedFile,sha256:sha(read(unsignedFile))},negative:{file:negativeFile,sha256:sha(read(negativeFile))},installedHeaders:{file:quoteFile,sha256:sha(quoteRaw)}}};
}
// Reads only enrolled scope metadata at Main execution. This is not a key loader.
// The unchanged enrolled entry rechecks treasury exclusion and loads its own signer.
export function scopedPayer(){const f=path.join(root,'owner-canary-payer-scope.json');const fd=openSync(f,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);let s;try{const st=fstatSync(fd);fact(st.isFile()&&!(st.mode&0o077)&&st.size<=4096&&st.uid===process.getuid(),'private_enrolled_scope_required');s=JSON.parse(readFileSync(fd));}finally{closeSync(fd);}fact(s.schema==='pilot.owner-canary-payer-scope.v1'&&s.network===NETWORK&&lower(s.payer)===lower(pins.payer)&&path.isAbsolute(s.walletFile),'enrolled_payer_scope_changed');if(process.env.BUYER_WALLET_FILE)fact(path.resolve(process.env.BUYER_WALLET_FILE)===path.resolve(s.walletFile),'caller_wallet_override_not_enrolled');return {walletFile:path.resolve(s.walletFile),safe:{payer:pins.payer,network:NETWORK,scopeSchema:s.schema,enrolledPathBound:true,walletLoaded:false}};}
export function rpc(requests){const r=spawnSync('curl',['--silent','--show-error','--connect-timeout','8','--max-time','25','-H','Content-Type: application/json','--data-binary','@-','https://mainnet.base.org'],{input:JSON.stringify(requests),encoding:'utf8',timeout:30000,maxBuffer:262144});fact(r.status===0&&!r.error,'public_base_rpc_unreceived');const rows=JSON.parse(r.stdout);fact(Array.isArray(rows)&&rows.length===requests.length,'public_base_rpc_shape');for(const q of requests)fact(rows.filter(x=>x.id===q.id).length===1&&!rows.find(x=>x.id===q.id).error,'public_base_rpc_error');return id=>rows.find(x=>x.id===id).result;}
export function balance(required){const get=rpc([{jsonrpc:'2.0',id:1,method:'eth_chainId',params:[]},{jsonrpc:'2.0',id:2,method:'eth_call',params:[{to:ASSET,data:'0x70a08231'+pins.payer.slice(2).padStart(64,'0')},'latest']},{jsonrpc:'2.0',id:3,method:'eth_getBalance',params:[pins.payer,'latest']},{jsonrpc:'2.0',id:4,method:'eth_blockNumber',params:[]}]);fact(get(1)==='0x2105'&&[2,3,4].every(i=>/^0x[0-9a-f]+$/i.test(get(i)||'')),'public_base_chain_or_balance_invalid');const value=BigInt(get(2));fact(value>=required,'remaining_round_balance_insufficient');return {at:new Date().toISOString(),rpc:'https://mainnet.base.org',network:NETWORK,payer:pins.payer,asset:ASSET,block:BigInt(get(4)).toString(),usdcAtomic:value.toString(),ethWei:BigInt(get(3)).toString(),requiredAtomic:required.toString(),adequate:true,walletRead:false,signed:false,sent:false};}
function receivedJoins(){const m=json(path.join(here,'HISTORICAL-RECONCILIATIONS.json'));const values={};for(const [name,p]of Object.entries(m.files)){const raw=read(path.join(workspace,p.file));fact(raw.length===p.bytes&&sha(raw)===p.sha256,'historical_received_join_changed');values[name]=JSON.parse(raw);}const qa=values['TWO-QA-EXCLUSION-RECEIVED.json'];fact(qa.source==='c1f52d9c06b8b0c2ae1bcea3f57e22f98f5bc6c7'&&qa.storedInternalPaidEventsQualified===true&&qa.outsideDemandEligible===false&&qa.independentRevenueEligible===false,'historical_stored_qa_join_required');const joins=[];for(const prefix of ['SELLER','PREFLIGHT']){const r=values[prefix+'-RECONCILED-RECEIVED.json'],s=values[prefix+'-SIGNED-TRANSPORT-ADMISSION.json'];fact(r.purpose===s.purpose&&r.amountAtomic===s.amountAtomic&&r.network===NETWORK&&lower(r.payer)===lower(pins.payer)&&lower(r.payee)===lower(pins.recipient)&&r.signedReceiptVerified&&r.receiptTransactionBound&&r.chainTransferVerified&&r.authorizationNonceVerified&&r.currentStrictVerifierPassed&&r.additionalSignedTransports===0&&/^0x[0-9a-f]{64}$/i.test(r.transaction)&&/^0x[0-9a-f]{64}$/i.test(s.nonce),'historical_original_join_incomplete');const e=qa.matches.find(x=>x.file.startsWith('commerce-events')&&lower(x.settlementReference)===lower(r.transaction)&&x.route===new URL(s.resource).pathname&&x.kind==='paid'&&x.status===200&&x.paymentPresent===true&&x.originClass==='internal');fact(e&&qa.matches.some(x=>x.file==='commerce-paid-success-evidence.ndjson'&&x.id===e.id&&lower(x.settlementReference)===lower(r.transaction)&&x.originClass==='internal'&&x.payerClass==='internal'),'historical_internal_event_join_unreceived');joins.push({purpose:r.purpose,target:s.resource,amount:r.amountAtomic,transaction:r.transaction,source:qa.source});}
  const rounds=path.join(here,'rounds');if(fs.existsSync(rounds))for(const name of fs.readdirSync(rounds)){const d=path.join(rounds,name);if(!fs.lstatSync(d).isDirectory()||fs.lstatSync(d).isSymbolicLink())continue;for(let i=0;i<7;i++){const f=path.join(d,'route-'+i,'RECONCILED-RECEIVED.json');if(!fs.existsSync(f))continue;const r=json(f);fact(r.schema==='pilot.qa315-original-reconciled.v1'&&r.signedReceiptVerified&&r.chainTransferVerified&&r.authorizationNonceVerified&&r.additionalSignedTransports===0,'round_original_join_incomplete');joins.push({purpose:r.purpose,target:r.resource,amount:r.amountAtomic,transaction:r.transaction,source:r.gatewaySource,attemptSha256:r.attemptSha256});}}return joins.concat(receivedHistoricalFinancialJoins({here,workspace,path,json,read,sha,fact,pins,lower,ASSET,NETWORK}));}
function attemptPaths(roots){
  // Enumerate names only. No general directory-entry budget and no content search.
  const argv=['--files','--hidden','--no-ignore','--null','-g','*.attempt.json','-g','!**/node_modules/**','-g','!**/.git/**',...roots];
  const r=spawnSync('rg',argv,{cwd:workspace,env:{PATH:process.env.PATH},timeout:30000,maxBuffer:2097152});
  fact(!r.error&&(r.status===0||r.status===1)&&r.stderr?.length===0,'attempt_path_inventory_unreceived');
  fact(Buffer.isBuffer(r.stdout)&&r.stdout.length<=2097152&&(r.stdout.length===0||r.stdout.at(-1)===0),'attempt_path_inventory_bound_or_shape');
  const strings=r.stdout.length?r.stdout.toString('utf8').slice(0,-1).split('\0'):[];
  fact(strings.length<=20000&&Buffer.from(r.stdout.toString('utf8')).equals(r.stdout),'attempt_matched_path_limit_or_encoding');
  const selected=[...new Set(strings.map(p=>path.resolve(workspace,p)))].sort();
  for(const p of selected)fact(p.endsWith('.attempt.json')&&roots.some(r=>p.startsWith(path.resolve(r)+path.sep)),'attempt_path_outside_declared_roots');
  return {selected,inventory:{method:'native_rg_filename_only',matchedPathCount:selected.length,rawMatchedPaths:strings.length,stdoutBytes:r.stdout.length,stdoutSha256:sha(r.stdout),maximumMatchedPaths:20000,maximumOutputBytes:2097152,timeoutMs:30000,roots}};
}

const CAREERS_EXPIRED_UNUSED={
  purpose:'bazaar-careers-board-20261211-v1',
  target:'https://agents.samedaydesk.com/data/careers-board?board=acxiom',
  amountAtomic:'5000',
  network:'eip155:8453',
  payer:'0x6e031d550e5d2ee9b2ee3518ac823000f4c2b54b',
  asset:'0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  recipient:'0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee',
  nonce:'0x27f8a7970befc7f970b3a68092b9c01b611cfda424cefb3d240f41de7b2e5e97',
  validBefore:'1797006044',
  finalizedBlock:'69080810',
  finalizedTimestamp:'1797006537',
  finalizedBlockHash:'0xa1d8e4a726f6dd87f59e863a7fb5a73782f3bb4c5a92145d09d1c598a67c3835',
  attemptSha256:'f7be43e6eb96151cf49a18aca441893875d51b9ecbdd5c7c371353a627b9f491',
  sendSha256:'a6eadb30a437e40c4c8b0f516bbd1b4510d22663381907ffc93b7dd8403547bb',
  resultSha256:'c27e937c31e1d8a8f06a45dfd23a02d980d0505647378ca34726b31b2df145d5',
  proofSha256:'8f2d03c8db0c66b77c9fdd26d8ebd53f22b8691023d63aa7367a0d9870405134',
  rpcSha256:'fe25191ff6384c9399e1871324e1f4f9aaeb539742664394ab77f170590f389f',
  admissionSha256:'a7b055500b5415bba38ad7b554e7d0e980e6935a8ca8ae5b1091dfeaf3102408',
  paidOriginalSha256:'6d5cea62fb00634475e664948d53c2b9132d1faa521ede70e3903a58c3256504',
  bodySha256:'59897f8c2b56f502b43267f4ba83f130a68de2877370a8c33ecf15a53d016d82',
  balanceAtomic:'147000',
  source:'9a8d817f1176d484233b77d03cd8e89362957b1f',
  deployment:'008468c8-3ff3-437c-b95d-6fb18e71fa5f',
  policySha256:'22a008f60775c1ec08a01c6f0f06d86d3b1a2a9281e3e8e3888dbce6879a8dde'
};
const FRESH_APPROVED_CALLS=Object.freeze([
  Object.freeze({id:'opportunity-preflight',amountAtomic:'50000',target:'https://agents.samedaydesk.com/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4'}),
  Object.freeze({id:'agent-discoverability-audit',amountAtomic:'50000',target:'https://agents.samedaydesk.com/distribution/agent-discoverability-audit?origin=https%3A%2F%2Fsamedaydesk.com&intent=extract%20a%20public%20web%20page%20into%20structured%20JSON'})
]);
const UNUSED_AUTHORIZATION='0x'+'0'.repeat(64);
function authorizationWords(call,tag){
  fact(call?.method==='eth_call'&&Array.isArray(call.params)&&call.params[1]===tag,'expired_unused_call_tag_changed');
  const tx=call.params[0],data=String(tx?.data||'');
  fact(lower(tx?.to)===lower(CAREERS_EXPIRED_UNUSED.asset)&&data.startsWith('0xe94a0102')&&data.length===138,'expired_unused_authorization_call_changed');
  return {payer:'0x'+data.slice(34,74),nonce:'0x'+data.slice(74,138)};
}
export function receiveExpiredUnusedCareersProof({attemptRaw,sendRaw,resultRaw,proofRaw,rpcRaw,admissionRaw,paidOriginalRaw,bodyRaw,review}={}){
  const alone=arguments[0]&&typeof arguments[0]==='object'?Object.keys(arguments[0]):[];
  if(alone.length===1&&arguments[0].providerCharged===false)fact(false,'charged_false_alone_not_a_received_proof');
  if(alone.length===1&&Number.isFinite(arguments[0].ageSeconds))fact(false,'age_alone_not_a_received_proof');
  fact(attemptRaw&&sendRaw&&resultRaw&&proofRaw&&rpcRaw&&admissionRaw&&paidOriginalRaw&&bodyRaw&&review,'expired_unused_proof_unreceived');
  const pin=CAREERS_EXPIRED_UNUSED;
  const proof=JSON.parse(proofRaw),rpc=JSON.parse(rpcRaw),admission=JSON.parse(admissionRaw),paid=JSON.parse(paidOriginalRaw),body=JSON.parse(bodyRaw);
  const attempt=JSON.parse(attemptRaw),send=JSON.parse(sendRaw),result=JSON.parse(resultRaw);
  fact(proof.nonce===pin.nonce&&admission.nonce===pin.nonce,'expired_unused_nonce_changed');
  fact(proof.network===pin.network&&lower(proof.asset)===lower(pin.asset)&&lower(rpc.block?.hash)===lower(pin.finalizedBlockHash)&&String(BigInt(rpc.block.number))===pin.finalizedBlock,'expired_unused_chain_changed');
  fact(BigInt(rpc.block.timestamp)>BigInt(pin.validBefore),'pre_expiry_block_refused');
  fact(String(BigInt(rpc.block.timestamp))===pin.finalizedTimestamp,'expired_unused_chain_changed');
  fact(Array.isArray(rpc.calls)&&rpc.calls.length===3&&Array.isArray(rpc.results)&&rpc.results.length===3,'expired_unused_rpc_shape_changed');
  for(const [call,tag] of [[rpc.calls[0],'0x'+BigInt(pin.finalizedBlock).toString(16)],[rpc.calls[1],'latest']]){
    const words=authorizationWords(call,tag);
    fact(lower(words.payer)===lower(pin.payer)&&lower(words.nonce)===lower(pin.nonce),'expired_unused_nonce_changed');
  }
  fact(rpc.results[0]===UNUSED_AUTHORIZATION&&rpc.results[1]===UNUSED_AUTHORIZATION,'used_authorization_refused');
  fact(sha(attemptRaw)===pin.attemptSha256&&sha(sendRaw)===pin.sendSha256&&sha(resultRaw)===pin.resultSha256,'expired_unused_journal_hash_changed');
  fact(sha(proofRaw)===pin.proofSha256&&sha(rpcRaw)===pin.rpcSha256&&sha(admissionRaw)===pin.admissionSha256&&sha(paidOriginalRaw)===pin.paidOriginalSha256&&sha(bodyRaw)===pin.bodySha256,'expired_unused_source_hash_changed');
  fact(attempt.schemaVersion==='samedaydesk.owner-canary-attempt.v1'&&attempt.purposeId===pin.purpose&&attempt.state==='attempt_started'&&attempt.target===pin.target&&attempt.amountAtomic===pin.amountAtomic&&attempt.network===pin.network&&lower(attempt.asset)===lower(pin.asset)&&lower(attempt.recipient)===lower(pin.recipient),'expired_unused_attempt_terms_changed');
  fact(send.schemaVersion==='samedaydesk.owner-canary-send.v1'&&send.purposeId===pin.purpose&&send.state==='settlement_unknown','expired_unused_send_journal_changed');
  fact(result.schemaVersion==='samedaydesk.owner-canary-result.v1'&&result.purposeId===pin.purpose&&result.state==='settlement_unknown'&&result.attemptSha256===pin.attemptSha256&&result.httpStatus===503&&result.bodySha256===pin.bodySha256,'expired_unused_result_journal_changed');
  fact(proof.schema==='pilot.expired-unused-authorization-receiving.v1'&&proof.purpose===pin.purpose&&proof.target===pin.target&&proof.amountAtomic===pin.amountAtomic&&lower(proof.payer)===lower(pin.payer)&&proof.validBefore===pin.validBefore&&proof.finalizedBlock===pin.finalizedBlock&&proof.finalizedTimestamp===pin.finalizedTimestamp&&proof.authorizationUsedAtFinalized===false&&proof.authorizationUsedAtLatest===false&&proof.balanceAtomic===pin.balanceAtomic&&proof.providerCharged===false&&proof.classification==='known_no_settlement'&&proof.additionalSignedTransports===0&&proof.originalJournalUnchanged===true,'expired_unused_proof_binding_changed');
  fact(proof.originals['bazaar-careers-board-20261211-v1.attempt.json'].sha256===pin.attemptSha256&&proof.originals['bazaar-careers-board-20261211-v1.send.json'].sha256===pin.sendSha256&&proof.originals['bazaar-careers-board-20261211-v1.result.json'].sha256===pin.resultSha256,'expired_unused_original_pins_changed');
  fact(admission.purpose===pin.purpose&&admission.target===pin.target&&admission.amountAtomic===pin.amountAtomic&&lower(admission.payer)===lower(pin.payer)&&lower(admission.payee)===lower(pin.recipient)&&lower(admission.asset)===lower(pin.asset)&&admission.validBefore===pin.validBefore&&admission.signatureStored===false,'expired_unused_admission_changed');
  fact(paid.purpose===pin.purpose&&paid.target===pin.target&&paid.state==='receive_original_no_replay'&&paid.automaticReplay===false&&paid.signedTransports===1,'expired_unused_paid_original_changed');
  fact(body.charged===false&&body.outcome==='unavailable'&&body.liveStatus==='source_failure'&&body.coverage?.httpStatus===429,'expired_unused_body_not_the_bound_source_failure');
  fact(BigInt(rpc.results[2])===BigInt(pin.balanceAtomic),'expired_unused_balance_changed');
  fact(review&&Object.keys(review).sort().join()==='deployment,policySha256,source'&&review.source===pin.source&&review.deployment===pin.deployment&&review.policySha256===pin.policySha256,'unsigned_source_deployment_or_policy_unreviewed');
  return {purpose:pin.purpose,target:pin.target,amountAtomic:pin.amountAtomic,payer:pin.payer,asset:pin.asset,network:pin.network,nonce:pin.nonce,receiveOnly:true,replay:false,permanent:true,classification:'known_no_settlement',freshApprovedCalls:FRESH_APPROVED_CALLS,reviewAccepted:true,journalBytesPreserved:true};
}
export function noteCareersReceivedProof(attemptRaw,sendRaw,resultRaw){
  const base=path.join(workspace,'id/mail-review-20261211/BAZAAR-EXECUTION/approved-round-20261211/careers-board');
  fact(fs.existsSync(base)&&fs.lstatSync(base).isDirectory()&&!fs.lstatSync(base).isSymbolicLink(),'expired_unused_proof_unreceived');
  const file=name=>{const raw=read(path.join(base,name));return raw;};
  const archived={attempt:file('bazaar-careers-board-20261211-v1.attempt.json'),send:file('bazaar-careers-board-20261211-v1.send.json'),result:file('bazaar-careers-board-20261211-v1.result.json')};
  fact(sha(archived.attempt)===sha(attemptRaw)&&sha(archived.send)===sha(sendRaw)&&sha(archived.result)===sha(resultRaw),'expired_unused_journal_hash_changed');
  return receiveExpiredUnusedCareersProof({attemptRaw,sendRaw,resultRaw,proofRaw:file('NO-SETTLEMENT-RECEIVED.json'),rpcRaw:file('NO-SETTLEMENT-RPC-ORIGINAL.private.json'),admissionRaw:file('SIGNED-TRANSPORT-ADMISSION.json'),paidOriginalRaw:file('PAID-ORIGINAL.json'),bodyRaw:file('BODY.private.json'),review:json(path.join(base,'UNSIGNED-SOURCE-DEPLOYMENT-POLICY.json'))});
}

function journalPresent(file){try{fs.lstatSync(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function privateJournal(file){const before=fs.lstatSync(file);fact(before.isFile()&&!before.isSymbolicLink()&&before.size<=16384&&!(before.mode&0o077)&&before.uid===process.getuid(),'private_attempt_send_result_journal_required');const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const st=fstatSync(fd);fact(st.isFile()&&st.size<=16384&&!(st.mode&0o077)&&st.uid===process.getuid()&&st.dev===before.dev&&st.ino===before.ino,'journal_changed_during_open');const raw=readFileSync(fd);fact(raw.length<=16384,'journal_read_byte_bound');return {raw,value:JSON.parse(raw)};}finally{closeSync(fd);}}
export function commitments(){const joins=receivedJoins(),resolved=[],receiveOnly=[],freshApprovedCalls=[],roots=[path.join(workspace,'id'),path.join(workspace,'tmp/grand-closeout/demand-expansion-20261203t1915/payer-adoption'),dir],pending=[];const {selected,inventory}=attemptPaths(roots);let matched=0;for(const p of selected){const {raw:attemptRaw,value:v}=privateJournal(p);if(v.schemaVersion!=='samedaydesk.owner-canary-attempt.v1')continue;matched++;const result=p.replace(/\.attempt\.json$/,'.result.json'),send=p.replace(/\.attempt\.json$/,'.send.json'),sent=journalPresent(send);let terminal=null,resultRaw=null,sendRaw=null;if(journalPresent(result)){const got=privateJournal(result);resultRaw=got.raw;terminal=got.value;fact(terminal.schemaVersion==='samedaydesk.owner-canary-result.v1'&&terminal.purposeId===v.purposeId&&terminal.attemptSha256===sha(attemptRaw),'terminal_attempt_binding_changed');}if(sent){const got=privateJournal(send);sendRaw=got.raw;const s=got.value;fact(s.schemaVersion==='samedaydesk.owner-canary-send.v1'&&s.purposeId===v.purposeId&&s.state==='settlement_unknown'&&(!s.attemptSha256||s.attemptSha256===sha(attemptRaw)),'send_attempt_binding_changed');}if(terminal?.state==='known_no_settlement'||terminal?.state==='paid_response_received')continue;const joined=joins.find(x=>x.purpose===v.purposeId&&x.target===v.target&&x.amount===v.amountAtomic&&v.network===NETWORK&&lower(v.asset)===lower(ASSET)&&lower(v.recipient)===lower(pins.recipient)&&(!x.attemptSha256||x.attemptSha256===sha(attemptRaw)));if(joined){fact(sent,'received_original_send_journal_missing');resolved.push(joined);continue;}if(v.purposeId==='bazaar-careers-board-20261211-v1'){const received=noteCareersReceivedProof(attemptRaw,sendRaw,resultRaw);fact(received.receiveOnly===true&&received.replay===false&&received.permanent===true&&received.freshApprovedCalls.every(call=>call.id==='opportunity-preflight'||call.id==='agent-discoverability-audit'),'careers_original_not_receive_only');receiveOnly.push(received);freshApprovedCalls=received.freshApprovedCalls;continue;}const age=(Date.now()-Date.parse(v.startedAt))/1000;fact(Number.isFinite(age)&&age>=-60,'attempt_time_invalid');if(sent||age<=900)pending.push({attemptFile:p,purpose:v.purposeId,amountAtomic:v.amountAtomic,target:v.target,sendJournalPresent:sent,ageSeconds:Math.floor(age)});}
  if(pending.length){const e=Error('unresolved_owner_attempt_receive_before_any_new_send');e.unresolved=pending;throw e;}return {at:new Date().toISOString(),matchedFiles:matched,pathInventory:inventory,unresolved:pending,qualifiedOriginalSuccessors:resolved,receiveOnlyOriginals:receiveOnly,freshApprovedCalls,liveCommitmentAtomic:'0',unknownSendsExpireAutomatically:false,unsignedNoSendWindowSeconds:900};}
export function loadRound(round){fact(path.isAbsolute(round),'absolute_round_required');const a=json(path.join(round,'ROUND-ADMISSION.json'));fact(a.schema==='pilot.qa315-seven-round-admission.v1'&&a.maximumAtomic==='43000'&&a.policySha256===pins.candidateSha256&&a.entryBlob===pins.entryBlob,'round_admission_changed');for(const r of Object.values(a.gateRefs))fact(sha(read(r.file))===r.sha256,'round_gate_receipt_changed');const g=gates(a.gateRefs.adoption.file,a.gateRefs.unsigned.file,a.gateRefs.negative.file);fact(same(a.rows,pins.rows)&&a.gateway.source===pins.gateway.source&&a.gateway.deployment===pins.gateway.deployment,'round_target_or_deployment_changed');codeState(pins.candidateSha256);return {admission:a,unsigned:g.unsigned};}
export function priorRoutes(round,index){let total=0n;const transactions=new Set();for(let i=0;i<7;i++){const p=path.join(round,'route-'+i);if(i<index){const r=json(path.join(p,'RECONCILED-RECEIVED.json'));fact(r.schema==='pilot.qa315-original-reconciled.v1'&&r.index===i&&r.resource===pins.rows[i].resource&&r.amountAtomic===pins.rows[i].amount&&r.chainTransferVerified===true&&r.authorizationNonceVerified===true&&r.signedReceiptVerified===true&&r.responseSchemaVerified===true&&r.buyerEchoVerified===true&&r.additionalSignedTransports===0,'prior_original_receiving_required');fact(!transactions.has(lower(r.transaction)),'round_transaction_reused');transactions.add(lower(r.transaction));total+=BigInt(r.amountAtomic);}else fact(!fs.existsSync(p),'route_already_admitted_receive_only');}return {settledAtomic:total.toString(),remainingAtomic:(MAXIMUM-total).toString(),completedRoutes:index};}
export function fail(e){console.error(JSON.stringify({state:'REFUSED_OR_UNKNOWN_RECEIVE_ORIGINAL_NO_REPLAY',errorSha256:sha(String(e?.message??e)),safeCode:/^[A-Za-z0-9_.-]{1,100}$/.test(String(e?.message??''))?e.message:null,...(e.unresolved&&{unresolved:e.unresolved}),automaticReplay:false}));process.exitCode=1;}

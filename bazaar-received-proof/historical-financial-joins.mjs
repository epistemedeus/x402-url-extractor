// Exact received historical money outcomes only. Never promotes old delivery to PASS.
// No network, wallet loader, signer, journal mutation or age-based send clearance.
export function receivedHistoricalFinancialJoins({here,workspace,path,json,read,sha,fact,pins,lower,ASSET,NETWORK}){
  const m=json(path.join(here,'HISTORICAL-SIX-FINANCIAL-JOINS.json'));
  fact(m.schema==='pilot.six-received-historical-financial-outcomes.v1'&&m.rows.length===6&&new Set(m.rows.map(r=>r.key)).size===6,'historical_six_financial_manifest_changed');
  const sources={};for(const [name,p]of Object.entries(m.files)){const raw=read(path.join(workspace,p.file),131072);fact(raw.length===p.bytes&&sha(raw)===p.sha256,'historical_financial_source_changed_'+name);sources[name]=JSON.parse(raw);}
  const ledger=json(path.join(workspace,m.canonicalLedger));fact(ledger.schema==='pilot/experiment-return-ledger/v1'&&ledger.baseCurrency==='USDC'&&Array.isArray(ledger.experiments),'canonical_financial_ledger_unreceived');
  const sameAddress=(a,b)=>lower(a)===lower(b),hex=x=>/^0x[0-9a-f]{64}$/i.test(x||'');
  fact(sources.buyerSource.source==='246e2d78fd5823c95b5af2c61fe3edccccc845c3'&&sources.buyerSource.entryBlob===pins.entryBlob&&sources.buyerSource.activationSuccessful===true&&sources.buyerSource.scopeUnchanged===true,'historical_normal_buyer_source_unreceived');
  const joins=[];
  for(const r of m.rows){
    const a=sources[r.key+'Attempt'],s=sources[r.key+'Send'],t=sources[r.key+'Terminal'];
    fact(a.schemaVersion==='samedaydesk.owner-canary-attempt.v1'&&a.purposeId===r.purpose&&a.target===r.target&&a.amountAtomic===r.amount&&a.startedAt===r.startedAt&&a.network===NETWORK&&sameAddress(a.asset,ASSET)&&sameAddress(a.recipient,pins.recipient)&&sameAddress(r.payer,pins.payer),'historical_attempt_terms_changed_'+r.key);
    fact(m.files[r.key+'Attempt'].sha256===r.attemptSha256&&m.files[r.key+'Send'].sha256===r.sendSha256&&s.schemaVersion==='samedaydesk.owner-canary-send.v1'&&s.purposeId===r.purpose&&s.state==='settlement_unknown'&&t.schemaVersion==='samedaydesk.owner-canary-result.v1'&&t.purposeId===r.purpose&&t.attemptSha256===r.attemptSha256&&t.state==='settlement_unknown','historical_original_journal_binding_changed_'+r.key);
    const e=ledger.experiments.find(x=>x.id===r.canonicalExperiment);fact(e,'historical_canonical_experiment_missing_'+r.key);
    if(r.key==='canary'){
      const p=sources.canaryTransfer,f=sources.canaryFinality,c=sources.canaryResult;
      fact(r.financialOutcome==='finalized_transfer_delivery_unreceived'&&r.amount==='5000'&&c.purpose===r.purpose&&c.source===r.source&&c.state==='settlement_unknown'&&p.purpose===r.purpose&&p.clientAttemptAt===a.startedAt&&p.network===NETWORK&&sameAddress(p.asset,ASSET)&&sameAddress(p.transferFrom,pins.payer)&&sameAddress(p.transferTo,pins.recipient)&&p.amountAtomicUsdc===r.amount&&p.oneExactCanonicalTransfer===true&&p.transactionStatus==='success'&&p.removed===false&&p.transaction===r.transaction,'historical_canary_exact_transfer_unreceived');
      fact(f.schema==='pilot.owner-qa-finality-receiving.v1'&&f.transaction===r.transaction&&f.blockNumber===p.blockNumber&&f.blockHash===p.blockHash&&f.finalized===true&&f.sameCanonicalBlockHashReceivedAgain===true&&BigInt(f.finalizedThrough)>=BigInt(f.blockNumber)&&f.amountAtomicUsdc===r.amount&&f.newSignature===false&&f.newBroadcast===false&&f.originalUnknownClientJournalPreserved===true,'historical_canary_finality_unreceived');
      fact(e.ownerPurchase?.purpose===r.purpose&&e.ownerPurchase.state==='finalized_transfer_delivery_unreceived'&&e.finalizedOwnerPurchaseTransfer?.transaction===r.transaction&&e.finalizedOwnerPurchaseTransfer.finalized===true&&e.finalizedOwnerPurchaseTransfer.blockHash===f.blockHash&&e.finalizedOwnerPurchaseTransfer.amountAtomicUsdc===r.amount&&f.clientBodyOrSignedDeliveryReceiptReceived===false&&r.usefulDeliveryAccepted===false&&r.deliveryReceiptReceived===false,'historical_canary_ledger_or_delivery_boundary_changed');
    }else{
      const request=s.orderRequest;fact(r.amount==='10000'&&r.purpose==='owner-order-'+sha(r.target)&&request&&request.key===r.requestKey&&request.nonce===r.nonce&&request.version===r.version&&sameAddress(request.payer,pins.payer)&&hex(r.nonce)&&s.attemptSha256===r.attemptSha256,'historical_order_request_binding_changed_'+r.key);
      const order=new URL(r.target).pathname.split('/').at(-1);
      if(r.key==='unused'){
        const u=sources.unused;fact(r.financialOutcome==='expired_unused'&&u.order===order&&u.state==='held'&&u.reason==='authorization_expired_unused'&&u.authorizationUsed===false&&u.providerTransaction===null&&u.nonce===r.nonce&&sameAddress(u.payer,pins.payer)&&u.transfers===0&&u.signatureSubmissionCount===1&&BigInt(u.finalizedTimestamp)>BigInt(u.authorizationValidBefore)&&/^0x[0-9a-f]{64}$/i.test(u.finalizedBlockHash),'historical_expired_unused_finalized_proof_unreceived');
        fact(e.orderAttempts?.some(x=>x.paymentReference===order&&x.receivedState==='held'&&x.authorizationUsed===false&&x.transfers===0&&x.evidence===m.files.unused.file),'historical_unused_canonical_join_unreceived');
      }else{
        fact(r.financialOutcome==='paid_refunded'&&hex(r.transaction)&&hex(r.refund)&&e.paymentReference===order&&e.paymentTransaction===r.transaction&&e.refundTransaction===r.refund&&e.refundReceived===true&&e.customerRevenue===false,'historical_paid_refunded_canonical_join_unreceived_'+r.key);
        if(r.key==='agent'){
          const q=sources.agentQa,p=sources.agentPaid,c=sources.agentComplete;
          fact(q.agent===r.target&&q.paymentReference===order&&q.version===request.version&&p.schema==='pilot.protected-owner-order-receiving.v1'&&p.source===r.source&&p.entrySha256==='07d2afecbdc21740bcfdb7f477369bb84a1ec5580b13d87d283b3fd3ced9d8c6'&&p.mode==='--receive'&&p.receiverExit===0&&p.result.order===order&&p.result.state==='paid'&&p.result.agentSendMatched===true&&p.result.transaction===r.transaction,'historical_agent_normal_receipt_unreceived');
          fact(c.site.paymentReference===order&&c.site.state==='refunded'&&c.site.original===r.transaction&&c.site.refund===r.refund&&c.site.amountAtomic===r.amount&&sameAddress(c.site.payer,pins.payer)&&c.protectedBuyerReceive.agentSendMatched===true&&c.protectedBuyerReceive.state==='refunded'&&c.buyerSource===sources.buyerSource.source,'historical_agent_final_round_unreceived');
        }else if(r.key==='wallet'){
          const p=sources.walletReceiving,f=sources.walletFinal,c=sources.walletComplete;
          fact(p.originalNonce===r.nonce&&p.originalRequestKey===r.requestKey&&p.originalTransfer.sendJournalSha256===r.sendSha256&&p.originalTransfer.transaction.hash===r.transaction&&p.finalizedPaid===true&&p.site.paymentReference===order&&p.site.state==='refunded'&&p.site.amountAtomic===r.amount&&sameAddress(p.site.payer,pins.payer)&&f.order===order&&f.state==='refunded'&&f.agentSendMatched===true&&f.transaction===r.transaction&&f.refund===r.refund&&c.paymentReference===order&&c.refundTransaction===r.refund&&c.normalBuyerState==='refunded','historical_wallet_normal_final_receipt_unreceived');
        }else if(r.key==='ein'||r.key==='neo'){
          const p=sources[r.key+'Paid'],c=sources[r.key+'Complete'],f=sources[r.key+'FinalBuyer'];
          fact(p.state==='paid_canonical_received'&&p.paymentReference===order&&p.transaction===r.transaction&&p.nonce===r.nonce&&p.amountAtomic===r.amount&&sameAddress(p.payer,pins.payer)&&sameAddress(p.recipient??p.merchant,pins.recipient)&&c.paymentReference===order&&c.incomingTransaction===r.transaction&&c.refundTransaction===r.refund&&c.amountAtomic===r.amount&&sameAddress(c.payer,pins.payer)&&c.gatewayState==='refunded'&&c.siteState==='refunded'&&c.normalBuyerState==='refunded'&&f.order===order,'historical_brand_paid_refund_join_unreceived_'+r.key);
          // The exact normal receive can be paid or refunded; financial refund
          // finality is separately joined through the owning completion+ledger.
          fact(['paid','refunded'].includes(f.state)&&f.agentSendMatched===true&&f.transaction===r.transaction&&c.usefulDeliveryAccepted===r.usefulDeliveryAccepted,'historical_brand_normal_buyer_unreceived_'+r.key);
          if(r.key==='ein')fact(p.requestKey===r.requestKey&&p.siteReceipt?.nonce===r.nonce&&sameAddress(p.siteReceipt.asset,ASSET)&&p.siteReceipt.amount===r.amount&&sameAddress(p.siteReceipt.recipient,pins.recipient)&&p.siteReceipt.transaction===r.transaction&&c.usefulDeliveryAccepted===false,'historical_ein_receipt_or_delivery_boundary_changed');
          else fact(BigInt(p.finalizedBlock)>=BigInt(p.block)&&f.refund===r.refund,'historical_neo_finality_unreceived');
        }else fact(false,'unknown_historical_join_key');
      }
    }
    joins.push({purpose:r.purpose,target:r.target,amount:r.amount,attemptSha256:r.attemptSha256,transaction:r.transaction,source:r.source,financialOutcome:r.financialOutcome,knownUnresolvedFinancialCommitmentAtomic:'0',historicalDeliveryReceiptReceived:r.deliveryReceiptReceived,historicalUsefulDeliveryAccepted:r.usefulDeliveryAccepted,financialResolutionIsProductPass:false,outsideDemandClaim:false,independentRevenueClaim:false});
  }return joins;
}

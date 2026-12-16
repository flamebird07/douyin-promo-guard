'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const guard=require('./direct-draft-controller.cjs'),wf=require('./plan-workflow.cjs');
const {archivePrior}=require('./inventory-recovery.cjs');
const {validateDailyConfig}=require('./daily-plan-runner.cjs');
function sample(){
  const account='1234567890123456', date='2026-12-16',prior='2026-12-10';
  const frozen={planNumber:1,runId:'plan-scheduler-'+prior+'-0123456789abcdef',businessDate:prior,accountId:account,
    planName:prior+'_千川乘方_01:02:03',confirmationId:'old',productIds:['1234567890123456789'],boundAccounts:['abc'],roi:13,dailyBudget:300};
  frozen.manifestHash=wf.manifestHash(frozen);
  const old={status:'unknown',runId:frozen.runId,businessDate:prior,manifestHash:frozen.manifestHash,planNumber:1};
  const state={businessDate:prior,plans:[],manualUiPublicationFacts:[],confirmationConsumptions:[],active:{
    status:'publish-unknown',reason:'unknown-or-new-final-dialog',authorizedBy:'recurring-user-policy',frozen,planNumber:1}};
  const rec={status:'unknown',error:'unknown:read-only-recovery-required',plans:0,entries:{1:{status:'unknown',planNumber:1,reason:'read-only-recovery-required'}}};
  const base={names:[['1111111111111111','older']],hits:[]};
  return {date,account,rec,state,attempts:{consumed:{old},finalConsumed:{},reopenConsumed:{}},published:{plans:[],publishedIds:[]},base,range:structuredClone(base)};
}
test('prior day remains unresolved and its confirmation and products cannot be reused',t=>{
  const a=sample();archivePrior(a);
  assert.equal(a.rec.plans,0);
  assert.equal(a.attempts.consumed.old.quarantine.original.status,'unknown');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'expired-plan-'));
  const file=path.join(dir,'store.json');fs.writeFileSync(file,JSON.stringify(a.attempts));
  t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(dir)});
  const scope={accountId:a.account,businessDate:a.date,runId:'new',manifestHash:'new',productIds:a.state.active.frozen.productIds};
  assert.throws(()=>guard.consumePublicationOnce(file,1,'old',scope),/replay/);
  assert.throws(()=>guard.consumePublicationOnce(file,1,'new',scope),/Quarantined/);
  guard.consumePublicationOnce(file,1,'new',{...scope,productIds:['2345678901234567890']});
});
test('drift, incomplete coverage, final or same-day records cannot release a prior gate',()=>{
  for(const change of [a=>a.range.hits.push({}),a=>a.range.names.pop(),a=>a.attempts.finalConsumed.old={status:'unknown'},
    a=>a.account='12345678',a=>a.rec.entries[1].planId='x',a=>a.range.names.push(['2',a.date+'_plan']),
    a=>a.state.active.frozen.productIds.push('3333333333333333333')]){
    const a=sample();change(a);const before=structuredClone(a);assert.throws(()=>archivePrior(a));assert.deepEqual(a,before);
  }
});
test('publish-only pause survives shop refresh without changing the original shop list',()=>{
  const cfg={adapterRoot:__dirname,login:{cookieWorkDir:__dirname,cookieSourceDir:__dirname},pausedPublishShopIds:['b'],enabled:true,autoConfirm:true,shops:[{id:'a',name:'A'},{id:'b',name:'B'}]};
  const parsed=validateDailyConfig(cfg);assert.equal(parsed.ok,true);assert.deepEqual(parsed.value.shops.map(s=>s.name),['A']);assert.equal(cfg.shops.length,2);
  assert.equal(validateDailyConfig({...cfg,pausedPublishShopIds:'b'}).ok,false);
});

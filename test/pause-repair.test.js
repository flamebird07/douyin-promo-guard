'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {ChengfangRunner} = require('../src/engine/chengfang-runner');
const {Monitor} = require('../src/engine/monitor');
const config = {execution:{realMode:true,dryRun:false},monitor:{chengfang:{pauseEnabled:true,enableEnabled:true}}};
const shopCfg = {id:'fixture'};
const day = '2026-12-25';
const now = () => Date.parse(day+'T05:00Z');
const pair = over => ({ok:true,cost:{businessDate:day,valueCents:over?3332:900},orders:{businessDate:day,valueCount:6},evaluation:{over,pauseEligible:over}});
const why='浮窗阻断（乘方管理页-子标签等待）：unknown-overlay:1，停止自动操作';
async function simulate({proof=true,msg=why,next=pair(true),clock=now,session=false}={}) {
  let opens=0, reads=0;
  const runner=new ChengfangRunner({config,now:clock,coordinator:{readAndEvaluate:async()=>++reads===1?pair(true):next}});
  const error=Object.assign(new Error(msg),{chengfangCleanupEvidence:{attempted:true,closed:proof,source:'browser.isConnected'}});
  const ret=await runner.executeChengfangBatch({shopCfg,pageOpener:async opts=>{
    opens++;
    assert.equal(opts.pauseNavigation,true);
    if(session)return {page:{},controller:{verifyIdentity:async()=>{throw error}}};
    throw error;
  }});
  return [opens,reads,ret.outcome];
}
test('仅在确认关闭后重试一次，先重新判定',async()=>{
  assert.deepEqual(await simulate(),[2,2,'partial']);
  assert.deepEqual(await simulate({next:pair(false)}),[1,2,'cancelled']);
  assert.deepEqual(await simulate({next:{ok:false,reason:'拒绝'}}),[1,2,'blocked']);
});
test('未证明关闭、错店、跨日、执行器内失败均不重新派发',async()=>{
  assert.deepEqual(await simulate({proof:false}),[1,1,'partial']);
  assert.deepEqual(await simulate({msg:'身份不符'}),[1,1,'partial']);
  let calls=0;
  assert.deepEqual(await simulate({clock:()=>now()+(++calls>2?86400000:0)}),[1,1,'partial']);
  assert.equal((await simulate({session:true}))[0],1);
});
test('开启前同日暂停、暂停未决、超标、过期均禁止派发，恢复须严格低于阈值',async()=>{
  let sent=0, fresh=pair(true);
  const runs=[];
  const ctx={config,realMode:true,schedule:{},nowFn:now,batches:{fixture:{[day]:{runs}}},
    _getChengfangRunner:()=>({executeChengfangEnableBatch:async()=>{sent++;return {outcome:'success'}}}),
    _getCoordinator:()=>({readAndEvaluate:async()=>fresh}),_thresholdCents:()=>200,
    _flightStatus:()=>({}),_setShopActivity(){},_audit(){},_isShopActive:()=>true};
  const run=enableSource=>Monitor.prototype._executeEnableBatchForInner.call(ctx,shopCfg,{}, {enableSource});
  assert.equal((await run()).neverSent,true);
  fresh=pair(false);
  fresh.orders.businessDate='2026-12-24';
  assert.equal((await run()).neverSent,true);
  fresh=pair(false);
  runs.push({outcome:'partial'});
  assert.equal((await run('threshold_recovery')).neverSent,true);
  runs.push({allPausedConfirmed:true});
  assert.equal((await run()).neverSent,true);
  fresh.cost.valueCents=1200;
  assert.equal((await run('threshold_recovery')).neverSent,true);
  assert.equal(sent,0);
  fresh.cost.valueCents=1199;
  assert.equal((await run('threshold_recovery')).outcome,'success');
  assert.equal(sent,1);
});

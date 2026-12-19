'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const {retryDue,dueShops}=require('./retry-due.cjs');
const {createDailyRunner}=require('./daily-plan-runner.cjs');
const schedulerModule=require('../integrations/bill-manager/promo-plan-scheduler.js');
const date='2026-12-19', now=Date.parse(date+'T05:10:00+08:00');
const iso=n=>new Date(n).toISOString();
function record() {
  return {status:'unsubmitted',plans:1,entries:{
    1:{status:'success',planNumber:1,planId:'1111111111111111'},
    2:{status:'preparation-stopped',planNumber:2,retryable:true,attempt:1}},
    retry:{attempts:1,lastAt:iso(now-60000),nextAt:iso(now)},
    retryHistory:[{at:iso(now-60000),planNumber:2,proof:{method:'preparation-closure'}}]};
}
function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'retry-due-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const configFile=path.join(root,'daily.json'),retryGuardFile=path.join(root,'guard.json');
  const shops=['a','b'].map((id,i)=>({name:id,id,enabled:true,accountId:String(980001+i),targetRoi:4.5}));
  const cfg={enabled:true,autoConfirm:true,shops,productsPerPlan:10,plansPerShopPerDay:2,dailyBudget:300,
    adapterRoot:root,login:{cookieWorkDir:root,cookieSourceDir:root}};
  const ledgerFile=path.join(root,'ledger.json');
  const ledger={version:1,days:{[date]:{shops:{a:record()}}}};
  const write=(f,x)=>fs.writeFileSync(f,JSON.stringify(x));
  write(configFile,cfg);write(retryGuardFile,{shops});write(ledgerFile,ledger);
  const calls=[];
  const opts={configFile,retryGuardFile,dataDir:root,leaseDir:path.join(root,'leases'),stateRoot:root,
    schedulerModule,nowMs:()=>now,deps:{
      discoverAccount:()=>{throw Error('unexpected discovery')},readDaySuccess:()=>0,
      runPlan:async(b,o)=>{calls.push([b.shop,o.planNumber,b.productsPerPlan,b.roi]);return {status:'success',planId:'2222222222222222'};}
    }};
  return {opts,ledger,ledgerFile,cfg,calls,write};
}
test('到点只补失败的第二份，未开始的店不派发，重启不重复',async t=>{
  const {opts,calls,ledgerFile}=setup(t);
  assert.equal((await retryDue({...opts,nowMs:()=>now-1})).skipped,'no-due-retry');
  assert.equal((await retryDue(opts)).ran,true);
  assert.deepEqual(calls,[['a',2,10,4.5]]);
  assert.equal((await retryDue(opts)).skipped,'no-due-retry');
  const shops=schedulerModule.loadLedger(ledgerFile).days[date].shops;
  assert.equal(shops.a.entries[1].planId,'1111111111111111');
  assert.equal(shops.b,undefined);
});
test('巡查与独立任务共用锁，配置改变、休息日、跨日均不补发',async t=>{
  const {opts,calls,ledgerFile,write,cfg}=setup(t);
  const lock=schedulerModule.acquireProcessLock(ledgerFile+'.lock',opts.nowMs,1800000);
  assert(lock.held);
  try {assert.equal((await retryDue(opts)).skipped,'locked-by-other-process');}
  finally {schedulerModule.releaseProcessLock(ledgerFile+'.lock',lock.token);}
  await retryDue({...opts,nowMs:()=>now+86400000});
  await retryDue({...opts,deps:{...opts.deps,readCatalogRest:()=>({restDate:date})}});
  assert.deepEqual(calls,[]);
  write(ledgerFile,{version:1,days:{[date]:{shops:{a:record()}}}});
  write(opts.retryGuardFile,{shops:[{...cfg.shops[0],targetRoi:13}]});
  assert.equal((await retryDue(opts)).skipped,'no-due-retry');
  write(opts.retryGuardFile,cfg);
  write(opts.configFile,{...cfg,pausedPublishShopIds:['a']});
  assert.equal((await retryDue(opts)).skipped,'no-due-retry');
  assert.deepEqual(calls,[]);
});
test('拒绝未决、已消费、无证明、缺退避日期或已达份数的记录',t=>{
  const {cfg,ledger}=setup(t);
  for(const mutate of [r=>r.status='unknown',r=>r.entries[2].status='in-progress',r=>r.entries[2].confirmationId='taken',
    r=>r.entries[2].planId='taken',r=>r.retryHistory=[],r=>r.retry.nextAt=null,r=>r.plans=2]){
    const r=record();mutate(r);ledger.days[date].shops.a=r;
    assert.deepEqual(dueShops(now,cfg,ledger),[]);
  }
});
test('巡查失败产生真实退避记录，独立进程按1、5、15分钟重试，成功后停止',async t=>{
  const {opts,cfg,write,calls,ledgerFile}=setup(t);
  cfg.shops=cfg.shops.slice(0,1);
  write(opts.configFile,cfg);
  const r=record();delete r.entries[2];r.status='partial';delete r.retry;delete r.retryHistory;
  write(ledgerFile,{version:1,days:{[date]:{shops:{a:r}}}});
  let ms=now, n=0;
  opts.nowMs=()=>ms;
  const success=opts.deps.runPlan;
  opts.deps.runPlan=async(b,o)=>{
    if(++n>3) return success(b,o);
    return {status:'unsubmitted',runId:'run',reason:'network',publicationProof:{
      method:'pre-navigation-open-failed',opened:false,stateProven:true,attemptsProven:true,
      businessDate:date,shop:'a',planNumber:2,runId:'run',accountId:b.accountId,sourceHash:'a'.repeat(64)}};
  };
  await createDailyRunner(opts).tick();
  for(const minutes of [1,5,15]){
    ms+=minutes*60000-1;
    assert.equal((await retryDue(opts)).skipped,'no-due-retry');
    ms++;
    assert.equal((await retryDue(opts)).ran,true);
  }
  assert.equal(n,4);
  assert.deepEqual(calls,[['a',2,10,4.5]]);
  assert.equal((await retryDue(opts)).skipped,'no-due-retry');
});

test('账户发现超时可按时重试，未到时和登录失效不额外开页',t=>{
  const {cfg,ledger}=setup(t);
  const entry={status:'blocked',plans:0,entries:{},discoveryRetry:{attempts:1,nextAt:iso(now)},
    error:'account-discovery:discovery-open-failed:net::ERR_TIMED_OUT'};
  ledger.days[date].shops.a=entry;
  assert.deepEqual(dueShops(now-1,cfg,ledger),[]);
  assert.deepEqual(dueShops(now,cfg,ledger),['a']);
  entry.error='account-discovery:login-required';
  assert.deepEqual(dueShops(now,cfg,ledger),[]);
});

test('已抢先成功的记录在锁内重新读取后不再补发',async t=>{
  const {opts,calls,ledgerFile,ledger,write}=setup(t);
  const runner=createDailyRunner({...opts,retryOnly:true});
  ledger.days[date].shops.a.status='success';
  ledger.days[date].shops.a.plans=2;
  write(ledgerFile,ledger);
  assert.equal((await runner.tick()).skipped,'no-due-retry');
  assert.deepEqual(calls,[]);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Monitor } = require('../src/engine/monitor');
const { makeCfgResult,makeTempDir,makeLinkedReader,writeTempCookie } = require('./helpers');
const { publish,project,sourceTime } = require('../src/engine/display-readings');
const { acquireProcessLock,releaseProcessLock } = require('../integrations/bill-manager/promo-plan-scheduler');
const qc = require('../src/adapters/qianchuan-reader');
const compass = require('../src/adapters/compass-order-reader');
const start=Date.parse('2026-12-24T02:15:00Z');
const iso=n=>new Date(start+n).toISOString();
const done={serial:'confirmed',dispatched:1};
const counts={confirmed:1,failed:0,unknown:0,skipped:0,cancelled:0};
function fixture(timeout=90001){
  const root=makeTempDir(), file=root+'/lock';
  let tick=0;
  const trace=[];
  const lock={
    acquire(){const r=acquireProcessLock(file,()=>start+ ++tick,90000); if(r.held)trace.push(['take',r.token]);return r;},
    release(token){trace.push(['drop',token]);releaseProcessLock(file,token);}
  };
  const cfg=makeCfgResult({cookieWorkDir:root,execution:{realMode:true,dryRun:false}});
  const shop=cfg.config.shops[0];
  const cookie=writeTempCookie(root,shop.cookieFile);
  const clock={ms:start};
  const def={pageSource:'promo-page',costCents:3200,orders:6};
  const reader=makeLinkedReader({},def,()=>clock.ms);
  const m=new Monitor(cfg,{reader,controller:{state:{}}},{dataDir:makeTempDir(),nowFn:()=>clock.ms,globalBrowserLock:lock,displayTimeoutMs:timeout});
  m._readCurrentAdState=async()=>({state:'on'});
  m._chengfangScopeConfigured=()=>true;
  return {m,clock,def,shop,reader,lock,trace,file,cookie,rt:m._runtime(shop.id),row:()=>m.getStatus().shopRows[0]};
}
test('R3 real poll: observation during action < batch completion, later observation retains history only',async()=>{
  const {m,clock,shop,trace,file,row,rt,reader}=fixture();
  assert.equal(m._displayTimeoutMs,90000);
  m._readCurrentAdState=async()=>{clock.ms+=1000;return {state:'on'};};
  m._pollChengfangOverInner=async()=>{
    assert.ok(fs.existsSync(file));
    assert.equal(row().readHistory.lastSuccessAt,iso(1000));
    clock.ms=start+3000;
    m._applyObservedAdState(shop.id,'on','in progress');
    clock.ms=start+7000;
    const batch={actionType:'pause',outcome:'all_paused_confirmed',allPausedConfirmed:true,counts};
    m._recordBatch(shop.id,batch);
    clock.ms+=2000;
    return {status:'ok',batch};
  };
  await m.pollOnce('interval');
  const r=row();
  assert.equal(r.adStateConfirmedAt,iso(7000));
  assert.equal(r.lastObservation.at,iso(3000));
  assert.equal(r.readHistory.lastSuccessAt,iso(1000));
  assert.equal(r.ratioAsOf,iso(9000));
  assert.equal(reader.readCostSummaryCalls,2);
  assert.equal(rt.lastDataAt,iso(1000));
  assert.equal(r.over,false);
  assert.equal(trace.length,4);
  assert.deepEqual(trace.map(v=>v[0]),['take','drop','take','drop']);
  assert.equal(trace[0][1],trace[1][1]);assert.equal(trace[2][1],trace[3][1]);
  assert.notEqual(trace[0][1],trace[2][1]);
  m._applyObservedAdState(shop.id,'on','later');
  assert.equal(row().adStateConfirmedAt,null);
  assert.equal(row().adState,'on');
  assert.deepEqual(row().lastActionConfirmation,{state:'off',at:iso(7000)});
  clock.ms+=1800000;
  assert.equal(row().confirmationExpired,true);
  console.log('poll ms',1000,3000,7000,9000,trace.map(v=>v[0]));
});
test('R3 manual success clock follows state read and both projections agree across Shanghai midnight',async()=>{
  const {m,clock,shop,rt}=fixture();
  m._readCurrentAdState=async()=>{clock.ms+=11000;return {state:'off'};};
  await m.refreshShopData(shop.id);
  const a=m.getStatus(),b=m.getStatus();
  assert.ok(a.snapshotSequence<b.snapshotSequence && a.snapshotEpoch===b.snapshotEpoch);
  assert.equal(a.shopRows[0].readHistory.lastSuccessAt,iso(11000));
  assert.equal(rt.lastDataAt,iso(11000));
  assert.equal(a.shops[0].lastDataAt,iso(0));
  for (const key of Object.keys(project(rt,start,30).fields)) assert.deepEqual(a.shops[0][key],a.shopRows[0][key],key);
  clock.ms=start+1799999; assert.equal(m.getStatus().shopRows[0].costExpired,false);
  clock.ms++; assert.equal(m.getStatus().shopRows[0].costExpired,true);
  clock.ms=Date.parse('2026-12-24T16:00Z');
  const c=m.getStatus();
  assert.equal(c.shops[0].today,null);
  for(const k of ['costCents','orders','costUpdatedAt','ordersUpdatedAt','ratioAsOf','costFetchedAt','ordersFetchedAt','spendProtected','over'])assert.equal(c.shopRows[0][k],null,k);
  assert.equal(c.shopRows[0].pauseEligible,false);
  assert.equal(c.shopRows[0].roiTooLow,false);
  assert.equal(rt.lastData.orders,6);
});
test('R3 invalid and older confirmation audits; unknown cleared only by new evidence',async()=>{
  const {m,shop,rt}=fixture();
  const events=[];m._audit=e=>{events.push(e);throw Error('audit');};
  await m._refreshAfterSwitch(shop,{serial:'unknown'});
  assert.equal(rt.unconfirmedSwitch,true);
  m._applyObservedAdState(shop.id,'off','fresh');
  assert.equal(rt.unconfirmedSwitch,false);
  for(const [at,reason] of [['bad','invalid'],[iso(-1),'older']]){
    m._applyConfirmedAdState(shop.id,'on',at,'probe',true);
    assert.deepEqual(events.at(-1),{kind:'ad-evidence-rejected',shopId:shop.id,state:'on',evidence:'probe',evidenceTime:at,comparedAt:iso(0),readOnly:true,reason});
  }
  await m._refreshAfterSwitch(shop,{serial:'unknown'});
  m._applyConfirmedAdState(shop.id,'off',iso(0));
  assert.equal(rt.unconfirmedSwitch,false);
  await m._refreshAfterSwitch(shop,done);
  assert.equal(rt.readbackPending,false);
  assert.equal(events.at(-1).code,'ok');
});
test('R3 onPair isolation, dry run, null settlement pause/daily/map',async()=>{
  const {m,shop,reader,def}=fixture();
  const c=m._getCoordinator(shop);
  c.onPair=()=>{throw Error('display');};
  assert.ok((await c.readAndEvaluate(shop)).evaluation.over);
  def.ordersParseError='invalid';
  await assert.rejects(c.readAndEvaluate(shop),e=>e.name==='DataGuardError');
  c.onPair=async()=>{throw Error('display');};
  delete def.ordersParseError;
  assert.ok((await c.readAndEvaluate(shop)).ok);
  const count=reader.readCostSummaryCalls;
  m._switchOrchestrator.runSwitchAction=async()=>null;
  for(const action of ['pause','enable']){
    const result=await m._runShopSwitchAction(shop,action,{cost:{valueCents:3200},orders:{valueCount:6}},{},'interval');
    assert.deepEqual(result,m._mapSwitchReturn({action,settled:null}));
  }
  m._readCurrentAdState=async()=>({state:"off"});
  assert.deepEqual(await m._runShopEnablePhaseInner(shop,{}),m._mapSwitchReturn({action:'enable',settled:null}));
  for(const s of [null,{serial:'unknown'},{...done,zeroClick:true},{...done,outcome:'dry'},{...done,batch:{dryRun:true}}])await m._refreshAfterSwitch(shop,s);
  m.config.execution.dryRun=true;
  await m._refreshAfterSwitch(shop,done);
  assert.equal(reader.readCostSummaryCalls,count);
  assert.ok(m.processEvents.some(e=>e.code==='skipped'&&e.reason==='dry-run'));
});
test('R3 atomic publication, time formats, absent source, invalid now, strict over',async()=>{
  const {m,shop,rt,row}=fixture();
  const pair=await m._getCoordinator(shop).readVerifiedPair(shop);
  assert.ok(publish(rt,pair,new Date(start)));
  const good=rt.displayPair;
  assert.equal(row().costUpdatedAt,null);assert.equal(row().ordersUpdatedAt,null);
  assert.equal(row().costExpired,false);
  assert.equal(sourceTime(null),null);
  assert.ok(Number.isNaN(sourceTime(NaN)));
  for(const now of [null,NaN,'2026-12-24'])assert.equal(publish(rt,pair,now),false);
  for(const bad of [{businessDate:null},{businessDate:'2026-12-23'},{pageUpdatedAt:NaN},{fetchedAt:null},{valueCount:null},{valueCount:NaN},{fetchedAt:iso(-1)}]){
    assert.equal(publish(rt,{cost:{...pair.cost,valueCents:100},orders:{...pair.orders,...bad}},start),false);
    assert.equal(rt.displayPair,good);
    assert.equal(row().costCents,3200);
    assert.equal(row().orders,6);
  }
  delete rt.displayPair;delete rt.displayError;
  for(const v of [true,false,'true',1,{},null]){
    rt.lastData={over:v,businessDate:'2026-12-24'};
    assert.equal(row().over,v===true);
  }
});
test('R3 file ownership, wrapping, busy, invalid, rejected, failure details and pending reset',async()=>{
  const {m,shop,lock,file,rt,def,reader}=fixture();
  assert.deepEqual(await m._withGlobalBrowserOp(async()=>42),{busy:false,value:42});
  await assert.rejects(m._withGlobalBrowserOp(async()=>{throw Error();}));
  const grant=lock.acquire();assert.ok(grant.held);
  lock.release('foreign');assert.equal(fs.readFileSync(file,'utf8'),grant.token);
  const read=()=>m._refreshAfterSwitch(shop,done);
  const audit=()=>m.processEvents.filter(e=>e.kind==='post-switch-read').at(-1);
  await read();assert.equal(audit().code,'busy');assert.equal(reader.readCostSummaryCalls,0);
  lock.release(grant.token);await read();
  const good=rt.displayPair;
  for(const mode of ['invalid','rejected','read']){
    if(mode==='invalid')def.orderDate='2026-12-23';
    if(mode==='rejected'){delete def.orderDate;def.orderPageUpdatedAt='broken';}
    if(mode==='read')reader.readCostSummary=async()=>{throw Error('HTTP 503 secret');};
    await read();
    assert.equal(audit().code,mode);
    assert.ok(audit().durationMs>=0&&audit().limitMs===90000&&audit().readOnly);
    assert.equal(rt.displayPair,good);
    assert.equal(rt.readbackPending,false);
    assert.ok(!fs.existsSync(file));
  }
  assert.equal(audit().reason,'HTTP 503');assert.doesNotMatch(rt.displayError,/secret/);
});
test('R3 real cost adapter displayOnly successful passive result without side effects',async()=>{
  let closed=0,side=0;
  const reader=qc.createQianchuanCostReader({displayOnly:true,nowFn:()=>start,
    evidenceDir:makeTempDir(),sessionCheckpoint:()=>side++,audit:()=>side++,
    openSession:async()=>({
      browser:{close:async()=>closed++},
      target:{
        screenshot:async()=>side++,
        url:()=>qc.qianchuanHomeUrl({}),
        async evaluate(fn,options){
          if(options?.click)side++;
          if(fn.name==='handleChengfangOverlayInPage')return {state:'none',present:false};
          if(!String(fn).includes('summaryCard'))return null;
          return {href:this.url(),period:['2026-12-24','2026-12-24'],
            cardText:'账户整体消耗(元)30.00',updatedAtRaw:'更新于：12-24 10:11'};
        },
      },
    })});
  const result=await reader.readCostSummary({shopCfg:{id:'sample'}});
  assert.equal(result.valueCents,3000);
  assert.equal(sourceTime(result.pageUpdatedAt),start-240000);
  assert.equal(closed,1);assert.equal(side,0);
});
for(const kind of ['cost','orders'])for(const mode of ['late','cancel']){
  test('R3 '+kind+' real adapter '+mode+' lock survives deadline through async close',async()=>{
    const {m,rt,shop,lock,reader,file,cookie}=fixture(mode==='late'?60:400);
    const prior=fs.readFileSync(cookie);
    const launch=Promise.withResolvers(),finish=Promise.withResolvers(),context=Promise.withResolvers();
    let closes=0,opens=0,side=0,started=0;
    const browser={close:async()=>{closes++;await finish.promise;context.reject(Error('closed'));},
      newContext:async()=>{opens++;return context.promise;}};
    context.promise.catch(()=>{});
    const token={aborted:false};
    m._injectedReader=null;
    m._makeReader=(cfg,only,signal)=>{
      assert.ok(only);
      const options={displayOnly:true,signal,loginCfg:m.config.login,
        browserFactory:async()=>{started++;return launch.promise;},
        sessionCheckpoint:()=>side++,audit:()=>side++};
      return kind==='cost'?qc.createQianchuanCostReader(options):
        {readCostSummary:reader.readCostSummary.bind(reader),...compass.createCompassOrderReader(options)};
    };
    const read=m._refreshAfterSwitch(shop,done,token);
    await new Promise(r=>setImmediate(r));
    assert.equal(started,1);
    assert.equal(rt.readbackPending,true);
    await m._refreshAfterSwitch(shop,done,token);
    assert.equal(m.processEvents.at(-1).reason,'pending');
    if(mode==='cancel'){
      launch.resolve(browser);await new Promise(r=>setImmediate(r));token.aborted=true;
    }
    await read;
    const audit=m.processEvents.at(-1);
    assert.equal(audit.code,mode==='late'?'timeout':'cancelled');
    assert.ok(audit.durationMs>=40&&audit.durationMs<500);
    assert.equal(rt.readbackPending,false);
    assert.equal(lock.acquire().held,false);
    launch.resolve(browser);await new Promise(r=>setImmediate(r));
    assert.equal(closes,1);
    assert.equal(opens,mode==='late'?0:1);
    assert.equal(lock.acquire().held,false);
    finish.resolve();await new Promise(r=>setImmediate(r));
    assert.equal(fs.existsSync(file),false);
    assert.equal(closes,1);assert.equal(side,0);assert.equal(rt.displayPair,undefined);
    assert.deepEqual(fs.readFileSync(cookie),prior);
    const grant=lock.acquire();assert.ok(grant.held);lock.release(grant.token);
    console.log(kind,mode,audit.durationMs,'ms, close before reacquire');
  });
}
test('R3 batch outcomes distinguish skipped, unknown, observation and completed actions',()=>{
  for(const outcome of ['blocked','blocked_window','blocked_stopped','blocked_coverage','cancelled','dry','dry_failed',
    'nothing_to_close','nothing_to_pause','nothing_to_enable','partial','unknown','all_closed_confirmed','all_enabled_confirmed','all_paused_confirmed']){
    const {m,shop,row}=fixture();
    m._commitExecutedBatch(shop.id,{outcome,counts,allPausedConfirmed:['nothing_to_pause','all_paused_confirmed'].includes(outcome),
      allEnabledConfirmed:['nothing_to_enable','all_enabled_confirmed'].includes(outcome),allClosedConfirmed:outcome==='all_closed_confirmed'});
    assert.equal(row().adStateEvidenceKind,['all_enabled_confirmed','all_paused_confirmed'].includes(outcome)?'action_confirm':
      ['nothing_to_pause','nothing_to_enable'].includes(outcome)?'read_only':null,outcome);
  }
});
test('R3 status epochs, missing sequences, schedule variants, HTTP errors and no stale overwrite',async t=>{
  const {m}=fixture();
  const {server}=require('../src/ui/server').createUiServer(m,0);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const browser=await require('playwright').chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({timezoneId:'America/Los_Angeles'});
  const origin='http://127.0.0.1:'+server.address().port;
  await page.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
  await page.goto(origin);
  await page.waitForSelector('#shopBody td:nth-child(6)');
  const results=await page.evaluate(async()=>{
    const original=await api('/api/status');
    const epoch=original.snapshotEpoch+100;
    const result=[];
    async function send(seq,n,next,extra={},epochValue=epoch){
      const data={...original,snapshotSequence:seq,snapshotEpoch:epochValue,
        monitor:{...original.monitor,running:true,nextRunAt:next,...extra},
        shopRows:[{...original.shopRows[0],orders:n}]};
      window.fetch=async()=>({ok:true,json:async()=>data});
      await refresh();
      result.push([document.querySelector('#shopBody td:nth-child(6)').innerText,document.querySelector('#sched').innerText]);
    }
    await send(10,10,'2026-12-24T11:12:13+08:00');
    await send(9,9,null);
    await send(999,999,null,{},epoch-1);
    await send(null,5,null);
    await send(1,1,null,{},epoch+1);
    await send(2,2,'bad',{},epoch+1);
    await send(3,3,'2026-12-24T02:15:00Z',{},epoch+1);
    await send(4,4,null,{running:false},epoch+1);
    await send(5,5,null,{cycleRunning:true},epoch+1);
    const errors=[];
    for(const fail of [()=>({ok:false,status:502}),()=>{throw new TypeError('secret');},()=>{throw new SyntaxError('secret');},()=>{throw new DOMException('secret','TimeoutError');}]){
      window.fetch=fail;await refresh();errors.push(document.querySelector('#sched').innerText);
    }
    return {result,errors};
  });
  const {result,errors}=results;
  for(const r of result.slice(0,4)){assert.match(r[0],/^10 单/);assert.match(r[1],/等待下轮巡查.*11:12:13/);}
  for(const [i,re] of [/排期未知/,/排期未知/,/已超轮/,/已停止/,/本轮结束后/].entries())assert.match(result[4+i][1],re);
  for(const [i,re] of [/HTTP 502/,/连接/,/格式/,/超时/].entries())assert.match(errors[i],re);
  assert.doesNotMatch(errors.join(''),/secret/);
});
test('R3 failed close waits for disconnect and is shared with abort',async()=>{
  const browser=new (require('events').EventEmitter)();
  const {watchDisplayBrowser,closeDisplayBrowser}=require('../src/adapters/display-browser');
  let released=false,calls=0;
  browser.close=async()=>{calls++;throw Error('close');};
  browser.isConnected=()=>true;
  const controller=new AbortController();
  watchDisplayBrowser(browser,controller.signal);
  controller.abort();
  const close=closeDisplayBrowser(browser).then(()=>{released=true;});
  await new Promise(r=>setImmediate(r));
  assert.equal(released,false);
  browser.emit('disconnected');await close;
  assert.equal(calls,1);assert.ok(released);
});
test('R3 legacy timestamps are marked and callbacks cannot mutate evaluation values',async()=>{
  const {m,shop}=fixture();
  const c=m._getCoordinator(shop);
  c.onPair=p=>{p.cost.valueCents=0;p.orders.valueCount=500;};
  const result=await c.readAndEvaluate(shop);
  assert.equal(result.cost.valueCents,3200);
  assert.equal(result.orders.valueCount,6);
  assert.equal(result.evaluation.over,true);
  const {loadShopReadHistory,rememberShopRead,isLegacySuccess}=require('../src/engine/shop-read-history');
  const file=makeTempDir()+'/audit';
  fs.writeFileSync(file,JSON.stringify({kind:'poll',status:'ok',shopId:'A',ts:iso(-100)}));
  const h=loadShopReadHistory(file);
  assert.equal(isLegacySuccess(h.get('A')),true);
  rememberShopRead(h,{shopId:'A',at:iso(0),ok:true});
  assert.equal(isLegacySuccess(h.get('A')),false);
});
test('R3 independent sources and stale decision cleanup in both views, nested dry result skipped',async()=>{
  const {m,shop,rt,reader}=fixture();
  const pair=await m._getCoordinator(shop).readVerifiedPair(shop);
  rt.lastData={...m._summarizeData({...pair,ok:true,evaluation:{over:true}}),
    pauseEligible:true,roiTooLow:true,balanceCents:800,balanceAt:iso(-2000),balanceStatus:'ok'};
  pair.orders.pageUpdatedAt='2026/12/24 10:14:30（经营概况容器内时间戳，+08:00）';
  assert.ok(publish(rt,pair,start));
  const s=m.getStatus();
  for(const v of [s.shops[0],s.shopRows[0]]){
    assert.equal(v.ordersUpdatedAt,pair.orders.pageUpdatedAt);
    assert.equal(v.costUpdatedAt,null);
    assert.equal(v.pauseEligible,false);assert.equal(v.roiTooLow,false);
    assert.equal(v.spendProtected,false);
  }
  for(const v of [s.shops[0].today,s.shopRows[0]]){
    assert.equal(v.over,false);assert.equal(v.balanceCents,800);assert.equal(v.balanceAt,iso(-2000));
  }
  assert.equal(rt.lastData.over,true);
  await m._refreshAfterSwitch(shop,{...done,batch:{batch:{outcome:'dry'}}});
  assert.equal(reader.readCostSummaryCalls,1);
  assert.equal(m.processEvents.at(-1).reason,'dry-run');
});

'use strict';
// Executed only inside a disposable installation with synthetic inputs.
if (process.env.OFFLINE_LOCK_FIXTURE !== __dirname) return;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { makeCfgResult, makeTempDir, makeLinkedReader, writeTempCookie } = require('./helpers');
const { Monitor } = require('../src/engine/monitor');
const [entry, mode, peer] = process.argv.slice(2);
const file = path.resolve(__dirname, '../data/global-browser-op.lock');
const hasClaim = () => fs.readdirSync(path.dirname(file)).some(n=>n.startsWith('browser-resource-'));
const cfg = makeCfgResult({ execution: { realMode: true, dryRun: false } });
if(mode.startsWith('cf-')){
  cfg.config.monitor.chengfang={scope:['全店托管'],adStateReadTimeoutMs:110,adStateCloseWaitMs:45};
  cfg.config.shops=['A','B'].map(id=>({id,name:id,cookieFile:'fixture-'+id,enabled:true}));
  cfg.config.shops[0].accountId='sample';
  writeTempCookie(cfg.config.login.cookieWorkDir,cfg.config.shops[1].cookieFile);
}
const shop = cfg.config.shops[0];
writeTempCookie(cfg.config.login.cookieWorkDir,shop.cookieFile);
const tick = () => new Promise(resolve => setImmediate(resolve));
const now = () => Date.parse('2026-12-24T02:15:00Z');
async function boot() {
  // Capture the actual constructed instance at the UI/CLI boundary.
  require('../src/config').loadConfig = () => cfg;
  if (entry === 'watch') {
    const d = require('../integrations/bill-manager/watch-drill').createWatchDrill({
      config:cfg.config, dataDir:makeTempDir(), autostartOnBoot:false, notify:{enabled:false}
    });
    d.boot();
    clearInterval(d._internal._syncTimer);
    return d._internal._monitor;
  }
  let instance;
  const poll = Monitor.prototype.pollOnce;
  Monitor.prototype.pollOnce = async function() { instance=this; return {}; };
  const ui = require.resolve('../src/ui/server');
  require.cache[ui]={loaded:true,exports:{createUiServer(m){
    instance=m;
    return {server:{listen(){}}};
  }}};
  process.argv[2]=entry;
  require('../src/index');
  await tick();
  Monitor.prototype.pollOnce=poll;
  return instance;
}
async function run(){
  const m=await boot();
  assert.ok(m instanceof Monitor);
  assert.equal(m._displayTimeoutMs,90000);
  const lock=m._globalBrowserLock;
  assert.equal(lock.coversReads,true);
  m.nowFn=now;
  m._onPollComplete=null;
  if(mode.startsWith('cf-'))return require('./scope-probe.cjs')({m,shop,entry,mode,peer,now,script:__filename});
  const rt=m._runtime(shop.id);
  const normal=makeLinkedReader({}, {pageSource:'promo-page',costCents:100,orders:20},now);
  m._injectedController={state:{}};
  m._readCurrentAdState=async()=>({state:'on'});
  const launch=Promise.withResolvers(), end=Promise.withResolvers(), context=Promise.withResolvers();
  let starts=0,closes=0,contexts=0,connected=true;
  const browser=Object.assign(new EventEmitter(),{
    isConnected:()=>connected,
    newContext:async()=>{contexts++;return context.promise;},
    close:async()=>{
      closes++;
      context.reject(Error('offline'));
      if(mode==='failure')throw Error('offline');
      await end.promise;
      connected=false;
    },
  });
  context.promise.catch(()=>{});
  const makeReader=m._makeReader.bind(m);
  m.config.monitor.costDataSource='qianchuan';
  const qc=require('../src/adapters/qianchuan-reader');
  const create=qc.createQianchuanCostReader;
  qc.createQianchuanCostReader=opts=>create({...opts,browserFactory:async()=>{starts++;return launch.promise;}});
  m._makeReader=(s,display,signal)=>display?makeReader(s,display,signal):normal;
  async function blocked(){
    assert.equal(lock.acquire().held,false);
    assert.equal((await m.refreshShopData(shop.id)).blocked,'global-browser-op-busy');
    const r=await m.pollOnce('interval');
    assert.equal(r.results[0].globalBusy,true);
    assert.equal(await m._readMixedReconcileData(shop),null);
    assert.equal((await Monitor.prototype._readCurrentAdState.call(m,shop)).globalBusy,true);
    assert.equal((await m._withGlobalBrowserOp(()=>assert.fail('unexpected execution'))).busy,true);
    assert.equal(normal.readCostSummaryCalls,0);
    assert.equal(normal.readOrderSummaryCalls,0);
    assert.ok(m.processEvents.some(e=>e.reason==='global-browser-op-busy'));
  }
  if(mode==='peer'){await blocked();return;}
  if(mode==='corrupt'){
    const held=lock.acquire();
    assert.ok(held.held);
    fs.writeFileSync(file,'replacement');
    assert.equal(lock.release(held.token),false);
    assert.equal(fs.readFileSync(file,'utf8'),'replacement');
    return;
  }
  if(mode==='orphan'){assert.ok(lock.acquire().held);return;}
  const a=lock.acquire();
  assert.ok(a.held);
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.equal(lock.release('wrong'),false);
  assert.equal(fs.readFileSync(file,'utf8'),a.token);
  assert.ok(lock.release(a.token));
  const b=lock.acquire();
  assert.notEqual(a.token,b.token);
  assert.equal(lock.release(a.token),false);
  assert.ok(lock.release(b.token));
  if(mode==='tokens')return;
  assert.deepEqual(await m._withGlobalBrowserOp(async()=>12),{busy:false,value:12});
  await assert.rejects(m._withGlobalBrowserOp(async()=>{throw Error('offline');}));
  assert.ok(!fs.existsSync(file));
  const prior=rt.displayPair={businessDate:'2026-12-24',costCents:900,orders:3};
  const token={aborted:false};
  if(mode!=='full')m._displayTimeoutMs=mode==='cancel'?700:90;
  const start=performance.now();
  const read=m._refreshAfterSwitch(shop,{serial:'confirmed',dispatched:1},token);
  await tick();
  assert.equal(starts,1);
  if(!['launch','late'].includes(mode))launch.resolve(browser);
  await tick();
  if(mode==='cancel')token.aborted=true;
  await read;
  const elapsed=Math.round(performance.now()-start);
  assert.ok(elapsed<(mode==='full'?90000:600));
  if(mode==='full')assert.ok(elapsed>=89000);
  const audit=m.processEvents.filter(e=>e.kind==='post-switch-read').at(-1);
  assert.equal(audit.code,mode==='cancel'?'cancelled':'timeout');
  assert.equal(rt.readbackPending,false);
  assert.equal(rt.displayPair,prior);
  assert.ok(hasClaim());
  await blocked();
  if(peer){
    const p=require('node:child_process').spawnSync(process.execPath,[__filename,peer,'peer'],{encoding:'utf8',timeout:6000});
    assert.equal(p.status,0,p.stderr);
  }
  if(mode==='late'){
    launch.resolve(browser);await tick();
    assert.equal(contexts,0);assert.equal(closes,1);
  }
  await blocked();
  assert.equal(starts,1);
  if(mode!=='launch') assert.equal(closes,1);
  if(['launch','hang'].includes(mode)){
    assert.ok(hasClaim());
  }else{
    if(mode==='failure'||mode==='disconnect'){
      connected=false;browser.emit('disconnected');
      await tick();
      assert.ok(hasClaim());
      await blocked();
      if(mode==='failure')return;
      end.resolve();
    }else end.resolve();
    await tick();await tick();
    assert.equal(hasClaim(),false);
    assert.equal(rt.displayPair,prior);
    assert.equal(rt.lastPostReadAt,undefined);
    const manual=await m.refreshShopData(shop.id);
    assert.equal(manual.ok,true);
    assert.equal(normal.readCostSummaryCalls,1);
    await m.pollOnce('interval');
    assert.equal(normal.readCostSummaryCalls,2);
    assert.equal(hasClaim(),false);
  }
  console.log('RESULT',entry,mode,audit.code,elapsed,audit.durationMs,starts,closes,hasClaim()?'held':'released');
}
run().then(()=>process.exit(0),err=>{console.error(err);process.exit(1);});

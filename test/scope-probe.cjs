'use strict';
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {makeLinkedReader}=require('./helpers');
const turn=()=>new Promise(resolve=>setImmediate(resolve));

module.exports=async function probe({m,shop,entry,mode,peer,now,script}){
  const other=m.config.shops[1];
  const lock=m._globalBrowserLock;
  assert.ok(m._chengfangScopeConfigured());
  const counts={starts:0,other:0,protect:0,close:0,writes:0};
  const readers=new Map();
  m._makeReader=s=>{
    if(!readers.has(s.id)) readers.set(s.id,makeLinkedReader({},{
      costShopId:s.id,orderShopId:s.id,costCents:s===other?3200:100,
      orders:6,pageSource:'promo-page'
    },now));
    return readers.get(s.id);
  };
  m._injectedController={state:{}};
  const opener=Promise.withResolvers(), work=Promise.withResolvers();
  const closing=Promise.withResolvers(), write=Promise.withResolvers();
  let disconnected=false;
  const gate=mode.slice(3);
  const stuck=['launch','reject','never','lateNever','writeReject','openReject'].includes(gate);
  const normal=s=>({page:{evaluate:async()=>null},browser:{close:async()=>{}},controller:{
    verifyIdentity:async()=>({ok:true,pageShopId:s.id,pageShopName:s.name}),
    refreshView:async()=>({refreshed:true}),
    switchView:async()=>{},
    readView:async()=>({rows:{rows:[{id:'x',switchChecked:true}]},pagination:{activePage:'1',total:1,hasNext:false}})
  }});
  m._chengfangOpener=async({shopCfg:s,onResource})=>{
    if(s===other){counts.other++;return normal(s);}
    counts.starts++;
    if(counts.starts>1 || gate==='peer'||gate==='recover')return normal(s);
    if(gate==='openReject'){
      onResource({isConnected:()=>false});
      throw Error('disconnected without close proof');
    }
    if(['late','launch','lateNever','cancel'].includes(gate))await opener.promise;
    const session=normal(s);
    onResource({isConnected:()=>!disconnected});
    session.browser={
      isConnected:()=>!disconnected,
      close:async()=>{
        counts.close++;
        disconnected=true;
        if(gate==='reject')throw Error('rejected after disconnect');
        if(['never','lateNever','slowClose'].includes(gate))await closing.promise;
      }
    };
    session.close=async()=>{
      counts.writes++;
      if(gate==='writeReject')throw Error('write rejected');
      if(gate==='write')await write.promise;
    };
    if(gate==='work')session.controller.readView=async()=>{
      await work.promise;
      return normal(s).controller.readView();
    };
    return session;
  };
  m._pollChengfangOverInner=async s=>{
    assert.equal(s.id,other.id);
    assert.equal(lock.acquire(s).held,false);
    counts.protect++;
    return {status:'blocked',reason:'synthetic protection boundary'};
  };
  const remote=kind=>{
    const child=spawnSync(process.execPath,[script,peer,'cf-'+kind],{encoding:'utf8',timeout:6000});
    assert.equal(child.status,0,child.stderr);
  };
  async function busy(){
    const start=counts.starts;
    assert.equal(lock.acquire().held,false);
    assert.equal(lock.acquire({...other,cookieFile:shop.cookieFile.toUpperCase()+'.json'}).held,false);
    assert.equal(lock.acquire({...other,accountId:shop.accountId}).held,false);
    assert.equal(lock.acquire({...other,cookieFiles:[shop.cookieFile]}).held,false);
    assert.equal(lock.acquire({...other,accounts:[{cookieFile:shop.cookieFile}]}).held,false);
    assert.equal(lock.acquire({...other,accounts:[shop.cookieFile]}).held,false);
    assert.equal(lock.acquire({...other,accounts:[{accountId:shop.accountId}]}).held,false);
    assert.equal((await m.refreshShopData(shop.id)).blocked,'global-browser-op-busy');
    assert.equal((await m._readCurrentAdState(shop)).globalBusy,true);
    assert.equal((await m._withGlobalBrowserOp(()=>assert.fail('action'),shop)).busy,true);
    const result=await m.pollOnce('interval');
    assert.equal(result.results[0].globalBusy,true);
    assert.equal(counts.starts,start);
    assert.equal(readers.get(shop.id).readCostSummaryCalls,0);
    assert.ok(counts.other>=1,JSON.stringify(result.results));
    assert.ok(counts.protect>=1,JSON.stringify(result.results));
  }
  if(gate==='peer')return busy();
  if(gate==='recover'){
    assert.equal((await m._readCurrentAdState(shop)).state,'on');
    return;
  }
  if(gate==='runner'||gate==='runnerReject'){
    const {ChengfangRunner}=require('../src/engine/chengfang-runner');
    const runner=new ChengfangRunner({config:m.config});
    runner._writebackSessionCookies=async()=>{counts.writes++;return write.promise;};
    const op=m._withGlobalBrowserOp(()=>runner._closeSession({
      cookieSession:{filePath:'fixture'},context:{},browser:{close:async()=>{counts.close++;}}
    },{mode:'execute',writeback:true}),shop);
    await turn();
    assert.equal(counts.writes,1);
    assert.equal(counts.close,0);
    await busy();remote('peer');
    if(gate==='runnerReject')write.reject(Error('synthetic failure'));
    else write.resolve({ok:true});
    const result=await op;await turn();
    assert.equal(result.value.ok,gate==='runner');
    assert.equal(counts.close,1);
    remote(gate==='runner'?'recover':'peer');
    return;
  }
  const token={aborted:false};
  const start=performance.now();
  if(gate==='cancel')setTimeout(()=>{token.aborted=true;},15);
  const result=await m._readCurrentAdState(shop,token);
  const ms=Math.round(performance.now()-start);
  assert.ok(ms<320);
  assert.equal(result.state,'unknown');
  if(gate==='cancel')assert.ok(result.error.cancelled);
  if(['launch','late','work','lateNever'].includes(gate))assert.equal(result.error.timeout,true);
  assert.equal(counts.starts,1);
  await busy();
  remote('peer');
  if(['late','lateNever','cancel'].includes(gate)){
    opener.resolve();await turn();
    assert.equal(counts.close,1);
  }
  if(['work','write','slowClose'].includes(gate)){
    assert.equal(disconnected,true);
    assert.equal(lock.acquire(shop).held,false);
    work.resolve();write.resolve();closing.resolve();await turn();
  }
  if(stuck){
    assert.equal(lock.acquire(shop).held,false);
  }else{
    await turn();
    assert.equal(counts.close,1);assert.equal(counts.writes,1);
    assert.equal(m._runtime(shop.id).lastAdState??null,null);
    assert.equal((await m.refreshShopData(shop.id)).ok,true);
    assert.equal(counts.starts,2);
    remote('recover');
  }
  console.log('SCOPE',entry,gate,ms,counts.close,counts.writes,counts.protect,stuck?'quarantine':'recovered');
};

'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {mkdtempSync,rmSync,unlinkSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {spawn}=require('node:child_process');
const {EnableFlight}=require('../src/engine/enable-flight');
const {shanghaiDate}=require('../src/lib/time');
function fixture(t) {
  let now=Date.parse('2026-12-25T15:59:59Z');
  const dir=mkdtempSync(join(tmpdir(),'enable-flight-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  function open() {const f=new EnableFlight(dir,()=>now);f.init();return f;}
  const f=open();
  return {dir,f,open,next:()=>now+=2000,permit:(store=f)=>store.permit('a','1',shanghaiDate(now),()=>true)};
}
const send=(p,stage='click',plans=['1'])=>p.dispatch({ok:true,pageAccountId:'1'},'商品自选',plans,stage);
const done={allEnabledConfirmed:true,finalVerify:{confirmed:['商品自选:1']}};
test('暂停抢先时使旧许可失效，次日必须用新许可',t=>{
  const {f,permit,next}=fixture(t), p=permit();
  const g=f.pause('a');
  assert.throws(()=>send(p));assert.throws(()=>permit());
  f.confirmPause('a',g);next();assert.throws(()=>send(p));
  const q=permit();send(q);send(q,'confirm');assert.ok(q.finish(done));
  assert.equal(f.status('a').pending,false);
});
test('派发后暂停，旧开启即使回读成功仍未决，重启、跨日、旧回调不能解除',t=>{
  const {f,permit,next,open}=fixture(t), p=permit();send(p);
  const g=f.pause('a');assert.throws(()=>send(p,'confirm'));
  assert.throws(()=>p.finish(done));assert.ok(f.confirmPause('a',g));
  next();const nextProcess=open();assert.throws(()=>permit(nextProcess));
  assert.ok(nextProcess.status('a').pending);
  assert.equal(nextProcess.status('b').pending,false);
});
test('多页 201 目标登记，重发被拒，漏页不能结案',t=>{
  const {f,permit}=fixture(t), p=permit();
  const ids=Array.from({length:201},(_,i)=>String(i+1));
  for(let i=0;i<201;i+=100) send(p,'click',ids.slice(i,i+100));
  assert.throws(()=>send(p));assert.throws(()=>p.finish(done));assert.ok(f.status('a').pending);
});
test('账户、过期时间、未发出、数据库丢失',t=>{
  const {f,permit,next,open}=fixture(t), p=permit();
  assert.throws(()=>p.dispatch({ok:true,pageAccountId:'2'},'商品自选',['1'],'click'));
  next();assert.throws(()=>send(p));assert.equal(f.status('a').pending,false);
  unlinkSync(f.file);assert.throws(()=>open());assert.throws(()=>permit());
});
test('跨进程抢占仅一个能写入，派发后进程退出不解除',async t=>{
  const {dir,f}=fixture(t);
  const code=`const {EnableFlight}=require('./src/engine/enable-flight');
    const f=new EnableFlight(process.argv[1],()=>Date.parse('2026-12-25T15:59:59Z'));
    try {const p=f.permit('a','1','2026-12-25',()=>true);p.dispatch({ok:true,pageAccountId:'1'},'商品自选',['1'],'click');process.exit(0);}
    catch(e){process.exit(3)}`;
  const run=()=>new Promise(resolve=>spawn(process.execPath,['-e',code,dir],{cwd:join(__dirname,'..'),stdio:'ignore'}).on('exit',resolve));
  assert.deepEqual((await Promise.all([run(),run()])).sort(),[0,3]);assert.ok(f.status('a').pending);
});
test('低于阈值才允许当日恢复，旧许可不可复用，重复暂停撤销恢复',t=>{
  const {f}=fixture(t);
  const hold=()=>f.confirmPause('a',f.pause('a'));
  hold();
  const day='2026-12-25';
  const allow=(cost,generation=f.status('a').generation)=>f.permit('a','1',day,()=>true,
    {source:'threshold_recovery',generation,day,cost,orders:6,threshold:200});
  assert.throws(()=>allow(1200));
  assert.throws(()=>allow(1201));
  const old=allow(1199);
  hold();
  assert.throws(()=>send(old));
  assert.throws(()=>allow(1199,1));
  const q=allow(1199);
  send(q);assert.ok(f.status('a').held);
  assert.ok(q.finish(done));assert.equal(f.status('a').held,false);
});

test('仅初次导入老版本未决动作，重启不把未派发的分页失败写成在途',()=>{
  const dir=require('fs').mkdtempSync(require('path').join(require('os').tmpdir(),'flight-restart-'));
  const f=new EnableFlight(dir);
  const slot=shopId=>({action:'enable',actionId:shopId,shopId,unknown:true});
  f.init({switchSlots:{slots:[slot('legacy')]}});
  f.init({switchSlots:{slots:[slot('legacy'),slot('no-click')]}});
  assert.equal(f.status('legacy').pending,true);
  assert.equal(f.status('no-click').pending,false);
});
test('仅暂停店的发布需复核，后到回执跨重启保留，不改变开启权限',async t=>{
  const {f,open,permit}=fixture(t);
  f.published('a');assert.equal(f.reviews().length,0);
  f.confirmPause('a',f.pause('a'));f.published('a');
  const {Monitor}=require('../src/engine/monitor');
  const m=Object.assign(Object.create(Monitor.prototype),{_gen:1,running:true,_flight:open(),
    _isShopActive:()=>true,_shopBusy:()=>false,_audit:()=>{}});
  m.joinShopNow=async(id,o)=>{
    assert.equal(id,'a');assert.equal(o.trigger,'post-publish');
    f.published('a');return {ok:true,status:'ok',currentAdState:'off'};
  };
  await m._reviewPublished(1);
  assert.equal(f.reviews().length,1);
  m.joinShopNow=async()=>({ok:false,status:'blocked'});
  await m._reviewPublished(1);assert.equal(f.reviews().length,1);
  m.joinShopNow=async()=>({ok:true,status:'ok',outcome:'all_paused_confirmed'});
  await m._reviewPublished(1);assert.equal(f.reviews().length,0);assert.throws(()=>permit());
});
test('仅原执行器核实未生效的商品可登记第二次，同次重复、扩围、暂停后均拒绝',t=>{
 const {f,permit}=fixture(t), p=permit();
 const retry=(stage,ids=['1'])=>p.dispatch({ok:true,pageAccountId:'1'},'商品自选',ids,stage,1);
 send(p);
 assert.throws(()=>retry('confirm'));
 assert.throws(()=>retry('click',['1','2']));
 retry('click');assert.throws(()=>retry('click'));retry('confirm');
 assert.throws(()=>retry('confirm'));assert.ok(p.finish(done));
 const q=permit();send(q);f.pause('a');
 assert.throws(()=>q.dispatch({ok:true,pageAccountId:'1'},'商品自选',['1'],'click',1));
});
test('执行结束后两次完整同账户跨页清单一致，才按对应动作结案，混合不记成功',t=>{
  const {f,next}=fixture(t);let time=next(); f.now=()=>time;
  const p=f.permit('a','1',shanghaiDate(time),()=>true,{actionId:'A'});
  const rows=Array.from({length:108},(_,i)=>({view:'商品自选',id:String(i+1),switchChecked:false}));
  send(p,'click',rows.slice(0,100).map(x=>x.id));
  rows.push({view:'全店托管',id:'1',switchChecked:true});
  const sample={id:f.status('a').flightId,generation:0,account:'1',rows,totals:{全店托管:1,商品自选:108}};
  const read=(over={})=>f.observe('a',{...sample,start:time,end:time,...over});
  assert.equal(read(),false);time+=130000;assert.equal(read(),false);
  p.finish({});assert.equal(read(),false);time+=119999;assert.equal(read(),false);time++;
  assert.equal(read({account:'2'}),false);assert.equal(read({rows:rows.slice(1)}),false);
  assert.equal(read({rows:[rows[1],...rows.slice(1)]}),false);
  assert.equal(read({rows:[{...rows[0],id:'other'},...rows.slice(1)]}),false);
  assert.equal(read({rows:[{...rows[0],switchChecked:null},...rows.slice(1)]}),false);
  assert.equal(read(),'observed_mixed');assert.equal(f.status('a').pending,false);
  assert.equal(f.verifiedMixed('a','A',rows,'1'),true);assert.equal(f.verifiedMixed('a','B',rows,'1'),false);
  assert.equal(f.verifiedMixed('a','A',rows.concat({view:'商品自选',id:'109',switchChecked:true}),'1'),true);
  assert.equal(f.verifiedMixed('a','A',rows.slice(1),'1'),false);
  assert.equal(f.verifiedMixed('a','A',rows.concat(rows[0]),'1'),false);
  rows[0].switchChecked=true;
  assert.equal(f.verifiedMixed('a','A',rows,'1'),false);
});
test('新暂停使旧证据失效，二次全关核验仍保留暂停',t=>{
  const {f,next}=fixture(t);let time=next();f.now=()=>time;
  const p=f.permit('a','1',shanghaiDate(time),()=>true);send(p);p.finish({});
  const id=f.status('a').flightId;
  const read=(generation,on=false)=>f.observe('a',{id,generation,start:time,end:time,account:'1',
    totals:{全店托管:0,商品自选:1},rows:[{view:'商品自选',id:'1',switchChecked:on}]});
  assert.equal(read(0),false);time+=121000;const g=f.pause('a');
  assert.equal(read(0),false);assert.equal(read(g),false);f.confirmPause('a',g);
  assert.equal(read(g,true),false);assert.equal(read(g),false);time+=121000;
  assert.equal(read(g),'observed_off');assert.equal(f.status('a').held,true);
  assert.throws(()=>f.permit('a','1',shanghaiDate(time),()=>true));
});
test('单份暂停期间只推迟同日同店修复并登记复查，正常暂停仍优先',t=>{
  const {f,open,next}=fixture(t), other=open();
  f.confirmPause('a',f.pause('a'));
  const release=f.beginReceipt('a',f.status('a').day,'123456789012');
  assert.equal(other.pause('a',{repairPause:true}),null);
  assert.equal(other.status('a').generation,1);
  assert.equal(other.reviews()[0].shop,'a');
  assert.equal(other.pause('b',{repairPause:true}),1);
  assert.equal(other.pause('a'),2);
  f.confirmPause('a',2);
  release();
  assert.equal(other.pause('a',{repairPause:true}),3);
  f.confirmPause('a',3);
  f.beginReceipt('a',f.status('a').day,'123456789013');
  next();
  assert.equal(other.pause('a',{repairPause:true}),4);
});
test('从回执首读到点击复核均持有登记，超时和失败可继续巡查', async t=>{
  const {f,open}=fixture(t), patrol=open();
  const {handleReceipt}=require('../plan-publisher/single-plan-pause.cjs');
  f.confirmPause('a',f.pause('a'));
  const day=f.status('a').day;
  const seen=[];
  const check=async()=>{
    seen.push(patrol.pause('a',{repairPause:true}));
    return async()=>seen.push(patrol.pause('a',{repairPause:true}));
  };
  check.beginReceipt=(day,id)=>f.beginReceipt('a',day,id);
  const result=await handleReceipt({check,frozen:{businessDate:day},planId:'123456789012',
    drivers:{pauseReceipt:async({allowed})=>{await allowed();throw Error('readback');}}});
  assert.deepEqual(seen,[null,null]);
  assert.equal(result.confirmed,false);
  assert.equal(patrol.pause('a',{repairPause:true}),2);
  f.confirmPause('a',2);
  f.beginReceipt('a',day,'123456789013');
  f.transaction(db=>db.exec('UPDATE receipt_pause SET at=at-91000'));
  assert.equal(patrol.pause('a',{repairPause:true}),3);
});

const test=require('node:test');
const assert=require('node:assert/strict');
const {eligible,scan}=require('../scripts/jin-roi-trial.cjs');
test('当日消耗严格大于1，目标严格低于5',()=>{
  for(const [cost,roi,expected] of [[1,4.5,false],[1.01,5,false],[1.01,4.99,true],[4.67,15,false],[2,4.5,true],[2,null,false],[null,4,false],[2,10.5,false]]) {
    assert.equal(eligible({cost,roi,controlled:true}),expected);
    assert.equal(eligible({cost,roi,controlled:false}),false);
  }
});
test('100条分页完整性验证，跨页重复时拒绝执行',async()=>{
  let n=1;
  const s={c:{clickNextPage:async()=>n++},read:async()=>({
    p:{total:101,activePage:n,hasNext:n===1},
    rows:Array.from({length:n===1?100:1},(_,i)=>({planId:String((n-1)*100+i)}))
  })};
  assert.equal((await scan(s,'2026-12-18')).size,101);
  n=1;
  const original=s.read;
  s.read=async()=>{const page=await original();page.rows[0].planId='0';return page};
  await assert.rejects(scan(s,'2026-12-18'),/重复/);
});

test('按店铺匹配账户，拒绝错号、停用、重复和跨店登录档案',()=>{
  const {resolveShop}=require('../scripts/jin-roi-list.cjs');
  const accountId='1111111111111111', name='测试店';
  const shop={id:name,name,cookieFile:name,enabled:true,accountId};
  const resolve = (...shops)=>resolveShop({shops},name,accountId);
  assert.equal(resolve(shop).accountId,accountId);
  assert.throws(()=>resolve(shop,shop));
  for (const patch of [{enabled:false},{deleted:true},{cookieFile:'另一店'},{accountId:'2222222222222222'}]) {
    assert.throws(()=>resolve({...shop,...patch}));
  }
});

test('未配置账户的店铺只接纳唯一且已核实的同店发布身份',t=>{
  const {resolveShop}=require('../scripts/jin-roi-list.cjs');
  const fs=require('node:fs'),path=require('node:path');
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'roi-id-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const name='测试店',accountId='1111111111111111';
  const config={shops:[{id:name,name,cookieFile:name,enabled:true}]};
  const resolve=()=>resolveShop(config,name,accountId,root);
  assert.throws(resolve);
  const folder=path.join(root,name+'__'+accountId);
  fs.mkdirSync(folder);
  const write=shop=>fs.writeFileSync(path.join(folder,'shop-identity.json'),JSON.stringify({shop,accountId,verifiedAt:new Date().toISOString()}));
  write('另一店');
  assert.throws(resolve);
  write(name);
  assert.equal(resolve().accountId,accountId);
  fs.mkdirSync(path.join(root,name+'__2222222222222222'));
  assert.throws(resolve);
});

test('只有明确显示共0条计划时允许分页控件隐藏',()=>{
  const {emptyPage}=require('../scripts/jin-roi-list.cjs');
  const p={ui:'aurora',total:0,totalText:'共0条计划',pageSize:null,activePage:'1',hasNext:null};
  assert(emptyPage(p));
  for(const patch of [{total:1},{total:null},{totalText:''},{hasNext:true},{activePage:2}]) assert(!emptyPage({...p,...patch}));
});

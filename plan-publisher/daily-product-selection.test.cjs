const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const wf = require('./plan-workflow.cjs');

const date = '2026-12-19';
const next = '2026-12-20';
const ids = ['1000000000000001','1000000000000002','1000000000000003'];
const previous = {publishedIds:[ids[0]],plans:[{planId:'old',date:'2026-12-18'}]};
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'daily-products-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return path.join(dir,'state.json');
}

test('昨日商品重新可选，当日多份去重，跨日清空，历史凭证完整',t=>{
  const file=temp(t);
  const a=wf.appendPublished(previous,{planId:'new',date,productIds:[ids[1]]});
  wf.persistPublished(file,a);
  const store=wf.loadPublishedStore(file);
  const publishedSet=wf.selectionIdsForDay(store,{},date);
  const picked=wf.selectFromPage({publishedSet},ids.map(productId=>({productId,selectable:true})));
  assert.deepEqual(picked.selectedIds,[ids[0],ids[2]]);
  const b=wf.appendPublished(store,{planId:'another',date,productIds:picked.selectedIds});
  assert.equal(wf.selectionIdsForDay(b,{},date).size,3);
  assert.equal(wf.selectionIdsForDay(b,{},next).size,0);
  assert.equal(b.publishedIds.length,3);
  assert.deepEqual(b.plans[0],previous.plans[0]);
});

test('旧账本仅按当天尝试和回执过渡，不因翻页看见历史商品而排除',()=>{
  const store={publishedIds:ids,plans:[...previous.plans,{planId:'new',date}]};
  const state={businessDate:date,attempted:[ids[1]],cursor:{seenProductIds:ids},
    firstPublishedPlan:{planId:'new',product_ids:[ids[2]]}};
  assert.deepEqual(wf.selectionIdsForDay(store,state,date),new Set(ids.slice(1)));
  assert.equal(wf.selectionIdsForDay(store,state,next).size,0);
});

test('平台明确提示已有计划的商品当天重启仍排除，次日重查',t=>{
  const file=temp(t);
  wf.persistDayState(file,{...wf.newDayState(date),alreadyPlannedIds:[ids[2]]});
  assert.deepEqual([...wf.selectionIdsForDay(previous,wf.loadDayState(file,date),date)],[ids[2]]);
  assert.equal(wf.selectionIdsForDay(previous,wf.loadDayState(file,next),next).size,0);
});

test('真实准备流程只记明确重复证据，不把审核失败或仅浏览过的商品记成已发布',async t=>{
  const file=temp(t);
  const publishedSet=new Set();
  const rows=ids.slice(0,2).map((productId,i)=>({
    productId,alreadyPlanned:i===0,reviewFailed:i===1,manualEvidence:true,manualAccounts:0,
    text:'ID：'+productId+(i===0 ? wf.ALREADY_PLANNED_MARK : '审核不通过'),
  }));
  const result=await wf.preparePlan({
    business:{...wf.BUSINESS,productsPerPlan:2},businessDate:date,dayState:wf.newDayState(date),
    publishedSet,planNumber:1,runId:'today-only',requireRealDrivers:true,
    persistState:async st=>wf.persistDayState(file,st),
    openCreationPage:async()=>({header:{originOk:true,accountId:wf.BUSINESS.accountId,commissionOptionPresent:true}}),
    browseProducts:async()=>({ok:true,selectedIds:ids.slice(0,2),attempted:ids.slice(0,2),cursor:{category:'全部',page:1,seenProductIds:ids}}),
    bindAccountsToAll:async()=>({ok:true,rows}),readMainTable:async()=>rows,
    repairDraft:async()=>({ok:false,reason:'offline-stop'}),
    configurePlan:async()=>assert.fail('重复商品不得提交'),
  });
  assert.equal(result.stage,'repair');
  assert.deepEqual([...publishedSet],[ids[0]]);
  assert.deepEqual(wf.loadDayState(file,date).alreadyPlannedIds,[ids[0]]);
  // 模拟中断，跨日仍应拒绝重放，只有已收口的准备记录可正常换日。
  assert.throws(()=>wf.loadDayState(file,next),/read-only recovery/);
  wf.persistDayState(file,{...wf.loadDayState(file,date),active:{status:'preparation-stopped'}});
  assert.equal(wf.selectionIdsForDay(previous,wf.loadDayState(file,next),next).size,0);
});

test('计划中移除部分商品，当日不重选，跨日从首页根据平台当前可选状态筛选',t=>{
  const file=temp(t);
  const history=wf.appendPublished(previous,{planId:'a',date,productIds:ids.slice(0,2)});
  const state=wf.newDayState(date);
  state.cursor.page=50;
  state.cursor.seenProductIds=ids;
  state.attempted=ids;
  state.autoPullExcluded=[ids[0]];
  state.catalogFallbackToAll=true;
  wf.persistDayState(file,state);
  const rows=[{productId:ids[0],selectable:true},{productId:ids[1],selectable:false}];
  const pick=day=>{
    const saved=wf.loadDayState(file,day);
    return wf.selectFromPage({publishedSet:wf.selectionIdsForDay(history,saved,day),attemptedSet:saved.attempted},rows).selectedIds;
  };
  assert.deepEqual(pick(date),[]);
  assert.equal(wf.loadDayState(file,next).cursor.page,1);
  assert.deepEqual(pick(next),[ids[0]]);
});

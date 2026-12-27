'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {pauseReceipt,checkGuard,handleReceipt}=require('./single-plan-pause.cjs');
const {readManagementRowsInPage}=require('./run-plans.cjs');
const {createChengfangController}=require('../src/adapters/chengfang-reader');
const planId='1880000000000001', other='1880000000000002',accountId='1234567890123',planName='新计划';
const frozen={accountId,planName,businessDate:'2026-12-27'};
test('千川单份暂停只操作对应计划，确认数量、店铺、选中行、开关和回读严格一致',async t=>{
 const b=await chromium.launch({headless:true});t.after(()=>b.close());
 const page=await b.newPage();
 const row=(id,name)=>'<tr class="aurora-qc-table-row" data-row-key="'+id+'"><td><span class="aurora-qc-promotion-product-adinfo-name-text">'+name+'</span><input type="checkbox" onchange="bar.style.display=this.checked?&quot;block&quot;:&quot;none&quot;"><button class="aurora-qc-switch" aria-checked="true">投放中</button></td></tr>';
 const fixture=async(count=1)=>page.setContent('<div class="qc-navigator-account">ID: '+accountId+'</div><div role="tab" aria-selected="true">商品自选</div><table class="aurora-qc-table"><tbody class="aurora-qc-table-tbody">'+row(other,'旧计划')+row(planId,planName)+'</tbody></table>'+
  '<div id="bar" style="display:none" class="aurora-qc-promotion-batch-operation-bar">已选1个<button class="aurora-qc-promotion-batch-operation-bar-item" onclick="modal.hidden=false">暂停</button></div>'+
  '<div id="modal" role="dialog" hidden>确定要暂停 '+count+' 条计划吗？暂停后将停止投放，请谨慎操作。<button onclick="for (const el of document.querySelectorAll(\'input:checked\')) {el.nextSibling.setAttribute(\'aria-checked\',\'false\');el.nextSibling.textContent=\'已暂停\';} modal.hidden=true;bar.style.display=\'none\'">确定</button></div>');
 const call=opts=>pauseReceipt({page,controller:createChengfangController({}),readRows:readManagementRowsInPage,
  accountId,planId,planName,allowed:async()=>{},...opts});
 const states=()=>page.locator('.aurora-qc-switch').evaluateAll(els=>els.map(x=>x.getAttribute('aria-checked')));
 await fixture();
 await assert.rejects(call({accountId:'1234567890124'}),/receipt-drift/);
 await assert.rejects(call({planId:other}),/receipt-drift/);
 await page.locator('input').first().check();
 await assert.rejects(call(),/preselected/);
 await fixture(2);
 await assert.rejects(call(),/数量|弹窗|确认/);
 assert.deepEqual(await states(),['true','true']);
 await fixture();
 let i=0;
 await assert.rejects(call({allowed:async()=>{if(++i===2)throw Error('stopped')}}),/stopped/);
 assert.deepEqual(await states(),['true','true']);
 await fixture();
 assert.equal(await call(),'paused');
 assert.deepEqual(await states(),['true','false']);
 assert.equal(await call(),'already-paused');
});
test('只依据原值守超标判定，停止、账号变化、跨日或恢复后不再点击',async()=>{
 let generation=2,eligible=false,enabled=true,day=frozen.businessDate,account=accountId;
 const shop=()=>({id:'s',name:'s',accountId:account});
 const check=()=>checkGuard({id:'s',name:'s',frozen,today:()=>day,currentShopProvider:shop,
  flight:{status:()=>({generation,held:false})},readStatus:async()=>({monitor:{running:enabled},shopRows:[{...shop(),businessDay:day,enabled:true,pauseEligible:eligible}]}),
  readConfig:()=>({execution:{realMode:true,dryRun:false},monitor:{chengfang:{pauseEnabled:true}},shops:[shop()]})});
 assert.equal(await check(),null);eligible=true;
 const allowed=await check();await allowed();
 enabled=false;await assert.rejects(allowed());enabled=true;
 account='1234567899999';await assert.rejects(allowed());account=accountId;
 day='2026-12-28';await assert.rejects(allowed());day=frozen.businessDate;
 generation++;await assert.rejects(allowed());generation--;eligible=false;await assert.rejects(allowed());
});
test('暂停异常保持发布事实，拒绝盲目继续',async()=>{
 let clicks=0;
 const pending=await handleReceipt({planId,frozen,check:async()=>async()=>{},drivers:{pauseReceipt:async()=>{clicks++;throw Error('readback')}}});
 assert.equal(clicks,1);assert.equal(pending.confirmed,false);assert.equal(pending.planId,planId);
});

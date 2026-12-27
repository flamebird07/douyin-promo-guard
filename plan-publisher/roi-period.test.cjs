'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {roiPeriodInPage} = require('./roi-period.cjs');
const guard = require('./direct-draft-controller.cjs');
const {clickFinalConfirmInPage} = require('./run-plans.cjs');

test('ROI period uses the verified formula and blocks drift at final confirmation',async t=>{
  const browser = await chromium.launch({channel:'chromium',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent(`<div>综合营销ROI目标 <input type="text" placeholder="请输入">
    <div aria-label="净成交金额口径">
      <label class="aurora-qc-radio-button-wrapper aurora-qc-radio-button-wrapper-checked"><input type="radio" name="period" checked>1小时净成交金额</label>
      <label class="aurora-qc-radio-button-wrapper"><input type="radio" name="period">24小时净成交金额<span>结算金额提升</span></label>
    </div></div><div>投放日预算<input type="text"></div>
    <script>window.changes=0;document.onchange=()=>{window.changes++;for(const el of document.querySelectorAll('label'))el.classList.toggle('aurora-qc-radio-button-wrapper-checked',el.querySelector('input').checked)}</script>`);
  const obs=await page.evaluate(guard.pageObserve);
  const fields=obs.elements.filter(x=>x.fillField?.recognized&&x.fillField.kind==='roi');
  assert.equal(fields.length,1);
  const action={select:true,index:fields[0].index,observation:obs.observation};
  assert.equal(await page.evaluate(roiPeriodInPage),'1h');
  assert.equal(await page.evaluate(roiPeriodInPage,{...action,observation:'stale'}),'expired');
  assert.equal(await page.evaluate(roiPeriodInPage,action),'clicked');
  assert.equal(await page.evaluate(roiPeriodInPage,action),'24h');
  assert.equal(await page.evaluate(()=>window.changes),1);
  await page.locator('label').first().click();
  await assert.rejects(page.evaluate(clickFinalConfirmInPage,{text:'test'}),/roi-period-24h-final-drift/);
  await page.evaluate(()=>document.querySelectorAll('input[type=radio]')[1].disabled=true);
  assert.equal(await page.evaluate(roiPeriodInPage,action),'disabled');
  await page.evaluate(()=>document.body.append(document.querySelector('[aria-label]').cloneNode(true)));
  assert.equal(await page.evaluate(roiPeriodInPage,action),'missing-or-ambiguous');
  await page.evaluate(()=>document.querySelectorAll('[aria-label]').forEach(el=>el.remove()));
  assert.equal(await page.evaluate(roiPeriodInPage,action),'missing-or-ambiguous');
});

test('只读本次 ROI 出价分析的建议卡，排除小时换算、放量选项和旧观察',async t=>{
  const {suggestedRoiInPage}=require('./suggested-roi.cjs');
  const browser=await chromium.launch({channel:'chromium',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent(`<div>综合营销ROI目标<input id="overallRoiInputNumber" value="4.50">
    <div aria-label="净成交金额口径">24小时净成交金额</div>
    <div>出价分析</div><div id="analysis"></div></div>
    <div>投放日预算 300</div><div>建议出价 12</div>`);
  async function probe(text,stale=false) {
    await page.locator('#analysis').evaluate((e,text)=>e.innerText=text,text);
    const obs=await page.evaluate(guard.pageObserve);
    const f=obs.elements.find(e=>e.fillField?.kind==='roi');
    return page.evaluate(suggestedRoiInPage,{observation:stale?'old':obs.observation,index:f.index});
  }
  const sample='当前目标设置值 4.5（≈ 1小时净成交综合营销ROI 4.78），超出系统建议 4.43，可能影响跑量\n4.43\n建议出价\n预估24小时净成交金额\n+4%\n4.42\n小幅起量\n4.35\n高性价比';
  assert.equal(await probe(sample),4.43);
  assert.equal(await probe('建议出价：6.08'),6.08);
  for (const text of ['请先配置商品和抖音号','4.5～8\n建议出价','建议出价\n+5%','4.55\n建议出价\n5.55',sample+'\n建议出价 7',sample.replace('系统建议 4.43','系统建议 6.1')]) assert.equal(await probe(text),null);
  assert.equal(await probe(sample,true),null);
});

test('建议出价来源与价格均写入计划清单，后续目标变化不改写原始清单',()=>{
  const wf=require('./plan-workflow.cjs');
  const p=wf.freezePlan({planNumber:1,runId:'test',roi:4.43,roiSource:'platform-24h',productIds:['11']},{business:{...wf.BUSINESS,roi:10.5}});
  assert.equal(p.roi,4.43);
  assert.equal(p.roiSource,'platform-24h');
  assert.notEqual(wf.manifestHash({...p,roi:10.5}),p.manifestHash);
  assert.notEqual(wf.manifestHash({...p,roiSource:undefined}),p.manifestHash);
});

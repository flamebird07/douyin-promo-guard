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

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { open, today, name, id, shop } = require('./jin-roi-list.cjs');
const dir = path.resolve(__dirname,'../data/roi-shops',id || 'unconfigured');
const log = data => console.log(JSON.stringify({at:new Date().toISOString(),shop:name,...data}));
function eligible(row) {
  return row.controlled === true && Number.isFinite(row.cost) && row.cost > 1 &&
    Number.isFinite(row.roi) && row.roi > 0 && row.roi < 5;
}
async function scan(s,day) {
  const records = new Map();
  let total;
  for(let n=1;;n++) {
    const {p,rows}=await s.read(day);
    total ??= p.total;
    assert.equal(p.total,total);
    assert.equal(Number(p.activePage),n);
    for(const r of rows) {
      assert(!records.has(r.planId),'分页计划重复');
      records.set(r.planId,r);
    }
    if(records.size===total) break;
    assert(p.hasNext && rows.length===100,'列表不完整');
    await s.c.clickNextPage({page:s.page});
  }
  return records;
}
async function change(s,day,r) {
  const {page}=s;
  const row=page.locator('tr[data-row-key="'+r.planId+'"]:visible');
  if (!(await row.count())) {
    await s.c.ensureFirstPage({page});
    for(let n=1;!(await row.count());n++) {
      const {p}=await s.read(day);
      assert(Number(p.activePage)===n && p.hasNext,'目标计划已不在筛选结果');
      await s.c.clickNextPage({page});
    }
  }
  const getRow=async()=> (await s.read(day)).rows.find(x=>x.planId===r.planId);
  const fresh=await getRow();
  assert(fresh && eligible(fresh) && fresh.roi===r.roi && fresh.period && fresh.period===r.period);
  const edit=row.locator('button[data-roi-edit-button="true"][aria-label="编辑综合营销ROI目标"]');
  await edit.locator('..').hover();
  await edit.click();
  const drawer=page.locator('.aurora-qc-drawer-section:visible').filter({hasText:'设置综合营销ROI目标'});
  const field=drawer.locator('input#overallRoiInputNumber[aria-label="综合营销ROI目标"]');
  const period=async()=>drawer.locator('input[type=radio]:checked').evaluateAll(es=>es.map(e=>e.closest('label')?.innerText.trim()).filter(t=>/^\d+小时净成交金额/.test(t)));
  assert.equal(Number(await field.inputValue()),r.roi);
  const before=await period();
  assert(before.length===1 && before[0].startsWith(r.period+'小时净成交金额'));
  await field.fill('10.5');
  await field.blur();
  await page.waitForTimeout(1300);
  assert.deepEqual(await period(),before);
  assert.equal(Number(await field.inputValue()),10.5);
  assert.notEqual(await field.getAttribute('aria-invalid'),'true');
  shop();
  const last=await getRow();
  assert(last && eligible(last) && last.roi===r.roi && last.period===r.period);
  assert.equal(today(),day);
  await s.check();
  assert.equal(Number(await field.inputValue()),10.5);
  assert.deepEqual(await period(),before);
  const confirm=drawer.getByRole('button',{name:'确定',exact:true});
  assert.equal(await confirm.count(),1);
  const pending=path.join(dir,r.planId+'.json');
  fs.writeFileSync(pending,JSON.stringify({day,...r}),{flag:'wx',mode:0o600});
  log({event:'attempt',...last,target:10.5});
  await confirm.click({timeout:20000});
  await drawer.waitFor({state:'hidden'});
  await page.waitForTimeout(3000);
  const after=await getRow();
  assert(after && after.roi===10.5 && after.period===r.period && after.budget===r.budget,'待下轮核实，禁止重复提交');
  fs.unlinkSync(pending);
  log({event:'verified',...after});
}
async function run(s,day) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const records=await scan(s,day);
  const rows=[...records.values()], targets=rows.filter(eligible);
  log({event:'scan',day,pageSize:100,filter:'有消耗',count:rows.length,
    spend:Math.round(rows.reduce((a,b)=>a+b.cost,0)*100)/100,overOne:rows.filter(r=>r.cost>1).length,eligible:targets.length});
  for(const file of fs.readdirSync(dir).filter(f=>/^\d+\.json$/.test(f))) {
    const pending=path.join(dir,file), prev=JSON.parse(fs.readFileSync(pending)), now=records.get(prev.planId);
    if(now && now.roi===10.5 && now.period===prev.period && now.budget===prev.budget) {
      fs.unlinkSync(pending);log({event:'verified-later',...now});
    } else log({event:'pending',planId:prev.planId});
  }
  for(const r of targets) {
    if(!fs.existsSync(path.join(dir,r.planId+'.json'))) await change(s,day,r);
  }
}
async function main() {
  const day=today();
  log({event:'start',day});
  const s=await open();
  try { await s.filter(); await run(s,day); }
  finally { await s.close(); }
}
if(require.main===module) main().catch(e=>{
  log({event:'error',message:String(e.message).split('\n')[0].slice(0,160)});process.exitCode=1;
});
module.exports={eligible,scan,run};

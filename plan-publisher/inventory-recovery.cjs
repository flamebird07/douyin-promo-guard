'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const wf = require('./plan-workflow.cjs');
const publisher = require('./run-plans.cjs');
const guard = require('./direct-draft-controller.cjs');
const scheduler = require('../integrations/bill-manager/promo-plan-scheduler.js');
const reader = require('../src/adapters/chengfang-reader.js');

// Only a complete, stable, unsearched inventory can authorize a new business day.
// Never retry the older confirmation or classify its original outcome as a failure.
async function inventory(page, account, date, start, name, n=1) {
  const snap = await page.evaluate(publisher.readManagementRowsInPage, {scan:true,name});
  const c = snap.controls;
  assert.equal(snap.accountId, account);
  assert(c.activeTab === '商品自选' && c.start === start && c.end === date &&
    c.searchActive === false && c.statusActive !== true && c.filterTagsPresent !== true, 'inventory-filter');
  const pag = await page.evaluate(reader.collectChengfangPaginationInPage);
  const size = Number(pag.pageSize);
  assert(pag.total > 0 && size > 0 && snap.ids.length === Math.min(size,pag.total-(n-1)*size) &&
    Number(pag.activePage) === n && pag.hasNext === (n*size < pag.total), 'incomplete');
  assert(snap.ids.every(x=>/^\d{12,20}$/.test(x)) && new Set(snap.ids).size === snap.ids.length);
  const names = await page.evaluate(() => [...document.querySelectorAll('tr[data-row-key]')]
    .filter(e => e.getBoundingClientRect().width && e.getAttribute('data-row-key') !== '__qc_table_summary_row__')
    .map(e => [e.getAttribute('data-row-key'), e.querySelector('[class*="aurora-qc-promotion-product-adinfo-name-text"]')?.innerText.trim()]));
  assert.deepEqual(names.map(x=>x[0]), snap.ids);
  assert(names.every(x=>x[1]));
  return {total:pag.total, size, more:pag.hasNext,names, hits:snap.rows.map(({text,...row})=>({...row, period24:/退款优化周期\s*24小时净成交/.test(text)}))};
}

async function stable(page, ...args) {
  const controller = reader.createChengfangController({});
  await controller.preparePlanList({page,tab:'商品自选'});
  const all={names:[],hits:[]};
  let total, size;
  for(let n=1;n<=20;n++){
    await page.waitForTimeout(n===1?3500:1300);
    let prev, a;
    for(let i=0;i<15;i++){
      try {
        const v=await inventory(page,...args,n);
        if(prev && JSON.stringify(prev)===JSON.stringify(v)){a=v;break;}
        prev=v;
      } catch(e){ if(e.message!=='incomplete')throw e;prev=null; }
      await page.waitForTimeout(700);
    }
    if (!a) console.log('unsettled',n,await page.evaluate(reader.collectChengfangPaginationInPage));
    assert(a,'inventory-not-stable');
    if(n===1){total=a.total;size=a.size;}
    assert(a.total===total && a.size===size);
    all.names.push(...a.names);all.hits.push(...a.hits);
    if(!a.more)break;
    assert((await controller.clickNextPage({page})).clicked);
  }
  assert.equal(all.names.length,total);
  assert.equal(new Set(all.names.map(x=>x[0])).size,total);
  console.log('verified inventory',args[2],total,all.hits.length);
  return all;
}

async function selectRange(page, from, end) {
  if ((await page.evaluate(reader.clickChengfangFirstPageInPage)).clicked) await page.waitForTimeout(3000);
  const field = page.locator('.aurora-qc-picker-range:visible input[placeholder="开始日期"]');
  await field.click({timeout:4000});
  for (const [i,day] of [from,end].entries()) {
    if(i && !await page.locator('.aurora-qc-picker-dropdown:visible').count()) break;
    const cell = page.locator('.aurora-qc-picker-dropdown:visible td.aurora-qc-picker-cell-in-view[title="'+day+'"]:not(.aurora-qc-picker-cell-disabled)');
    await cell.click({timeout:4000});
    await page.waitForTimeout(700);
  }
}

function archivePrior({state, attempts, published, rec, date, account, base, range}) {
  const a = state.active, f = a.frozen, cid = f.confirmationId, old = attempts.consumed[cid];
  assert(a.status === 'publish-unknown' && a.reason === 'unknown-or-new-final-dialog' &&
    a.authorizedBy === 'recurring-user-policy' && !a.planId && !state.pending && !state.unknown);
  assert(f.businessDate === state.businessDate && f.businessDate < date && f.accountId === account &&
    f.planNumber === 1 && a.planNumber === 1 && f.manifestHash === wf.manifestHash(f));
  assert(/^plan-scheduler-\d{4}-\d{2}-\d{2}-[a-f0-9]{16}$/.test(f.runId) && f.runId.includes(f.businessDate));
  assert(f.productIds.length && f.productIds.every(x=>/^\d{15,20}$/.test(x) && !published.publishedIds.includes(x)));
  assert(state.plans.length === 0 && state.confirmationConsumptions.length === 0 && state.manualUiPublicationFacts.length === 0);
  assert(old.status === 'unknown' && old.businessDate === f.businessDate && old.runId === f.runId &&
    old.manifestHash === f.manifestHash && old.planNumber === 1);
  assert(!attempts.finalConsumed[cid] && !attempts.reopenConsumed[cid] && publisher.listManualUnresolved(attempts).length === 1);
  for (const map of [attempts.consumed,attempts.finalConsumed,attempts.reopenConsumed]) {
    for (const [key,v] of Object.entries(map)) if (key !== cid) assert(v.businessDate < f.businessDate && ['success','failed'].includes(v.status));
  }
  assert(!published.plans.some(x=>x.date >= f.businessDate));
  assert(rec.status === 'unknown' && rec.error === 'unknown:read-only-recovery-required' && rec.plans === 0);
  const e = rec.entries[1];
  assert(Object.keys(rec.entries).length === 1 && e.status === 'unknown' && e.reason === 'read-only-recovery-required' &&
    e.planNumber === 1 && !e.planId && !e.confirmationId && !e.manifestHash && !e.runId && !e.frozen);
  assert(base.names.length && !base.hits.length && !range.hits.length);
  const wider = new Map(range.names);
  assert(base.names.every(([id,n])=>wider.get(id)===n));
  assert(range.names.every(([,n])=>n !== f.planName && !n.startsWith(date)));
  const evidence = {date, account, at:new Date().toISOString(), rows:range.names.length,
    digest:publisher.sha256Hex(JSON.stringify(range.names)), original:old, active:a};
  attempts.consumed[cid] = {...old,status:'expired-unresolved',quarantine:evidence};
  state.active = {...a,status:'expired-unresolved',archivedAt:evidence.at};
  rec.priorGateHistory = [...(rec.priorGateHistory || []),{entry:e, priorDate:f.businessDate, digest:evidence.digest, at:evidence.at}];
  rec.entries = {}; rec.error = null; rec.status = 'pending';
}

async function reconcile(shopName, apply = false) {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname,'daily-plan-config.json')));
  const shop = cfg.shops.find(s=>s.name === shopName && !s.deleted);
  const {paths,accountId:account} = publisher.resolvePublisherStatePaths({shop:shop.name,accountId:shop.accountId});
  const date = wf.shanghaiDate(Date.now());
  const file = path.join(__dirname,'daily-plan-data/ledger.json');
  const lock = scheduler.acquireProcessLock(file+'.lock',Date.now,1800000);
  assert(lock.held,'scheduler-busy');
  let release, opened;
  try {
    release = publisher.acquireLock(paths.lockFile);
    const files = [file,paths.stateFile,paths.attemptsFile,paths.publishedFile,path.join(paths.dir,'shop-identity.json')];
    const snapshot = ()=>files.map(f=>fs.existsSync(f)?fs.readFileSync(f,'utf8'):null);
    const before = snapshot();
    const [ledger,state,raw,published,identity] = before.map(x=>JSON.parse(x));
    assert(identity.shop === shopName && identity.accountId === account);
    const rec = ledger.days[date].shops[shop.id];
    const attempts = guard.loadAttemptsStore(paths.attemptsFile);
    const f = state.active.frozen;
    assert(raw && f && /^\d{4}-\d{2}-\d{2}$/.test(f.businessDate) && f.businessDate < date);
    opened = await reader.openChengfangShop({loginCfg:cfg.login,shopCfg:{...shop,accountId:account},headless:true,useFullChromium:true,readOnlyStatus:true});
    const page = opened.target, controller = reader.createChengfangController({});
    await controller.switchView({page,tab:'商品自选'});

    const base = await stable(page,account,date,date,f.planName);
    let range;
    try {
      await selectRange(page,f.businessDate,date);
      range = await stable(page,account,date,f.businessDate,f.planName);
    } catch (e) { console.log('range failed',e.message.slice(0,120));throw e;
    } finally {
      await selectRange(page,date,date);
      assert.deepEqual(await stable(page,account,date,date,f.planName),base);
    }
    archivePrior({state,attempts,published,rec,date,account,base,range});
    console.log({rows:range.names.length, hits:range.hits.length, apply});
    assert.equal(wf.shanghaiDate(Date.now()),date);
    assert.deepEqual(snapshot(),before);
    if (apply) {
      publisher.atomicWrite(paths.attemptsFile,attempts);
      publisher.atomicWrite(paths.stateFile,state);
      scheduler.saveLedger(file,ledger);
    }
  } finally {
    try { await opened?.browser?.close(); } finally { release?.(); scheduler.releaseProcessLock(file+'.lock',lock.token); }
  }
}
module.exports={archivePrior,reconcile,inventory,stable};
if(require.main===module)reconcile(process.argv[2],process.argv[3]==='--apply').catch(e=>{console.error(e.message.slice(0,220),e.stack.split('\n').filter(x=>x.includes('inventory-recovery')).slice(-3));process.exitCode=1});

// Count a verified platform plan independently of any local dispatch. A readback
// cannot supply a missing confirmation, nor change a consumed confirmation.
function reconcileExternal({account, date, state, published, rec, row, pages, proof, now}) {
  assert(proof.ok && proof.proof.stateProven && proof.proof.attemptsProven);
  assert(state.businessDate === date && state.active.status === 'preparing' && state.active.planNumber === 1 &&
    state.active.businessDate === date && !state.active.frozen && !state.plans.length && !state.firstPublishedPlan &&
    !state.confirmationConsumptions.length && !state.manualUiPublicationFacts.length);
  const entry = rec.entries[1];
  assert(!rec.plans && rec.status === 'unknown' && Object.keys(rec.entries).length === 1 &&
    entry.status === 'unknown' && entry.reason.startsWith('prepare-stopped:') && !entry.confirmationId && !entry.planId && !entry.manifestHash);
  assert(row.status === '投放中' && row.productCount === 30 && row.period24 && row.commissionIncluded &&
    /^\d{12,20}$/.test(row.planId) && row.planName.startsWith(date+'_千川乘方_'));
  assert(pages.length === 3 && pages.every(p=>p.ids.length === 10 && p.head.includes(row.planName) &&
    p.head.includes('ID:'+row.planId) && p.head.includes('24小时净成交')));
  const ids = pages.flatMap(p=>p.ids);
  assert(new Set(ids).size === 30 && ids.every(x=>/^\d{15,20}$/.test(x) && !published.publishedIds.includes(x)));
  assert(!published.plans.some(p=>p.date === date || p.planId === row.planId));
  const fact = {...row, planNumber:1, businessDate:date, accountId:account, status:'success', source:'platform-inventory', observedAt:now};
  state.plans.push(fact);
  state.firstPublishedPlan = {planNumber:1,status:'success',planId:row.planId,account_id:account,product_ids:ids};
  state.active = {status:'preparation-stopped',reason:entry.reason, original:state.active, closedAt:now};
  state.lastSelected = [];
  published.plans.push({planId:row.planId,date,source:fact.source});
  published.publishedIds.push(...ids);
  rec.inventoryHistory = [...(rec.inventoryHistory || []),{entry, at:now, planId:row.planId}];
  rec.entries[1] = {planNumber:1,status:'success',planId:row.planId,at:now,source:fact.source};
  rec.status = 'partial'; rec.plans = 1; rec.lastAt = now; rec.error = null;
}

async function externalFirst(shopName, name, apply=false) {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname,'daily-plan-config.json')));
  const shop = cfg.shops.find(s=>s.name===shopName && !s.deleted);
  const {paths,accountId:account} = publisher.resolvePublisherStatePaths({shop:shop.name,accountId:shop.accountId});
  const date = wf.shanghaiDate(Date.now());
  const file = path.join(__dirname,'daily-plan-data/ledger.json');
  const opened = await reader.openChengfangShop({loginCfg:cfg.login,shopCfg:{...shop,accountId:account},headless:true,useFullChromium:true,readOnlyStatus:true});
  try {
    const page = opened.target, controller = reader.createChengfangController({});
    await controller.switchView({page,tab:'商品自选'});
    const snap = await stable(page,account,date,date,name);
    assert(snap.hits.length === 1 && snap.names.filter(([,n])=>n.startsWith(date)).length === 1);
    const row = snap.hits[0];
    assert(row.roi === shop.targetRoi && row.dailyBudget === cfg.dailyBudget && row.planName === name);
    const cell = page.locator('tr[data-row-key="'+row.planId+'"]');
    await cell.getByText('商品',{exact:true}).click({timeout:3000});
    const pages = [], drawer = page.locator('.aurora-qc-drawer-body:visible');
    for (let n=1;n<=3;n++) {
      if(n>1) await drawer.getByText(String(n),{exact:true}).click({timeout:4000});
      await page.waitForTimeout(3500);
      const p = await drawer.evaluate(d=>({head:d.innerText.slice(0,180),ids:[...d.querySelectorAll('tr')]
        .map(x=>x.innerText.match(/ID[:：]\s*(\d{15,20})/)?.[1]).filter(Boolean)}));
      pages.push(p);
    }
    assert.equal((await page.evaluate(reader.readChengfangAccountInPage)).accountId,account);
    let lock;
    for(let i=0;i<90;i++){
      lock = scheduler.acquireProcessLock(file+'.lock',Date.now,1800000);
      if(lock.held)break;
      if(!lock.busy)break;
      await page.waitForTimeout(1500);
    }
    assert(lock.held,'scheduler-busy');
    let release;
    try {
      release = publisher.acquireLock(paths.lockFile);
      const read = f=>JSON.parse(fs.readFileSync(f,'utf8'));
      const ledger = read(file), state=read(paths.stateFile), published=read(paths.publishedFile);
      const rec=ledger.days[date].shops[shop.id];
      const proof=publisher.proveNoPublicationPreOpen(paths.stateFile,paths.attemptsFile,date,{planNumber:1,accountId:account,shop:shopName});
      reconcileExternal({account,date,state,published,rec,row,pages,proof,now:new Date().toISOString()});
      assert.equal(publisher.nextPlanNumberForDay(state,guard.loadAttemptsStore(paths.attemptsFile),date,account,published.plans),2);
      assert.equal(wf.shanghaiDate(Date.now()),date);
      if(apply) {
        publisher.atomicWrite(paths.publishedFile,published);
        publisher.atomicWrite(paths.stateFile,state);
        scheduler.saveLedger(file,ledger);
      }
      console.log({planId:row.planId,products:row.productCount,apply});
    } finally {release?.();scheduler.releaseProcessLock(file+'.lock',lock.token);}
  } finally {await opened.browser.close();}
}
module.exports.externalFirst=externalFirst;
module.exports.reconcileExternal=reconcileExternal;

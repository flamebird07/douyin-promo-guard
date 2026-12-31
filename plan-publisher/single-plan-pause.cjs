'use strict';

// Only the exact receipt of a just-published 商品自选 plan may be acted on.
// Never toggle a switch or select the entire page.
function requireFact(value, reason) { if (!value) throw new Error(reason); }

async function pauseReceipt({page, controller, readRows, planId, planName, accountId, allowed}) {
  requireFact(/^\d{12,20}$/.test(planId) && planName && accountId, 'missing-receipt');
  async function state() {
    const snap = await page.evaluate(readRows,{scan:true,name:planName});
    requireFact(snap.accountId===accountId && snap.controls?.activeTab==='商品自选' &&
      snap.rowCount===1 && snap.rows.length===1 && snap.rows[0].planId===planId &&
      snap.rows[0].planName===planName && snap.ids.filter(id=>id===planId).length===1,'receipt-drift');
    const value = await page.evaluate(id=>{
      const rows=[...document.querySelectorAll('tr[data-row-key]')].filter(el=>
        el.getAttribute('data-row-key')===id && el.getClientRects().length);
      const switches=rows.length===1 && rows[0].querySelectorAll('.aurora-qc-switch,[role="switch"]');
      return switches?.length===1 ? switches[0].getAttribute('aria-checked') : null;
    },planId);
    requireFact(value==='true'||value==='false','switch-unreadable');
    return {on:value==='true',paused:snap.rows[0].status==='已暂停'};
  }
  async function selected() {
    const s=await controller.readSelection({page});
    const bar=await controller.readBatchBar({page});
    requireFact(s.selectedCount===1 && s.selectedIds.length===1 && s.selectedIds[0]===planId &&
      bar.visible && bar.selectedCount===1,'selection-drift');
  }
  const first=await state();
  if (!first.on && first.paused) return 'already-paused';
  requireFact(first.on && !first.paused,'switch-conflict');
  const before=await controller.readSelection({page});
  requireFact(before.selectedCount===0 && !(await controller.readBatchBar({page})).visible,'preselected-rows');
  requireFact((await controller.detectDanger({page})).length===0,'unexpected-dialog');
  await controller.setRowCheckbox({page,planId,checked:true});
  await selected();
  controller.setBeforeDispatch(async({stage})=>{
    await allowed();
    const live=await state();
    requireFact(live.on && !live.paused,'state-changed');
    await selected();
    if(stage==='click') requireFact(!(await controller.detectDanger({page})).length,'dialog-before-pause');
  });
  // A failed/ambiguous dispatch is never repeated. Only a fresh read can confirm it.
  await controller.clickBatchPause({page,expectedCount:1});
  for(let n=0;n<30;n++){
    const after=await state();
    if(!after.on && after.paused) return 'paused';
    await page.waitForTimeout(400);
  }
  throw new Error('pause-not-confirmed');
}

async function handleReceipt({check,drivers,planId,frozen}) {
  if (!check) return null;
  try {
    const release=check.beginReceipt?.(frozen.businessDate,planId);
    try {
    const allowed=await check(frozen);
    if (!allowed) return null;
    const status=await drivers.pauseReceipt({planId,planName:frozen.planName,accountId:frozen.accountId,allowed});
    requireFact(['paused','already-paused'].includes(status),'pause-unverified');
    return {planId,status,confirmed:true,at:new Date().toISOString()};
    } finally { release?.(); }
  } catch (error) {
    return {planId,status:'pending',confirmed:false,reason:String(error.message).slice(0,180),at:new Date().toISOString()};
  }
}
module.exports={pauseReceipt,handleReceipt};

async function checkGuard({id,name,frozen,flight,currentShopProvider,adapterRoot,today,
  readStatus=async()=>{
    const port=Number(process.env.PROMO_GUARD_PORT || 18789);
    const r=await fetch('http://127.0.0.1:'+port+'/api/status',{redirect:'error',signal:AbortSignal.timeout(2000)});
    requireFact(r.ok,'guard-unavailable');
    return r.json();
  },readConfig=()=>require(require('node:path').join(adapterRoot,'src/config')).loadConfig().config}) {
  const generation=flight.status(id).generation;
  async function check(initial) {
    let status;
    try { status=await readStatus(); } catch(e) {
      if(initial && !flight.status(id).held) return false;
      throw e;
    }
    const row=status.shopRows.find(s=>s.id===id);
    const fence=flight.status(id);
    const over=row?.businessDay===frozen.businessDate && row.pauseEligible===true;
    if(initial && !fence.held && !over) return false;
    requireFact(status.monitor.running && row?.enabled===true && row.name===name &&
      (fence.held || over) && !fence.pending && fence.generation===generation &&
      frozen.businessDate===today(),'guard-changed');
    const config=readConfig();
    const shop=currentShopProvider(name);
    const active=config.shops.find(s=>s.id===id);
    requireFact(require('../src/engine/chengfang-gate').resolveChengfangRealAllowed(config).ok &&
      active && !active.deleted && active.enabled!==false && (active.name||active.id)===name &&
      (shop.id??shop.name)===id && !shop.deleted && shop.name===name &&
      [active,shop].every(s=>!s.accountId||String(s.accountId)===frozen.accountId),'pause-disabled-or-account-changed');
    return true;
  }
  if (!await check(true)) return null;
  return ()=>check(false);
}
module.exports.checkGuard=checkGuard;

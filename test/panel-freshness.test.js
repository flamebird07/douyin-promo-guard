'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { publish, project } = require('../src/engine/display-readings');
const { Monitor } = require('../src/engine/monitor');
const { makeCfgResult, makeTempDir, makeLinkedReader } = require('./helpers');
const now = Date.parse('2026-12-25T04:58:00Z');
const at = sec => new Date(now + sec * 1000).toISOString();
function pair() {
  return {
    cost: { businessDate:'2026-12-25', valueCents:8483, pageUpdatedAt:'2026-12-25 12:55:00（+08:00）', fetchedAt:at(-168) },
    orders: { businessDate:'2026-12-25', valueCount:22, fetchedAt:at(-133) },
  };
}
test('同组读数按较早采集时间算费比，缺源时间不伪造，次日清空', () => {
  const rt = {lastData:{businessDate:'2026-12-24', balanceCents:16628, costCents:3024, orders:19}};
  assert.equal(project(rt, now, 30).data, null);
  assert.ok(publish(rt, pair(), now));
  const {data, fields} = project(rt, now, 30);
  assert.equal(data.balanceCents,null);
  assert.equal(fields.ordersUpdatedAt,null);
  assert.equal(fields.ratioAsOf,at(-168));
  assert.equal(data.orders,22);
  assert.equal(data.costCents,8483);
  assert.equal(project(rt, now+86400000, 30).data,null);
  assert.equal(project(rt, now+1800000, 30).fields.costExpired,true);
});
test('旧响应、缺失原有来源、未来采集或异日读数不覆盖有效值', () => {
  const rt = {};
  assert.ok(publish(rt,pair(),now));
  for(const patch of [{fetchedAt:at(-300)}, {fetchedAt:at(5)}, {businessDate:'2026-12-24'},
    {pageUpdatedAt:null},{pageUpdatedAt:'2026-12-25 12:00:00'}]) {
    const p = pair();
    Object.assign(p.cost,patch,{valueCents:0});
    assert.equal(publish(rt,p,now),false);
    assert.equal(project(rt,now,30).data.costCents,8483);
  }
});
test('复核成功立即投影，不覆盖规则输入和余额时间',async()=>{
  const cfg = makeCfgResult();
  const shop = cfg.config.shops[0];
  const reader = makeLinkedReader({}, {costCents:3000,orders:3,pageSource:'promo-page',costFetchedAt:at(-3),orderFetchedAt:at(-1)},()=>now);
  const mon = new Monitor(cfg,{reader,controller:{}},{dataDir:makeTempDir(),nowFn:()=>now});
  const rt = mon._runtime(shop.id);
  rt.lastData = {businessDate:'2026-12-25',costCents:2000,orders:1,balanceAt:at(-3000),balanceCents:0};
  await mon._getCoordinator(shop).readAndEvaluate(shop);
  const row = mon.getStatus().shopRows[0];
  assert.equal(row.costCents,3000);
  assert.equal(row.orders,3);
  assert.equal(row.balanceCents,0);
  assert.equal(row.balanceExpired,true);
  assert.equal(rt.lastData.costCents,2000);
});

test('费用先到时单独显示，等待订单时不改变原有规则输入，订单到达后按同组读数呈现',async()=>{
  const cfg=makeCfgResult(),shop=cfg.config.shops[0];
  const reader=makeLinkedReader({}, {costCents:3456,orders:12,pageSource:'promo-page',costFetchedAt:at(-3),orderFetchedAt:at(-1)},()=>now);
  const mon=new Monitor(cfg,{reader,controller:{}},{dataDir:makeTempDir(),nowFn:()=>now});
  const read=reader.readOrderSummary.bind(reader);
  let preview;
  reader.readOrderSummary=async()=>{preview=mon.getStatus().shopRows[0]; return read();};
  await mon._getCoordinator(shop).readAndEvaluate(shop);
  assert.equal(preview.costPreview.costCents,3456);
  assert.equal(preview.costCents,null);
  assert.equal(preview.orders,null);
  const row=mon.getStatus().shopRows[0];
  assert.equal(row.costPreview,null);
  assert.equal(row.costCents,3456);
  assert.equal(row.orders,12);
});

test('余额同店校验后先展示，超时和错店均不得覆盖，不写决策数据',async()=>{
  const cfg=makeCfgResult(),shop=cfg.config.shops[0];
  const mon=new Monitor(cfg,{reader:{},controller:{}},{dataDir:makeTempDir(),nowFn:()=>now});
  let id=shop.id,amount='12.34',during;
  mon._chengfangOpener=async()=>({
    page:{evaluate:async()=>({balanceText:amount})},close:async()=>{},
    controller:{
      verifyIdentity:async()=>({ok:true,pageShopId:id,pageShopName:shop.name}),
      refreshView:async()=>{during=mon.getStatus().shopRows[0].balanceCents;throw Error('stop');}
    }
  });
  await mon._readChengfangAdState(shop);
  assert.equal(during,1234);
  amount='99.99';
  await mon._readChengfangAdState(shop,{cancelToken:{cancelled:true}});
  id='wrong';
  await mon._readChengfangAdState(shop);
  assert.equal(mon.getStatus().shopRows[0].balanceCents,1234);
  assert.equal(mon._runtime(shop.id).lastData?.balanceCents,undefined);
});

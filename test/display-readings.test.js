'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Monitor } = require('../src/engine/monitor');
const { makeCfgResult, makeTempDir, makeLinkedReader } = require('./helpers');
const { createUiServer } = require('../src/ui/server');

function setup() {
  const now = Date.parse('2026-12-24T02:15:00Z');
  const def = { pageSource: 'promo-page', costCents: 3024, orders: 8,
    costFetchedAt: '2026-12-24T02:14:05Z', orderFetchedAt: '2026-12-24T02:14:48Z' };
  const cfg = makeCfgResult({ execution: { realMode: true, dryRun: false } });
  const reader = makeLinkedReader({}, def, () => now);
  const monitor = new Monitor(cfg, { reader, controller: { state: {} } },
    { dataDir: makeTempDir(), nowFn: () => now });
  const shop = cfg.config.shops[0];
  return { monitor, shop, def, reader, row: () => monitor.getStatus().shopRows[0] };
}

for (const outcome of ['all_enabled_confirmed', 'all_paused_confirmed']) {
  test(outcome + ' reads one pair and never evaluates or dispatches', async () => {
    const { monitor, shop, row, reader, def } = setup();
    const coord = monitor._getCoordinator(shop);
    let calls = 0;
    coord.readAndEvaluate = () => { calls++; throw Error(); };
    const at = '2026-12-24T02:14:00Z';
    monitor._applyConfirmedAdState(shop.id, outcome.includes('enabled') ? 'on' : 'off', at);
    await monitor._refreshAfterSwitch(shop, { serial: 'confirmed', outcome, dispatched: 1 });
    const r = row();
    assert.equal(calls, 0);
    assert.equal(reader.readCostSummaryCalls, 1);
    assert.equal(reader.readOrderSummaryCalls, 1);
    assert.equal(r.costCents, 3024);
    assert.equal(r.orders, 8);
    assert.equal(r.ratioAsOf, def.costFetchedAt);
    assert.equal(r.ordersFetchedAt, def.orderFetchedAt);
    assert.equal(r.adStateConfirmedAt, at);
    assert.equal(r.ratioStale, false);
    assert.equal(monitor.getStatus().shops[0].today.orders, 8);
  });
}

test('recheck updates atomically, reject old, failed and cross-shop samples', async () => {
  const { monitor, shop, row, reader, def } = setup();
  const c = monitor._getCoordinator(shop);
  await c.readAndEvaluate(shop);
  for (const serial of ['unknown', 'not_sent']) await monitor._refreshAfterSwitch(shop, { serial });
  assert.equal(reader.readCostSummaryCalls, 1);
  const refresh = () => monitor._refreshAfterSwitch(shop, { serial: 'confirmed', dispatched: 1 });
  def.costCents = 3100;
  def.orderFetchedAt = '2026-12-24T02:12:00Z';
  await refresh();
  assert.equal(row().costCents, 3024);
  assert.equal(row().costStale, true);
  def.orderFetchedAt = '2026-12-24T02:14:59Z';
  def.orderShopId = 'other';
  await refresh();
  assert.equal(row().costCents, 3024);
  def.orderShopId = shop.id;
  await refresh();
  assert.equal(row().costCents, 3100);
  assert.equal(row().displayError, null);
  monitor.nowFn = () => Date.parse('2026-12-24T02:44:10Z');
  assert.equal(row().costStale, true);
  assert.equal(row().ordersStale, false);
  assert.equal(row().ratioStale, true);
});

test('status endpoints disable caching', async t => {
  const { monitor } = setup();
  const { server } = createUiServer(monitor, 0);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  for (const path of ['/', '/api/status', '/api/shop/qr-login/status']) {
    const r = await fetch('http://127.0.0.1:' + server.address().port + path);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
});

for (const action of ['pause', 'enable', 'daily']) {
  test('settlement wiring: ' + action + ' performs one post-action pair', async () => {
    const { monitor, shop, row, reader } = setup();
    let actions = 0;
    const enable = action !== 'pause';
    const result = { outcome: enable ? 'all_enabled_confirmed' : 'all_paused_confirmed',
      actionType: enable ? 'enable' : 'pause', allEnabledConfirmed: enable,
      allPausedConfirmed: !enable, counts: { confirmed: 1, failed: 0, unknown: 0, skipped: 0, cancelled: 0 } };
    monitor._readCurrentAdState = async () => ({ state: enable ? 'off' : 'on' });
    monitor._chengfangScopeConfigured = () => true;
    monitor._executeEnableBatchFor = async (s, token, opts) => {
      actions++;
      assert.equal(opts.enableSource, action === 'daily' ? 'daily_schedule' : 'threshold_recovery');
      return result;
    };
    monitor._pollChengfangOver = async () => {
      actions++;
      monitor._recordBatch(shop.id, result);
      return { status: 'ok', batch: result };
    };
    if (action === 'daily') await monitor._runShopEnablePhaseInner(shop, { aborted: false });
    else await monitor._runShopSwitchAction(shop, action,
      { cost: { valueCents: enable ? 2200 : 3300 }, orders: { valueCount: 30 } },
      { aborted: false }, 'interval');
    assert.equal(actions, 1);
    assert.equal(reader.readCostSummaryCalls, 1);
    assert.equal(reader.readOrderSummaryCalls, 1);
    assert.equal(row().adState, enable ? 'on' : 'off');
    assert.equal(row().orders, 8);
  });
}

test('source age, failed reads, stale confirmations and new business day', async () => {
  const { monitor, shop, def, row } = setup();
  const c = monitor._getCoordinator(shop);
  def.costPageUpdatedAt = '2026-12-24 09:00:00（千川）';
  await c.readAndEvaluate(shop);
  assert.equal(row().costStale, true);
  def.costPageUpdatedAt = '2026-12-24 10:10:00（千川）';
  await c.readAndEvaluate(shop);
  assert.equal(row().costStale, false);
  def.costPageUpdatedAt = '2026-12-24 10:01:00（千川）';
  def.costCents = 100;
  await c.readAndEvaluate(shop);
  assert.equal(row().costCents, 3024);
  monitor._applyObservedAdState(shop.id, 'off');
  monitor._applyConfirmedAdState(shop.id, 'on', '2026-12-24T02:14:00Z');
  assert.equal(row().adState, 'off');
  def.ordersParseError = 'failed';
  await assert.rejects(c.readAndEvaluate(shop));
  assert.equal(row().orders, 8);
  assert.equal(row().ratioStale, true);
  monitor.nowFn = () => Date.parse('2026-12-24T16:00:00Z');
  assert.equal(row().adStale, true);
});

test('late HTTP response cannot replace newer numbers or ad state', async t => {
  const { chromium } = require('playwright');
  const { monitor } = setup();
  const { server } = createUiServer(monitor, 0);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'http://127.0.0.1:' + server.address().port;
  await page.route('**/*', route => route.request().url().startsWith(url + '/') ? route.continue() : route.abort());
  await page.goto(url);
  await page.waitForSelector('#shopBody td:nth-child(6)', { timeout: 3000 });
  const text = await page.evaluate(async () => {
    const original = await api('/api/status');
    const waiting = [];
    window.fetch = () => new Promise(resolve => waiting.push(resolve));
    const first = refresh();
    const second = refresh();
    function reply(i, orders, adState) {
      const shopRows = [{ ...original.shopRows[0], orders, adState }];
      waiting[i]({ ok: true, json: async () => ({ ...original, shopRows }) });
    }
    reply(1, 8, 'off');
    await second;
    reply(0, 5, 'on');
    await first;
    return document.getElementById('shopBody').innerText;
  });
  assert.match(text, /8 单/);
  assert.match(text, /暂停/);
  assert.doesNotMatch(text, /5 单/);
});

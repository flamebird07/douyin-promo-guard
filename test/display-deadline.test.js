'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Monitor } = require('../src/engine/monitor');
const { makeCfgResult, makeTempDir, makeLinkedReader, writeTempCookie } = require('./helpers');
const { sourceTime, project } = require('../src/engine/display-readings');
const now = () => Date.parse('2026-12-24T02:15:00Z');

function fixture(mode) {
  const cookieDir = makeTempDir();
  const cfg = makeCfgResult({ cookieDir, execution: { realMode: true, dryRun: false } });
  const shop = cfg.config.shops[0];
  writeTempCookie(cookieDir, shop.cookieFile);
  const stats = { held: false, acquire: 0, release: 0, actions: 0 };
  const lock = {
    acquire() {
      stats.acquire++;
      if (stats.held || (stats.actions && mode === 'busy')) return { held: false };
      if (stats.actions && mode === 'lock') throw Error('lock');
      stats.held = true;
      return { held: true, token: 'owner' };
    },
    release(token) { stats.held = false; stats.release++; stats.last = token; },
  };
  const reader = makeLinkedReader({}, { pageSource: 'promo-page', costCents: 3000, orders: 5 }, now);
  const cost = reader.readCostSummary.bind(reader);
  reader.readCostSummary = async () => {
    const value = await cost();
    if (!stats.actions) return value;
    if (mode === 'internal') throw TypeError('fixture');
    if (mode === 'read') throw Error('fixture');
    if (mode === 'timeout' || mode === 'cancelled') {
      await new Promise(resolve => { stats.resume = resolve; });
    }
    return { ...value, valueCents: 3100 };
  };
  const m = new Monitor(cfg, { reader, controller: { state: {} } }, {
    dataDir: makeTempDir(), nowFn: now, globalBrowserLock: lock, displayTimeoutMs: 100,
  });
  m._readCurrentAdState = async () => ({ state: 'on' });
  m._chengfangScopeConfigured = () => true;
  m._pollChengfangOverInner = async (s, data, token) => {
    stats.actions++;
    stats.actionHeld = stats.held;
    if (mode === 'cancelled') setTimeout(() => { token.aborted = true; }, 5);
    const batch = { actionType: 'pause', outcome: 'all_paused_confirmed', allPausedConfirmed: true,
      counts: { confirmed: 1, failed: 0, unknown: 0, skipped: 0, cancelled: 0 } };
    m._recordBatch(shop.id, batch);
    return { status: 'ok', batch };
  };
  return { m, stats, reader, shop, row: () => m.getStatus().shopRows[0] };
}

for (const mode of ['ok', 'busy', 'lock', 'read', 'internal', 'timeout', 'cancelled']) {
  test('pollOnce action lock released before display: ' + mode, async () => {
    const { m, stats, reader, row } = fixture(mode);
    const start = performance.now();
    const r = await m.pollOnce('interval');
    const elapsed = performance.now() - start;
    const audit = m.processEvents.find(e => e.kind === 'post-switch-read');
    console.log(mode, Math.ceil(elapsed), 'ms', audit?.code, stats.acquire, stats.release);
    assert.equal(stats.actions, 1, JSON.stringify(r.results));
    assert.equal(stats.actionHeld, true);
    assert.equal(stats.held, false);
    assert.equal(stats.last, 'owner');
    assert.equal(stats.release, ['lock','busy'].includes(mode) ? 1 : 2);
    assert.equal(audit?.code, mode);
    assert.equal(row().adState, 'off');
    assert.equal(row().readbackPending, false);
    assert.ok(elapsed < 500);
    if (mode === 'timeout') assert.ok(elapsed >= 90);
    if (stats.resume) {
      stats.resume();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reader.readOrderSummaryCalls, 1);
    }
    assert.equal(row().costCents, mode === 'ok' ? 3100 : 3000);
    assert.equal(!!row().displayError, mode !== 'ok');
  });
}
test('busy action lock is not reentrant, outer token stays held', async () => {
  const { m, stats } = fixture();
  await m._withGlobalBrowserOp(async () => {
    await m.pollOnce();
    assert.equal(stats.held, true);
    assert.equal(stats.actions, 0);
  });
  assert.equal(stats.release, 1);
});
test('absent settlement returns normally, unknown hands off once', async () => {
  const { m, stats } = fixture();
  let mixed = 0;
  m._switchOrchestrator.runSwitchAction = async () => null;
  const first = await m.pollOnce();
  assert.ok(first.results[0].status);
  m._switchOrchestrator.runSwitchAction = async () => ({ serial: 'unknown' });
  m._mixedReconcileRepair = async () => { mixed++; return { status: 'mixed-handoff' }; };
  const result = await m.pollOnce();
  assert.equal(result.results[0].status, 'mixed-handoff');
  assert.equal(mixed, 1);
  assert.equal(stats.actions, 0);
});
test('both display factories refuse auth restore, checkpoint, ad lists and diagnostics', async t => {
  const { m, shop } = fixture();
  Object.assign(m.config.monitor, { costDataSource: 'qianchuan', orderDataSource: 'compass', adListDataSource: 'qianchuan' });
  const qc = require('../src/adapters/qianchuan-reader');
  const compass = require('../src/adapters/compass-order-reader');
  const options = [];
  t.mock.method(qc, 'createQianchuanCostReader', p => { options.push(p); return {}; });
  t.mock.method(compass, 'createCompassOrderReader', p => { options.push(p); return {}; });
  t.mock.method(qc, 'createQianchuanAdListReader', () => assert.fail());
  m._makeReader(shop, true, new AbortController().signal);
  assert.equal(options.length, 2);
  for (const p of options) {
    assert.equal(p.restoreOnAuthFailure, false);
    assert.equal(p.restoreControlCheck, undefined);
    assert.equal(p.onAuthClosedOut, undefined);
    assert.deepEqual(await p.sessionCheckpoint(), { skipped: true });
  }
  assert.equal(options[1].orderDiagLog, null);
});
test('strict source time and missing legacy order time', () => {
  assert.equal(sourceTime('2026/12/24 10:15:00（罗盘）'), now());
  assert.ok(Number.isNaN(sourceTime('2026/02/30 11:22:33')));
  assert.ok(Number.isNaN(sourceTime('broken')));
  const v = project({ lastData: { fetchedAt: new Date(now()).toISOString(), orders: 2 } }, now(), 30);
  assert.equal(v.fields.ratioAsOf, null);
  assert.equal(v.fields.ordersStale, true);
});

test('pollOnce includes delayed lock acquisition in deadline and ignores late grant', async () => {
  const {m, stats, reader, row} = fixture();
  const original = m._withGlobalBrowserOp.bind(m);
  let release, late;
  m._withGlobalBrowserOp = fn => {
    if (!stats.actions) return original(fn);
    late = new Promise(resolve => { release = resolve; }).then(() => original(fn));
    return late;
  };
  const start = performance.now();
  await m.pollOnce();
  const elapsed = performance.now() - start;
  console.log('delayed lock', Math.ceil(elapsed), 'ms');
  assert.ok(elapsed < 500);
  assert.match(row().displayError, /超时/);
  release();
  await assert.rejects(late);
  assert.equal(stats.held, false);
  assert.equal(stats.release, 2);
  assert.equal(reader.readCostSummaryCalls, 1);
});
test('nothing_to_pause is observation, stale confirmation is audited', () => {
  const {m,shop,row} = fixture();
  m._recordBatch(shop.id, {actionType:'pause',outcome:'nothing_to_pause',
    allPausedConfirmed:true, counts:{confirmed:0,failed:0,unknown:0,skipped:1,cancelled:0}});
  assert.equal(row().adStateEvidenceKind, 'read_only');
  assert.equal(row().adStateConfirmedAt, null);
  m._applyConfirmedAdState(shop.id,'on','2026-12-24T01:00:00Z');
  assert.equal(row().adState, 'off');
  assert.ok(m.processEvents.some(e => e.kind === 'ad-evidence-rejected'));
});
test('later snapshot from earlier HTTP request wins', async t => {
  const { m } = fixture();
  const { server } = require('../src/ui/server').createUiServer(m,0);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const browser=await require('playwright').chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const url='http://127.0.0.1:'+server.address().port;
  await page.route('**/*',r=>r.request().url().startsWith(url+'/') ? r.continue():r.abort());
  await page.goto(url);
  await page.waitForSelector('#shopBody tr td:nth-child(6)');
  const text = await page.evaluate(async()=>{
    const original=await api('/api/status');
    const waiting=[];
    window.fetch=()=>new Promise(resolve=>waiting.push(resolve));
    const first=refresh(),second=refresh();
    const send=(i,n)=>waiting[i]({ok:true,json:async()=>({...original,snapshotSequence:n,
      shopRows:[{...original.shopRows[0],orders:n}]})});
    send(1,11);
    await second;
    send(0,12);
    await first;
    return document.getElementById('shopBody').innerText;
  });
  assert.match(text,/12 单/);
});

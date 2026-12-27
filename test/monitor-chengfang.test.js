'use strict';

/**
 * 主链路联合测试：生产 Monitor（pollOnce/_pollShop/_pollChengfangOver）+ ChengfangRunner
 * + 乘方执行器 + 本地 DOM fixture（隔离浏览器，绝不访问生产页面）。
 *
 * 覆盖用户本轮要求（问题 6 验证真正的主链路）：
 * - 费用 100元/100单（恰好=阈值）不点击；100.01元/100单进入乘方暂停；
 * - 演练或任一执行开关关闭（realMode / pauseEnabled / execution.dryRun）均零真实动作；
 * - 07:59、操作中跨日、选择完成后停止均不发新暂停请求；
 * - 操作前重读后不超标 → 取消（零页面会话）；
 * - 回读前新增/重新开启对象 → 不误报全部暂停；
 * - 弹窗检测失败 / 删除确认弹窗 → 零点击；删除按钮点击数始终为 0；
 * - 托管开关点击结果未知 → 只回读确认，不反复切换（避免反向开启）；
 * - 只控制乘方：配置乘方范围时不进入历史全店覆盖流程。
 *
 * 运行：npm test（node --test）
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { launchTestBrowser } = require('./helpers/browser'); // MAC-2：测试浏览器统一解析（env 覆盖/平台默认）
const { Monitor } = require('../src/engine/monitor');
const { makeTempDir, writeTempCookie, makeCfgResult, makeLinkedReader, makeStatefulController, makeClock, waitFor } = require('./helpers');
const { shanghaiMs, shanghaiWall } = require('../src/lib/time');
const { buildChengfangFixtureHtml } = require('./chengfang-fixture');
const { createChengfangController } = require('../src/adapters/chengfang-reader');
const { ChengfangRunner } = require('../src/engine/chengfang-runner');

const ACCOUNT_ID = '1710242295996424';
const SHOP = { id: 'shop-001', name: '测试店铺一', cookieFile: '测试店铺一', accountId: ACCOUNT_ID, enabled: true };

const TUOGUAN_PLAN = { id: '184388555253250562', name: '全店托管 2025-09-21_商品全店托管', checked: true };
const ZIXUAN_PLANS = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: `1875859981405339${String(i).padStart(3, '0')}`, name: `千川乘方_计划${i}`, checked: true }));

let browser;
before(async () => {
  browser = await launchTestBrowser({ args: ['--window-size=1280,900'] });
});
after(async () => {
  if (browser) await browser.close().catch(() => {});
});

/**
 * 构建 Monitor + 注入 reader/controller/chengfangOpener（本地 DOM fixture）。
 * @returns {{ monitor, controller, reader, track }} track={ sessions, clickLog, listAdPageCalls }
 */
async function setupChengfangMonitor(t, {
  costCents = 10001, orders = 100,
  fixture, execution = {}, monitorChengfang = {},
  clock = null, legacyWholeShop = false, noScope = false,
  controllerWrap = null, readerWrap = null,
} = {}) {
  const cookieDir = makeTempDir('pg-ck-');
  const dataDir = makeTempDir('pg-data-');
  t.after(() => {
    try { monitorRef.stopEnableScheduler({ byUser: false, reason: 'test-cleanup' }); } catch (_) {}
    try { monitorRef.stop(); } catch (_) {}
    fs.rmSync(cookieDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  writeTempCookie(cookieDir, '测试店铺一');

  const cfgResult = makeCfgResult({
    cookieDir,
    shops: [SHOP],
    execution: Object.assign({ realMode: true, dryRun: false, readbackTimeoutMs: 3000, readbackIntervalMs: 500 }, execution),
    monitor: Object.assign(
      {},
      noScope ? {} : { chengfang: Object.assign({ scope: ['全店托管', '商品自选'], pauseEnabled: true }, monitorChengfang) },
      legacyWholeShop ? { legacyWholeShopCloseEnabled: true } : {}
    ),
  });

  const controller = makeStatefulController({ identity: { id: 'shop-001', name: '测试店铺一', accountId: ACCOUNT_ID }, ads: [] });
  const reader = makeLinkedReader(controller, { costCents, orders, pageSource: 'promo-page', costAccountId: ACCOUNT_ID }, clock ? clock.nowFn : undefined);
  if (readerWrap) readerWrap(reader);
  const track = { sessions: 0, clickLog: null, listAdPageCalls: 0 };
  const origList = reader.listAdPage.bind(reader);
  reader.listAdPage = async (args) => { track.listAdPageCalls += 1; return origList(args); };

  let monitorRef = null;
  // 决策层 currentAdState：来自本轮页面/清单回读（fixture 行级开关映射；adBelief 不得代替）
  const mapRowsToAdState = (rows) => {
    if (!Array.isArray(rows) || rows.length === 0) return 'off'; // 空清单+已确认无计划 → off
    let sawOn = false; let sawOff = false;
    for (const r of rows) {
      if (r.switchChecked === true) { sawOn = true; continue; }
      if (r.switchChecked === false) { sawOff = true; continue; }
      return 'unknown';
    }
    if (sawOn && sawOff) return 'mixed';
    if (sawOn) return 'on';
    if (sawOff) return 'off';
    return 'unknown';
  };
  const seedRows = [
    ...(((fixture && fixture.plans && fixture.plans['全店托管']) || []).map((p) => ({ id: p.id, switchChecked: p.checked === true }))),
    ...(((fixture && fixture.plans && fixture.plans['商品自选']) || []).map((p) => ({ id: p.id, switchChecked: p.checked === true }))),
  ];
  // liveRows 在每次会话 close 时从页面回读同步（模拟「本轮页面回读」）
  let liveRows = seedRows.map((r) => ({ ...r }));
  const live = {
    get rows() { return liveRows; },
    setRows(rows) { liveRows = rows.map((r) => ({ ...r })); },
  };
  const monitor = new Monitor(cfgResult, { reader, controller }, {
    dataDir,
    nowFn: clock ? clock.nowFn : undefined,
    delayFn: clock ? clock.delayFn : undefined,
    readAdState: async () => mapRowsToAdState(live.rows),
    chengfangOpener: async ({ loginCfg, shopCfg }) => {
      track.sessions += 1;
      const page = await browser.newPage();
      const html = buildChengfangFixtureHtml(fixture || { plans: { '全店托管': [], '商品自选': [] } });
      await page.route('**/uni-prom/overall**', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
      await page.goto(`https://qianchuan.jinritemai.com/uni-prom/overall?aavid=${ACCOUNT_ID}`, { waitUntil: 'load' });
      let ctrl = createChengfangController({ loadWaitMs: 40, tabWaitMs: 10 });
      if (controllerWrap) ctrl = await controllerWrap(ctrl, page, monitorRef);
      return {
        page,
        controller: ctrl,
        close: async () => {
          track.clickLog = await page.evaluate(() => window.__CF.clickLog).catch(() => null);
          // 会话结束后同步「页面回读」状态，供下一轮决策使用
          try {
            const next = await page.evaluate(() => [
              ...(window.__CF.plans['全店托管'] || []),
              ...(window.__CF.plans['商品自选'] || []),
            ].map((p) => ({ id: p.id, switchChecked: p.checked === true })));
            if (Array.isArray(next)) live.setRows(next);
          } catch (_) { /* 页面已关则保留上次状态 */ }
          await page.close().catch(() => {});
        },
      };
    },
  });
  monitorRef = monitor;
  return { monitor, controller, reader, track, dataDir, cookieDir, cfgResult, live };
}

const pauseClicks = (log) => (log || []).filter((c) => c.type === 'pause');
const enableClicks = (log) => (log || []).filter((c) => c.type === 'enable');
const deleteClicks = (log) => (log || []).filter((c) => c.type === 'delete');
const switchClicks = (log) => (log || []).filter((c) => c.type === 'switch');

const TUOGUAN_CLOSED = { ...TUOGUAN_PLAN, checked: false };
const ZIXUAN_CLOSED = (n) => ZIXUAN_PLANS(n).map((p) => ({ ...p, checked: false }));

// ── 主链路：阈值判定 ───────────────────────────────────────────────

test('主链路：费用 100.00元/100单 恰好=阈值 → 不进入乘方暂停（零点击、零页面会话）', async (t) => {
  const { monitor, track } = await setupChengfangMonitor(t, { costCents: 10000, orders: 100 });
  const r = await monitor.pollOnce('test');
  assert.strictEqual(r.results[0].status, 'ok');
  assert.strictEqual(r.results[0].over, false, '恰好 1 元/单不触发');
  assert.strictEqual(monitor.triggers.length, 0, '无触发记录');
  assert.strictEqual(track.sessions, 0, '未打开乘方页面');
});

test('主链路：费用 100.01元/100单 → 乘方全店托管+商品自选真实暂停，全部回读确认', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    costCents: 10001, orders: 100, clock,
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(23) } },
  });
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].status, 'ok');
  assert.strictEqual(r.results[0].over, true);
  assert.strictEqual(r.results[0].batch.outcome, 'all_paused_confirmed', r.results[0].batch.reason);
  assert.strictEqual(r.results[0].batch.allPausedConfirmed, true);
  assert.strictEqual(track.sessions, 1);
  assert.strictEqual(switchClicks(track.clickLog).length, 1, '全店托管行开关点击一次');
  assert.strictEqual(pauseClicks(track.clickLog).length, 1, '商品自选批量暂停一次');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0, '删除零点击');
  assert.ok(monitor.batches['shop-001']['2026-09-12'], '批次按业务日期持久化');
});

// ── 演练 / 执行开关关闭 → 零真实动作 ────────────────────────────────

test('主链路：演练模式（realMode=false）→ dry 周期零业务点击', async (t) => {
  const { monitor, track } = await setupChengfangMonitor(t, {
    execution: { realMode: false, dryRun: true },
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(5) } },
  });
  const r = await monitor.pollOnce('test');
  assert.strictEqual(r.results[0].status, 'ok');
  assert.strictEqual(r.results[0].dryRun, true);
  assert.strictEqual(r.results[0].chengfang.outcome, 'dry');
  assert.strictEqual(monitor.triggers[0].mode, 'dry');
  assert.strictEqual(monitor.triggers[0].targetCount, 6, '枚举 1 托管 + 5 商品自选');
  assert.strictEqual((track.clickLog || []).length, 0, '演练零业务点击');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

test('主链路：realMode=true 但 pauseEnabled=false → blocked，零点击、零页面会话', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock, monitorChengfang: { pauseEnabled: false },
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
  });
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].status, 'blocked');
  assert.match(r.results[0].reason, /pauseEnabled/);
  assert.strictEqual(track.sessions, 0, '门槛未过不打开页面');
});

test('主链路：execution.dryRun=true 即使 realMode+pauseEnabled 全开 → blocked，零点击', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock, execution: { realMode: true, dryRun: true },
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
  });
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].status, 'blocked');
  assert.match(r.results[0].reason, /dryRun/);
  assert.strictEqual(track.sessions, 0);
});

// ── 时段 / 跨日 / 停止 → 不发新暂停请求 ────────────────────────────

test('主链路：上海时间 07:59 → 严格超标照常暂停（S2 2026-11-08：暂停不再被 dailyStartHour 窗口拦截）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '07:59'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
  });
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].status, 'ok');
  assert.strictEqual(r.results[0].batch.allPausedConfirmed, true, '07:59 暂停批次照常确认');
  assert.strictEqual(track.sessions, 1, '暂停执行打开乘方页');
});

test('S2 主链路：00:01 首查未完成 + 严格超标 + 广告在投 → 照常执行暂停（最高业务优先级）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '00:01'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
  });
  // 首查调度器已启用但当日首查未完成（不调用 monitor.start()，enablePhase 记录为空）
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].status, 'ok', JSON.stringify(r.results[0]));
  assert.strictEqual(r.results[0].batch.allPausedConfirmed, true, '00:01 首查未完成仍照常暂停');
  assert.strictEqual(track.sessions, 1, '暂停执行打开乘方页');
});

test('S2 主链路：00:01 首查未完成 + 0 单且低于 20 元 → 不暂停', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '00:01'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    costCents: 1999,
    orders: 0,
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
  });
  const r = await monitor.pollOnce('interval');
  assert.notStrictEqual(r.results[0].status, 'window_blocked', '零单取消按业务规则，不是窗口拦截');
  assert.strictEqual(track.sessions, 0, '0 单零页面会话');
  assert.strictEqual(monitor.actions.length, 0, '0 单零暂停动作');
});

test('S2 负例：00:01 数据读取失败 → 不进入暂停、零页面会话', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '00:01'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
    readerWrap: (r) => {
      const orig = r.readOrderSummary.bind(r);
      r.readOrderSummary = async () => ({ ...(await orig()), valueCount: null, parseError: 'orders unavailable' });
    },
  });
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].status, 'stopped', JSON.stringify(r.results[0]));
  assert.match(r.results[0].reason || '', /数据解析失败|DATA_GUARD/);
  assert.strictEqual(track.sessions, 0, '数据失败零页面会话');
  assert.strictEqual(monitor.actions.length, 0, '数据失败零暂停动作');
});

test('S2 负例：00:01 广告状态 unknown → fail-closed 零点击', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '00:01'));
  const { monitor, track, live } = await setupChengfangMonitor(t, {
    clock,
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
  });
  live.setRows([{ id: 'unknown-row', switchChecked: undefined }]);
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].currentAdState, 'unknown', JSON.stringify(r.results[0]));
  assert.strictEqual(track.sessions, 0, '状态 unknown 零页面会话');
  assert.strictEqual(monitor.actions.length, 0, '状态 unknown 零点击');
});

test('主链路：操作中跨日（第2页处理时跨午夜）→ 不再发新暂停请求', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  let advanced = false;
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(120) } },
    controllerWrap: async (ctrl) => {
      const orig = ctrl.readBatchBar.bind(ctrl);
      let calls = 0;
      ctrl.readBatchBar = async (p) => {
        calls += 1;
        if (calls === 3 && !advanced) { advanced = true; clock.advance(25 * 3600 * 1000); } // 第2页选择完成后跨日
        return orig(p);
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(r.results[0].status, 'ok');
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason || batch.reason, /跨日/);
  assert.strictEqual(pauseClicks(track.clickLog).length, 1, '仅第1页发出一次暂停，第2页被跨日门槛拦截');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

test('主链路：选择完成后收到停止信号 → 不发新暂停请求', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  let stopped = false;
  let monitorRef = null;
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(5) } },
    controllerWrap: async (ctrl, page, mon) => {
      monitorRef = mon;
      const orig = ctrl.readBatchBar.bind(ctrl);
      ctrl.readBatchBar = async (p) => {
        if (!stopped) { stopped = true; monitorRef.stop(); } // 选择完成后停止 → 点击前门槛拦截
        return orig(p);
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.outcome, 'partial');
  assert.match(batch.confirmReason, /停止发出批量暂停请求|停止/);
  assert.strictEqual(pauseClicks(track.clickLog).length, 0);
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

// ── 操作前重读 ─────────────────────────────────────────────────────

test('主链路：操作前重读后已不超标 → 取消（零页面会话）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
    readerWrap: (reader) => {
      const orig = reader.readCostSummary.bind(reader);
      let n = 0;
      reader.readCostSummary = async (args) => {
        n += 1;
        const s = await orig(args);
        if (n >= 2) return { ...s, valueCents: 10000, rawText: '¥100.00（重读注入）' }; // 恰好不超标
        return s;
      };
    },
  });
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].status, 'ok');
  assert.strictEqual(r.results[0].batch.outcome, 'cancelled');
  assert.match(r.results[0].batch.reason, /已不超标|取消/);
  assert.strictEqual(track.sessions, 0, '取消后不打开乘方页面');
});

// ── 全量回读：新增/重新开启对象 ─────────────────────────────────────

test('主链路：全量回读前新增开启对象 → 不误报全部暂停', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) } },
    controllerWrap: async (ctrl, page) => {
      const orig = ctrl.ensureFirstPage.bind(ctrl);
      let injected = false;
      ctrl.ensureFirstPage = async (p) => {
        if (!injected) {
          injected = true;
          await page.evaluate(() => window.__CF.addPlan('商品自选', { id: '199999999999999999', name: '被恢复投放的计划', checked: true }));
        }
        return orig(p);
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason, /开启侧/);
  assert.strictEqual(pauseClicks(track.clickLog).length, 1, '暂停已发出但结果以全量回读为准');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

// ── 防误删：弹窗 / 检测失败 ────────────────────────────────────────

test('主链路：删除确认弹窗 → 停止，暂停/开关/删除均零点击', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: {
      plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) },
      dialog: '<div role="dialog" style="position:fixed;top:0;left:0;width:400px;height:200px"><span>确认删除该计划？删除后不可恢复</span><button>确定</button></div>',
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason, /非预期弹窗|删除/);
  assert.strictEqual((track.clickLog || []).length, 0, '业务按钮零点击');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

test('主链路：弹窗检测失败（detectDanger 抛错）→ 零点击停止', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
    controllerWrap: async (ctrl) => {
      ctrl.detectDanger = async () => { throw new Error('fixture: 弹窗检测失败'); };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason, /弹窗检测失败/);
  assert.strictEqual((track.clickLog || []).length, 0);
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

// ── 点击结果未知：禁止盲点重试（托管开关是切换动作）─────────────────

test('主链路：托管开关点击结果未知但已生效 → 只回读确认，不重复切换', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  let switchCalls = 0;
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(2) } },
    controllerWrap: async (ctrl) => {
      const orig = ctrl.clickRowSwitch.bind(ctrl);
      ctrl.clickRowSwitch = async (p) => {
        switchCalls += 1;
        if (switchCalls === 1) {
          await orig(p); // 点击已生效（fixture 翻转开关）
          throw new Error('fixture: 点击后连接中断，结果未知');
        }
        return orig(p);
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.outcome, 'all_paused_confirmed', batch.reason);
  assert.strictEqual(switchCalls, 1, '结果未知只回读确认，绝不盲点重试');
  assert.strictEqual(switchClicks(track.clickLog).length, 1);
});

test('主链路：托管开关点击结果未知且未生效 → 禁止重复切换（避免反向开启），停止', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  let switchCalls = 0;
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(2) } },
    controllerWrap: async (ctrl) => {
      const orig = ctrl.clickRowSwitch.bind(ctrl);
      ctrl.clickRowSwitch = async (p) => {
        switchCalls += 1;
        if (switchCalls === 1) throw new Error('fixture: 点击未生效且结果未知');
        return orig(p);
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason, /禁止重复切换|结果未知/);
  assert.strictEqual(switchCalls, 1, '只尝试一次，绝不盲点重试');
  assert.strictEqual(switchClicks(track.clickLog).length, 0, '未发生第二次切换');
});

// ── 只控制乘方：不进入历史全店覆盖流程 ──────────────────────────────

test('主链路：配置乘方范围时即使开启历史路径也不进入（只控制乘方）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, controller, track } = await setupChengfangMonitor(t, {
    clock, legacyWholeShop: true,
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
  });
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].batch.outcome, 'all_paused_confirmed');
  assert.strictEqual(track.listAdPageCalls, 0, '未读取历史覆盖清单');
  assert.strictEqual(controller.state.closeCalls.length, 0, '未走旧 closeAd 流程');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

test('主链路：未配置乘方范围且未开启历史路径 → blocked（fail-closed，不执行任何关闭）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, { clock, noScope: true });
  const r = await monitor.pollOnce('interval');
  assert.strictEqual(r.results[0].status, 'blocked');
  assert.match(r.results[0].reason, /未配置乘方控制范围/);
  assert.strictEqual(track.sessions, 0);
});

// ── 演练入口强制只读（问题一）───────────────────────────────────────

/** 直接构造 Runner 的本地 fixture 会话（不经 Monitor，便于用"允许真实"配置跑演练）。 */
async function makeDryFixture(fixture) {
  const page = await browser.newPage();
  const html = buildChengfangFixtureHtml(fixture);
  await page.route('**/uni-prom/overall**', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
  await page.goto(`https://qianchuan.jinritemai.com/uni-prom/overall?aavid=${ACCOUNT_ID}`, { waitUntil: 'load' });
  const controller = createChengfangController({ loadWaitMs: 40, tabWaitMs: 10 });
  let clickLog = null;
  const opener = async () => ({
    page,
    controller,
    close: async () => {
      clickLog = await page.evaluate(() => window.__CF.clickLog).catch(() => null);
      await page.close().catch(() => {});
    },
  });
  return { opener, readClickLog: () => clickLog };
}

// 结构性身份失败负例：URL 与"商品自选/全店托管"子视图保持正常，但导航缺少"乘方"
// → readChengfangAccountInPage 判 hasChengfangNav=false → verifyIdentity 拒绝
// （页面账户 ID 缺失/变化已不构成身份失败，错误管理页/缺导航/缺子视图仍拒绝）。
const NO_CF_NAV = '首页 全域投放 品牌投放 数据 工具 财务 营销学堂';

test('演练入口强制只读：realMode+pauseEnabled 全开也走 dryRun，托管/暂停/开启/删除均零点击', async () => {
  const cfg = makeCfgResult({
    shops: [SHOP],
    execution: { realMode: true, dryRun: false },
    monitor: { chengfang: { scope: ['全店托管', '商品自选'], pauseEnabled: true } },
  });
  const runner = new ChengfangRunner({ coordinator: {}, config: cfg.config });
  const { opener, readClickLog } = await makeDryFixture({ plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(5) } });
  const res = await runner.runDryCycle({ shopCfg: SHOP, pageOpener: opener, loginCfg: {} });
  assert.strictEqual(res.outcome, 'dry', res.error);
  assert.strictEqual(res.dryRun, true);
  assert.strictEqual(res.mode, 'dry-run', '配置允许真实时演练入口仍必须为 dry-run，不得为 execute');
  assert.strictEqual((readClickLog() || []).length, 0, '演练零业务点击');
  assert.strictEqual(deleteClicks(readClickLog()).length, 0);
});

// ── 演练失败透出（问题二）──────────────────────────────────────────

test('演练失败透出（Runner级）：身份核验失败 → dry_failed，不显示正常枚举', async () => {
  const cfg = makeCfgResult({
    shops: [SHOP],
    execution: { realMode: true, dryRun: false },
    monitor: { chengfang: { scope: ['全店托管', '商品自选'], pauseEnabled: true } },
  });
  const runner = new ChengfangRunner({ coordinator: {}, config: cfg.config });
  const { opener, readClickLog } = await makeDryFixture({ plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) }, navText: NO_CF_NAV });
  const res = await runner.runDryCycle({ shopCfg: SHOP, pageOpener: opener, loginCfg: {} });
  assert.strictEqual(res.outcome, 'dry_failed');
  assert.match(res.error, /身份核验失败/);
  assert.strictEqual(res.targets.length, 0, '失败不得显示为已枚举目标');
  assert.strictEqual((readClickLog() || []).length, 0);
});

test('主链路集成：演练身份核验失败 → trigger 透出 failed，不计为正常枚举', async (t) => {
  const { monitor, track } = await setupChengfangMonitor(t, {
    execution: { realMode: false, dryRun: true },
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) }, navText: NO_CF_NAV },
  });
  const r = await monitor.pollOnce('test');
  assert.strictEqual(r.results[0].chengfang.outcome, 'dry_failed');
  assert.strictEqual(r.results[0].targetCount, 0, '失败不显示目标数');
  const tr = monitor.triggers[0];
  assert.strictEqual(tr.failed, true, 'trigger 标记失败');
  assert.match(tr.note, /失败/);
  assert.match(monitor.recentErrors[0].error, /乘方演练失败/);
  assert.strictEqual((track.clickLog || []).length, 0);
});

// ── 贴近真正点击的最终检查（问题四）────────────────────────────────

test('贴近点击：弹窗检测期间收到停止 → 不发批量暂停/开关请求', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) } },
    controllerWrap: async (ctrl, page, mon) => {
      const orig = ctrl.detectDanger.bind(ctrl);
      ctrl.detectDanger = async (p) => {
        const r = await orig(p);
        mon.stop(); // 弹窗检测期间停止 → 点击派发前（beforeDispatch）拦截
        return r;
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason, /停止|拦截/);
  assert.strictEqual(pauseClicks(track.clickLog).length, 0, '停止后不发新暂停请求');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

test('贴近点击：最后定位期间跨午夜 → 不发批量暂停请求', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) } },
    controllerWrap: async (ctrl) => {
      const orig = ctrl.clickBatchPause.bind(ctrl);
      ctrl.clickBatchPause = async (p) => {
        clock.advance(25 * 3600 * 1000); // 请求级门槛已过后再跨午夜 → clickBatchPause 内 beforeDispatch 拦截
        return orig(p);
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason, /跨日|最终检查拦截/);
  assert.strictEqual(pauseClicks(track.clickLog).length, 0);
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

test('贴近点击 + gate 实时：批次中关闭暂停许可 → 已发出托管继续回读，不再发批量暂停', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
    controllerWrap: async (ctrl, page, mon) => {
      const orig = ctrl.clickBatchPause.bind(ctrl);
      ctrl.clickBatchPause = async (p) => {
        mon.config.monitor.chengfang.pauseEnabled = false; // 点击派发前关闭许可 → beforeDispatch gate 实时拦截
        return orig(p);
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason, /最终检查拦截|pauseEnabled/);
  assert.strictEqual(switchClicks(track.clickLog).length, 1, '托管已发出并回读，不再重复切换');
  assert.strictEqual(pauseClicks(track.clickLog).length, 0, '许可关闭后不再发批量暂停');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

test('贴近点击：页面结构变化（乘方导航消失）→ beforeDispatch 身份复检拦截，零点击停止', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '08:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) } },
    controllerWrap: async (ctrl, page) => {
      const orig = ctrl.readBatchBar.bind(ctrl);
      ctrl.readBatchBar = async (p) => {
        await page.evaluate((txt) => {
          const n = document.querySelector('.qc-page-navigator-container');
          if (n) n.textContent = txt;
        }, NO_CF_NAV); // 点击派发前导航"乘方"消失（结构变化）→ beforeDispatch verifyIdentity 复检拦截
        return orig(p);
      };
      return ctrl;
    },
  });
  const r = await monitor.pollOnce('interval');
  const batch = r.results[0].batch;
  assert.strictEqual(batch.allPausedConfirmed, false);
  assert.match(batch.confirmReason, /账户|身份变化/);
  assert.strictEqual((track.clickLog || []).length, 0, '账户变化后零点击');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
});

// ═══════════════════════════════════════════════════════════════════
// 每日 07:00 自动开启相位（monitor._intervalLoop 调度）
// 门禁 = realMode + enableEnabled + 上海 [enableHour, dailyStartHour) 窗口
// + 监控已启动（未启动绝不执行开启）；当天一次、跨日重置；不依赖费用/订单阈值。
// ═══════════════════════════════════════════════════════════════════

/** 启动监控循环并推进到"开启相位已执行 / 已挂起等待"的状态。 */
async function startLoopAndSettle(monitor, clock) {
  monitor.start();
  // 先启动费比巡查并让其首轮挂起，再登记每日开启（启动顺序：巡查优先）。
  await waitFor(() => clock.pending() >= 1, 60000, '费比巡查首轮挂起');
  // 每日开启统一由独立 _enableLoop 调度（不再由 _intervalLoop 承载）。
  if (monitor.enableSchedulerShouldRun()) {
    monitor.startEnableScheduler({ reason: 'test-enable-loop' });
    // 独立开启循环与巡查循环并存：等到其完成首次开启尝试（lastRunAt 落账）再返回，
    // 保持原 helper「已推进到开启相位执行完成/挂起等待」的语义（真实/演练批次数秒）。
    await waitFor(() => !!monitor._enableSchedule.lastRunAt, 60000, '每日开启首轮执行');
  }
}

/** 最近一次批次的 outcome（持久化批次记录顶层无 outcome，须取 runs 末条）。 */
const lastRunOutcome = (monitor, shopId, date) => {
  const rec = monitor.batches[shopId] && monitor.batches[shopId][date];
  return rec && rec.runs.length ? rec.runs[rec.runs.length - 1].outcome : undefined;
};

test('自动开启调度：07:00 前（06:00）启动 → 等待开启窗口，零开启动作、零页面会话', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '06:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  monitor.config.monitor.chengfang.firstCheckMinuteOfDay=420;
  monitor.startEnableScheduler();
  await waitFor(()=>clock.pending()===1);
  assert.equal(monitor._enableSchedule.phase,'waiting_window');
  assert.equal(Date.parse(monitor._enableSchedule.nextRunAt),shanghaiMs('2026-09-12','07:00'));
  assert.strictEqual(track.sessions, 0, '未到开启窗口不打开乘方页');
  assert.strictEqual(monitor.triggers.length, 0);
  assert.strictEqual(monitor.actions.length, 0);
  monitor.stop();
});

test('自动开启调度：07:00 整 → 执行每日开启（真实 all_enabled_confirmed，只走全店托管+商品自选）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '07:00'));
  const switchViews = [];
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    costCents: 10000, // 恰好不超标：S2 后 07:00 开启完成即巡查，隔离本用例只验证开启相位
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(5) } },
    controllerWrap: async (ctrl) => {
      const orig = ctrl.switchView.bind(ctrl);
      ctrl.switchView = async (p) => {
        switchViews.push(p.tab);
        return orig(p);
      };
      return ctrl;
    },
  });
  await startLoopAndSettle(monitor, clock);
  await waitFor(() => !!monitor.batches['shop-001'] && !!monitor.batches['shop-001']['2026-09-12'], 8000, '开启批次落库');
  const batch = monitor.batches['shop-001']['2026-09-12'];
  // S2（2026-11-08）：07:00 首查完成后费比巡查照常跟进；开启确认取首批 run 断言。
  assert.strictEqual(batch.runs[0].outcome, 'all_enabled_confirmed', batch.reason);
  assert.strictEqual(batch.runs[0].allEnabledConfirmed, true);
  assert.strictEqual(track.sessions, 1, '开启相位打开一次乘方页');
  // 操作阶段 + 全量回读阶段各切换两个子标签，共 4 次；关键不变量是绝不触碰标准/全域/品牌
  assert.strictEqual(switchViews.length, 4, `开启相位切换标签次数（操作2 + 回读2）：${switchViews.join(',')}`);
  assert.ok(switchViews.every((v) => v === '全店托管' || v === '商品自选'), `不触碰标准/全域/品牌：${switchViews.join(',')}`);
  assert.strictEqual(switchClicks(track.clickLog).length, 1, '全店托管行开关点击一次');
  assert.strictEqual(enableClicks(track.clickLog).length, 1, '商品自选批量开启一次');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0, '删除始终零点击');
  assert.strictEqual(monitor.actions.length, 1, '开启动作已记录');
  monitor.stop();
});

test('自动开启调度：当天只执行一次（同一天重启监控不重复开启）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '07:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    costCents: 10000, // 恰好不超标：S2 后 07:00 开启完成即巡查，隔离本用例只验证同日去重
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  await startLoopAndSettle(monitor, clock);
  await waitFor(() => !!monitor.batches['shop-001'] && !!monitor.batches['shop-001']['2026-09-12'], 8000, '第一次开启批次落库');
  assert.strictEqual(track.sessions, 1);
  monitor.stop();
  // 同一天重启：_lastEnableDate 仍为 2026-09-12 → 不重复开启。
  await startLoopAndSettle(monitor, clock);
  assert.strictEqual(track.sessions, 1, '同一天重启不重复开启');
  assert.strictEqual(monitor.batches['shop-001']['2026-09-12'].runs[0].allEnabledConfirmed, true);
  monitor.stop();
});

test('自动开启调度：跨日重置（2026-09-21 新语义）→ 未暂停的次日跳过开启进程；中间暂停过则次日执行', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '07:00'));
  const { monitor, track, live: hLive } = await setupChengfangMonitor(t, {
    clock,
    costCents: 10000, // 恰好不超标：避免 08:00 暂停巡查再开页面，隔离开启相位计数
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  monitor.startEnableScheduler();
  await waitFor(() => !!monitor.batches['shop-001'] && !!monitor.batches['shop-001']['2026-09-12'], 20000, '第一天开启批次落库（含真实开启+落地轮询耗时）');
  assert.strictEqual(track.sessions, 1);
  assert.ok(monitor.adBelief['shop-001'] && monitor.adBelief['shop-001'].on === true, '开启确认后 belief=on');
  // 释放到 08:00 → 暂停巡查（不超标，零会话）→ 挂起 30 分钟间隔
  await waitFor(()=>clock.pending()===1);
  clock.advance(shanghaiMs('2026-09-13','00:05')-clock.now()-300000);
  clock.releaseOne();
  await waitFor(() => (monitor.getEnablePhaseRecord('shop-001', '2026-09-13') || {}).status === 'success', 20000, '次日相位完成');
  const rec13 = monitor.getEnablePhaseRecord('shop-001', '2026-09-13');
  assert.match(rec13.reason || '', /跳过开启进程|already_on/, '次日必须跳过：' + (rec13.reason || ''));
  assert.strictEqual(track.sessions, 1, '未暂停的次日不得再开浏览器会话');
  assert.ok(!monitor.batches['shop-001']['2026-09-13'], '跳过日不产生开启批次');

  // 模拟次日阈值暂停已确认（页面回读=off）→ 第 3 天必须真正执行开启进程。
  // 决策只认本轮回读（adBelief 仅审计）：把 live 行翻到关闭侧。
  // 停值守循环并启动独立每日开启调度器接管窗口（此前窗口由值守循环内分支驱动；
  // 快进时两循环并发会争同一店的 _shopProcessing 锁把开启挤到下一天，那是时钟快进伪影）。
  monitor.adBelief['shop-001'] = { on: false, at: new Date(clock.nowFn()).toISOString(), evidence: '暂停批次回读确认全部已暂停' };
  hLive.setRows(hLive.rows.map((r) => ({ ...r, switchChecked: false })));
  await waitFor(()=>clock.pending()===1);
  clock.advance(shanghaiMs('2026-09-14','00:05')-clock.now()-300000);
  clock.releaseOne();
  await waitFor(() => !!monitor.batches['shop-001'] && !!monitor.batches['shop-001']['2026-09-14'], 30000, '暂停后的次日开启批次落库');
  assert.strictEqual(track.sessions, 2, '暂停过的次日必须再次执行开启进程');
  assert.strictEqual(lastRunOutcome(monitor, 'shop-001', '2026-09-14'), 'all_enabled_confirmed');
  monitor.stop();
});

test('自动开启调度：监控未启动 → 手动 pollOnce（07:00）不触发开启相位（S2：暂停只读盘点不再被窗口拦截）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '07:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    monitorChengfang: { pauseEnabled: true, enableEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  // 不调用 monitor.start()：调度循环不存在，开启相位（仅由 _intervalLoop 驱动）不可能被触发。
  // S2（2026-11-08）：超标+已全关的暂停只读盘点照常执行（不再等 08:00），但绝不触发开启。
  const r = await monitor.pollOnce('interval');
  assert.notStrictEqual(r.results[0].status, 'window_blocked', '暂停路径不再被时间窗口拦截');
  assert.strictEqual(monitor.actions.length, 1, '超标已全关 → 只读盘点记录一条批次');
  assert.strictEqual(monitor.actions[0].actionType, 'pause');
  assert.strictEqual(monitor.actions[0].outcome, 'nothing_to_pause');
  assert.strictEqual((track.clickLog || []).length, 0, '只读盘点零点击');
  const rec = monitor.batches['shop-001'] && monitor.batches['shop-001']['2026-09-12'];
  assert.ok(!rec || rec.runs.every((x) => x.allEnabledConfirmed !== true), '手动 pollOnce 不产生开启批次');
});

test('第三轮：真实开启路径被窗口拦下 → trigger 带 targetAction=enable（动作标签不得缺失）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '00:04'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock, costCents: 9900,
    monitorChengfang: { pauseEnabled: true, enableEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  // 直接驱动 Monitor 的单店铺开启相位（06:59 未到 enableHour=7——第 10 阶段窗口改为 [07:00,24)）→
  // runner 集中门槛拦截 → blocked_window trigger（真实代码路径，非手工塞事件）
  await monitor._runShopEnablePhase(monitor.config.shops[0], { aborted: false });
  const tr = monitor.triggers.find((x) => x.mode === 'real' && x.blocked === 'window');
  assert.ok(tr, `必须产生真实 blocked_window trigger，实际：${JSON.stringify(monitor.triggers)}`);
  assert.strictEqual(tr.targetAction, 'enable', '真实开启 trigger 必须带 targetAction=enable');
  assert.match(tr.reason || '', /00:05/);
  assert.strictEqual(track.sessions, 0, '窗口拦截零页面会话');
  assert.strictEqual(monitor.actions.length, 0, '零动作');
});

test('自动开启调度：enableEnabled=false → 07:00 相位 blocked，零页面会话、零动作', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '07:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock, costCents: 9900,
    monitorChengfang: { pauseEnabled: true, enableEnabled: false, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  monitor.startEnableScheduler();
  await waitFor(()=>!!monitor._enableSchedule.lastRunAt,8000);
  assert.strictEqual(track.sessions, 0, 'enableEnabled=false 不打开乘方页');
  assert.strictEqual(monitor.actions.length, 0, '零开启动作');
  assert.strictEqual(monitor.batches['shop-001'], undefined, '无开启批次');
  assert.ok(monitor.recentErrors.some((e) => /开启/.test(e.error)), '门槛原因进入错误记录');
  monitor.stop();
});

test('自动开启调度：realMode=false → 开启相位为演练（枚举目标，零业务点击）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '07:00'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock, costCents: 9900,
    execution: { realMode: false, dryRun: true },
    monitorChengfang: { pauseEnabled: true, enableEnabled: true, enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(5) } },
  });
  monitor.startEnableScheduler();
  await waitFor(()=>!!monitor._enableSchedule.lastRunAt,8000);
  await waitFor(() => monitor.triggers.length >= 1, 8000, '开启演练 trigger 记录');
  const tr = monitor.triggers[0];
  assert.strictEqual(tr.mode, 'dry', '演练模式');
  assert.strictEqual(tr.targetCount, 6, '枚举 1 托管 + 5 商品自选');
  assert.match(tr.reason, /每日 00:05 后首次开启检查/);
  assert.strictEqual((track.clickLog || []).length, 0, '演练零业务点击（开关/开启/删除均不点）');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0);
  assert.strictEqual(monitor.actions.length, 0, '演练不产生真实动作记录');
  monitor.stop();
});

// ══════════════════════════════════════════════════════════════
// 上线（2026-09-15）：独立每日开启调度器——生命周期与"启动值守"完全分离
// ══════════════════════════════════════════════════════════════

test('上线：未启动值守也到 07:00 自动开启（独立调度器驱动，演练零点击）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '06:30'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    execution: { realMode: false, dryRun: true },
    monitorChengfang: { enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(5) } },
  });
  const r = monitor.startEnableScheduler({ reason: 'test' });
  assert.strictEqual(r.ok, true, `调度器应登记成功：${r.reason || ''}`);
  assert.strictEqual(monitor.running, false, '值守（暂停巡查）必须仍未启动');
  assert.strictEqual(monitor.enableRunning, true);
  assert.ok(monitor.getStatus().monitor.enableScheduler.nextRunAt, '必须立即登记下次开启时间');
  await waitFor(() => clock.pending() >= 1, 8000, '调度器挂起等待 07:00');
  clock.releaseAll(); // 06:30 → 07:00
  await waitFor(() => monitor.triggers.length >= 1, 15000, '开启演练 trigger');
  const tr = monitor.triggers[0];
  assert.strictEqual(tr.mode, 'dry');
  assert.strictEqual(tr.targetAction, 'enable', '开启 trigger 必须带显式动作标签');
  assert.strictEqual(tr.targetCount, 6, '枚举 1 托管 + 5 商品自选');
  assert.strictEqual(monitor.running, false, '全程值守仍未启动');
  assert.strictEqual((track.clickLog || []).length, 0, '演练零业务点击');
  assert.strictEqual(deleteClicks(track.clickLog).length, 0, '删除零点击');
});

test('上线：停止值守不取消每日开启；值守运行标志与开启调度器标志互不影响', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '06:30'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    execution: { realMode: false, dryRun: true },
    monitorChengfang: { enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  await monitor.startEnableScheduler({ reason: 'test' });
  monitor.start(); // 启动值守（暂停巡查）
  assert.strictEqual(monitor.running, true);
  assert.strictEqual(monitor.enableRunning, true);
  monitor.stop(); // 停止值守 → 只中止 kind!=='enable' 的令牌与暂停循环
  assert.strictEqual(monitor.running, false, '值守已停止');
  assert.strictEqual(monitor.enableRunning, true, '每日开启任务必须仍运行');
  await waitFor(() => clock.pending() >= 1, 8000, '调度器仍挂起等待');
  clock.releaseAll(); // → 07:00
  await waitFor(() => monitor.triggers.length >= 1, 15000, '停止值守后开启仍执行');
  assert.strictEqual(monitor.triggers[0].targetAction, 'enable');
  assert.strictEqual((track.clickLog || []).length, 0);
});

test('上线：独立停用每日开启 → 07:00 零请求；持久化停用标记，恢复后才可运行', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '06:30'));
  const { monitor, track, dataDir, cfgResult, controller, reader } = await setupChengfangMonitor(t, {
    clock,
    execution: { realMode: false, dryRun: true },
    monitorChengfang: { enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  monitor.stopEnableScheduler({ byUser: true, reason: 'test' });
  assert.strictEqual(monitor.enableRunning, false);
  clock.releaseAll(); // 即便时间推进过 07:00（无挂起门则直接推进）
  clock.advance(60 * 60 * 1000);
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(track.sessions, 0, '独立停用后零页面会话');
  assert.strictEqual(monitor.triggers.length, 0, '零开启记录');
  assert.strictEqual(monitor.getStatus().monitor.enableScheduler.stoppedByUser, true, '停用标记可见');
  // 重启（新实例，同一状态目录）：停用标记持久化 → 自动恢复被拒；resume 后可运行
  const monitor2 = new Monitor(cfgResult, { reader, controller }, { dataDir, nowFn: clock.nowFn, delayFn: clock.delayFn });
  assert.strictEqual(monitor2.startEnableScheduler({ reason: 'boot' }).ok, false, '重启不得复活用户独立停用的任务');
  const rr = monitor2.resumeEnableScheduler({ reason: 'user-resume' });
  assert.strictEqual(rr.ok, true, '恢复后可运行');
  assert.strictEqual(monitor2.enableRunning, true);
  monitor2.stopEnableScheduler({ byUser: false, reason: 'test-cleanup' });
});

test('上线：凌晨启动调度器（前日无记录）→ 记录"错过窗口"原因，不擅自补开，下次=当日 00:05（第 10 阶段：窗口 [enableHour,24)，missed 在次日凌晨判定）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-13', '00:03'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock,
    execution: { realMode: false, dryRun: true },
    monitorChengfang: { enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  const r = monitor.startEnableScheduler({ reason: 'test' });
  assert.strictEqual(r.ok, true);
  await waitFor(() => clock.pending() >= 1, 8000, '调度器登记明日窗口');
  const es = monitor.getStatus().monitor.enableScheduler;
  assert.match(es.lastMissedReason || '', /错过|不擅自补开/, '必须记录错过窗口原因');
  assert.match(es.lastMissedReason || '', /2026-09-12/, '错过日期应为前一日（2026-09-12）');
  assert.strictEqual(track.sessions, 0, '08:00 后零页面会话（不补开）');
  assert.strictEqual(monitor.triggers.length, 0);
  const next = new Date(es.nextRunAt);
  const wall = shanghaiWall(next.getTime());
  assert.strictEqual(wall.hour, 0, '下次开启必须是明日 00:05（上海）');
  assert.equal(wall.minute,5);
  assert.strictEqual(wall.date, '2026-09-13');
});
// 补充（第 10 阶段）：过点启动（如 15:00）不再当日记 missed——窗口持续到午夜，
// 「错过」只能在跨入次日的凌晨段判定；过点启动当天零执行、零 missed 记录。

test('上线：当日已 success 后窗口内重启 → 不重复开启（真实模式，零新会话）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '06:59'));
  const { monitor, track, dataDir, cfgResult, controller, reader } = await setupChengfangMonitor(t, {
    costCents: 9900, orders: 100, // 验证正常开启去重，超标时应受保护
    clock,
    monitorChengfang: { enableSchedulerEnabled: true, enableEnabled: true },
    execution: { realMode: true, dryRun: false, readbackTimeoutMs: 3000, readbackIntervalMs: 500 },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  await monitor.startEnableScheduler({ reason: 'test' });
  // 第 10 阶段：07:00 整启动会被"过点闸门"判为明日（不倒补），故从 06:59 注册当日 07:00 后推进
  await waitFor(() => clock.pending() >= 1, 8000, '调度器登记（等待当日 07:00）');
  clock.releaseOne(); // 推进到 07:00，循环进入窗口执行
  await waitFor(() => clock.pending() >= 1, 20000, '挂起等待（07:00 在窗口内，应处理；含真实开启+落地轮询耗时）');
  // 07:00 在窗口内：循环先处理今日开启再挂起等待 08:00
  await waitFor(() => monitor.actions.length >= 1 && monitor.actions[0].allEnabledConfirmed === true, 20000, "真实开启批次执行");
  await waitFor(() => (monitor.getStatus().shops[0].enablePhase || {}).status === 'success', 15000, '开启成功持久化');
  const sessionsAfterFirst = track.sessions;
  assert.ok(sessionsAfterFirst >= 1, '首轮真实开启应打开页面');
  // 窗口内重启（同一 dataDir）：success 记录 → 不重复
  const monitor2 = new Monitor(cfgResult, { reader, controller }, { dataDir, nowFn: clock.nowFn, delayFn: clock.delayFn });
  const sessionsBefore2 = track.sessions;
  await monitor2.startEnableScheduler({ reason: 'restart' });
  await new Promise((r) => setTimeout(r, 120));
  assert.strictEqual(track.sessions, sessionsBefore2, '重启后当日已 success → 零新会话、零重复开启');
  monitor2.stopEnableScheduler({ byUser: false, reason: 'test-cleanup' });
});

test('上线（批次二）：巡查周期进行中不再阻断开启相位——同店互斥由 _shopProcessing 负责', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '07:00'));
  const { monitor } = await setupChengfangMonitor(t, {
    clock,
    execution: { realMode: false, dryRun: true },
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(1) } },
  });
  monitor.enableRunning = true;
  monitor._cycleRunning = true; // 巡查在途：不再是开启相位的互斥门
  try {
    const r = await monitor._runEnablePhase(0, '2026-09-12');
    assert.strictEqual(r.skipped, false, '巡查在途不得再跳过开启相位');
    assert.ok(monitor.getEnablePhaseRecord('shop-001', '2026-09-12'), '开启相位应实际落账（演练记录）');
  } finally {
    monitor._cycleRunning = false;
    monitor.enableRunning = false;
  }
});

test('上线修复（2026-09-16）：调度漂移——定时器额外延迟不累积；休眠时钟跳跃立即返回', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '06:50'));
  const { monitor } = await setupChengfangMonitor(t, {
    clock,
    execution: { realMode: false, dryRun: true },
    monitorChengfang: { enableSchedulerEnabled: true },
    fixture: { plans: { '全店托管': [], '商品自选': [] } },
  });
  // 直接测生产等待方法（不绕过）：_chunkedEnableDelay(ms, gen) 以实际墙钟重算剩余。
  // 场景 A：时钟跳跃（模拟电脑休眠后恢复）→ nowFn 越过目标 → 应立即返回。
  monitor.enableRunning = true;
  const t0 = Date.now();
  const jumpTimer = setTimeout(() => clock.advance(60 * 60 * 1000), 80); // 80ms 后时钟从 06:50 跳到 07:50
  await monitor._chunkedEnableDelay(10000, monitor._enableGen);
  clearTimeout(jumpTimer);
  const elapsedA = Date.now() - t0;
  assert.ok(elapsedA < 3000, `时钟跳跃后应立即返回（旧代码会等满名义 10s），实际 ${elapsedA}ms`);
  // 场景 B：enableRunning=false → 立即返回（停止语义）
  const t1 = Date.now();
  monitor.enableRunning = false;
  await monitor._chunkedEnableDelay(60000, monitor._enableGen);
  assert.ok(Date.now() - t1 < 500, '停止后应立即返回');
  monitor.stopEnableScheduler({ byUser: false, reason: 'test-cleanup' });
});

test('上线修复（2026-09-16）：暂停巡查延时同样以实际墙钟重算（_chunkedDelay 防漂移）', async (t) => {
  const clock = makeClock(shanghaiMs('2026-09-12', '06:50'));
  const { monitor } = await setupChengfangMonitor(t, {
    clock,
    execution: { realMode: false, dryRun: true },
    fixture: { plans: { '全店托管': [], '商品自选': [] } },
  });
  monitor.running = true;
  const t0 = Date.now();
  const jumpTimer = setTimeout(() => clock.advance(30 * 60 * 1000), 80);
  await monitor._chunkedDelay(20000, monitor._gen);
  clearTimeout(jumpTimer);
  assert.ok(Date.now() - t0 < 3000, `时钟跳跃后 _chunkedDelay 应立即返回，实际 ${Date.now() - t0}ms`);
  monitor.running = false;
});

// ═══════════════════════════════════════════════════════════════════
// 2026-09-21 阈值联动：pollNowAndReschedule = 立即巡查 + 以完成时刻为新基准重排
// ═══════════════════════════════════════════════════════════════════
test('阈值联动：pollNowAndReschedule 执行一次巡查并重排下次检查（完成+30min），epoch 递增使挂起旧等待作废', async (t) => {
  const { makeClock, waitFor } = require('./helpers');
  const clock = makeClock(shanghaiMs('2026-09-21', '09:00'));
  const { monitor } = await setupChengfangMonitor(t, { costCents: 100, orders: 100, clock }); // 未超标，零操作
  monitor.start();
  // 09:00 已过 08:00 → 循环直接进入首轮 interval 巡查（零操作、瞬时），完成后挂起 30 分钟等待门
  await waitFor(() => clock.pending() >= 1, 8000, '首轮巡查后挂起等待');
  assert.strictEqual(monitor.cycleNo, 1, '首轮 interval 巡查已完成');
  const firstNext = monitor.schedule.nextRunAt;
  assert.ok(firstNext, '第一轮后必须排出 nextRunAt');

  const before = clock.nowFn();
  const r = await monitor.pollNowAndReschedule('threshold-change');
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.rescheduled, true);
  assert.strictEqual(monitor.cycleNo, 2, '联动巡查 = 一个新周期');
  const expectedNext = before + 30 * 60 * 1000;
  const got = Date.parse(monitor.schedule.nextRunAt);
  const msg = 'nextRunAt 应≈完成时刻+30min（' + new Date(expectedNext).toISOString() + '），实际 ' + monitor.schedule.nextRunAt;
  assert.ok(Math.abs(got - expectedNext) <= 60 * 1000, msg);
  // 虚拟时钟静止时新旧基准相同 → nextRunAt 可能恰好相等；核心断言是上面的完成+30min 与下方 epoch 作废
  assert.ok((monitor._scheduleEpoch || 0) >= 1, 'epoch 必须递增（旧挂起等待作废标记）');
  // 旧 30 分钟等待门释放（releaseAll 同时把虚拟时钟快进到 09:30 = 已越过新 nextRunAt）
  // → epoch 分支剩余 0 → 回循环头按到期执行新一轮 interval 巡查（等价于正常定时触发，
  // 不是旧节奏的重复：epoch 作废分支走完，未出现"旧 delay 返回立即再巡查两次"的坏路径）。
  clock.releaseAll();
  await waitFor(() => clock.pending() >= 1, 8000, 'epoch 校验后重新挂起');
  assert.strictEqual(monitor.cycleNo, 3, '时钟已越过新 nextRunAt → 按期执行下一轮（恰一次，无重复爆发）');
});

test('阈值联动：阈值未变化（unchanged）时 setRuleThreshold 返回 unchanged，不触发巡查', async (t) => {
  const { makeClock } = require('./helpers');
  const clock = makeClock(shanghaiMs('2026-09-21', '09:00'));
  const { monitor } = await setupChengfangMonitor(t, { costCents: 100, orders: 100, clock });
  const r = monitor.setRuleThreshold(100); // 与当前相同
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.unchanged, true, '相同值必须返回 unchanged（联动巡查据此跳过）');
});

test('阈值联动：已有周期进行中 → 等待其结束后仍执行联动巡查（不静默跳过）', async (t) => {
  const { makeClock, waitFor } = require('./helpers');
  const clock = makeClock(shanghaiMs('2026-09-21', '09:00'));
  const { monitor } = await setupChengfangMonitor(t, { costCents: 100, orders: 100, clock });
  monitor.start();
  await waitFor(() => clock.pending() >= 1, 8000, '首轮巡查后挂起等待');
  assert.strictEqual(monitor.cycleNo, 1);
  // 手动占住互斥：直接注入 _cycleRunning=true 模拟"周期进行中"
  monitor._cycleRunning = true;
  const p = monitor.pollNowAndReschedule('threshold-change');
  // 300ms 后释放互斥（模拟周期结束）
  await new Promise((r2) => setTimeout(r2, 300));
  monitor._cycleRunning = false;
  const r = await p;
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(monitor.cycleNo, 2, '等待互斥释放后必须补执行联动巡查');
});

// ═══════════════════════════════════════════════════════════════════
// 2026-09-21 每日开启前置门：已在投放中 → 跳过整个开启进程（零浏览器零请求）
// ═══════════════════════════════════════════════════════════════════
test('每日开启前置门：第 1 天真实开启成功 → 第 2 天 07:00 跳过开启进程（会话数不增，相位=success 且注明跳过）', async (t) => {
  const { makeClock, waitFor } = require('./helpers');
  const clock = makeClock(shanghaiMs('2026-09-21', '06:30'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock, costCents: 9900, orders: 100,
    execution: { realMode: true, dryRun: false },
    monitorChengfang: { enableSchedulerEnabled: true, enableEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } }, // 全关 → 第 1 天需真实开启
  });
  await monitor.startEnableScheduler({ reason: 'test' });
  clock.releaseAll(); // → 07:00，第 1 天开启执行
  await waitFor(() => track.sessions >= 1, 20000, '第 1 天开启执行');
  await waitFor(() => (monitor.adBelief && monitor.adBelief[SHOP.id] && monitor.adBelief[SHOP.id].on === true) === true, 20000, '开启确认后 adBelief.on=true');
  const sessionsAfterDay1 = track.sessions;
  assert.ok(sessionsAfterDay1 >= 1, '第 1 天必须打开过乘方会话');
  const day1Rec = monitor.getEnablePhaseRecord(SHOP.id, '2026-09-21');
  assert.strictEqual(day1Rec.status, 'success');

  // 推进到第 2 天 07:00：相位完成后循环先等到 08:00（窗口结束）再等次日窗口，
  // 逐个释放等待门（每轮 releaseAll 前先等挂起，避免空放），直到第 2 天相位出现。
  await waitFor(()=>clock.pending()===1);
  clock.advance(shanghaiMs('2026-09-22','07:00')-clock.now()-300000);
  clock.releaseOne();
  await waitFor(() => {
    const r = monitor.getEnablePhaseRecord(SHOP.id, '2026-09-22');
    return r && r.status === 'success';
  }, 20000, '第 2 天相位完成');
  const day2Rec = monitor.getEnablePhaseRecord(SHOP.id, '2026-09-22');
  assert.match(day2Rec.reason || '', /跳过开启进程/, '第 2 天必须注明跳过：' + (day2Rec.reason || ''));
  assert.strictEqual(track.sessions, sessionsAfterDay1, '第 2 天不得再开浏览器会话（不重复开启进程）');
});

test('每日开启前置门：adBelief 未记录或为关 → 照常执行开启进程（fail-closed）', async (t) => {
  const { makeClock, waitFor } = require('./helpers');
  const clock = makeClock(shanghaiMs('2026-09-21', '06:30'));
  const { monitor, track } = await setupChengfangMonitor(t, {
    clock, costCents: 9900, orders: 100,
    execution: { realMode: true, dryRun: false },
    monitorChengfang: { enableSchedulerEnabled: true, enableEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  // 场景 A：无记录 → 执行
  assert.strictEqual((monitor.adBelief || {})[SHOP.id], undefined);
  // 场景 B：已确认暂停（昨日暂停批次）→ 执行
  monitor.adBelief[SHOP.id] = { on: false, at: '2026-09-20T02:00:00.000Z', evidence: '暂停批次回读确认全部已暂停' };
  await monitor.startEnableScheduler({ reason: 'test' });
  clock.releaseAll(); // → 07:00
  await waitFor(() => track.sessions >= 1, 20000, '已暂停 → 必须执行开启');
  assert.ok(track.sessions >= 1, '已暂停时必须打开乘方会话执行开启');
  await waitFor(() => monitor.adBelief[SHOP.id].on === true, 20000, '开启成功后 belief 翻转为 on');
});

test('每日开启前置门：adBelief 持久化（重启后保留，跨进程有效）', async (t) => {
  const { makeClock, waitFor } = require('./helpers');
  const clock = makeClock(shanghaiMs('2026-09-21', '06:30'));
  const h = await setupChengfangMonitor(t, {
    clock, costCents: 9900, orders: 100,
    execution: { realMode: true, dryRun: false },
    monitorChengfang: { enableSchedulerEnabled: true, enableEnabled: true },
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) } },
  });
  const { monitor, track, dataDir, cfgResult, controller, reader } = h;
  await monitor.startEnableScheduler({ reason: 'test' });
  clock.releaseAll();
  await waitFor(() => monitor.adBelief[SHOP.id] && monitor.adBelief[SHOP.id].on === true, 20000, '第 1 天开启完成');
  // 模拟重启：同一 dataDir 新建 Monitor（不 start，仅验证加载）
  const monitor2 = new Monitor(cfgResult, { reader, controller }, { dataDir, nowFn: clock.nowFn, delayFn: clock.delayFn });
  assert.ok(monitor2.adBelief[SHOP.id] && monitor2.adBelief[SHOP.id].on === true, '重启后 adBelief 必须保留');
  try { monitor2.stopEnableScheduler({ byUser: false, reason: 'cleanup' }); } catch (_) {}
});

// ── 千川可用余额（2026-09-27，账户级只读展示字段）─────────────────────────

test('乘方只读回读按视图统计开启与暂停计划', async (t) => {
  const { monitor, track } = await setupChengfangMonitor(t, {
    costCents: 0,
    orders: 0,
    fixture: {
      plans: {
        '全店托管': [TUOGUAN_PLAN],
        '商品自选': [ZIXUAN_PLANS(1)[0], ZIXUAN_CLOSED(2)[1]],
      },
    },
  });
  monitor._readAdState = null;
  const result = await monitor.refreshShopData(SHOP.id);
  assert.equal(result.ok, true);
  assert.equal(result.adState, 'mixed');
  assert.deepEqual(result.planStatesByView, {
    '全店托管': { on: 1, off: 0, unknown: 0 },
    '商品自选': { on: 1, off: 1, unknown: 0 },
  });
  assert.equal(switchClicks(track.clickLog).length, 0);
});

test('余额展示字段：refreshShopData 后进入 shopRows/today；本轮失败→未知；费用/广告状态/零动作不受影响', async (t) => {
  const { monitor } = await setupChengfangMonitor(t, {
    costCents: 100, orders: 100,
    fixture: { plans: { '全店托管': [Object.assign({}, TUOGUAN_PLAN)], '商品自选': [] } },
  });
  // 生产契约：_readCurrentAdState 返回 {state, balance}（balance 由乘方页同会话读取）
  monitor._readAdState = async () => ({ state: 'on', balance: { balanceCents: 27390, balanceAt: '2026-09-27T05:00:00.000Z' } });
  const r1 = await monitor.refreshShopData(SHOP.id);
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.zeroClick, true, '余额经只读路径取得，零广告动作');
  const row1 = monitor.getStatus().shopRows.find((s) => s.id === SHOP.id);
  assert.strictEqual(row1.balanceCents, 27390, '余额进入 shopRows');
  assert.strictEqual(row1.balanceAt, '2026-09-27T05:00:00.000Z', '记录本机读取时间');
  assert.strictEqual(row1.costCents, 100, '费用不受余额影响');
  assert.strictEqual(row1.adState, 'on', '广告状态不受余额影响（getStatus().shopRows 口径为字符串）');
  // 下一轮余额读取失败 → 未知（null），不得沿用旧值伪装成本轮新读数
  monitor._readAdState = async () => ({ state: 'on' });
  const r2 = await monitor.refreshShopData(SHOP.id);
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.zeroClick, true);
  const row2 = monitor.getStatus().shopRows.find((s) => s.id === SHOP.id);
  assert.strictEqual(row2.balanceCents, null, '本轮失败显示"未知"');
  assert.strictEqual(row2.balanceAt, null);
  assert.strictEqual(row2.costCents, 100, '费用照常');
  assert.strictEqual(row2.adState, 'on', '广告状态照常（getStatus().shopRows 口径为字符串）');
  // 真实零余额 = 0（与"未知"有明确区别），且绝不触发任何广告动作
  monitor._readAdState = async () => ({ state: 'on', balance: { balanceCents: 0, balanceAt: '2026-09-27T05:01:00.000Z' } });
  const r3 = await monitor.refreshShopData(SHOP.id);
  assert.strictEqual(r3.ok, true);
  assert.strictEqual(r3.zeroClick, true);
  assert.strictEqual(monitor.getStatus().shopRows.find((s) => s.id === SHOP.id).balanceCents, 0, '真实零余额 = 0 分');
});

test('余额进入值守轮：pollOnce 后 today 与 shopRows 均有余额；下一轮缺失归未知；无额外广告动作', async (t) => {
  const { monitor, track } = await setupChengfangMonitor(t, { costCents: 100, orders: 100 });
  // 余额经注入的 readAdState 随值守轮进入状态链（生产契约：_readCurrentAdState 返回 {state, balance}）
  let balancePayload = { balanceCents: 27390, balanceAt: '2026-09-27T05:00:00.000Z' };
  monitor._readAdState = async () => ({ state: 'on', balance: balancePayload });
  const r1 = await monitor.pollOnce('test');
  assert.strictEqual(r1.results[0].status, 'ok');
  assert.strictEqual(r1.results[0].over, false, '0.26 元/单未超阈值，无开关动作');
  assert.strictEqual(monitor.triggers.length, 0, '无触发记录');
  assert.strictEqual(track.sessions, 0, '余额经注入 readAdState 取得，值守轮零页面会话');
  // today（status.shops[].today）与 shopRows 双口径均有余额与本机读取时间
  const st1 = monitor.getStatus();
  const s1 = st1.shops.find((x) => x.id === SHOP.id);
  assert.strictEqual(s1.today.balanceCents, 27390, '值守轮余额进入 today');
  assert.strictEqual(s1.today.balanceAt, '2026-09-27T05:00:00.000Z', 'today 记录本机读取时间');
  const row1 = st1.shopRows.find((x) => x.id === SHOP.id);
  assert.strictEqual(row1.balanceCents, 27390, '值守轮余额进入 shopRows');
  assert.strictEqual(row1.balanceAt, '2026-09-27T05:00:00.000Z');
  // 下一轮余额缺失 → 归未知，不沿用旧值（today 与 shopRows 双口径）
  balancePayload = null;
  const r2 = await monitor.pollOnce('test');
  assert.strictEqual(r2.results[0].status, 'ok');
  const st2 = monitor.getStatus();
  assert.strictEqual(st2.shops.find((x) => x.id === SHOP.id).today.balanceCents, null, '值守轮失败归未知（today）');
  assert.strictEqual(st2.shops.find((x) => x.id === SHOP.id).today.balanceAt, null, '不沿用旧值（today.balanceAt）');
  assert.strictEqual(st2.shopRows.find((x) => x.id === SHOP.id).balanceCents, null, '值守轮失败归未知（shopRows）');
  // 两轮均无额外广告动作：费用照常、无触发、零页面会话
  assert.strictEqual(st2.shopRows.find((x) => x.id === SHOP.id).costCents, 100, '费用照常');
  assert.strictEqual(monitor.triggers.length, 0, '两轮均无开关触发');
  assert.strictEqual(track.sessions, 0, '两轮零页面会话');
});

test('当日首查推迟且已超标，不派发开启，不把开关记成已开启', async t => {
  const clock = makeClock(shanghaiMs('2026-12-25', '13:00'));
  const {monitor,track}=await setupChengfangMonitor(t,{
    clock, costCents:3332, orders:6,
    execution:{realMode:true,dryRun:false},
    monitorChengfang:{enableSchedulerEnabled:true,enableEnabled:true},
    fixture:{plans:{'全店托管':[TUOGUAN_CLOSED],'商品自选':ZIXUAN_CLOSED(3)}},
  });
  await monitor._runShopEnablePhase(SHOP, {aborted:false}, '2026-12-25');
  assert.equal(track.sessions,0);
  const phase = monitor.getEnablePhaseRecord(SHOP.id,'2026-12-25');
  assert.match(phase.reason,/暂停条件/);
  assert.notEqual(phase.status,'success');
  assert.notEqual(monitor.adBelief[SHOP.id]?.on,true);
});

test('在途登记接入真实控制器，保护期内迟到开启全量补停，费用已回落也不误开启',async t=>{
  const clock=makeClock(shanghaiMs('2026-12-25','11:00'));
  const {monitor,track,live}=await setupChengfangMonitor(t,{
    clock,costCents:9900,orders:100,
    monitorChengfang:{enableEnabled:true,pauseEnabled:true},
    fixture:{plans:{'全店托管':[TUOGUAN_PLAN],'商品自选':ZIXUAN_PLANS(3)}},
  });
  const f=monitor._flight;
  const pending=f.permit(SHOP.id,ACCOUNT_ID,'2026-12-25',()=>true);
  pending.dispatch({ok:true,pageAccountId:ACCOUNT_ID},'全店托管',[TUOGUAN_PLAN.id],'click');
  f.confirmPause(SHOP.id,f.pause(SHOP.id));
  assert.equal((await monitor._executeEnableBatchForInner(SHOP,{}, {enableSource:'threshold_recovery'})).neverSent,true);
  assert.equal(track.sessions,0);
  await monitor.pollOnce('interval');
  assert.equal(track.sessions,1);
  assert.ok(live.rows.length===4 && live.rows.every(x=>x.switchChecked===false));
  assert.ok(f.status(SHOP.id).pending);
  assert.ok(f.status(SHOP.id).confirmed);
});
test('生产门禁覆盖行开关、批量及确认，回读完整后结束登记',async t=>{
  const clock=makeClock(shanghaiMs('2026-12-25','11:00'));
  const {monitor,track}=await setupChengfangMonitor(t,{
    clock,costCents:9900,orders:100,
    monitorChengfang:{enableEnabled:true,pauseEnabled:true},
    fixture:{ui:"aurora",plans:{'全店托管':[TUOGUAN_CLOSED],'商品自选':ZIXUAN_CLOSED(3)}},
    controllerWrap:async(_,page)=>{
      await page.evaluate(()=>{
        const dialog=document.querySelector('#cfdlg');
        document.addEventListener('click',function intercept(event){
          const button=event.target.closest('.aurora-qc-switch');
          if(!button) return;
          event.stopImmediatePropagation();
          document.removeEventListener('click',intercept,true);
          document.querySelector('#cfdlgtext').textContent='为保证投放的唯一性，温馨提示您乘方控成本开启后，受到互斥影响的放量投放-乘方计划、放量投放-全域计划将被暂停（如有）。同时小店随心推订单将被终止，终止后不可恢复。';
          dialog.style.display='block';
          document.querySelector('#cfok').onclick=()=>{dialog.style.display='none';button.click();};
        },true);
      });
      return createChengfangController({requirePermit:true,loadWaitMs:40,tabWaitMs:10});
    }
  });
  const r=await monitor._runShopEnablePhase(SHOP,{aborted:false},'2026-12-25');
  assert.equal(r.outcome,'all_enabled_confirmed',r.reason);
  assert.equal(track.sessions,1);
  assert.equal(monitor._flight.status(SHOP.id).pending,false);
  const rows=monitor._flight.transaction(db=>db.prepare('select stage,count(*) as n from dispatch group by stage').all());
  assert.equal(rows.find(x=>x.stage==='click').n,4);
  assert.equal(rows.find(x=>x.stage==='confirm').n,1,'只有托管有确认弹窗');
});
test('已暂停店同日费比回落，周期复核后恢复并解除保护',async t=>{
  const clock=makeClock(shanghaiMs('2026-12-25','13:00'));
  const {monitor,track}=await setupChengfangMonitor(t,{clock,costCents:9999,orders:100,
    monitorChengfang:{enableEnabled:true,pauseEnabled:true},
    fixture:{plans:{'全店托管':[TUOGUAN_CLOSED],'商品自选':ZIXUAN_CLOSED(3)}}});
  const f=monitor._flight;f.confirmPause(SHOP.id,f.pause(SHOP.id));
  monitor._recordBatch(SHOP.id,{outcome:'nothing_to_pause',allPausedConfirmed:true,counts:{confirmed:0}});
  const r=await monitor.pollOnce('interval');
  assert.equal(r.results[0].outcome,'all_enabled_confirmed',r.results[0].reason);
  assert.equal(track.sessions,1);assert.equal(f.status(SHOP.id).held,false);
});

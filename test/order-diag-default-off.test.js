'use strict';

/**
 * 罗盘订单现场采集默认关闭回归（2026-11-29 复审整改第 1 项）。
 *
 * 锁定：卡点诊断（诊断落盘/深度采集/卡点截图/30s 有界继续观察）在生产接线
 * （monitor._makeReader / CLI orders）默认**关闭**，仅当环境变量 PROMO_ORDER_DIAG=1
 * 显式开启才生效；显式开启时原有诊断能力完整保留。
 *
 * 全部离线：注入 stub 浏览器 + 虚拟时钟 + 临时诊断文件，零真实浏览器/零网络/零真实 Cookie。
 * 运行：node --test test/order-diag-default-off.test.js
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('../src/adapters/compass-order-reader');
const {
  createCompassOrderReader,
  resolveOrderDiagOptions,
  ORDER_DIAG_LOG,
  ORDER_STUCK_OBSERVE_MS,
  ORDER_DIAG_ENV_FLAG,
} = cp;
const { DataGuardError } = require('../src/lib/errors');
const { makeCfgResult } = require('./helpers');
const { Monitor } = require('../src/engine/monitor');

const FXG_HOME = 'https://fxg.jinritemai.com/ffa/mshop/homepage/index';
const COMPASS_URL = 'https://compass.jinritemai.com/shop/dashboard/index?shop_id=1234567';
const SHOP_CFG = { id: 'shop-off', name: '测试店', cookieFile: '测试店' };
const STUCK_REASON = '页面未找到 [data-index-uuid="pay_cnt"] 指标节点';
const STUCK_MESSAGE = `"成交订单数"读取失败：${STUCK_REASON}（不回退读取昨日值/同行基准）`;
const FIXED_WAIT_MS = 6000 + 2000 + 15 * 1000;

let tmpRoot;
let loginCfg;
const savedEnvFlag = process.env[ORDER_DIAG_ENV_FLAG];
before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'order-diag-off-test-'));
  const workDir = path.join(tmpRoot, 'work');
  fs.mkdirSync(workDir);
  fs.writeFileSync(path.join(workDir, `${SHOP_CFG.cookieFile}.json`), JSON.stringify([
    { name: 'sessionid', value: 'FAKE_NOT_REAL', domain: '.fxg.jinritemai.com', path: '/', expires: Math.floor(Date.now() / 1000) + 86400, httpOnly: true, secure: true, sameSite: 'Lax' },
  ]));
  loginCfg = { cookieSourceDir: null, cookieWorkDir: workDir, douyinHomeUrl: FXG_HOME };
  delete process.env[ORDER_DIAG_ENV_FLAG];
});
after(() => {
  if (savedEnvFlag === undefined) delete process.env[ORDER_DIAG_ENV_FLAG];
  else process.env[ORDER_DIAG_ENV_FLAG] = savedEnvFlag;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeClock(startMs = Date.now()) {
  let t = startMs;
  return { nowFn: () => t, wait: async (ms) => { t += ms; }, now: () => t };
}

const STUCK_PROBE = () => ({ code: 'no_uuid_element', reason: STUCK_REASON });

/** 卡点路径 stub 浏览器（虚拟时钟；与 compass-order-diag.test.js 同款分派）。 */
function makeStuckStub() {
  const clock = makeClock();
  const startMs = clock.now();
  const calls = { probes: 0, factProbes: 0, screenshots: [] };
  let navigated = false;
  let closed = false;
  const page = {
    goto: async () => null,
    waitForTimeout: (ms) => clock.wait(ms),
    waitForLoadState: async () => {},
    waitForFunction: async () => null,
    waitForURL: async () => null,
    url: () => (navigated ? COMPASS_URL : FXG_HOME),
    isClosed: () => closed,
    title: async () => '首页',
    screenshot: async ({ path: file }) => { calls.screenshots.push(file); fs.writeFileSync(file, 'fake-png'); },
    evaluate: async (fn, arg) => {
      if (arg === undefined && fn && fn.name === 'probeDoudianHomepageReadyInPage') return true;
      if (arg && typeof arg === 'object' && typeof arg.uuid === 'string') {
        if ('deep' in arg) { calls.factProbes += 1; return { errors: [], indexNodeCount: 0, indexNodes: [] }; }
        calls.probes += 1;
        return STUCK_PROBE();
      }
      if (arg === '经营概况') return true;
      return null;
    },
    getByText: () => ({
      first() { return this; },
      count: async () => 1,
      waitFor: async () => {},
      click: async () => { navigated = true; },
    }),
    getByRole: () => ({ count: async () => 0 }),
    locator: () => ({
      first() { return this; },
      count: async () => 0,
      click: async () => {},
      waitFor: async () => {},
      isVisible: async () => false,
      textContent: async () => SHOP_CFG.name,
    }),
    close: () => { closed = true; },
  };
  const context = { addCookies: async () => {}, newPage: async () => page, waitForEvent: async () => null, on() {}, off() {} };
  const browser = { newContext: async () => context, close: async () => {} };
  return { page, browser, clock, calls, waitedMs: () => clock.now() - startMs };
}

function makeReader(stub, extra = {}) {
  const evidenceDir = fs.mkdtempSync(path.join(tmpRoot, 'evidence-'));
  return createCompassOrderReader({
    loginCfg,
    nowFn: stub.clock.nowFn,
    sleep: async () => {},
    settleSleep: async () => {},
    evidenceDir,
    browserFactory: async () => stub.browser,
    ...extra,
  });
}

async function readExpectingError(reader) {
  try {
    await reader.readOrderSummary({ shopCfg: SHOP_CFG });
  } catch (e) {
    return e;
  }
  throw new Error('预期读取被阻止，却成功返回');
}

test('开关解析：默认（未设置/非 "1"）关闭；仅 PROMO_ORDER_DIAG=1 显式开启', () => {
  assert.strictEqual(ORDER_DIAG_ENV_FLAG, 'PROMO_ORDER_DIAG');
  assert.deepStrictEqual(resolveOrderDiagOptions({}), {}, '未设置 = 关闭（空选项）');
  assert.deepStrictEqual(resolveOrderDiagOptions({ PROMO_ORDER_DIAG: '' }), {});
  assert.deepStrictEqual(resolveOrderDiagOptions({ PROMO_ORDER_DIAG: '0' }), {});
  assert.deepStrictEqual(resolveOrderDiagOptions({ PROMO_ORDER_DIAG: 'true' }), {}, '仅 "1" 视为显式开启');
  assert.deepStrictEqual(
    resolveOrderDiagOptions({ PROMO_ORDER_DIAG: '1' }),
    { orderDiagLog: ORDER_DIAG_LOG, orderStuckObserveMs: ORDER_STUCK_OBSERVE_MS },
    '显式开启 = 诊断落点 + 30s 有界观察'
  );
  assert.strictEqual(resolveOrderDiagOptions({ PROMO_ORDER_DIAG: '1' }).orderStuckObserveMs, 30000);
});

test('monitor._makeReader 默认接线：不传 orderDiagLog/orderStuckObserveMs（现场采集关闭）', () => {
  const captured = [];
  const orig = cp.createCompassOrderReader;
  cp.createCompassOrderReader = (o) => { captured.push(o); return { readOrderSummary: async () => ({}) }; };
  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'monitor-'));
  const cfgResult = makeCfgResult({
    shops: [{ id: SHOP_CFG.id, name: SHOP_CFG.name, cookieFile: SHOP_CFG.cookieFile, enabled: true }],
    cookieWorkDir: fs.mkdtempSync(path.join(tmpRoot, 'monitor-cookies-')),
    monitor: { costDataSource: 'qianchuan', adListDataSource: 'qianchuan', orderDataSource: 'compass' },
  });
  const monitor = new Monitor(cfgResult, null, { dataDir, nowFn: () => Date.now() });
  try {
    delete process.env[ORDER_DIAG_ENV_FLAG];
    monitor._makeReader(cfgResult.config.shops[0]);
    assert.strictEqual(captured.length, 1);
    assert.strictEqual(captured[0].orderDiagLog, undefined, '默认不得接线诊断落点');
    assert.strictEqual(captured[0].orderStuckObserveMs, undefined, '默认不得接线继续观察');

    process.env[ORDER_DIAG_ENV_FLAG] = '1';
    monitor._makeReader(cfgResult.config.shops[0]);
    assert.strictEqual(captured.length, 2);
    assert.strictEqual(captured[1].orderDiagLog, ORDER_DIAG_LOG, '显式开启时诊断能力保留');
    assert.strictEqual(captured[1].orderStuckObserveMs, ORDER_STUCK_OBSERVE_MS);
  } finally {
    delete process.env[ORDER_DIAG_ENV_FLAG];
    cp.createCompassOrderReader = orig;
    monitor.stop();
  }
});

test('CLI orders 入口静态接线：orders 命令经 resolveOrderDiagOptions() 而非无条件传参', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
  assert.ok(src.includes('createCompassOrderReader({ loginCfg, ...resolveOrderDiagOptions() })'),
    'orders 入口必须仅经显式开关解析接线诊断');
  assert.ok(!src.includes('orderDiagLog: ORDER_DIAG_LOG'), '不得残留无条件传参');
});

test('默认关闭 + 卡点路径：零深度采集、零卡点截图、零继续观察、零诊断落盘，阻止语义不变', async () => {
  const stub = makeStuckStub();
  // 生产默认接线形状：resolveOrderDiagOptions(process.env)（env 未设置开关）
  const err = await readExpectingError(makeReader(stub, resolveOrderDiagOptions(process.env)));
  assert.ok(err instanceof DataGuardError);
  assert.strictEqual(err.message, STUCK_MESSAGE, '阻止文案不变');
  assert.strictEqual(err.stuckEvidence, undefined, '默认关闭不得挂现场摘要');
  assert.strictEqual(stub.calls.factProbes, 0, '不触发深度采集（现场事实）');
  assert.strictEqual(stub.calls.screenshots.filter((f) => f.includes('compass-stuck-')).length, 0, '不触发卡点截图');
  assert.strictEqual(stub.waitedMs(), FIXED_WAIT_MS, '无 30 秒续观：总等待与关闭诊断时完全一致');
  assert.strictEqual(fs.existsSync(ORDER_DIAG_LOG), false, '默认不得写诊断日志');
});

test('显式开启（PROMO_ORDER_DIAG=1 解析结果）+ 卡点路径：原有诊断能力完整（落盘/截图/有界观察）', async () => {
  const stub = makeStuckStub();
  const file = path.join(tmpRoot, 'diag-enabled.log');
  // 用开关解析出的选项（落点重定向到临时文件，避免污染仓内 logs/）
  const opts = resolveOrderDiagOptions({ PROMO_ORDER_DIAG: '1' });
  const err = await readExpectingError(makeReader(stub, { ...opts, orderDiagLog: file }));
  assert.strictEqual(err.message, STUCK_MESSAGE, '诊断不改变读取结论');
  assert.ok(err.stuckEvidence, '显式开启必须挂现场摘要');
  assert.strictEqual(err.stuckEvidence.observeMs, 15000 + ORDER_STUCK_OBSERVE_MS, '观察自探测起点计，含 30s 续观');
  assert.strictEqual(err.stuckEvidence.recoveredAfterMs, null, '节点始终缺失 = 未迟到恢复');
  assert.ok(stub.calls.factProbes >= 1, '深度采集（现场事实）生效');
  assert.ok(stub.calls.screenshots.some((f) => f.includes('compass-stuck-')), '卡点截图生效');
  assert.strictEqual(stub.waitedMs(), FIXED_WAIT_MS + ORDER_STUCK_OBSERVE_MS, '30s 有界续观生效且不多等');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.strictEqual(lines.length, 1, '诊断落盘一行');
  assert.strictEqual(lines[0].event, 'order-read-stuck');
  assert.strictEqual(lines[0].observe.length, ORDER_STUCK_OBSERVE_MS / 5000, '每 5s 一步、恰 6 步');
});

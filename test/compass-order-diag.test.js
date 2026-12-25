'use strict';

/**
 * 罗盘卡点诊断回归（2026-11-27）：「页面未找到 pay_cnt 指标节点」失败路径留现场。
 *
 * 根证（data/audit.jsonl 2026-11-23～26）：6 次跨 3 店、均在夜间；每次罗盘页已打开、
 * 店铺身份核验通过（收尾检查点回写成功），但 pay_cnt 节点在 15 次秒级探测窗口内
 * 始终缺失；此前失败路径不留现场，无法区分卡片迟到/加载失败态/版式或指标配置变化。
 *
 * 本文件全部离线：注入 browserFactory + 虚拟时钟 + 隔离 Cookie 工作根 + 临时诊断文件，
 * 零真实浏览器/零网络/零真实 Cookie。锁定：
 * - 未显式传入 orderDiagLog → 零落盘、零截图、零继续观察，阻止语义与此前完全一致；
 * - 成功读取只落一行基线（探测次数/页面指标节点集），不截图，读取结果不变；
 * - 探测窗口耗尽 → 仍抛原 DataGuardError（文案不变、不回退昨日值），另落现场事实 +
 *   截图 + 有界继续观察；错误对象带 stuckEvidence（落点/观察摘要）供审计指路；
 * - 继续观察只看不动：期间节点迟到可读也**不改变本次阻止结论**，只记录 recoveredAfterMs；
 * - 观察有界（≤ orderStuckObserveMs），页面关闭即停；诊断自身异常不影响读取结论。
 * 运行：node --test test/compass-order-diag.test.js
 */

const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createCompassOrderReader,
  ORDER_DIAG_LOG,
  ORDER_STUCK_OBSERVE_MS,
} = require('../src/adapters/compass-order-reader');
const { DataGuardError } = require('../src/lib/errors');

const FXG_HOME = 'https://fxg.jinritemai.com/ffa/mshop/homepage/index';
// 查询串带编码中文与数字 ID：诊断只允许落参数名，绝不允许落参数值
const COMPASS_URL = 'https://compass.jinritemai.com/shop/dashboard/index?page_name=%E7%BB%8F%E8%90%A5%E6%A6%82%E5%86%B5&shop_id=1234567';
const SHOP_CFG = { id: 'shop-diag', name: '测试店', cookieFile: '测试店' };
const STUCK_REASON = '页面未找到 [data-index-uuid="pay_cnt"] 指标节点';
const STUCK_MESSAGE = `"成交订单数"读取失败：${STUCK_REASON}（不回退读取昨日值/同行基准）`;
// 读取器固定等待：首页 6s + 点击后 2s + 探测窗口 15 次 × 1s（末次探测后仍等待）
const FIXED_WAIT_MS = 6000 + 2000 + 15 * 1000;
const PROBE_WINDOW_MS = 14 * 1000; // 第 15 次探测相对探测起点的时刻
const PROBE_END_MS = 15 * 1000; // 探测窗口收口（末次探测后仍等 1s）；继续观察从此刻起算

let tmpRoot;
let loginCfg;
before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-order-diag-test-'));
  const workDir = path.join(tmpRoot, 'work'); // 隔离 Cookie 工作根（测试上下文 fail-closed 要求）
  fs.mkdirSync(workDir);
  fs.writeFileSync(path.join(workDir, `${SHOP_CFG.cookieFile}.json`), JSON.stringify([
    { name: 'sessionid', value: 'FAKE_NOT_REAL', domain: '.fxg.jinritemai.com', path: '/', expires: Math.floor(Date.now() / 1000) + 86400, httpOnly: true, secure: true, sameSite: 'Lax' },
  ]));
  loginCfg = { cookieSourceDir: null, cookieWorkDir: workDir, douyinHomeUrl: FXG_HOME };
});

/** 虚拟时钟：page.waitForTimeout 即时返回并推进虚拟时间（零真实等待）。 */
function makeClock(startMs = Date.now()) {
  let t = startMs;
  return { nowFn: () => t, wait: async (ms) => { t += ms; }, now: () => t };
}

const OK_PROBE = () => ({
  code: 'ok', valueText: '26', labelText: '成交订单数', cardText: '成交订单数26昨日145同行基准114',
  saleScope: { realtimeActive: true, saleAllActive: true, realtimeFound: true, saleAllFound: true, tabs: [] },
  overviewTimestamp: null,
});
const STUCK_PROBE = () => ({ code: 'no_uuid_element', reason: STUCK_REASON });
const NO_NODE_FACTS = () => ({ errors: [], indexNodeCount: 0, indexNodes: [] });

/**
 * 可编程 stub 浏览器（虚拟时钟）：evaluate 按参数形状分派——
 * 无参 probeDoudianHomepageReadyInPage → 首页就绪；{uuid} 无 deep → 指标探测；
 * {uuid, deep} → 现场事实；'经营概况' → 概况可见；其余 → null。
 */
function makeStub({ probe = OK_PROBE, facts = NO_NODE_FACTS, entryCount = 1, screenshotFails = false } = {}) {
  const clock = makeClock();
  const startMs = clock.now();
  const calls = { probes: 0, factProbes: 0, factArgs: [], screenshots: [], closes: 0 };
  let navigated = false; // 点击"成交订单数"入口后，当前页才变成罗盘（收敛期多次读地址仍是首页）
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
    screenshot: async ({ path: file }) => {
      calls.screenshots.push(file);
      if (screenshotFails) throw new Error('screenshot failed');
      fs.writeFileSync(file, 'fake-png');
    },
    evaluate: async (fn, arg) => {
      if (arg === undefined && fn && fn.name === 'probeDoudianHomepageReadyInPage') return true; // 首页已就绪（零收敛等待）
      if (arg && typeof arg === 'object' && typeof arg.uuid === 'string') {
        if ('deep' in arg) { calls.factProbes += 1; calls.factArgs.push(arg); return facts(arg); }
        calls.probes += 1;
        return probe(arg, calls.probes - 1);
      }
      if (arg === '经营概况') return true;
      return null;
    },
    getByText: () => ({
      first() { return this; },
      count: async () => entryCount,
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
  const browser = { newContext: async () => context, close: async () => { calls.closes += 1; } };
  return { page, browser, clock, calls, waitedMs: () => clock.now() - startMs };
}

function makeReader(stub, extra = {}) {
  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-order-diag-evidence-'));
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

let diagSeq = 0;
const diagFile = () => path.join(tmpRoot, `diag-${diagSeq += 1}.log`);
const readDiagRaw = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const readDiag = (file) => readDiagRaw(file).split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function readExpectingError(reader) {
  try {
    await reader.readOrderSummary({ shopCfg: SHOP_CFG });
  } catch (e) {
    return e;
  }
  throw new Error('预期读取被阻止，却成功返回');
}

test('诊断落点常量：logs/ 与 evidence/ 均为仓内不入库目录；观察窗口为有界正数', () => {
  assert.ok(ORDER_DIAG_LOG.endsWith(path.join('logs', 'compass-order-diag.log')), ORDER_DIAG_LOG);
  assert.ok(Number.isFinite(ORDER_STUCK_OBSERVE_MS) && ORDER_STUCK_OBSERVE_MS > 0 && ORDER_STUCK_OBSERVE_MS <= 60000);
});

test('未显式启用诊断：零落盘、零截图、零继续观察；探测窗口 15 次，阻止语义与此前一致', async () => {
  const stub = makeStub({ probe: STUCK_PROBE });
  const err = await readExpectingError(makeReader(stub));
  assert.ok(err instanceof DataGuardError);
  assert.strictEqual(err.message, STUCK_MESSAGE, '阻止文案不变');
  assert.strictEqual(err.stuckEvidence, undefined, '未启用诊断不得挂现场摘要');
  assert.strictEqual(stub.calls.probes, 15, '探测窗口恰为 15 次');
  assert.strictEqual(stub.calls.factProbes, 0, '不采集现场事实');
  assert.strictEqual(stub.calls.screenshots.length, 0, '不截图');
  assert.strictEqual(stub.waitedMs(), FIXED_WAIT_MS, '无任何额外等待');
  assert.strictEqual(stub.calls.closes, 1, '失败路径必须关闭浏览器');
});

test('启用诊断 + 成功读取：只落一行基线（不截图），读取结果不变，地址只留参数名', async () => {
  const stub = makeStub({
    facts: () => ({ errors: [], indexNodeCount: 2, indexNodes: [{ uuid: 'pay_cnt' }, { uuid: 'other' }] }),
  });
  const file = diagFile();
  const r = await makeReader(stub, { orderDiagLog: file, orderStuckObserveMs: ORDER_STUCK_OBSERVE_MS }).readOrderSummary({ shopCfg: SHOP_CFG });
  assert.strictEqual(r.valueCount, 26, '成功路径读取结果不变');
  assert.strictEqual(r.rawText, '26');
  assert.strictEqual(r.identityEvidence.pageShopName, SHOP_CFG.name, '店铺身份核验照常执行');
  const lines = readDiag(file);
  assert.strictEqual(lines.length, 1, '成功读取只落一行');
  assert.strictEqual(lines[0].event, 'order-read-ok');
  assert.strictEqual(lines[0].shopId, SHOP_CFG.id);
  assert.strictEqual(lines[0].attempts, 1, '首次探测即可读');
  assert.strictEqual(lines[0].probeMs, 0);
  assert.strictEqual(lines[0].valueText, '26');
  assert.deepStrictEqual(lines[0].indexUuids, ['pay_cnt', 'other'], '页面指标节点集作为基线留痕');
  assert.deepStrictEqual(lines[0].entry, { labelCount: 1, viaPopup: false });
  assert.strictEqual(lines[0].landed.page, 'https://compass.jinritemai.com/shop/dashboard/index');
  assert.deepStrictEqual(lines[0].landed.queryKeys, ['page_name', 'shop_id']);
  const raw = readDiagRaw(file);
  assert.ok(!raw.includes('shop_id='), '查询参数值绝不落盘');
  assert.ok(!raw.includes('%E7%BB%8F'), '编码后的参数值绝不落盘');
  assert.strictEqual(stub.calls.factArgs[0].deep, false, '成功路径不做全文档深扫');
  assert.deepStrictEqual(stub.calls.screenshots.map((f) => path.basename(f).split('-').slice(0, 2).join('-')), ['order-read'], '成功路径只保留既有的成功截图，不另存卡点截图');
  assert.strictEqual(stub.calls.closes, 1);
});

test('启用诊断 + 节点始终不出现：仍抛原 DataGuardError；落现场事实/两张截图/有界观察；错误带 stuckEvidence', async () => {
  const stub = makeStub({ probe: STUCK_PROBE });
  const file = diagFile();
  const err = await readExpectingError(makeReader(stub, { orderDiagLog: file, orderStuckObserveMs: ORDER_STUCK_OBSERVE_MS }));
  assert.ok(err instanceof DataGuardError);
  assert.strictEqual(err.message, STUCK_MESSAGE, '阻止文案不变（不回退昨日值/同行基准）');
  // 错误对象现场摘要（供 monitor/runner 审计指路）
  assert.strictEqual(err.stuckEvidence.diagLog, file);
  assert.ok(fs.existsSync(err.stuckEvidence.screenshot), '卡点现场截图已落盘');
  assert.ok(fs.existsSync(err.stuckEvidence.endScreenshot), '观察结束截图已落盘');
  const shotBase = path.basename(err.stuckEvidence.screenshot);
  assert.ok(/^compass-stuck-\d+\.png$/.test(shotBase), `卡点现场截图命名：${shotBase}`);
  assert.ok(path.basename(err.stuckEvidence.endScreenshot).endsWith('-end.png'));
  assert.strictEqual(err.stuckEvidence.indexNodeCount, 0);
  assert.strictEqual(err.stuckEvidence.recoveredAfterMs, null, '始终未出现');
  assert.strictEqual(err.stuckEvidence.observeMs, PROBE_END_MS + ORDER_STUCK_OBSERVE_MS);
  // 诊断行
  const lines = readDiag(file);
  assert.strictEqual(lines.length, 1);
  const line = lines[0];
  assert.strictEqual(line.event, 'order-read-stuck');
  assert.strictEqual(line.shopId, SHOP_CFG.id);
  assert.strictEqual(line.code, 'no_uuid_element');
  assert.strictEqual(line.reason, STUCK_REASON);
  assert.strictEqual(line.attempts, 15);
  assert.strictEqual(line.probeTrace.length, 15, '每次探测都留痕');
  assert.ok(line.probeTrace.every((p) => p.code === 'no_uuid_element'), '15 次探测全程缺失');
  assert.strictEqual(line.probeTrace[0].ms, 0);
  assert.strictEqual(line.probeTrace[14].ms, PROBE_WINDOW_MS, '探测窗口 = 14 秒');
  assert.deepStrictEqual(line.probeTrace.map((p) => p.ms), Array.from({ length: 15 }, (_, i) => i * 1000));
  assert.deepStrictEqual(line.entry, { labelCount: 1, viaPopup: false });
  assert.deepStrictEqual(line.landed, {
    page: 'https://compass.jinritemai.com/shop/dashboard/index', queryKeys: ['page_name', 'shop_id'],
  });
  assert.deepStrictEqual(line.facts, { errors: [], indexNodeCount: 0, indexNodes: [] }, '现场事实原样落盘');
  assert.strictEqual(line.screenshot, err.stuckEvidence.screenshot);
  assert.strictEqual(line.endScreenshot, err.stuckEvidence.endScreenshot);
  assert.strictEqual(line.observe.length, ORDER_STUCK_OBSERVE_MS / 5000, '观察恰为上限/步长 次');
  assert.strictEqual(line.observe[line.observe.length - 1].ms, PROBE_END_MS + ORDER_STUCK_OBSERVE_MS);
  assert.ok(line.observe.every((o) => o.code === 'no_uuid_element'));
  assert.strictEqual(line.recovered, null);
  assert.ok(!readDiagRaw(file).includes('shop_id='), '卡点行同样不得落查询参数值');
  // 有界性：总等待 = 固定等待 + 观察上限，绝不多等
  assert.strictEqual(stub.waitedMs(), FIXED_WAIT_MS + ORDER_STUCK_OBSERVE_MS);
  assert.strictEqual(stub.calls.probes, 15 + ORDER_STUCK_OBSERVE_MS / 5000);
  assert.strictEqual(stub.calls.factArgs[0].deep, true, '卡点路径做全文档深扫');
  assert.strictEqual(stub.calls.closes, 1, '诊断后仍必须关闭浏览器');
});

test('继续观察期间节点迟到可读：只记录 recoveredAfterMs，不改变本次阻止结论，观察提前结束', async () => {
  // 15 次窗口 + 前 2 次观察缺失，第 3 次观察才可读
  const stub = makeStub({ probe: (arg, n) => (n < 17 ? STUCK_PROBE() : OK_PROBE()) });
  const file = diagFile();
  const err = await readExpectingError(makeReader(stub, { orderDiagLog: file, orderStuckObserveMs: ORDER_STUCK_OBSERVE_MS }));
  assert.strictEqual(err.message, STUCK_MESSAGE, '迟到可读也不放宽本次结论（诊断只看不动）');
  assert.strictEqual(err.stuckEvidence.recoveredAfterMs, PROBE_END_MS + 3 * 5000);
  assert.strictEqual(err.stuckEvidence.endScreenshot, null, '迟到可读不再拍结束截图');
  assert.ok(fs.existsSync(err.stuckEvidence.screenshot), '卡点当时截图仍保留');
  const [line] = readDiag(file);
  assert.strictEqual(line.observe.length, 3, '可读即停，不空转剩余观察窗口');
  assert.deepStrictEqual(line.observe.map((o) => o.code), ['no_uuid_element', 'no_uuid_element', 'ok']);
  assert.strictEqual(line.observe[2].valueText, '26');
  assert.strictEqual(line.observe[2].realtimeActive, true);
  assert.strictEqual(line.observe[2].saleAllActive, true);
  assert.strictEqual(line.recovered.afterMs, PROBE_END_MS + 3 * 5000);
  assert.strictEqual(stub.waitedMs(), FIXED_WAIT_MS + 3 * 5000, '观察提前结束，不多等');
});

test('观察期间页面被关闭：立即停止观察并如实记录，不空转', async () => {
  const stub = makeStub({ probe: STUCK_PROBE });
  stub.page.evaluate = ((orig) => async (fn, arg) => {
    const r = await orig(fn, arg);
    if (arg && typeof arg === 'object' && typeof arg.uuid === 'string' && !('deep' in arg) && stub.calls.probes === 16) stub.page.close();
    return r;
  })(stub.page.evaluate);
  const file = diagFile();
  const err = await readExpectingError(makeReader(stub, { orderDiagLog: file, orderStuckObserveMs: ORDER_STUCK_OBSERVE_MS }));
  assert.strictEqual(err.message, STUCK_MESSAGE);
  const [line] = readDiag(file);
  assert.strictEqual(line.observe.length, 2, '1 次观察探测 + 1 条关闭记录');
  assert.strictEqual(line.observe[0].code, 'no_uuid_element');
  assert.strictEqual(line.observe[1].closed, true);
  assert.strictEqual(line.recovered, null);
  assert.strictEqual(stub.waitedMs(), FIXED_WAIT_MS + 5000, '页面关闭后不再等待');
});

test('只传诊断落点、不传观察时长：落现场事实与截图，但不做继续观察', async () => {
  const stub = makeStub({ probe: STUCK_PROBE });
  const file = diagFile();
  const err = await readExpectingError(makeReader(stub, { orderDiagLog: file }));
  assert.strictEqual(err.message, STUCK_MESSAGE);
  const [line] = readDiag(file);
  assert.deepStrictEqual(line.observe, []);
  assert.strictEqual(line.endScreenshot, null, '未观察不拍结束截图');
  assert.ok(fs.existsSync(line.screenshot));
  assert.strictEqual(stub.waitedMs(), FIXED_WAIT_MS, '无额外等待');
});

test('诊断自身异常（事实采集抛错、截图失败）：如实记入 errors，读取结论不变', async () => {
  const stub = makeStub({ probe: STUCK_PROBE, facts: () => { throw new Error('facts boom'); }, screenshotFails: true });
  const file = diagFile();
  const err = await readExpectingError(makeReader(stub, { orderDiagLog: file, orderStuckObserveMs: ORDER_STUCK_OBSERVE_MS }));
  assert.strictEqual(err.message, STUCK_MESSAGE, '诊断失败绝不改写读取结论');
  const [line] = readDiag(file);
  assert.deepStrictEqual(line.facts, { errors: ['evaluate:facts boom'] });
  assert.strictEqual(line.screenshot, null);
  assert.strictEqual(line.endScreenshot, null);
  assert.strictEqual(err.stuckEvidence.screenshot, null);
  assert.strictEqual(err.stuckEvidence.indexNodeCount, undefined);
  assert.strictEqual(stub.calls.closes, 1);
});

test('口径未收敛（值可读但全店未选中）耗尽窗口：同样留现场，仍抛原口径核验错误', async () => {
  const saleNotAll = () => ({
    ...OK_PROBE(),
    saleScope: { realtimeActive: true, saleAllActive: false, realtimeFound: true, saleAllFound: true, tabs: [] },
  });
  const stub = makeStub({ probe: saleNotAll });
  const file = diagFile();
  const err = await readExpectingError(makeReader(stub, { orderDiagLog: file, orderStuckObserveMs: 10000 }));
  assert.ok(err instanceof DataGuardError);
  assert.match(err.message, /^订单口径核验失败：售卖类型未处于"全店"选中态/);
  assert.strictEqual(err.stuckEvidence.recoveredAfterMs, null, '全店始终未选中 = 未收敛');
  const [line] = readDiag(file);
  assert.strictEqual(line.event, 'order-read-stuck');
  assert.strictEqual(line.code, 'ok', '最后一次探测的状态码原样留痕');
  assert.strictEqual(line.observe.length, 2);
  assert.strictEqual(line.observe[1].saleAllActive, false, '观察行如实暴露口径状态');
  assert.strictEqual(stub.waitedMs(), FIXED_WAIT_MS + 10000);
});

test('R3 compass displayOnly: verified result and failure leave no checkpoint, screenshot or diagnostic', async () => {
  let saves = 0;
  const log = diagFile();
  for (const fail of [false,true]) {
    const stub = makeStub({probe: fail ? STUCK_PROBE : () => ({...OK_PROBE(),overviewTimestamp:'2026/12/24 10:11:00'})});
    const reader = makeReader(stub,{displayOnly:true,orderDiagLog:log,sessionCheckpoint:async()=>{saves++;}});
    const read = reader.readOrderSummary({shopCfg:SHOP_CFG});
    if (fail) await assert.rejects(read);
    else {
      const result = await read;
      assert.equal(result.valueCount,26);
      assert.equal(require('../src/engine/display-readings').sourceTime(result.pageUpdatedAt),Date.parse('2026-12-24T02:11:00Z'));
    }
    assert.equal(stub.calls.closes,1);
    assert.equal(stub.calls.screenshots.length,0);
    assert.equal(stub.calls.factProbes,0);
    assert.equal(fs.existsSync(log),false);
    assert.equal(saves,0);
  }
});

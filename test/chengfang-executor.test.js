'use strict';

/**
 * 乘方暂停执行器流程测试：真实控制器（createChengfangController，小等待注入）
 * 驱动本地 DOM fixture 状态机页面（Playwright route 拦截 + 生产 DOM 函数），
 * 覆盖用户要求的全部场景：
 * - 正常路径：全店托管 + 商品自选全部暂停，allPausedConfirmed=true
 * - 托管已关闭 → 幂等跳过（行开关零点击）
 * - 开启/暂停/删除同时存在 → 只点暂停（删除零点击）
 * - 暂停按钮缺失/多候选 → 零点击停止
 * - 删除弹窗/非预期弹窗 → 停止，不点"确定"
 * - 100条/页、超过100条（多页）、空清单、翻页失败、跨页全选、暂停后列表收缩
 * - 暂停未生效（noop）→ 操作后强制新扫描发现仍开启 → 不报告全部暂停
 * - 两部分一项失败 → 不报告全部暂停
 * - dryRun：只枚举目标，零点击
 * - 自动开启（executeChengfangEnable，07:00 窗口）：realMode+enableEnabled 门禁、
 *   开启/暂停/删除并存只点开启、100条/页跨页/同名不同ID、开启后列表变化、
 *   千川首次未落地同会话单次重试、跳回首页同会话恢复乘方URL、开启前/最终
 *   身份复核期间停止/跨日/账户变化/关闭 enableEnabled 均零点击
 * 运行：npm test
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { launchTestBrowser } = require('./helpers/browser'); // MAC-2：测试浏览器统一解析（env 覆盖/平台默认）
const { buildChengfangFixtureHtml } = require('./chengfang-fixture');
const { createChengfangController } = require('../src/adapters/chengfang-reader');
const { executeChengfangPause, executeChengfangEnable } = require('../src/engine/chengfang-executor');
const { buildChengfangRequestGate } = require('../src/engine/chengfang-gate');
const { makeClock } = require('./helpers');
const { shanghaiMs } = require('../src/lib/time');

const ACCOUNT_ID = '1710242295996424';
const SHOP_CFG = { id: '瑾漂亮潮流服饰', name: '瑾漂亮潮流服饰', accountId: ACCOUNT_ID };

const TUOGUAN_PLAN = { id: '184388555253250562', name: '全店托管 2025-09-21_商品全店托管', checked: true };
const ZIXUAN_PLANS = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: `1875859981405339${String(i).padStart(3, '0')}`, name: `千川乘方_计划${i}`, checked: true }));

let browser;
let page;

before(async () => {
  browser = await launchTestBrowser({ args: ['--window-size=1280,900'] });
});

after(async () => {
  if (browser) await browser.close().catch(() => {});
});

async function loadPage(opts = {}) {
  const html = buildChengfangFixtureHtml(opts);
  page = await browser.newPage();
  await page.route('**/uni-prom/overall**', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
  await page.goto(`https://qianchuan.jinritemai.com/uni-prom/overall?aavid=${ACCOUNT_ID}`, { waitUntil: 'load' });
  return page;
}

function makeController() {
  return createChengfangController({ loadWaitMs: 40, tabWaitMs: 10 });
}

// 暂停路径固定基准时钟：不依赖真实墙钟时间。真实时钟在上海 08:00 前运行时，
// "每日 08:00 后"请求门禁会拦截所有真实点击，导致用例随运行时刻漂移（夜间必挂）。
// 开启路径（runEnable）已有等价固定基准（ENABLE_NOW/ENABLE_DATE）。
const PAUSE_NOW = shanghaiMs('2026-09-12', '08:00');
const PAUSE_DATE = '2026-09-12';

// 落地确认/回读轮询：测试注入短预算（生产为 execution.readbackTimeoutMs=120000 /
// readbackIntervalMs=3000，见 src/lib/bounded-poll.js 与 config/config.json）。
// 测试只影响等待时长，不改变生产语义。
const TEST_POLL = { readbackTimeoutMs: 2500, readbackIntervalMs: 250 };

async function run(opts = {}) {
  const pageRef = await loadPage(opts.fixture || {});
  let controller = opts.controller || makeController();
  if (opts.controllerOverride) controller = await opts.controllerOverride(controller, pageRef);
  const config = opts.config || {
    execution: { realMode: true, dryRun: false, ...TEST_POLL },
    monitor: { chengfang: { pauseEnabled: true } },
  };
  const audits = [];
  const result = await executeChengfangPause({
    controller,
    page: pageRef,
    shopCfg: SHOP_CFG,
    // 真实执行门槛（集中校验）：测试真实点击路径时必须配置 realMode=true + pauseEnabled=true；
    // 显式 dryRun:true 仍强制演练（零点击）。
    config,
    dryRun: opts.dryRun,
    now: opts.now || (() => PAUSE_NOW),
    businessDate: opts.businessDate !== undefined ? opts.businessDate : PAUSE_DATE,
    audit: (e) => audits.push(e),
    stopRequested: opts.stopRequested || (() => false),
  });
  const state = await pageRef.evaluate(() => ({
    clickLog: window.__CF.clickLog,
    pageSize: window.__CF.pageSize,
    plansTuoguan: (window.__CF.plans['全店托管'] || []).map((p) => ({ id: p.id, checked: p.checked })),
    plansZixuan: (window.__CF.plans['商品自选'] || []).map((p) => ({ id: p.id, checked: p.checked })),
  }));
  await pageRef.close().catch(() => {});
  return { result, state, audits };
}

const pauseClicks = (state) => state.clickLog.filter((c) => c.type === 'pause');
const deleteClicks = (state) => state.clickLog.filter((c) => c.type === 'delete');
const switchClicks = (state) => state.clickLog.filter((c) => c.type === 'switch');

// ── 正常路径 ─────────────────────────────────────────────────────────

test('正常：全店托管1条开启 + 商品自选23条 → 全部暂停，allPausedConfirmed=true', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(23) } },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(result.views.tuoguan.confirmedCount, 1);
  assert.strictEqual(result.views.zixuan.confirmedCount, 23);
  assert.strictEqual(switchClicks(state).length, 1, '全店托管行开关点击一次');
  assert.strictEqual(pauseClicks(state).length, 1, '商品自选批量暂停一次');
  assert.strictEqual(deleteClicks(state).length, 0, '删除零点击');
  assert.strictEqual(state.pageSize, 100, '已切换 100条/页');
  assert.ok(state.plansTuoguan.every((p) => p.checked === false), '全店托管已关闭');
  assert.ok(state.plansZixuan.every((p) => p.checked === false), '商品自选全部关闭');
  // 点击暂停时选中集合 = 23 条（全选范围）
  assert.strictEqual(pauseClicks(state)[0].ids.length, 23);
});

// ── 幂等跳过 ─────────────────────────────────────────────────────────

test('托管已关闭：幂等跳过（行开关零点击），商品自选照常处理', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [{ ...TUOGUAN_PLAN, checked: false }], '商品自选': ZIXUAN_PLANS(5) },
    },
    dryRun: false,
  });
  assert.strictEqual(result.views.tuoguan.status, 'already_paused');
  assert.strictEqual(switchClicks(state).length, 0, '已关闭托管不再点击');
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(result.views.zixuan.confirmedCount, 5);
});

test('两视图均空（已确认无计划）：confirmed_empty，allPausedConfirmed=true（无目标）', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [], '商品自选': [] } },
    dryRun: false,
  });
  assert.strictEqual(result.views.tuoguan.status, 'confirmed_empty');
  assert.strictEqual(result.views.zixuan.status, 'confirmed_empty');
  assert.strictEqual(result.allPausedConfirmed, true, '无目标时视为已满足（无开启对象）');
  assert.strictEqual(pauseClicks(state).length, 0);
  assert.strictEqual(switchClicks(state).length, 0);
});

// ── 防误删：按钮定位 / 弹窗 ─────────────────────────────────────────

test('开启/暂停/删除同时存在：只点暂停，删除零点击', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(deleteClicks(state).length, 0, '删除按钮绝不被点击');
  assert.ok(pauseClicks(state).length >= 1);
});

test('暂停按钮缺失：零点击停止，不报告全部暂停', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) },
      batchButtons: { pause: '' },
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.views.zixuan.status, /partial_failed/);
  assert.match(result.views.zixuan.reason, /未找到"暂停"/);
  assert.strictEqual(pauseClicks(state).length, 0);
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('暂停按钮多候选：零点击停止', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) },
      batchButtons: {
        pause: '<button data-auto-id="bar-groups-group-item-btn-pause">暂停</button><button data-e2e="batch_pause">暂停</button>',
      },
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.views.zixuan.reason, /出现 \d+ 个"暂停"候选/);
  assert.strictEqual(pauseClicks(state).length, 0);
});

test('删除确认弹窗：停止，不点击"确定"，删除零点击', async () => {
  const { result, state } = await run({
    fixture: {
      // 托管已关闭：确保弹窗在商品自选步骤确定性触发（弹窗在任何视图中都会先于业务点击被拦截）
      plans: { '全店托管': [{ ...TUOGUAN_PLAN, checked: false }], '商品自选': ZIXUAN_PLANS(3) },
      dialog: '<div role="dialog" style="position:fixed;top:0;left:0;width:400px;height:200px"><span>确认删除该计划？删除后不可恢复</span><button>确定</button></div>',
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.views.zixuan.reason, /非预期弹窗|删除/);
  assert.strictEqual(pauseClicks(state).length, 0);
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('非预期确认弹窗：停止（不点击通用"确定"）', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) },
      dialog: '<div role="dialog" style="position:fixed;top:0;left:0;width:400px;height:200px"><span>确认执行批量操作？</span><button>确定</button></div>',
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.strictEqual(pauseClicks(state).length, 0);
});

// ── 分页与数量 ──────────────────────────────────────────────────────

test('超过100条（120条/2页）：跨页全部处理，无漏处理', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(120) } },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(result.views.zixuan.confirmedCount, 120);
  const pausedIds = new Set();
  for (const c of pauseClicks(state)) for (const id of c.ids) pausedIds.add(id);
  assert.strictEqual(pausedIds.size, 120, '全部 120 个目标都被发起暂停（无漏页）');
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('暂停后列表收缩（120条→暂停后行消失）：无漏处理，但回读 missing 不谎报全部暂停', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(120) },
      state: { shrink: true },
    },
    dryRun: false,
  });
  // 处理过程：每次暂停覆盖全部选中行，两批合计 120 个（第一批100 + 第二批20）
  const pausedIds = new Set();
  for (const c of pauseClicks(state)) for (const id of c.ids) pausedIds.add(id);
  assert.strictEqual(pausedIds.size, 120, '收缩导致页码位移时仍无漏处理（稳定ID基准）');
  // 回读：行已从列表消失 → 不当作已关闭 → 不报告全部暂停
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.ok(result.finalVerify.missing.length >= 120, '全量回读如实报告缺失');
  assert.match(result.confirmReason, /找不到/);
});

test('翻页失败（hasNext=true 但 next 无效）：停止，不谎报全部暂停', async () => {
  const { result } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(120) },
    },
    dryRun: false,
    controllerOverride: async (controller, pageRef) => {
      // 覆写 clickNextPage：模拟页面翻页失效
      const orig = controller.clickNextPage.bind(controller);
      controller.clickNextPage = async (p) => {
        const r = await orig(p);
        return { clicked: false, reason: '翻页失效（测试注入）' };
      };
      return controller;
    },
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /翻页失败|停止/);
});

// ── 跨页全选 ────────────────────────────────────────────────────────

test('表头全选框为跨页全选（平台可清除跨页选择）：清除后按当前页目标重选，覆盖全部目标', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(120) },
      state: { selectAllScope: 'cross', crossPageClearable: true },
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.ok(result.selectionNote.includes('已清除跨页选择'), `选择范围以实测为准：${result.selectionNote}`);
  const pausedIds = new Set();
  for (const c of pauseClicks(state)) for (const id of c.ids) pausedIds.add(id);
  assert.strictEqual(pausedIds.size, 120);
});

test('表头全选框为跨页全选但平台残留不可见选择（无法确认范围）：停止，不宽松通过', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(120) },
      state: { selectAllScope: 'cross', crossPageClearable: false },
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /残留|不可确认|停止/);
  assert.strictEqual(pauseClicks(state).length, 0, '范围不可确认时不发出批量暂停');
  assert.strictEqual(deleteClicks(state).length, 0);
});

// ── 强制新扫描 / 失败传播 ───────────────────────────────────────────

test('暂停两次均未生效（noop）：同会话仅重试一次后仍不报告全部暂停', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) },
      state: { pauseEffect: 'noop' },
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.views.zixuan.reason, /开关仍开启/);
  // 点击已发生（pause 动作发出），但结果以强制新扫描回读为准
  assert.strictEqual(pauseClicks(state).length, 2, '首次未落地时仅同会话重试一次');
  assert.ok(state.plansZixuan.some((p) => p.checked === true), '平台未生效，行仍开启');
});

test('千川首次暂停未落地：保持同一会话重试一次，第二次回读确认关闭', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) },
      state: { pauseEffect: 'first-noop' },
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(pauseClicks(state).length, 2, '首次未落地后仅同会话重试一次');
  assert.strictEqual(deleteClicks(state).length, 0, '删除始终零点击');
  assert.ok(state.plansZixuan.every((p) => p.checked === false), '第二次后全部关闭');
});

test('商品自选一项失败（读取失败）：不报告全部暂停（区分读取失败与已确认无计划）', async () => {
  const pageRef = await loadPage({ plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) } });
  const controller = makeController();
  // 覆写 readView：商品自选视图返回读取失败
  const origRead = controller.readView.bind(controller);
  controller.readView = async (p) => {
    const v = await origRead(p);
    if (p.tab === '商品自选') return { tab: '商品自选', rows: { error: 'fixture 注入读取失败' }, pagination: null };
    return v;
  };
  const result = await executeChengfangPause({
    controller,
    page: pageRef,
    shopCfg: SHOP_CFG,
    config: { execution: { realMode: true, dryRun: false }, monitor: { chengfang: { pauseEnabled: true } } },
    dryRun: false,
    now: () => PAUSE_NOW,
    businessDate: PAUSE_DATE,
    audit: () => {},
  });
  await pageRef.close().catch(() => {});
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.strictEqual(result.views.tuoguan.confirmedCount, 1, '全店托管已处理');
  assert.strictEqual(result.views.zixuan.status, 'read_failed', '读取失败≠已确认无计划');
});

// ── dryRun / 身份核验 ───────────────────────────────────────────────

test('dryRun：只枚举目标，零点击（全选框/暂停/开关均不点）', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(23) } },
    dryRun: true,
  });
  assert.strictEqual(result.mode, 'dry-run');
  assert.strictEqual(state.clickLog.length, 0, '演练零点击');
  assert.strictEqual(result.allPausedConfirmed, false, '演练不宣称已暂停');
  assert.strictEqual(result.dryRunTargets.length, 24, '枚举全部目标（1托管+23商品自选）');
  assert.ok(result.dryRunTargets.every((t) => t.action.startsWith('pause')), '只含暂停动作');
});

test('身份核验：页面账户 ID 与配置不同 → 不因 ID 阻断（可选观察，Cookie 归属）', async () => {
  // 原断言：账户不匹配 → 身份 read_failed、零点击。
  // 新规则：账户 ID 缺失/不一致不得因 ID 本身失败；仍要求正确乘方 URL 与必需子视图。
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) },
      navText: '首页 乘方 全域投放 品牌投放 数据 工具 财务 营销学堂 成长伙伴 99+ 伊人美 ID：1710242295000000',
    },
    dryRun: true,
  });
  assert.notStrictEqual(result.views.identity && result.views.identity.status, 'read_failed',
    `不得因账户 ID 不一致判身份失败：${result.confirmReason || ''}`);
  assert.ok(!/账户不匹配/.test(String(result.confirmReason || '')), '原因不得写账户不匹配');
  assert.strictEqual(state.clickLog.length, 0, 'dryRun 仍零业务点击');
});

test('身份核验：页面账户 ID 缺失 → 不因 ID 阻断', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(3) },
      navText: '首页 乘方 全域投放 品牌投放 数据 工具 财务 营销学堂 成长伙伴 99+ 伊人美',
    },
    dryRun: true,
  });
  assert.notStrictEqual(result.views.identity && result.views.identity.status, 'read_failed',
    `不得因账户 ID 缺失判身份失败：${result.confirmReason || ''}`);
  assert.strictEqual(state.clickLog.length, 0, 'dryRun 仍零业务点击');
});

// ── 全量回读：完整当前范围（缺空态证据 / 重新开启）────────────────────

test('空清单缺分页总数证据：read_failed，不当作无计划（零点击）', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [], '商品自选': [] }, paginationMissing: true },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  // 全店托管（第一区域）缺空态证据即停止，商品自选不会被当作已确认无计划
  assert.strictEqual(result.views.tuoguan.status, 'read_failed');
  assert.strictEqual(result.views.zixuan, undefined, '托管区域失败先行停止，未到达商品自选');
  assert.match(result.confirmReason, /空态证据|分页 total/);
  assert.strictEqual(state.clickLog.length, 0, '无法确认空态时零点击');
});

test('全量回读前重新开启对象（fixture 注入）：不谎报全部暂停', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) } },
    dryRun: false,
    controllerOverride: async (controller, pageRef) => {
      const orig = controller.ensureFirstPage.bind(controller);
      let injected = false;
      controller.ensureFirstPage = async (p) => {
        if (!injected) {
          injected = true;
          await pageRef.evaluate(() => window.__CF.addPlan('商品自选', { id: '199999999999999999', name: '被恢复投放的计划', checked: true }));
        }
        return orig(p);
      };
      return controller;
    },
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /开启侧/);
  assert.strictEqual(pauseClicks(state).length, 1, '暂停动作已发出但结果以全量回读为准');
  assert.strictEqual(deleteClicks(state).length, 0);
});

// ── 点击结果未知：禁止盲点重试（尤其托管开关是切换动作）────────────────

test('托管开关点击结果未知但回读已关闭：不重复切换，确认成功', async () => {
  let switchCalls = 0;
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(2) } },
    dryRun: false,
    controllerOverride: async (controller, pageRef) => {
      const orig = controller.clickRowSwitch.bind(controller);
      controller.clickRowSwitch = async (p) => {
        switchCalls += 1;
        if (switchCalls === 1) {
          await orig(p); // 点击已生效（fixture 翻转开关）
          throw new Error('fixture: 点击后连接中断，结果未知');
        }
        return orig(p);
      };
      return controller;
    },
  });
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(switchCalls, 1, '结果未知只回读确认，绝不盲点重试');
  assert.strictEqual(switchClicks(state).length, 1);
});

test('托管开关点击结果未知且回读仍开启：禁止重复切换（避免反向开启），停止', async () => {
  let switchCalls = 0;
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(2) } },
    dryRun: false,
    controllerOverride: async (controller) => {
      const orig = controller.clickRowSwitch.bind(controller);
      controller.clickRowSwitch = async (p) => {
        switchCalls += 1;
        if (switchCalls === 1) throw new Error('fixture: 点击未生效且结果未知');
        return orig(p);
      };
      return controller;
    },
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /禁止重复切换|结果未知/);
  assert.strictEqual(switchCalls, 1, '只尝试一次，绝不盲点重试');
  assert.strictEqual(switchClicks(state).length, 0, '未发生第二次切换');
});

// ── 请求级门槛：选择完成后停止 ────────────────────────────────────────

test('选择完成后收到停止：不发出批量暂停请求', async () => {
  let stopped = false;
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(5) } },
    dryRun: false,
    controllerOverride: async (controller, pageRef) => {
      const orig = controller.readBatchBar.bind(controller);
      controller.readBatchBar = async (p) => {
        stopped = true; // 选择完成（批量栏被读取）后停止 → 点击前门槛拦截
        return orig(p);
      };
      return controller;
    },
    stopRequested: () => stopped,
  });
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /停止发出批量暂停请求/);
  assert.strictEqual(pauseClicks(state).length, 0);
  assert.strictEqual(deleteClicks(state).length, 0);
});

// ── 请求级门槛：实时重算当前配置许可（问题三）────────────────────────

test('gate 实时重算：构造 gate 后关闭 pauseEnabled → 下次 check 拒绝（不依赖静态 realAllowed）', () => {
  const clock = makeClock(shanghaiMs('2026-09-12', '10:00'));
  const config = {
    execution: { realMode: true, dryRun: false },
    monitor: { chengfang: { scope: ['全店托管', '商品自选'], pauseEnabled: true } },
    schedule: { dailyStartHour: 8, timezone: 'Asia/Shanghai' },
  };
  const gate = buildChengfangRequestGate({ config, nowFn: clock.nowFn, stopRequested: () => false, businessDate: '2026-09-12' });
  assert.strictEqual(gate().ok, true, '初始许可通过');
  config.monitor.chengfang.pauseEnabled = false; // 运行中修改配置对象属性
  const closed = gate();
  assert.strictEqual(closed.ok, false, '关闭许可后实时反映');
  assert.match(closed.reason, /pauseEnabled/);
  config.monitor.chengfang.pauseEnabled = true;
  assert.strictEqual(gate().ok, true, '重新打开后放行');
});

test('gate 实时重算：关闭 realMode 同样被实时拦截', () => {
  const clock = makeClock(shanghaiMs('2026-09-12', '10:00'));
  const config = {
    execution: { realMode: true, dryRun: false },
    monitor: { chengfang: { scope: ['全店托管', '商品自选'], pauseEnabled: true } },
    schedule: { dailyStartHour: 8, timezone: 'Asia/Shanghai' },
  };
  const gate = buildChengfangRequestGate({ config, nowFn: clock.nowFn, stopRequested: () => false, businessDate: '2026-09-12' });
  assert.strictEqual(gate().ok, true);
  config.execution.realMode = false;
  const closed = gate();
  assert.strictEqual(closed.ok, false);
  assert.match(closed.reason, /realMode/);
});

// ── 最终身份核验期间状态变化（beforeDispatch 二次 requestGate，问题四补漏）──
// 修复：身份复核成功返回后必须再次同步检查 requestGate；停止/跨日/许可在异步
// 核验期间变化时立即抛错，禁止派发点击。托管开关与商品自选批量暂停共用该保护。

test('最终身份核验期间收到停止：复核返回后 requestGate 拦截，零业务点击', async () => {
  let stopped = false;
  let identityCalls = 0;
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': [] } },
    dryRun: false,
    stopRequested: () => stopped,
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      controller.verifyIdentity = async (p) => {
        identityCalls += 1;
        const r = await orig(p);
        if (identityCalls === 2) stopped = true; // 最终派发前身份复核返回前收到停止
        return r;
      };
      return controller;
    },
  });
  assert.ok(identityCalls >= 2, '身份复核确实发生（第二次调用）');
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /点击前最终检查拦截/);
  assert.strictEqual(state.clickLog.length, 0, '零业务点击');
  assert.strictEqual(switchClicks(state).length, 0, '托管开关零点击');
  assert.strictEqual(pauseClicks(state).length, 0);
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('最终身份核验期间跨午夜：复核返回后 requestGate 跨日拦截，零业务点击', async () => {
  let identityCalls = 0;
  let nowMs = shanghaiMs('2026-09-12', '08:00');
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': [] } },
    dryRun: false,
    businessDate: '2026-09-12',
    now: () => nowMs,
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      controller.verifyIdentity = async (p) => {
        identityCalls += 1;
        const r = await orig(p);
        if (identityCalls === 2) nowMs = shanghaiMs('2026-09-13', '00:05'); // 复核期间跨午夜
        return r;
      };
      return controller;
    },
  });
  assert.ok(identityCalls >= 2, '身份复核确实发生（第二次调用）');
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /点击前最终检查拦截|跨日/);
  assert.strictEqual(state.clickLog.length, 0, '零业务点击');
  assert.strictEqual(switchClicks(state).length, 0, '托管开关零点击');
});

test('最终身份核验期间关闭 pauseEnabled：复核返回后 requestGate 实时拦截，零业务点击', async () => {
  let identityCalls = 0;
  const config = {
    execution: { realMode: true, dryRun: false },
    monitor: { chengfang: { pauseEnabled: true } },
    schedule: { dailyStartHour: 8 },
  };
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': [] } },
    dryRun: false,
    config,
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      controller.verifyIdentity = async (p) => {
        identityCalls += 1;
        const r = await orig(p);
        if (identityCalls === 2) config.monitor.chengfang.pauseEnabled = false; // 复核期间关闭许可
        return r;
      };
      return controller;
    },
  });
  assert.ok(identityCalls >= 2, '身份复核确实发生（第二次调用）');
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /点击前最终检查拦截|pauseEnabled/);
  assert.strictEqual(state.clickLog.length, 0, '零业务点击');
  assert.strictEqual(switchClicks(state).length, 0, '托管开关零点击');
  assert.strictEqual(pauseClicks(state).length, 0);
});

// ═══════════════════════════════════════════════════════════════════
// 乘方自动开启（每日 07:00 窗口）：executeChengfangEnable
// 门禁 = realMode + enableEnabled + 上海 [enableHour, dailyStartHour) 窗口
// + 未停止 + 业务日期一致；开启不读费用/订单阈值。
// ═══════════════════════════════════════════════════════════════════

const enableClicks = (state) => state.clickLog.filter((c) => c.type === 'enable');
const TUOGUAN_CLOSED = { ...TUOGUAN_PLAN, checked: false };
const ZIXUAN_CLOSED = (n) => ZIXUAN_PLANS(n).map((p) => ({ ...p, checked: false }));
const ENABLE_NOW = () => shanghaiMs('2026-09-12', '07:30'); // 默认注入：开启窗口内
const ENABLE_DATE = '2026-09-12';

async function runEnable(opts = {}) {
  const pageRef = await loadPage(opts.fixture || {});
  let controller = opts.controller || makeController();
  if (opts.controllerOverride) controller = await opts.controllerOverride(controller, pageRef);
  const config = opts.config || {
    execution: { realMode: true, dryRun: false, ...TEST_POLL },
    monitor: { chengfang: { scope: ['全店托管', '商品自选'], enableEnabled: true } },
  };
  const result = await executeChengfangEnable({
    controller,
    page: pageRef,
    shopCfg: SHOP_CFG,
    config,
    dryRun: opts.dryRun,
    now: opts.now || ENABLE_NOW,
    businessDate: opts.businessDate || ENABLE_DATE,
    audit: () => {},
    stopRequested: opts.stopRequested || (() => false),
  });
  const state = await pageRef.evaluate(() => ({
    clickLog: window.__CF.clickLog,
    pageSize: window.__CF.pageSize,
    plansTuoguan: (window.__CF.plans['全店托管'] || []).map((p) => ({ id: p.id, checked: p.checked })),
    plansZixuan: (window.__CF.plans['商品自选'] || []).map((p) => ({ id: p.id, checked: p.checked })),
  }));
  await pageRef.close().catch(() => {});
  return { result, state };
}

// ── 开启正常路径 / 幂等 ─────────────────────────────────────────────

test('开启正常：全店托管1条关闭 + 商品自选23条关闭 → 全部开启，allEnabledConfirmed=true', async () => {
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(23) } },
  });
  assert.strictEqual(result.allEnabledConfirmed, true, result.confirmReason);
  assert.strictEqual(result.views.tuoguan.confirmedCount, 1);
  assert.strictEqual(result.views.zixuan.confirmedCount, 23);
  assert.strictEqual(switchClicks(state).length, 1, '全店托管行开关点击一次');
  assert.strictEqual(enableClicks(state).length, 1, '商品自选批量开启一次');
  assert.strictEqual(deleteClicks(state).length, 0, '删除零点击');
  assert.strictEqual(state.pageSize, 100, '已切换 100条/页');
  assert.ok(state.plansTuoguan.every((p) => p.checked === true), '全店托管已开启');
  assert.ok(state.plansZixuan.every((p) => p.checked === true), '商品自选全部开启');
  assert.strictEqual(enableClicks(state)[0].ids.length, 23, '点击开启时选中 23 条');
});

test('开启幂等：已全部开启 → 托管 already_enabled 跳过，零点击', async () => {
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(5) } },
  });
  assert.strictEqual(result.views.tuoguan.status, 'already_enabled');
  assert.strictEqual(switchClicks(state).length, 0, '已开启托管不再点击');
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(result.allEnabledConfirmed, true, result.confirmReason);
});

test('开启：两视图均空（已确认无计划）→ confirmed_empty，allEnabledConfirmed=true（无目标）', async () => {
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': [] } },
  });
  assert.strictEqual(result.views.tuoguan.status, 'confirmed_empty');
  assert.strictEqual(result.views.zixuan.status, 'confirmed_empty');
  assert.strictEqual(result.allEnabledConfirmed, true, '无目标时视为已满足（无关闭对象）');
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(switchClicks(state).length, 0);
});

// ── 范围与按钮定位（开启只点开启）──────────────────────────────────

test('开启/暂停/删除并存：开启只点开启，暂停与删除均零点击', async () => {
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(5) } },
  });
  assert.strictEqual(result.allEnabledConfirmed, true, result.confirmReason);
  assert.strictEqual(enableClicks(state).length, 1, '只点开启');
  assert.strictEqual(pauseClicks(state).length, 0, '不点暂停');
  assert.strictEqual(deleteClicks(state).length, 0, '删除始终零点击');
});

test('开启按钮缺失：零点击停止，不报告全部开启', async () => {
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(3) },
      batchButtons: { open: '' },
    },
  });
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(deleteClicks(state).length, 0);
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /开启/);
});

test('开启按钮多候选：零点击停止', async () => {
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(3) },
      batchButtons: {
        open: '<button data-auto-id="bar-groups-group-item-btn-open">开启</button><button data-auto-id="bar-groups-group-item-btn-open-x">开启</button>',
      },
    },
  });
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /候选/);
});

test('开启按钮唯一但缺少稳定标识：拒绝模糊文本兜底，零点击', async () => {
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(3) },
      batchButtons: { open: '<button>开启</button>' },
    },
  });
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /可识别标记/);
});

// ── 开启门禁（realMode / enableEnabled）────────────────────────────

test('开启：realMode=false → 自动转演练（只枚举目标），零点击，不报告已开启', async () => {
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(5) } },
    config: {
      execution: { realMode: false, dryRun: false },
      monitor: { chengfang: { scope: ['全店托管', '商品自选'], enableEnabled: true } },
    },
    dryRun: false,
  });
  assert.strictEqual(result.mode, 'dry-run');
  assert.strictEqual(result.dryRunTargets.length, 6, '枚举 1 托管 + 5 商品自选');
  assert.strictEqual(switchClicks(state).length, 0);
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(deleteClicks(state).length, 0);
  assert.strictEqual(result.allEnabledConfirmed, false, '演练不得宣称已开启');
  assert.match(result.confirmReason, /演练/);
});

test('开启：enableEnabled=false → 自动转演练，零点击', async () => {
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(3) } },
    config: {
      execution: { realMode: true, dryRun: false },
      monitor: { chengfang: { scope: ['全店托管', '商品自选'], enableEnabled: false } },
    },
    dryRun: false,
  });
  assert.strictEqual(result.mode, 'dry-run');
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(result.allEnabledConfirmed, false);
});

// ── 商品自选 100条/页 / 跨页 / 同名不同ID / 列表变化 ────────────────

test('开启：商品自选 120条/2页（100条每页）跨页全部开启，同名不同ID精确去重', async () => {
  const plans = ZIXUAN_CLOSED(120).map((p, i) => (
    i < 3 ? { ...p, name: '同名计划A' } : (i < 5 ? { ...p, name: '同名计划B' } : p)
  ));
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': plans } },
  });
  assert.strictEqual(state.pageSize, 100);
  assert.strictEqual(result.allEnabledConfirmed, true, result.confirmReason);
  // 批量操作后平台回到第一页（fixture 重置 page=1）：第二页目标在逐页处理阶段以
  // notFound 记录，最终以全量回读（verifyAllEnabled）确认全部 120 条开启。
  assert.strictEqual(result.views.zixuan.confirmedCount, 120, '全量回读确认 120 条全部开启');
  assert.strictEqual(enableClicks(state).length, 2, '两页各一次批量开启');
  const ids = state.plansZixuan.map((p) => p.id);
  assert.strictEqual(new Set(ids).size, 120, '稳定ID无重复（同名不合并）');
  assert.ok(state.plansZixuan.every((p) => p.checked === true), '全部开启');
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('开启：开启后列表收缩（行消失）→ missing 不谎报全部开启', async () => {
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(23) },
      state: { shrink: true },
    },
  });
  assert.strictEqual(enableClicks(state).length, 1, '批量开启发出一次');
  assert.strictEqual(result.allEnabledConfirmed, false, '行消失无法确认开启，不报告全部开启');
  assert.ok((result.finalVerify && result.finalVerify.missing.length) >= 23, '全量回读如实报告缺失');
  assert.match(result.confirmReason, /找不到/);
});

test('开启：空清单缺分页总数证据 → read_failed，不当作无计划（零点击）', async () => {
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': [] }, paginationMissing: true },
  });
  assert.strictEqual(result.views.tuoguan.status, 'read_failed');
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('开启：翻页失败（hasNext=true 但 next 无效）→ 停止，不谎报全部开启', async () => {
  const { result } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(120) } },
    controllerOverride: async (controller) => {
      const orig = controller.clickNextPage.bind(controller);
      controller.clickNextPage = async (p) => {
        await orig(p);
        return { clicked: false, reason: '翻页失效（测试注入）' };
      };
      return controller;
    },
  });
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /翻页失败|停止/);
});

// ── 千川首次未落地 / 同会话恢复乘方 URL ────────────────────────────

test('千川首次开启未落地（first-noop）：同会话仅重试一次，第二次回读确认开启', async () => {
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(5) },
      state: { enableEffect: 'first-noop' },
    },
  });
  assert.strictEqual(enableClicks(state).length, 2, '首次未落地 + 同会话重试一次');
  assert.strictEqual(result.allEnabledConfirmed, true, result.confirmReason);
  assert.strictEqual(result.views.zixuan.processedCount, 5);
  assert.strictEqual(deleteClicks(state).length, 0, '删除始终零点击');
  assert.ok(state.plansZixuan.every((p) => p.checked === true), '第二次后全部开启');
});

test('开启连续两次未生效（noop）：同会话仅重试一次后停止，不报告全部开启且不再点击', async () => {
  // 点击计数走控制器包装（真点击），不看 __CF.clickLog：回读恢复的 page.goto 会重建夹具页面
  // 并清空 clickLog，npm test 17 个文件并行时偶发的一次瞬时身份读取失败即可把它误判成 1 次。
  const realClicks = [];
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(5) },
      state: { enableEffect: 'noop' },
    },
    controllerOverride: async (controller) => {
      const orig = controller.clickBatchEnable.bind(controller);
      controller.clickBatchEnable = async (p) => { realClicks.push(1); return orig(p); };
      return controller;
    },
  });
  assert.strictEqual(realClicks.length, 2, `首次 + 唯一一次同会话重试，绝无第三次（回读原因：${result.confirmReason}）`);
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /未生效/);
  assert.ok(state.plansZixuan.some((p) => p.checked === false), '平台未生效，行仍关闭');
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('千川提交后跳回首页：同会话恢复到记录的乘方 URL 回读并重试，最终确认开启', async () => {
  const enableClickCount = [];
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(3) },
      state: { enableEffect: 'first-noop' }, // 首次点击确认但未落地 → 恢复后同会话重试一次
    },
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      let calls = 0;
      controller.verifyIdentity = async (p) => {
        calls += 1;
        if (calls === 3) return { ok: false, reason: '模拟提交后跳回首页（身份消失）' };
        return orig(p);
      };
      // page.goto 恢复会重建 fixture 的 __CF.clickLog → 用控制器包装计数"真正发出的开启点击"
      const origClick = controller.clickBatchEnable.bind(controller);
      controller.clickBatchEnable = async (p) => {
        enableClickCount.push(1);
        return origClick(p);
      };
      return controller;
    },
  });
  assert.strictEqual(result.allEnabledConfirmed, true, result.confirmReason);
  assert.strictEqual(enableClickCount.length, 2, '首次未落地 + 恢复到乘方URL后同会话重试一次成功（不重开浏览器）');
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('恢复乘方管理页失败（持续非管理页）→ 结果未知，不报告全部开启，不再重试', async () => {
  const enableClickCount = [];
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(3) } },
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      let calls = 0;
      controller.verifyIdentity = async (p) => {
        calls += 1;
        if (calls >= 3) return { ok: false, reason: '持续不在乘方管理页（模拟恢复失败）' };
        return orig(p);
      };
      // page.goto 恢复会重建 fixture 的 __CF.clickLog → 用控制器包装计数已发出的开启点击
      const origClick = controller.clickBatchEnable.bind(controller);
      controller.clickBatchEnable = async (p) => {
        enableClickCount.push(1);
        return origClick(p);
      };
      return controller;
    },
  });
  assert.strictEqual(enableClickCount.length, 1, '首次开启已发出，恢复失败即停止，不再重试');
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /无法恢复|回读/);
  assert.strictEqual(deleteClicks(state).length, 0);
});

test("开启：批量开启后强制新扫描回读失败 → 结果未知，不报告全部开启", async () => {
  const SHORT_LANDING = { execution: { realMode:true, dryRun:false, readbackTimeoutMs: 4000, readbackIntervalMs: 1000 }, monitor: { chengfang: { scope:["全店托管","商品自选"], enableEnabled:true } } };
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(3) } },
    config: SHORT_LANDING,
    controllerOverride: async (controller) => {
      const orig = controller.readView.bind(controller);
      let zixuanReads = 0;
      controller.readView = async (p) => {
        const v = await orig(p);
        if (p.tab === '商品自选') {
          zixuanReads += 1;
          // 第 4 次商品自选读取 = 批量开启后的强制新扫描回读 → 注入失败
          if (zixuanReads >= 4) return { tab: '商品自选', rows: { error: 'fixture 注入回读失败' }, pagination: null };
        }
        return v;
      };
      return controller;
    },
  });
  assert.strictEqual(enableClicks(state).length, 1, '开启点击已发出（结果以回读为准）');
  assert.strictEqual(result.allEnabledConfirmed, false, '回读失败不得判定全部开启');
  assert.match(result.confirmReason, /回读失败|结果未知|落地/);
  assert.strictEqual(deleteClicks(state).length, 0);
});

// ── 开启前 / 最终身份复核期间中断 → 零点击 ─────────────────────────

test('开启：选择完成后收到停止 → 不发批量开启请求', async () => {
  let stopped = false;
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(5) } },
    controllerOverride: async (controller) => {
      const orig = controller.readBatchBar.bind(controller);
      controller.readBatchBar = async (p) => {
        const r = await orig(p);
        stopped = true; // 选择完成后停止 → 点击前门槛拦截
        return r;
      };
      return controller;
    },
    stopRequested: () => stopped,
  });
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /停止发出批量开启请求|停止/);
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('开启：最终身份复核期间收到停止 → 复核返回后 requestGate 拦截，零业务点击', async () => {
  let stopped = false;
  let identityCalls = 0;
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': [] } },
    stopRequested: () => stopped,
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      controller.verifyIdentity = async (p) => {
        identityCalls += 1;
        const r = await orig(p);
        if (identityCalls === 2) stopped = true; // 复核期间收到停止
        return r;
      };
      return controller;
    },
  });
  assert.ok(identityCalls >= 2, '身份复核确实发生（第二次调用）');
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /停止/);
  assert.strictEqual(state.clickLog.length, 0, '零业务点击');
  assert.strictEqual(switchClicks(state).length, 0);
  assert.strictEqual(enableClicks(state).length, 0);
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('开启：最终身份复核期间跨日（跨出开启窗口）→ 复核返回后 requestGate 拦截，零业务点击', async () => {
  let identityCalls = 0;
  let nowMs = shanghaiMs('2026-09-12', '07:30');
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': [] } },
    businessDate: '2026-09-12',
    now: () => nowMs,
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      controller.verifyIdentity = async (p) => {
        identityCalls += 1;
        const r = await orig(p);
        if (identityCalls === 2) nowMs = shanghaiMs('2026-09-13', '08:00'); // 复核期间跨日且跨出窗口
        return r;
      };
      return controller;
    },
  });
  assert.ok(identityCalls >= 2, '身份复核确实发生（第二次调用）');
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /跨日|开启时段/);
  assert.strictEqual(state.clickLog.length, 0, '零业务点击');
  assert.strictEqual(switchClicks(state).length, 0);
  assert.strictEqual(enableClicks(state).length, 0);
});

test('开启：最终身份复核期间页面账户变化 → 身份复检拦截，零业务点击', async () => {
  let identityCalls = 0;
  const { result, state } = await runEnable({
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': [] } },
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      controller.verifyIdentity = async (p) => {
        identityCalls += 1;
        if (identityCalls === 2) return { ok: false, reason: '页面账户与配置不一致（模拟切换账户）' };
        return orig(p);
      };
      return controller;
    },
  });
  assert.ok(identityCalls >= 2, '身份复核确实发生（第二次调用）');
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /账户|身份/);
  assert.strictEqual(state.clickLog.length, 0, '零业务点击');
  assert.strictEqual(switchClicks(state).length, 0);
  assert.strictEqual(enableClicks(state).length, 0);
});

// 2026-09-28 规则更新：页面账户 ID 与配置不一致不得因 ID 阻断开启身份核验；
// 归属=Cookie+shopCfg。仍拒绝缺配置 id、错误 URL、缺子视图、ok=false。
test('开启：页面账户 ID 与配置不同 → 不因 ID 阻断，不覆盖配置账户', async () => {
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': ZIXUAN_CLOSED(3) },
      navText: '首页 乘方 全域投放 品牌投放 数据 工具 财务 营销学堂 成长伙伴 99+ 伊人美 ID：1710242295000000',
    },
    dryRun: true,
  });
  assert.notStrictEqual(result.views.identity && result.views.identity.status, 'read_failed',
    `不得因账户 ID 不一致判身份失败：${result.confirmReason || ''}`);
  assert.ok(!/账户不匹配/.test(String(result.confirmReason || '')), '原因不得写账户不匹配');
  assert.strictEqual(state.clickLog.length, 0, 'dryRun 零业务点击');
  assert.strictEqual(SHOP_CFG.accountId, ACCOUNT_ID, '配置账户未被覆盖');
});

test('开启：最终身份复核期间关闭 enableEnabled → 复核返回后 requestGate 实时拦截，零业务点击', async () => {
  let identityCalls = 0;
  const config = {
    execution: { realMode: true, dryRun: false },
    monitor: { chengfang: { scope: ['全店托管', '商品自选'], enableEnabled: true } },
    schedule: { dailyStartHour: 8 },
  };
  const { result, state } = await runEnable({
    config,
    fixture: { plans: { '全店托管': [TUOGUAN_CLOSED], '商品自选': [] } },
    controllerOverride: async (controller) => {
      const orig = controller.verifyIdentity.bind(controller);
      controller.verifyIdentity = async (p) => {
        identityCalls += 1;
        const r = await orig(p);
        if (identityCalls === 2) config.monitor.chengfang.enableEnabled = false; // 复核期间关闭许可
        return r;
      };
      return controller;
    },
  });
  assert.ok(identityCalls >= 2, '身份复核确实发生（第二次调用）');
  assert.strictEqual(result.allEnabledConfirmed, false);
  assert.match(result.confirmReason, /enableEnabled/);
  assert.strictEqual(state.clickLog.length, 0, '零业务点击');
  assert.strictEqual(switchClicks(state).length, 0);
  assert.strictEqual(enableClicks(state).length, 0);
});

// ── 2026-09-16 生产首次开启失败回归：平台异步落地延迟 ──────────────
// 旧代码点击后单次立即回读 → 开关尚未变更即误判 partial_failed（今晨 22 条
// 实际稍后全部落地）。修复后落地轮询等待，直到开关变化或超时。
test('开启异步落地延迟（slow-landing）：落地轮询等待到开关变更，不误判 partial_failed', async () => {
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(5) },
      state: { enableEffect: 'slow-landing', slowLandingMs: 5000 }, // 点击后 5 秒才落地
    },
    config: {
      execution: { realMode: true, dryRun: false, readbackTimeoutMs: 10000, readbackIntervalMs: 1500 },
      monitor: { chengfang: { scope: ['全店托管', '商品自选'], enableEnabled: true } },
    },
  });
  assert.strictEqual(enableClicks(state).length, 1, '落地轮询生效后无需重试点击（一次成功）');
  assert.strictEqual(result.allEnabledConfirmed, true, result.confirmReason);
  assert.strictEqual(result.views.zixuan.processedCount, 5);
  assert.ok(state.plansZixuan.every((p) => p.checked === true), '平台延迟落地后最终全部开启');
  assert.strictEqual(deleteClicks(state).length, 0, '删除零点击');
});

// ═══════════════════════════════════════════════════════════════════
// 2026-09-16 第二轮定点收尾：有界落地确认（暂停侧补齐）+ 停止语义 + 重试前核验
// ═══════════════════════════════════════════════════════════════════

test('暂停异步落地延迟（slow-landing）：旧代码"单次立即回读"会误判失败，现等待落地后确认且只点一次', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(5) },
      state: { pauseEffect: 'slow-landing', slowLandingMs: 1200 }, // 点击后 1.2 秒才落地
    },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(result.views.zixuan.processedCount, 5);
  assert.strictEqual(pauseClicks(state).length, 1, '落地确认生效后无需重试点击');
  assert.ok(state.plansZixuan.every((p) => p.checked === false), '平台延迟落地后最终全部关闭');
  assert.strictEqual(deleteClicks(state).length, 0);
  // 实际生效轮询配置必须可观测（与执行器同源，不展示 fallback 猜测值）
  assert.strictEqual(result.polling['商品自选'].timeoutMs, TEST_POLL.readbackTimeoutMs);
  assert.strictEqual(result.polling['商品自选'].intervalMs, TEST_POLL.readbackIntervalMs);
  assert.strictEqual(result.polling['商品自选'].timeoutSource, 'execution.readbackTimeoutMs');
});

test('暂停侧托管开关异步落地：等待真实翻转后确认关闭，绝不因超时不明反向切换', async () => {
  // 旧代码在点击后做**一次立即回读**（约 0.2–0.5s）：此时平台尚未落地 → 直接判失败。
  // 新代码按实际截止时间等待（这里 2s 落地、预算 6s），落地后才确认，且全程只点一次。
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': [] },
      state: { switchEffect: 'slow-landing', slowLandingMs: 2000 },
    },
    config: {
      execution: { realMode: true, dryRun: false, readbackTimeoutMs: 6000, readbackIntervalMs: 250 },
      monitor: { chengfang: { pauseEnabled: true } },
    },
    dryRun: false,
  });
  assert.strictEqual(result.views.tuoguan.status, 'paused', result.confirmReason);
  assert.strictEqual(result.views.tuoguan.confirmedCount, 1);
  assert.strictEqual(switchClicks(state).length, 1, '托管开关恰好点击一次（绝不重复切换 → 不会反向开启）');
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(result.polling['全店托管'].settled, true, '必须是"等待落地后收敛"，不是超时未知');
  assert.strictEqual(result.polling['全店托管'].timedOut, false);
});

test('停止语义：开启点击已派发后收到停止，平台随后落地 → 无第二次点击，仍记录真实回读结果', async () => {
  let stopped = false;
  const { result, state } = await runEnable({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_CLOSED(5) },
      state: { enableEffect: 'slow-landing', slowLandingMs: 900 },
    },
    stopRequested: () => stopped,
    controllerOverride: async (controller) => {
      const orig = controller.clickBatchEnable.bind(controller);
      controller.clickBatchEnable = async (p) => {
        const r = await orig(p);
        stopped = true; // 点击已派发后立即收到停止
        return r;
      };
      return controller;
    },
  });
  assert.strictEqual(enableClicks(state).length, 1, '停止后绝不重试/绝不发出第二次点击');
  assert.ok(result.stoppedAfterDispatch, '必须如实记录"停止后已派发请求的真实回读结果"');
  assert.deepStrictEqual(result.stoppedAfterDispatch.confirmed.sort(), ZIXUAN_CLOSED(5).map((p) => p.id).sort(), '真实回读结果必须记录（平台已落地）');
  assert.strictEqual(result.stoppedAfterDispatch.action, 'enable');
  assert.match(result.confirmReason, /停止/);
  assert.strictEqual(result.allEnabledConfirmed, false, '停止导致批次未走完全量回读 → 不宣称全部开启');
  assert.ok(state.plansZixuan.every((p) => p.checked === true), '平台随后确实落地（停止不影响已派发请求的落地）');
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('停止语义：暂停点击已派发后收到停止，平台随后落地 → 无第二次点击，仍记录真实回读结果', async () => {
  let stopped = false;
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(5) },
      state: { pauseEffect: 'slow-landing', slowLandingMs: 900 },
    },
    dryRun: false,
    stopRequested: () => stopped,
    controllerOverride: async (controller) => {
      const orig = controller.clickBatchPause.bind(controller);
      controller.clickBatchPause = async (p) => {
        const r = await orig(p);
        stopped = true; // 点击已派发后立即收到停止
        return r;
      };
      return controller;
    },
  });
  assert.strictEqual(pauseClicks(state).length, 1, '停止后绝不重试/绝不发出第二次点击');
  assert.ok(result.stoppedAfterDispatch, '必须如实记录真实只读确认结果');
  assert.deepStrictEqual(result.stoppedAfterDispatch.confirmed.sort(), ZIXUAN_PLANS(5).map((p) => p.id).sort());
  assert.strictEqual(result.stoppedAfterDispatch.action, 'pause');
  assert.match(result.confirmReason, /停止/);
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.ok(state.plansZixuan.every((p) => p.checked === false));
});

test('状态未知：落地确认期间目标行消失 → 不视为确认关闭，且绝不重试', async () => {
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(5) },
      state: { pauseEffect: 'noop' }, // 平台未落地
    },
    dryRun: false,
    controllerOverride: async (controller, pageRef) => {
      const orig = controller.clickBatchPause.bind(controller);
      controller.clickBatchPause = async (p) => {
        const r = await orig(p);
        // 点击后：2 条落地关闭、1 条行消失（状态未知）、其余仍未落地
        await pageRef.evaluate(() => {
          const ids = window.__CF.plans['商品自选'].map((x) => x.id);
          window.__CF.setChecked(ids[1], false);
          window.__CF.setChecked(ids[2], false);
          window.__CF.removePlan(ids[0]);
        });
        return r;
      };
      return controller;
    },
  });
  assert.strictEqual(pauseClicks(state).length, 1, '存在状态未知目标时绝不盲目重发');
  assert.strictEqual(result.allPausedConfirmed, false, '未知不得视为确认关闭');
  assert.match(result.confirmReason, /行消失|状态未知/);
  assert.strictEqual(result.stoppedAfterDispatch, null, '这不是停止场景，不得误标');
});

test('落地确认期间读取失败：结果未知，不重试、不谎报成功', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) } },
    dryRun: false,
    controllerOverride: async (controller) => {
      const orig = controller.readView.bind(controller);
      let clicked = false;
      const origClick = controller.clickBatchPause.bind(controller);
      controller.clickBatchPause = async (p) => { const r = await origClick(p); clicked = true; return r; };
      controller.readView = async (p) => {
        if (clicked && p.tab === '商品自选') return { tab: '商品自选', rows: { error: 'fixture 注入落地回读失败' }, pagination: null };
        return orig(p);
      };
      return controller;
    },
  });
  assert.strictEqual(pauseClicks(state).length, 1, '回读失败不得触发重试（未知先回读，不盲重发）');
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /落地轮询回读失败|结果未知/);
  assert.ok(result.polling['商品自选'].readFailures >= 1, '必须如实记录轮询期间的读取失败次数（旧代码无轮询结果）');
  assert.strictEqual(result.polling['商品自选'].settled, false, '读取失败不得当作已收敛');
  assert.strictEqual(deleteClicks(state).length, 0);
});

test('重试前重新核验真实状态：核验发现已落地 → 不再重发（并留有 retry-precheck 证据）', async () => {
  const { result, state, audits } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(5) },
      state: { pauseEffect: 'noop' }, // 首次点击不落地 → 落地轮询超时
    },
    dryRun: false,
    controllerOverride: async (controller, pageRef) => {
      let clicked = false;
      let idCalls = 0;
      const origClick = controller.clickBatchPause.bind(controller);
      controller.clickBatchPause = async (p) => { const r = await origClick(p); clicked = true; return r; };
      const origId = controller.verifyIdentity.bind(controller);
      // 点击后第 1 次身份复核来自"回读前确认仍在管理页"（旧代码同样会调用，此时平台还没落地）；
      // 第 2 次复核才是"重试前核验"——就在这一刻平台落地，用来区分"先核验再决定"与"盲目重发"。
      controller.verifyIdentity = async (p) => {
        const r = await origId(p);
        if (clicked) {
          idCalls += 1;
          if (idCalls >= 2) {
            await pageRef.evaluate(() => { for (const x of window.__CF.plans['商品自选']) x.checked = false; window.__CF.setChecked(window.__CF.plans['商品自选'][0].id, false); });
          }
        }
        return r;
      };
      return controller;
    },
  });
  assert.strictEqual(pauseClicks(state).length, 1, '重试前核验发现已落地 → 绝不重发');
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.ok(state.plansZixuan.every((p) => p.checked === false));
  // 旧代码没有"重试前重新核验"这一层：这些审计事件在旧代码上不存在（回归判据）。
  const precheck = audits.find((a) => a.event === 'retry-precheck');
  assert.ok(precheck, '必须留下"重试前重新核验"的审计证据（旧代码无此步骤）');
  assert.deepStrictEqual(precheck.landed.slice().sort(), ZIXUAN_PLANS(5).map((p) => p.id).sort(), '核验必须发现 5 个目标已落地');
  assert.deepStrictEqual(precheck.stillPending, [], '没有仍未落地的目标');
  assert.ok(audits.some((a) => a.event === 'retry-skipped'), '必须明确记录"因已落地而跳过重发"');
});

test('重试前门槛重新核验：点击后配置被关闭 → 不重发（旧代码只会走普通请求门槛）', async () => {
  // 用"配置被关闭"而不是"停止信号"来测重试前门槛：停止会被落地轮询先捕获（属于停止语义），
  // 配置变化则只会在"重试前重新核验门槛"这一步被发现 —— 这是旧代码完全没有的一层。
  const cfg = {
    execution: { realMode: true, dryRun: false, ...TEST_POLL },
    monitor: { chengfang: { pauseEnabled: true } },
  };
  const { result, state, audits } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) },
      state: { pauseEffect: 'noop' },
    },
    config: cfg,
    dryRun: false,
    controllerOverride: async (controller) => {
      const origClick = controller.clickBatchPause.bind(controller);
      controller.clickBatchPause = async (p) => {
        const r = await origClick(p);
        cfg.monitor.chengfang.pauseEnabled = false; // 点击已派发后，真实执行许可被关闭
        return r;
      };
      return controller;
    },
  });
  assert.strictEqual(pauseClicks(state).length, 1, '门槛复核不通过不得重发');
  assert.match(result.confirmReason, /重试前门槛复核不通过/, '必须是"重试前重新核验门槛"拦下的（旧代码无此步骤）');
  assert.match(result.confirmReason, /pauseEnabled/, '必须如实说明真实原因');
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.ok(!audits.some((a) => a.event === 'retry'), '绝不允许走到重发那一步');
});

test('停止语义优先：点击后收到停止 → 不再重试（走停止路径，不进入重试前核验）', async () => {
  let stopped = false;
  const { result, state } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) },
      state: { pauseEffect: 'noop' },
    },
    dryRun: false,
    stopRequested: () => stopped,
    controllerOverride: async (controller) => {
      const origClick = controller.clickBatchPause.bind(controller);
      controller.clickBatchPause = async (p) => { const r = await origClick(p); stopped = true; return r; };
      return controller;
    },
  });
  assert.strictEqual(pauseClicks(state).length, 1, '停止后不得重试');
  assert.match(result.confirmReason, /停止/, '必须如实说明是停止信号拦下的');
  assert.ok(result.stoppedAfterDispatch, '必须记录已派发请求的真实回读结果');
  assert.strictEqual(result.allPausedConfirmed, false);
});

// ══════════════════════════════════════════════════════════════════
// 第二轮定点修复：单次读取必须有界 + 最新状态未知禁止重发
//
// 旧缺陷：boundedLandingPoll 的截止时间只决定"两次读取之间是否继续"，`await read()`
// 本身没有上界 → 真实页面上一次卡住的回读会让整个任务永久挂起；
// 且轮询结束时若最后一次读取失败，调用方仍会用此前"仍关闭"的旧快照去走重试分支。
// ══════════════════════════════════════════════════════════════════

test('落地轮询永久挂起：有界返回未知、绝不重发、真实并发峰值 ≤1', { timeout: 30000 }, async () => {
  let started = 0;
  let live = 0;
  let peak = 0;
  let releaseHang = null;
  let hangUsed = false;
  const t0 = Date.now();
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(3) } },
    dryRun: false,
    controllerOverride: async (controller) => {
      const origClick = controller.clickBatchPause.bind(controller);
      let clicked = false;
      controller.clickBatchPause = async (p) => { const r = await origClick(p); clicked = true; return r; };
      const orig = controller.readView.bind(controller);
      controller.readView = (p) => {
        if (clicked && p.tab === '商品自选' && !hangUsed) {
          hangUsed = true;
          started += 1;
          live += 1;
          peak = Math.max(peak, live);
          return new Promise((res) => { releaseHang = res; }); // 永不主动落定（模拟卡住的回读）
        }
        return orig(p);
      };
      return controller;
    },
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 20000, `必须真正有界返回，实际 ${elapsed}ms（旧代码在此永久挂起）`);
  assert.strictEqual(pauseClicks(state).length, 1, '读取挂起绝不得触发重试/第二次点击');
  assert.strictEqual(deleteClicks(state).length, 0);
  assert.strictEqual(result.allPausedConfirmed, false, '状态未知绝不得宣称已确认关闭');
  const poll = result.polling['商品自选'];
  assert.ok(poll, '必须留下轮询结果');
  assert.strictEqual(poll.inFlight, true, '必须如实登记"仍有无法取消的在途读取"');
  assert.ok(poll.abandonedReads >= 1, '必须记录被放弃的在途读取数');
  assert.strictEqual(poll.valueStale, true, '最新状态未知 → 禁止据旧快照重发');
  assert.strictEqual(started, 1, '在途读取未释放前绝不启动第二次读取');
  assert.strictEqual(peak, 1, '真实并发峰值必须 ≤1（不与在途读取重叠）');
  assert.match(result.confirmReason, /结果未知|未知/);
  // 迟到落定：不得改写已结束批次的结果，也不得产生未处理拒绝
  if (releaseHang) releaseHang({ tab: '商品自选', rows: { error: 'late' }, pagination: null });
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(result.allPausedConfirmed, false, '迟到结果不得改写已结束批次');
});

test('最后一次读取失败：不得据此前"仍关闭"的旧快照重发（旧代码会误用旧快照）', async () => {
  let readsAfterClick = 0;
  const { result, state, audits } = await run({
    fixture: {
      plans: { '全店托管': [], '商品自选': ZIXUAN_PLANS(5) },
      state: { pauseEffect: 'noop' }, // 平台未落地 → 快照一直显示"仍开启"
    },
    dryRun: false,
    controllerOverride: async (controller) => {
      const origClick = controller.clickBatchPause.bind(controller);
      let clicked = false;
      controller.clickBatchPause = async (p) => { const r = await origClick(p); clicked = true; return r; };
      const orig = controller.readView.bind(controller);
      controller.readView = async (p) => {
        if (clicked && p.tab === '商品自选') {
          readsAfterClick += 1;
          // 第 1 次成功（留下"5 个仍开启"的旧快照），随后持续失败 → 最后一次读取失败
          if (readsAfterClick === 1) return orig(p);
          return { tab: '商品自选', rows: { error: 'fixture 注入：回读持续失败' }, pagination: null };
        }
        return orig(p);
      };
      return controller;
    },
  });
  const poll = result.polling['商品自选'];
  assert.strictEqual(poll.lastReadFailed, true, '必须标记"最后一次读取失败"（旧代码无此字段）');
  assert.strictEqual(poll.valueStale, true, '旧快照不可信（旧代码无此字段）');
  assert.match(result.confirmReason, /最新状态未知|旧快照/, '必须明确以"最新状态未知"为由拒绝重发');
  assert.strictEqual(pauseClicks(state).length, 1, '绝不得据旧快照重发（第二次点击）');
  assert.ok(!audits.some((a) => a.event === 'retry'), '不得进入重发分支');
  assert.strictEqual(deleteClicks(state).length, 0);
  assert.strictEqual(result.allPausedConfirmed, false);
});

// ═══════════════════════════════════════════════════════════════════
// 2026-09-21 两项生产问题回归：
// ① 批量暂停后回读恢复 goto 一次 ERR_ABORTED → 必须同轮重试恢复闭环（09-21 08:34 实录：
//    一次失败即判 partial，商品自选暂停拖到 30 分钟后下一轮 09:07 才完成）
// ② 已确认目标的统计不得因中途失败丢失（09-21 08:34 批次显示"已确认 0/未知 24"，
//    实际全店托管 1 条已确认关闭）
// ③ 成功之后不重复操作：全部已暂停 → 只读核验，零点击
// ═══════════════════════════════════════════════════════════════════

/**
 * 包装 page：goto 失败 failTimes 次（模拟 net::ERR_ABORTED 瞬时导航中断），之后放行。
 * 注意：放行的 goto **不真正导航**（fixture 页面重载会重置状态机；真实千川的服务端
 * 状态在导航后保持，此处以"原地恢复"等价模拟）。gotoCounter 记录真实调用次数。
 */
function flakyGotoPage(pageRef, failTimes, gotoCounter) {
  return new Proxy(pageRef, {
    get(target, prop) {
      if (prop === 'goto') {
        return async () => {
          if (gotoCounter) gotoCounter.n += 1;
          if (failTimes > 0) {
            failTimes -= 1;
            throw new Error('page.goto: net::ERR_ABORTED at https://qianchuan.jinritemai.com/uni-prom/overall?aavid=1710242295996424&awemeId=&utm_source=qianchuan-origin-entrance&utm_medium=doudian-pc&utm_campaign=top-navigation-qianchuan&dut=2026-09-21%2008%3A32&pad=' + 'x'.repeat(80));
          }
          return undefined; // 原地恢复成功（不重载 fixture）
        };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

test('2026-09-21 回归①：批量暂停后回读恢复 goto 一次 ERR_ABORTED → 同轮重试恢复并闭环（不拖到下一轮）', async () => {
  const pageRef = await loadPage({ plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(23) } });
  const controller = makeController();
  const origIdentity = controller.verifyIdentity.bind(controller);
  const origClick = controller.clickBatchPause.bind(controller);
  let failNextIdentity = false;
  // 批量暂停点击后第一次身份核验失败 = 模拟"提交后跳回首页"，触发回读恢复（goto）
  controller.clickBatchPause = async (p, ...rest) => { const r = await origClick(p, ...rest); failNextIdentity = true; return r; };
  controller.verifyIdentity = async (p) => {
    if (failNextIdentity) { failNextIdentity = false; return { ok: false, reason: '模拟批量暂停后跳回首页（身份消失）' }; }
    return origIdentity(p);
  };
  const gotoCounter = { n: 0 };
  const result = await executeChengfangPause({
    controller,
    page: flakyGotoPage(pageRef, 1, gotoCounter),
    shopCfg: SHOP_CFG,
    config: { execution: { realMode: true, dryRun: false, ...TEST_POLL }, monitor: { chengfang: { pauseEnabled: true } } },
    now: () => PAUSE_NOW, businessDate: PAUSE_DATE,
    audit: () => {}, stopRequested: () => false,
  });
  const state = await pageRef.evaluate(() => ({
    pauseClicks: window.__CF.clickLog.filter((c) => c.type === 'pause').length,
    plansZixuan: (window.__CF.plans['商品自选'] || []).map((p) => p.checked),
  }));
  await pageRef.close().catch(() => {});
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(gotoCounter.n, 2, '第一次 goto ERR_ABORTED 后必须在同轮重试恢复（不再一次失败即放弃）');
  assert.strictEqual(state.pauseClicks, 1, '批量暂停只点击一次');
  assert.ok(state.plansZixuan.every((c) => c === false), '商品自选全部暂停（当轮闭环）');
});

test('2026-09-21 回归②：商品自选回读恢复持续失败 → 已确认的全店托管目标不得计入未知', async () => {
  const pageRef = await loadPage({ plans: { '全店托管': [TUOGUAN_PLAN], '商品自选': ZIXUAN_PLANS(23) } });
  const controller = makeController();
  const origIdentity = controller.verifyIdentity.bind(controller);
  const origClick = controller.clickBatchPause.bind(controller);
  let afterBatchPause = false;
  controller.clickBatchPause = async (p, ...rest) => { const r = await origClick(p, ...rest); afterBatchPause = true; return r; };
  controller.verifyIdentity = async (p) => {
    if (afterBatchPause) return { ok: false, reason: '模拟持续不在乘方管理页（回读恢复失败）' };
    return origIdentity(p);
  };
  // goto 持续 ERR_ABORTED（重试 3 次仍失败）→ 复刻 09-21 08:34 场景
  const result = await executeChengfangPause({
    controller,
    page: flakyGotoPage(pageRef, 99, null),
    shopCfg: SHOP_CFG,
    config: { execution: { realMode: true, dryRun: false, ...TEST_POLL }, monitor: { chengfang: { pauseEnabled: true } } },
    now: () => PAUSE_NOW, businessDate: PAUSE_DATE,
    audit: () => {}, stopRequested: () => false,
  });
  await pageRef.close().catch(() => {});
  assert.strictEqual(result.allPausedConfirmed, false);
  assert.match(result.confirmReason, /无法恢复乘方管理页回读/, '失败原因如实保留');
  // 2026-09-21：失败原因中的超长 URL 必须压缩（utm/埋点参数不再刷屏）
  assert.ok(!result.confirmReason.includes('utm_'), `长 URL 参数必须省略，实际：${result.confirmReason}`);
  assert.ok(result.confirmReason.includes('参数已省略'), `必须带省略说明，实际：${result.confirmReason}`);
  assert.ok(result.confirmReason.length < 300, `压缩后应简短（实际 ${result.confirmReason.length} 字符）：${result.confirmReason}`);
  assert.ok(
    (result.targetsConfirmedKeys || []).includes(`全店托管:${TUOGUAN_PLAN.id}`),
    `已确认的全店托管目标必须渐进记录，实际：${JSON.stringify(result.targetsConfirmedKeys)}`
  );
  // runner 汇总：已确认 ∪ 渐进记录 → 托管目标计 confirmed，商品自选计 unknown（而非全部 unknown）
  const { ChengfangRunner } = require('../src/engine/chengfang-runner');
  const runner = new ChengfangRunner({ coordinator: {}, config: {}, now: () => PAUSE_NOW });
  const counts = { confirmed: 0, failed: 0, unknown: 0, skipped: 0, cancelled: 0 };
  const batch = runner._summarizeExecutorResult({ result, counts, pre: {}, batchDate: PAUSE_DATE, base: {} });
  assert.strictEqual(batch.counts.confirmed, 1, `全店托管 1 条应计已确认，实际 ${JSON.stringify(batch.counts)}`);
  assert.strictEqual(batch.counts.unknown, 23, `商品自选 23 条结果未知，实际 ${JSON.stringify(batch.counts)}`);
});

test('S2 2026-11-08：executeChengfangBatch 在 00:01 / 07:00 不再受 dailyStartHour 门（停止信号仍拦）', async () => {
  const { ChengfangRunner } = require('../src/engine/chengfang-runner');
  const config = {
    execution: { realMode: true, dryRun: false },
    monitor: { chengfang: { pauseEnabled: true } },
    schedule: { dailyStartHour: 8, timezone: 'Asia/Shanghai' },
  };
  for (const hm of ['00:01', '07:00']) {
    let readCalls = 0;
    const coordinator = {
      readAndEvaluate: async () => {
        readCalls += 1;
        const e = new Error('SENTINEL_REVALIDATE');
        e.reason = 'SENTINEL_REVALIDATE';
        throw e;
      },
    };
    const runner = new ChengfangRunner({
      coordinator, config, now: () => shanghaiMs('2026-09-12', hm), audit: () => {},
    });
    const r = await runner.executeChengfangBatch({
      shopCfg: SHOP_CFG,
      cycleToken: { aborted: false },
      trigger: { reason: 'S2-window-gate' },
      pageOpener: async () => { throw new Error('不应打开页面'); },
      loginCfg: {},
    });
    assert.strictEqual(readCalls, 1, `${hm} 必须越过时间门进入操作前重新核验`);
    assert.strictEqual(r.outcome, 'blocked');
    assert.match(r.reason, /SENTINEL_REVALIDATE/);
    assert.doesNotMatch(r.reason, /未到允许执行时段/, `${hm} 不得再返回 dailyStartHour 窗口拦截`);
  }

  // 停止信号门禁不变：00:01 也必须在读取前拦截。
  let stoppedReads = 0;
  const stoppedRunner = new ChengfangRunner({
    coordinator: { readAndEvaluate: async () => { stoppedReads += 1; throw new Error('不应读取'); } },
    config,
    now: () => shanghaiMs('2026-09-12', '00:01'),
    audit: () => {},
  });
  const stopped = await stoppedRunner.executeChengfangBatch({
    shopCfg: SHOP_CFG,
    cycleToken: { aborted: true },
    trigger: { reason: 'S2-stop' },
    pageOpener: async () => { throw new Error('不应打开页面'); },
    loginCfg: {},
  });
  assert.strictEqual(stopped.outcome, 'blocked_stopped');
  assert.strictEqual(stoppedReads, 0, '停止信号仍在读取前拦截');
});

test('2026-09-21 回归③：全部已暂停（两区域）→ 只读核验零点击，不重复暂停（成功之后不反复关闭）', async () => {
  const { result, state } = await run({
    fixture: { plans: { '全店托管': [{ ...TUOGUAN_PLAN, checked: false }], '商品自选': ZIXUAN_CLOSED(23) } },
    dryRun: false,
  });
  assert.strictEqual(result.allPausedConfirmed, true, result.confirmReason);
  assert.strictEqual(result.views.tuoguan.status, 'already_paused');
  assert.strictEqual(switchClicks(state).length, 0, '行开关零点击');
  assert.strictEqual(pauseClicks(state).length, 0, '批量暂停零点击');
  assert.match(result.views.zixuan.note, /只读核验/, '商品自选全部已暂停时明确只读核验文案');
});

test('开启后自选整页暂时消失，仅复读不重发，终审缺失再全量核验',async()=>{
  let stage=0,blank=false;
  const {result,state}=await runEnable({
    fixture:{plans:{'全店托管':[],'商品自选':ZIXUAN_CLOSED(3)}},
    controllerOverride:c=>{
      const read=c.readView.bind(c);
      c.refreshView=async args=>{
        await c.switchView(args);
        await c.preparePlanList(args);
        if(args.tab==='商品自选'){stage++;blank=stage===1||stage===3;}
        return {refreshed:true,planListReady:true};
      };
      c.readView=async args=>args.tab==='商品自选'&&blank?
        {rows:{rows:[]},pagination:{total:0,activePage:1,hasNext:false}}:read(args);
      return c;
    }
  });
  assert.equal(result.allEnabledConfirmed,true,result.confirmReason);
  assert.equal(stage,4);
  assert.equal(enableClicks(state).length,1);
});

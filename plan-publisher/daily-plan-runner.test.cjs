'use strict';

/**
 * 独立每日计划 runner 离线测试（R4；本轮只交付源文件，由主脑执行）。
 *
 * 独立命名用例（node:test）：一处失败不再吞掉后续场景。
 * 真实注入：真实 createScheduler（../bill-manager/promo-plan-scheduler.js）+
 * 假 clock + 临时独立根 + 合成 runPlan/readDaySuccess/discoverAccount/openShop spy。
 * 只允许合成 Cookie 哨兵，绝不接触生产/只读 Cookie，不启动浏览器、不联网。
 *
 * 运行：node --test daily-plan-runner.test.cjs   （或 node daily-plan-runner.test.cjs）
 */

const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const RUNNER = require('./daily-plan-runner.cjs');
const WORK = path.join(__dirname, '..');
const SCHEDULER_PATH = path.join(WORK, 'integrations', 'bill-manager', 'promo-plan-scheduler.js');
const realScheduler = require(SCHEDULER_PATH);
assert.strictEqual(typeof realScheduler.createScheduler, 'function', '真实 createScheduler 必须可用');

// ── 工具 ─────────────────────────────────────────────────────────────────────
function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'daily-plan-r4-')); }
function readJson(f) { return JSON.parse(fs.readFileSync(f, 'utf8')); }
function writeJson(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2)); }

// 上海 2026-10-25 09:00 = UTC 01:00（已过 08:00，到点可派发）
const T0 = Date.UTC(2026, 9, 25, 1, 0, 0);
const DATE = '2026-10-25';

const SHOPS = [
  { id: 'jin', name: '瑾漂亮潮流服饰', cookieFile: '瑾漂亮潮流服饰', accountId: null },        // 未配 ROI → 默认 15；accountId 空 → 走 discover
  { id: 'min', name: '敏敏高定私服', cookieFile: '敏敏高定私服', accountId: null, targetRoi: 13 }, // 敏 ROI 13
  { id: 'jianshang', name: '简尚衣橱优品店', cookieFile: '简尚衣橱优品店', accountId: '980001' }, // 已配账号，不 discover；未配 ROI → 默认 15
];

function makeEnv(shops, extra) {
  const root = tmpRoot();
  const cookieWorkDir = path.join(root, 'cookies-work');
  const cfgFile = path.join(root, 'daily-plan-config.json');
  const writeCfg = (over) => writeJson(cfgFile, Object.assign({
    enabled: true, autoConfirm: true, time: '08:00', timezone: 'Asia/Shanghai',
    plansPerShopPerDay: 3, dailyBudget: 300,
    adapterRoot: WORK,
    shops: shops || SHOPS,
    login: { cookieWorkDir, cookieSourceDir: cookieWorkDir },
  }, extra || {}, over || {}));
  return { root, cfgFile, writeCfg, cookieWorkDir, dataDir: path.join(root, 'daily-plan-data') };
}

// 值守侧哨兵：guard 配置（enabled:false）、值守工作 Cookie、两份只读 Cookie 档案。
// 全程必须字节不变——runner 不得读写任何一处（合计 4 份合成 Cookie 哨兵之一）。
function makeWatchSentinels(root) {
  const guardConfig = path.join(root, 'guard', 'config.json');
  writeJson(guardConfig, { planPublishing: { enabled: false, autoConfirm: false }, sentinel: 'guard-config-untouched' });
  const watchCookie = path.join(root, 'guard', 'cookies', 'watch-cookie.json');
  writeJson(watchCookie, { sentinel: 'watch-cookie-untouched', value: 'SYNTHETIC-WATCH-COOKIE' });
  const ro1 = path.join(root, 'raw-archive-1', 'cookies.json');
  writeJson(ro1, { sentinel: 'readonly-1-untouched' });
  const ro2 = path.join(root, 'cookie-recovery', 'cookies.json');
  writeJson(ro2, { sentinel: 'readonly-2-untouched' });
  const files = [guardConfig, watchCookie, ro1, ro2];
  const before = files.map((f) => fs.readFileSync(f, 'utf8'));
  return { files, assertUntouched: () => files.forEach((f, i) => assert.strictEqual(fs.readFileSync(f, 'utf8'), before[i], '值守/只读哨兵被改动: ' + f)) };
}

// 断言本轮进程从未加载值守服务/Monitor 模块。
function assertNoMonitorLoaded() {
  const loaded = Object.keys(require.cache).filter((k) => /watch-drill|ui[\\/]server|Monitor/i.test(k));
  assert.deepStrictEqual(loaded, [], '不应加载 watch-drill/server/Monitor 模块: ' + loaded.join(','));
}

// 递归列出根下全部相对路径（用于"未写值守目录"断言）。
function listTree(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name), r = rel ? rel + '/' + name : name;
      out.push(r);
      if (fs.statSync(p).isDirectory()) walk(p, r);
    }
  };
  walk(root, '');
  return out.sort();
}

// ── spy 依赖（合成，绝不触网/浏览器/生产 Cookie） ─────────────────────────────
function makeSpyDeps(daySuccessMap, opts = {}) {
  const calls = { runPlan: [], discover: [], readDaySuccess: [] };
  const deps = {
    // 与 run-plans.cjs runScheduledPlan 相同的调用形状：runPlan(business, planOpts)
    runPlan: async (business, planOpts) => {
      calls.runPlan.push({
        shop: business.shop, accountId: business.accountId, roi: business.roi, productsPerPlan: business.productsPerPlan,
        dailyBudget: planOpts.dailyBudget, plansPerShopPerDay: planOpts.plansPerShopPerDay,
        autoConfirm: planOpts.autoConfirm, useSuggestedRoi:planOpts.useSuggestedRoi,
        hasOpenShop: typeof planOpts.openShop === 'function',
        hasLoadConfig: typeof planOpts.loadConfig === 'function',
        openShopIsRunnerOpenShop: planOpts.openShop === opts.runnerOpenShop,
        projectRoot: planOpts.projectRoot,
      });
      if (typeof opts.onRunPlanCall === 'function') opts.onRunPlanCall(calls.runPlan.length);
      if (opts.failShop === business.shop) return { status: 'failed', reason: 'simulated-single-shop-failure' };
      return { status: 'success', planId: 'synthetic-' + business.shop + '-' + planOpts.planNumber };
    },
    readDaySuccess: (shopLike, businessDate) => {
      calls.readDaySuccess.push({ shop: shopLike.shop, accountId: shopLike.accountId, businessDate });
      const n = (daySuccessMap || {})[shopLike.shop];
      if (n === undefined) return 0;
      if (n instanceof Error) throw n;
      return n;
    },
    discoverAccount: async (shopCfg, business, discoverOpts) => {
      assert.strictEqual(typeof discoverOpts.loadConfig, 'function', 'discover 注入必须携带独立 loadConfig 视图');
      calls.discover.push({
        shop: shopCfg && shopCfg.name, accountId: business && business.accountId,
        projectRoot: discoverOpts.projectRoot,
        hasOpenShop: typeof discoverOpts.openShop === 'function',
      });
      if (opts.discoverError) return { error: opts.discoverError };
      return '123456789';
    },
  };
  return { deps, calls };
}

function makeRunner(env, spy, clock, over = {}) {
  const runner = RUNNER.createDailyRunner({
    configFile: env.cfgFile,
    dataDir: over.dataDir || env.dataDir,
    stateRoot: path.join(over.dataDir || env.dataDir, 'publisher-state'), // 测试隔离：不写 publisher 原状态目录
    schedulerPath: SCHEDULER_PATH,
    deps: spy.deps,
    nowMs: () => clock.ms,
    onLog: () => {},
    ...(over.flightDir ? {flightDir:over.flightDir} : {}),
    ...(over.readers ? { readers: over.readers } : {}),
  });
  return runner;
}

const byShop = (spy, name) => spy.calls.runPlan.filter((c) => c.shop === name);

// ── 用例 ─────────────────────────────────────────────────────────────────────

test('导入零动作 + 配置校验：未配置 adapterRoot/login 必须被拒绝（不回落值守）', () => {
  assert.strictEqual(typeof RUNNER.createDailyRunner, 'function');
  assert.strictEqual(fs.existsSync(path.join(__dirname, 'daily-plan-data')), false, '导入不得创建默认数据目录');
  const bad = RUNNER.validateDailyConfig({
    enabled: true, autoConfirm: true, shops: SHOPS,
    adapterRoot: '', login: { cookieWorkDir: '', cookieSourceDir: '' },
  });
  assert.strictEqual(bad.ok, false, '空 adapterRoot/login 不得通过');
  assert.ok(bad.reasons.some((r) => r.includes('adapterRoot')), '应报 adapterRoot 未配置: ' + bad.reasons.join(';'));
  assert.ok(bad.reasons.some((r) => r.includes('cookieWorkDir')), '应报 cookieWorkDir 未配置');
  const relBad = RUNNER.validateDailyConfig({
    shops: SHOPS, adapterRoot: 'work/douyin-promo-guard',
    login: { cookieWorkDir: 'relative/cookies', cookieSourceDir: 'relative/cookies' },
  });
  assert.strictEqual(relBad.ok, false, '相对路径不得通过');
  const okEnv = makeEnv();
  const good = RUNNER.validateDailyConfig({
    shops: SHOPS, adapterRoot: WORK,
    login: { cookieWorkDir: okEnv.cookieWorkDir, cookieSourceDir: okEnv.cookieWorkDir },
  });
  assert.strictEqual(good.ok, true, '绝对路径配置应通过: ' + good.reasons.join(';'));
});

test('主场景：旧成功2补1、新店3份、unknown(seed min)不重放、ROI 默认15/敏13、discover/openShop 接线', async () => {
  const env = makeEnv();
  const sentinels = makeWatchSentinels(env.root);
  env.writeCfg();
  writeJson(path.join(env.root, 'synthetic-cookie-sentinel.json'), { v: 'SYNTHETIC-ONLY' });
  writeJson(path.join(env.dataDir, 'ledger.json'), {
    version: 1,
    days: {
      [DATE]: { shops: {
        // 敏（shop.id='min'）：预置 unknown 终态 → 本日零派发、零重放。
        'min': { status: 'unknown', plans: 0, lastAt: 'keep', error: 'seed-unknown-no-replay', entries: { 1: { planNumber: 1, status: 'unknown', reason: 'seed' } } },
      } },
    },
  });
  const spy = makeSpyDeps({ '瑾漂亮潮流服饰': 2 });
  const clock = { ms: T0 };
  const runner = makeRunner(env, { deps: spy.deps, calls: spy.calls }, clock);
  const res = await runner.tick();
  assert.strictEqual(res.ran, true);
  // 瑾：外部 2 + 补 1 = 3；简尚：全新 3；敏：unknown 零派发。
  assert.strictEqual(byShop(spy, '瑾漂亮潮流服饰').length, 1, '旧成功 2 只补 1');
  assert.strictEqual(byShop(spy, '简尚衣橱优品店').length, 3, '简尚新店 3 份');
  assert.strictEqual(byShop(spy, '敏敏高定私服').length, 0, 'unknown 店不重放');
  // 瑾 accountId 空 → discover 一次（真实适配签名）；简尚/敏已配或未达 discover。
  assert.strictEqual(spy.calls.discover.filter((d) => d.shop === '瑾漂亮潮流服饰').length, 1);
  assert.strictEqual(spy.calls.discover.filter((d) => d.shop === '简尚衣橱优品店').length, 0);
  assert.strictEqual(spy.calls.discover.filter((d) => d.shop === '敏敏高定私服').length, 0);
  // ROI：瑾/简尚未配置 → 排程器默认 15；预算/份数原样进入发布参数。
  for (const c of byShop(spy, '瑾漂亮潮流服饰').concat(byShop(spy, '简尚衣橱优品店'))) {
    assert.strictEqual(c.roi, 15, '未配置 ROI 必须走默认 15（不得误配 13）');
    assert.strictEqual(c.dailyBudget, 300);
    assert.strictEqual(c.plansPerShopPerDay, 3);
    assert.strictEqual(c.autoConfirm, true);
  }
  // discover 后 accountId 已填入 business。
  assert.strictEqual(byShop(spy, '瑾漂亮潮流服饰')[0].accountId, '123456789');
  assert.strictEqual(byShop(spy, '简尚衣橱优品店')[0].accountId, '980001');
  // R4 接线：runPlan/discover 注入均携带独立 loadConfig 视图、projectRoot 与 openShop 包装。
  for (const c of spy.calls.runPlan) {
    assert.strictEqual(c.hasOpenShop, true, 'runPlan 注入必须携带 openShop DI');
    assert.strictEqual(c.hasLoadConfig, true);
    assert.strictEqual(c.projectRoot, WORK);
  }
  for (const d of spy.calls.discover) {
    assert.strictEqual(d.hasOpenShop, true, 'discover 注入必须携带 openShop DI');
    assert.strictEqual(d.projectRoot, WORK);
  }
  // 值守 enabled:false 哨兵全程存在，本轮照常派发（独立开关）且哨兵字节不变。
  sentinels.assertUntouched();
});

test('同日重跑零重复；账本断言用真实 shop.id（jin/min/jianshang）', async () => {
  const env = makeEnv();
  env.writeCfg();
  writeJson(path.join(env.dataDir, 'ledger.json'), {
    version: 1,
    days: { [DATE]: { shops: {
      'min': { status: 'unknown', plans: 0, lastAt: 'keep', error: 'seed-unknown-no-replay', entries: { 1: { planNumber: 1, status: 'unknown', reason: 'seed' } } },
    } } },
  });
  const spy = makeSpyDeps({ '瑾漂亮潮流服饰': 2 });
  const clock = { ms: T0 };
  const runner = makeRunner(env, spy, clock);
  await runner.tick();
  const countAfterFirst = spy.calls.runPlan.length;
  const res = await runner.tick();
  assert.strictEqual(res.ran, true);
  assert.strictEqual(spy.calls.runPlan.length, countAfterFirst, '同日重跑零重复派发');
  const led = readJson(path.join(env.dataDir, 'ledger.json'));
  assert.strictEqual(led.days[DATE].shops['jin'].plans, 3, '账本键必须是真实 shop.id（jin）');
  assert.strictEqual(led.days[DATE].shops['jianshang'].plans, 3);
  assert.strictEqual(led.days[DATE].shops['min'].status, 'unknown', 'unknown 保持终态，不清零不重放');
});

test('fresh 停用（tick 前写入 own config）：零派发', async () => {
  const env = makeEnv();
  env.writeCfg({ enabled: false });
  const spy = makeSpyDeps({});
  const clock = { ms: T0 };
  const runner = makeRunner(env, spy, clock);
  const res = await runner.tick();
  assert.strictEqual(res.skipped, 'not-authorized');
  assert.strictEqual(spy.calls.runPlan.length, 0, 'fresh 停用后零派发');
});

test('单批中途停用：第一单成功后停用 → 底层 runPlan 仅 1 次，后续店/份零新会话', async () => {
  const env = makeEnv();
  env.writeCfg();
  const clock = { ms: T0 };
  let envRef = null;
  const opts = {
    onRunPlanCall: () => { envRef.writeCfg({ enabled: false }); }, // 第一份真实发单成功路径内停用 own config
  };
  const spy = makeSpyDeps({}, opts);
  envRef = env;
  const runner = makeRunner(env, spy, clock);
  const res = await runner.tick();
  assert.strictEqual(res.ran, true);
  assert.strictEqual(spy.calls.runPlan.length, 1, '底层 runPlan 只能被调用 1 次（wrapper fresh 门生效）');
  assert.strictEqual(spy.calls.discover.length, 1, 'discover 新会话只允许发生在停用前（瑾第一店）');
  assert.strictEqual(spy.calls.discover[0].shop, '瑾漂亮潮流服饰');
  const led = readJson(path.join(env.dataDir, 'ledger.json')).days[DATE].shops;
  assert.strictEqual(led.jin.status, 'unknown');
  assert.ok(String(led.jin.error || '').includes('daily-plan-fresh-disabled-no-dispatch'), '停用后的份必须诚实 unknown：' + led.jin.error);
  assert.strictEqual(led.min.status, 'blocked');
  assert.ok(String(led.min.error || '').includes('daily-plan-fresh-disabled-no-discovery'), '停用后不得再 discover：' + led.min.error);
  assert.strictEqual(led.jianshang.status, 'unknown', '已配账号店同样不再发单');
});

test('单店失败继续其它店 + 跨日恢复；敏 ROI 13 / 瑾默认 15 原样进入参数', async () => {
  const env = makeEnv();
  env.writeCfg();
  const clock = { ms: Date.UTC(2026, 9, 26, 1, 0, 0) }; // 次日 09:00 上海
  const spy = makeSpyDeps({}, { failShop: '简尚衣橱优品店' });
  const dataDir = path.join(env.root, 'daily-plan-data-fail');
  const runner = makeRunner(env, spy, clock, { dataDir });
  const res = await runner.tick();
  assert.strictEqual(res.ran, true);
  assert.strictEqual(byShop(spy, '简尚衣橱优品店').length, 1, '失败店只试 1 份即停');
  assert.strictEqual(byShop(spy, '瑾漂亮潮流服饰').length, 3, '其它店不受影响继续 3 份');
  assert.strictEqual(byShop(spy, '敏敏高定私服').length, 3, '敏在新账本根正常 3 份（unknown 只封当日，不跨日封店）');
  for (const c of byShop(spy, '敏敏高定私服')) assert.strictEqual(c.roi, 13, '敏 ROI 13');
  for (const c of byShop(spy, '瑾漂亮潮流服饰')) assert.strictEqual(c.roi, 15, '瑾未配置默认 15');
  const led = readJson(path.join(dataDir, 'ledger.json'));
  assert.strictEqual(led.days['2026-10-26'].shops['jianshang'].status, 'failed');
  assert.strictEqual(led.days['2026-10-26'].shops['min'].plans, 3);
});

test('越界检查：全部产物只落在独立目录；值守/只读 4 份合成 Cookie 哨兵字节不变；未加载 Monitor', async () => {
  const env = makeEnv();
  const sentinels = makeWatchSentinels(env.root);
  env.writeCfg();
  const spy = makeSpyDeps({});
  const clock = { ms: T0 };
  const runner = makeRunner(env, spy, clock);
  const beforeTree = new Set(listTree(env.root));
  await runner.tick();
  const tree = listTree(env.root);
  for (const rel of tree) {
    assert.ok(beforeTree.has(rel) || /^daily-plan-data(?:[\\/]|$)/.test(rel),
      '越界写入: ' + rel);
  }
  assert.ok(tree.some((r) => r.startsWith('guard/')), '哨兵前置失败');
  sentinels.assertUntouched();
  assertNoMonitorLoaded();
});

test('--check：已配置通过、未配置准确报错、零写入、输出无 Cookie 值', () => {
  const env = makeEnv();
  env.writeCfg();
  const dataDirBefore = fs.existsSync(env.dataDir) ? listTree(env.dataDir).join('|') : '';
  const check = RUNNER.runCheck({ configFile: env.cfgFile, schedulerPath: SCHEDULER_PATH });
  assert.strictEqual(check.ok, true, '已配置 check 应通过: ' + JSON.stringify(check.reasons));
  assert.strictEqual(check.adapterRootConfigured, true);
  assert.strictEqual(check.loginConfigured, true);
  assert.strictEqual(check.schedulerExportsOk, true);
  assert.strictEqual(check.publisherExportsOk, true);
  const dataDirAfter = fs.existsSync(env.dataDir) ? listTree(env.dataDir).join('|') : '';
  assert.strictEqual(dataDirAfter, dataDirBefore, '--check 零写入');
  assert.strictEqual(check.config.enabled, true);
  assert.ok(JSON.stringify(check).indexOf('SYNTHETIC') === -1 && JSON.stringify(check).indexOf('Cookie') === -1, 'check 输出不得含 Cookie 值');
  // 未配置（空占位）必须准确报错，不得 ok:true。
  const bare = makeEnv();
  bare.writeCfg({ adapterRoot: '', login: { cookieWorkDir: '', cookieSourceDir: '' } });
  const bareCheck = RUNNER.runCheck({ configFile: bare.cfgFile, schedulerPath: SCHEDULER_PATH });
  assert.strictEqual(bareCheck.ok, false, '空占位配置 check 必须失败');
  assert.strictEqual(bareCheck.adapterRootConfigured, false);
  assert.strictEqual(bareCheck.loginConfigured, false);
  const joined = bareCheck.reasons.join(';');
  assert.ok(joined.includes('adapterRoot'), 'reasons 应指出 adapterRoot 未配置: ' + joined);
  assert.ok(joined.includes('cookieWorkDir'), 'reasons 应指出 cookieWorkDir 未配置: ' + joined);
});

test('openShop 包装：保留 login/shop/headless 实参并追加 readOnlyStatus:true，返回原生 opened', async () => {
  const env = makeEnv();
  env.writeCfg();
  let seen = null;
  const fakeReaders = {
    openChengfangShop: async (a) => { seen = a; return { nativeOpened: true, target: {}, context: {} }; },
  };
  const clock = { ms: T0 };
  const runner = makeRunner(env, makeSpyDeps({}), clock, { readers: fakeReaders });
  const args = { loginCfg: { cookieWorkDir: env.cookieWorkDir, cookieSourceDir: env.cookieWorkDir }, shopCfg: { name: '简尚衣橱优品店', cookieFile: '简尚衣橱优品店' }, headless: true };
  const opened = await runner.openShop(args);
  assert.strictEqual(opened.nativeOpened, true, '常规店必须返回原生 opened 对象');
  assert.strictEqual(seen.readOnlyStatus, true, '必须以 readOnlyStatus:true 包装首次使用页面');
  assert.strictEqual(seen.headless, true);
  assert.strictEqual(seen.loginCfg.cookieWorkDir, env.cookieWorkDir);
  assert.strictEqual(seen.shopCfg.name, '简尚衣橱优品店');
  assert.strictEqual(typeof seen.loginCfg, 'object');
});

test('脚本契约（patrol-plan-refill）：PS 3 参数 Action/ExecuteNow/TaskName、无时间触发器、变量大小写冲突为零、注册对象仅 Register 分支构造；VBS 真实等待退出码', () => {
  const vbs = fs.readFileSync(path.join(__dirname, 'daily-plan-hidden.vbs'), 'utf8');
  const ps1 = fs.readFileSync(path.join(__dirname, 'daily-plan-task.ps1'), 'utf8')
    .split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
  for (const text of [vbs, ps1]) {
    assert.ok(!/taskkill|Stop-Process|treekill/i.test(text), '不得树杀进程');
    assert.ok(!/cmd(\.exe)?\s*\/c/i.test(text), '不得使用可见 cmd');
  }
  // PS：param 名与局部赋值变量不得大小写不敏感同名（R4 实证冲突源）。
  const paramStart = ps1.indexOf('param(');
  const paramEnd = ps1.indexOf('\n)', paramStart);
  assert.ok(paramStart !== -1 && paramEnd !== -1, 'ps1 必须有 param 块');
  const paramBlock = ps1.slice(paramStart, paramEnd);
  const paramNames = [...paramBlock.matchAll(/\[\w+(?:\([^\)]*\))?\]\s*\$([A-Za-z_]\w*)/g)].map((m) => m[1].toLowerCase());
  // patrol-plan-refill：参数恰好 3 个 —— Action/ExecuteNow/TaskName；无 -Time（08:00 门槛已移除）。
  assert.deepStrictEqual(paramNames, ['action', 'executenow', 'taskname'], 'param 必须恰好是 Action/ExecuteNow/TaskName（无 Time）');
  const body = ps1.slice(0, paramStart) + ps1.slice(paramEnd);
  const assigned = [...body.matchAll(/\$([A-Za-z_]\w*)\s*=/g)].map((m) => m[1].toLowerCase());
  const collisions = assigned.filter((n) => paramNames.includes(n));
  assert.deepStrictEqual([...new Set(collisions)], [], 'param 名被局部变量大小写不敏感覆盖: ' + collisions.join(','));
  // PS：注册对象只在 Register 分支内构造；Show 等只读动作零构造。
  assert.ok(ps1.indexOf('New-ScheduledTaskAction') > ps1.indexOf("'Register' {"), 'New-ScheduledTaskAction 必须只在 Register 分支');
  assert.ok(ps1.indexOf('New-ScheduledTaskSettingsSet') > ps1.indexOf("'Register' {"));
  assert.ok(ps1.includes('//B //Nologo'), 'ps1 必须用 wscript //B //Nologo');
  // patrol-plan-refill：按需任务——不注册任何固定时间触发器，无 -Daily/-At 时钟触发。
  assert.ok(!ps1.includes('New-ScheduledTaskTrigger'), '不得构造任何时间触发器（全天随值守巡查触发）');
  assert.ok(!/-Daily\b/.test(ps1), '不得使用 -Daily 时钟触发');
  assert.ok(!/\s-At\s/.test(ps1), '不得使用 -At 时间点触发');
  assert.ok(ps1.includes('Register-ScheduledTask'), 'ps1 注册按需独立任务（非时钟任务）');
  assert.ok(ps1.includes('ExecuteNow'), '默认注册不立即执行（仅显式 -ExecuteNow 触发）');
  // VBS：等待 node 真正结束并传回真实退出码；仍隐藏窗口。
  assert.ok(vbs.includes(', 0, True'), 'vbs 必须以等待模式（True）隐藏启动');
  assert.ok(!vbs.includes(', 0, False'), 'vbs 不得提前返回（False 假完成）');
  assert.ok(/WScript\.Quit\(\s*code\s*\)/.test(vbs), 'vbs 必须 WScript.Quit 传真实退出码');
});

test('R5 脚本契约：显式当前用户 Interactive/Limited Principal（按需任务，无触发时间计算）', () => {
  const ps1 = fs.readFileSync(path.join(__dirname, 'daily-plan-task.ps1'), 'utf8')
    .split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
  // Principal：显式当前用户 + Interactive + Limited，并传给 Register-ScheduledTask。
  assert.ok(ps1.indexOf('New-ScheduledTaskPrincipal') > ps1.indexOf("'Register' {"), 'Principal 只在 Register 分支构造');
  assert.ok(/\[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)\.Name/.test(ps1), 'UserId 必须取当前身份');
  assert.ok(ps1.includes('-LogonType Interactive'));
  assert.ok(ps1.includes('-RunLevel Limited'));
  assert.ok(ps1.includes('-Principal $taskPrincipal'), 'Register 必须显式传 -Principal');
  // 不提权、不绕过、不改 DACL、不创建 SYSTEM 任务。
  assert.ok(!/RunLevel\s+(Highest|SYSTEM)/i.test(ps1), '不得请求 Highest/SYSTEM');
  assert.ok(!/schtasks/i.test(ps1), '不得用 schtasks 绕过');
  assert.ok(!/RunAs|SetAccessControl|DACL/i.test(ps1), '不得 RunAs/改 DACL');
  // patrol-plan-refill：注册是按需任务（值守桥/手动 Run 触发），不再计算未来触发 DateTime。
  assert.ok(!/\$firstAt/.test(ps1), '不得再构造当日本地触发 DateTime（触发器已移除）');
  assert.ok(!ps1.includes('AddDays(1)'), '不得再顺延次日触发时刻（触发器已移除）');
});



// ── HYBRID_MINIMAL：daily-runner 共享 lease 接线 ──────────────────────────────

test('HYBRID：daily-runner 传入 leaseDir；他方持有同店同日 lease 时零 runPlan、零 in-progress', async () => {
  const env = makeEnv();
  env.writeCfg();
  const leaseDir = path.join(env.root, 'shop-day-leases');
  fs.mkdirSync(leaseDir, { recursive: true });
  const clock = { ms: Date.UTC(2026, 9, 26, 1, 0, 0) }; // 上海 2026-10-26 09:00
  const businessDate = '2026-10-26';
  const jin = SHOPS.find((s) => String(s.name).includes('瑾'));
  assert.ok(jin, 'fixture 必须含瑾漂亮');
  const shopId = String(jin.id != null ? jin.id : jin.name);
  // accountId 空时 runner 会先 discover（spy 返回 123456789），lease 在身份确认后按 accountId 取。
  const accountId = '123456789';
  const key = realScheduler.shopDayLeaseKey({ accountId, shopId, businessDate });
  const leaseFile = realScheduler.shopDayLeasePath(leaseDir, key);
  const held = realScheduler.acquireProcessLock(leaseFile, () => clock.ms, 30 * 60 * 1000);
  assert.strictEqual(held.held, true);

  const spy = makeSpyDeps({ [jin.name]: 0 });
  const runner = RUNNER.createDailyRunner({
    configFile: env.cfgFile,
    dataDir: env.dataDir,
    stateRoot: path.join(env.dataDir, 'publisher-state'),
    schedulerPath: SCHEDULER_PATH,
    deps: spy.deps,
    nowMs: () => clock.ms,
    onLog: () => {},
    leaseDir,
  });
  const result = await runner.tick();
  assert.strictEqual(result.ran, true, JSON.stringify(result));
  const jinResult = (result.results || []).find((x) => x.shopId === shopId);
  assert.ok(jinResult, '应有瑾漂亮结果: ' + JSON.stringify(result.results));
  assert.strictEqual(jinResult.status, 'coordination-yield');
  assert.strictEqual(spy.calls.runPlan.filter((c) => c.shop === jin.name).length, 0, 'lease 忙不得进入 runPlan');
  const ledger = realScheduler.loadLedger(path.join(env.dataDir, 'ledger.json'));
  const rec = (((ledger.days || {})[businessDate] || {}).shops || {})[shopId] || {};
  assert.strictEqual(Object.keys(rec.entries || {}).length, 0, '零 in-progress');
  assert.deepStrictEqual(rec.retryHistory || [], []);
  realScheduler.releaseProcessLock(leaseFile, held.token);
});

test('predispatch discovery retries survive restart and never replay an unresolved dispatch', async t => {
  const shops = SHOPS.map(shop => ({ ...shop, accountId: null }));
  const env = makeEnv(shops, { plansPerShopPerDay: 1 });
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }));
  env.writeCfg();
  const ledger = path.join(env.dataDir, 'ledger.json');
  const overlay = 'discovery-open-failed:浮窗阻断（乘方管理页-子标签等待）：unknown-overlay:1，停止自动操作';
  const navigation = 'discovery-open-failed:抖店主页面在有界自动登录收敛期内未到达首页（15 次探测）；未见登录正证据，按导航事实处理，需人工核实';
  writeJson(ledger, { version: 1, days: { [DATE]: { shops: {
    min: { status: 'blocked', plans: 0, error: 'account-discovery:' + overlay, entries: { 1: { planNumber: 1, status: 'preparation-stopped', retryable: true } } },
    jianshang: { status: 'blocked', plans: 0, error: 'account-discovery:' + navigation, entries: {} },
    jin: { status: 'blocked', plans: 0, error: 'account-discovery:' + navigation, entries: { 1: { planNumber: 1, status: 'unknown' } } },
  } } } });
  const spy = makeSpyDeps({});
  const discover = spy.deps.discoverAccount;
  let shouldFail = true;
  spy.deps.resolvePublisherPaths = ({ shop }) => shop === shops[2].name
    ? { ok: true, paths: {}, accountId: '123456789' } : null;
  spy.deps.discoverAccount = async (...args) => {
    const account = await discover(...args);
    return shouldFail ? { error: navigation } : account;
  };
  const clock = { ms: T0 };
  await makeRunner(env, spy, clock).tick();
  assert.equal(spy.calls.runPlan.length, 0);
  assert.deepEqual(spy.calls.discover.map(x => x.accountId), [null, '123456789']);
  const afterFailure = readJson(ledger).days[DATE].shops;
  assert.equal(afterFailure.min.discoveryRetry.attempts, 1);
  assert.equal(afterFailure.min.entries[1].status, 'preparation-stopped');
  assert.equal(afterFailure.jianshang.discoveryRetry.attempts, 1);
  shouldFail = false;
  const restarted = makeRunner(env, spy, clock);
  await restarted.tick();
  assert.equal(spy.calls.discover.length, 2);
  clock.ms += 60_000;
  await restarted.tick();
  assert.deepEqual(spy.calls.runPlan.map(x => x.shop), [shops[1].name, shops[2].name]);
  await restarted.tick();
  assert.equal(spy.calls.runPlan.length, 2);
  assert.equal(readJson(ledger).days[DATE].shops.jin.entries[1].status, 'unknown');
});

test('2026-11-27：非可重试类失败（登录失效）与 failed 在每个补发 tick 都重试；unknown 条目仍不重放', async t => {
  const shops = [
    { id: 'min', name: '敏敏高定私服', cookieFile: '敏敏高定私服', accountId: null, targetRoi: 13 },
    { id: 'jin', name: '瑾漂亮潮流服饰', cookieFile: '瑾漂亮潮流服饰', accountId: null },
    { id: 'js', name: '简尚衣橱优品店', cookieFile: '简尚衣橱优品店', accountId: '980001' },
  ];
  const env = makeEnv(shops, { plansPerShopPerDay: 1 });
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }));
  env.writeCfg();
  const ledger = path.join(env.dataDir, 'ledger.json');
  const authErr = 'discovery-open-failed:登录失效：抖店页面在 15 次有界收敛（上限 45s）后仍命中登录页地址或可见登录控件/表单（当前 https://fxg.jinritemai.com/login/common）；未见登录正证据，按导航事实处理';
  writeJson(ledger, { version: 1, days: { [DATE]: { shops: {
    min: { status: 'blocked', plans: 0, error: 'account-discovery:' + authErr, entries: {} },
    jin: { status: 'blocked', plans: 0, error: 'account-discovery:' + authErr, entries: { 1: { planNumber: 1, status: 'unknown', reason: 'seed-unknown' } } },
    js: { status: 'failed', plans: 0, error: 'failed:simulated-single-shop-failure', entries: { 1: { planNumber: 1, status: 'failed', reason: 'simulated-single-shop-failure' } } },
  } } } });
  const spy = makeSpyDeps({});
  const clock = { ms: T0 };
  const runner = makeRunner(env, spy, clock);

  // 第 1 tick：敏敏（登录失效 blocked）与简尚（failed）都被重试并发布成功；瑾（unknown 条目）零重放。
  await runner.tick();
  assert.equal(byShop(spy, '敏敏高定私服').length, 1, '登录失效 blocked 必须重试');
  assert.equal(byShop(spy, '简尚衣橱优品店').length, 1, 'failed 必须重试');
  assert.equal(byShop(spy, '瑾漂亮潮流服饰').length, 0, 'unknown 疑似已发布条目绝不重放');
  const after = readJson(ledger).days[DATE].shops;
  assert.equal(after.min.entries[1].status, 'success');
  assert.equal(after.min.plans, 1);
  assert.equal(after.js.entries[1].status, 'success');
  assert.equal(after.jin.entries[1].status, 'unknown');

  // 第 2 tick：已满份，绝不重发。
  await runner.tick();
  assert.equal(byShop(spy, '敏敏高定私服').length, 1);
  assert.equal(byShop(spy, '简尚衣橱优品店').length, 1);
});

// ── R16/R16b：recoverShopDay 只读回读收敛（形状 2b）回归 ──────────────────────
// 2026-11-28 promo-readback-ledger：新精确 unknown reason（management-row-or-required-
// fields-timeout）+ 合法 catalogExhaustedPartial 短批 + 消费表遗留既往已结束历史确认。

const wf = require('./plan-workflow.cjs');
const RB_SHOP = SHOPS.find((s) => s.id === 'jianshang');
const RB_ACCOUNT = '980001';
const RB_PLAN_ID = '987654321098';
const RB_CID = 'cid-current-20261025';
const RB_NEW_REASON = 'management-row-or-required-fields-timeout';
const RB_OLD_REASON = 'management-identity-hydrate-timeout';
const RB_RUN_ID = 'plan-scheduler-2026-10-25-0123456789abcdef';

function rbFrozen(extra) {
  return Object.assign({
    confirmationId: RB_CID,
    planNumber: 1,
    runId: RB_RUN_ID,
    businessDate: DATE,
    accountId: RB_ACCOUNT,
    planName: '10月25日推广计划',
    roi: 15,
    dailyBudget: 300,
    commissionIncluded: false,
    directPay: false,
    boundAccounts: [RB_ACCOUNT],
    productIds: ['p1', 'p2', 'p3', 'p4', 'p5'],
    productsPerPlan: 5,
    catalogExhaustedPartial: true,
    disclosures: { migration: [], precheck: [], reviewFailed: [] },
  }, extra || {});
}

function rbHistPair(date, planNo, mh, account) {
  const mk = () => ({
    status: 'success',
    businessDate: date,
    runId: 'plan-scheduler-' + date + '-fedcba9876543210',
    planNumber: planNo,
    manifestHash: mh,
    ...(account != null ? { accountId: account } : {}),
  });
  return { init: mk(), fin: mk() };
}

// 构建形状 2b 全套 fixture：账本 unknown 条目（可注入 reason）+ day-state（published-success
// 只读回读升格）+ attempts（目标 CID + 可按表注入历史/异常记录）+ 独立发布面 + 稳定源哈希 deps。
function makeRecoveryEnv(entryReason, attemptsExtra, pricing = {}) {
  const env = makeEnv();
  env.writeCfg();
  const frozen = rbFrozen(pricing);
  const mh = wf.manifestHash(frozen);
  frozen.manifestHash = mh;
  writeJson(path.join(env.dataDir, 'ledger.json'), {
    version: 1,
    days: { [DATE]: { shops: {
      jianshang: { status: 'unknown', plans: 0, lastAt: 'keep', error: 'unknown:' + entryReason,
        entries: { 1: { planNumber: 1, status: 'unknown', reason: entryReason } } },
    } } },
  });
  const pubDir = path.join(env.root, 'pub');
  const stateFile = path.join(pubDir, 'day-state.json');
  const attemptsFile = path.join(pubDir, 'attempts.json');
  const publishedFile = path.join(pubDir, 'published-products.json');
  writeJson(stateFile, {
    businessDate: DATE, shop: RB_SHOP.name, accountId: RB_ACCOUNT,
    unknown: false, pending: false,
    active: { status: 'published-success', planNumber: 1, recoveredBy: 'scheduled-readback-recovery',
      authorizedBy: 'recurring-user-policy', actionTaken: false, planId: RB_PLAN_ID, frozen },
    plans: [{ planNumber: 1, status: 'success', planId: RB_PLAN_ID, manifestHash: mh }],
    manualUiPublicationFacts: [],
    firstPublishedPlan: { planId: RB_PLAN_ID },
  });
  const targetInit = { status: 'success', runId: RB_RUN_ID, businessDate: DATE, planNumber: 1, manifestHash: mh, accountId: RB_ACCOUNT, planName: frozen.planName };
  const targetFin = { ...targetInit };
  // 按表合并：历史/异常记录追加进对应表，目标 CID 条目始终保留。
  const extra = attemptsExtra || {};
  writeJson(attemptsFile, {
    consumed: Object.assign({ [RB_CID]: targetInit }, extra.consumed || {}),
    finalConsumed: Object.assign({ [RB_CID]: targetFin }, extra.finalConsumed || {}),
    reopenConsumed: Object.assign({}, extra.reopenConsumed || {}),
  });
  writeJson(publishedFile, { seededFrom: null, publishedIds: frozen.productIds, plans: [{ planId: RB_PLAN_ID, date: DATE }] });
  const spy = makeSpyDeps({});
  spy.deps.resolvePublisherPaths = () => ({ ok: true, paths: { stateFile, attemptsFile, publishedFile, seedFile: null }, accountId: RB_ACCOUNT });
  spy.deps.currentSourceHash = (...files) => {
    const h = crypto.createHash('sha256');
    for (const f of files.flat()) h.update(fs.readFileSync(f));
    return h.digest('hex');
  };
  const clock = { ms: T0 };
  const runner = makeRunner(env, spy, clock);
  return { env, spy, runner, mh, ledgerFile: path.join(env.dataDir, 'ledger.json') };
}

test('R16b：新精确 reason + 合法短批 + 既往两个已结束历史确认 → 收敛成功；两次幂等零重写', async () => {
  const h1 = rbHistPair('2026-10-23', 1, 'a'.repeat(64), RB_ACCOUNT);
  const h2 = rbHistPair('2026-10-24', 2, 'b'.repeat(64), RB_ACCOUNT);
  const fx = makeRecoveryEnv(RB_NEW_REASON, {
    consumed: { h1c: h1.init, h2c: h2.init },
    finalConsumed: { h1c: h1.fin, h2c: h2.fin },
  });
  const res = await fx.runner.recoverShopDay('jianshang', DATE);
  assert.strictEqual(res.ok, true, '应收敛成功: ' + JSON.stringify(res));
  assert.strictEqual(res.released, true);
  assert.strictEqual(res.method, 'readback-success-ledger-convergence');
  assert.strictEqual(res.planId, RB_PLAN_ID);
  assert.strictEqual(res.confirmationId, RB_CID);
  const led = readJson(fx.ledgerFile).days[DATE].shops.jianshang;
  const e = led.entries['1'];
  assert.strictEqual(e.status, 'success');
  assert.strictEqual(e.planId, RB_PLAN_ID);
  assert.strictEqual(e.confirmationId, RB_CID);
  assert.strictEqual(e.manifestHash, fx.mh);
  assert.strictEqual(e.reason, RB_NEW_REASON, '原 reason 必须原样保留');
  assert.strictEqual(e.convergedFrom, RB_NEW_REASON, 'convergedFrom 逐字记录原 reason');
  assert.strictEqual(e.recoveredBy, 'scheduled-readback-recovery');
  assert.strictEqual(led.plans, 1);
  assert.strictEqual(led.status, 'partial');
  assert.strictEqual(fx.spy.calls.runPlan.length, 0, '恢复零派发零浏览器');
  // 幂等重入：两次调用，第二次只读 no-op，账本字节不变。
  const before = fs.readFileSync(fx.ledgerFile, 'utf8');
  const res2 = await fx.runner.recoverShopDay('jianshang', DATE);
  assert.strictEqual(res2.ok, true);
  assert.strictEqual(res2.idempotent, true);
  assert.strictEqual(res2.released, false);
  assert.strictEqual(res2.reason, 'already-converged');
  assert.strictEqual(fs.readFileSync(fx.ledgerFile, 'utf8'), before, '幂等重入零改写');
  const res3 = await fx.runner.recoverShopDay('简尚衣橱优品店', DATE);
  assert.strictEqual(res3.ok, true);
  assert.strictEqual(res3.idempotent, true, '按店名重入同样幂等');
});

test('R16b：原精确 reason（management-identity-hydrate-timeout）仍可用且幂等', async () => {
  const h1 = rbHistPair('2026-10-23', 1, 'c'.repeat(64), null); // 历史项无账号字段（可选）同样允许
  const fx = makeRecoveryEnv(RB_OLD_REASON, {
    consumed: { old1: h1.init },
    finalConsumed: { old1: h1.fin },
  });
  const res = await fx.runner.recoverShopDay('jianshang', DATE);
  assert.strictEqual(res.ok, true, '原精确原因仍必须收敛: ' + JSON.stringify(res));
  const e = readJson(fx.ledgerFile).days[DATE].shops.jianshang.entries['1'];
  assert.strictEqual(e.convergedFrom, RB_OLD_REASON);
  assert.strictEqual(e.reason, RB_OLD_REASON);
  const res2 = await fx.runner.recoverShopDay('jianshang', DATE);
  assert.strictEqual(res2.ok, true);
  assert.strictEqual(res2.idempotent, true);
});

test('R16b：同日其它 CID / 无日期 / 不成对 / 未决 / 异店历史 / reopen 一律拒绝，账本原样', async t => {
  const cases = [
    { name: '同日其它成对 success CID', mut: { sameDay: rbHistPair(DATE, 1, 'd'.repeat(64), RB_ACCOUNT) } },
    { name: '历史项不成对（只存 initial）', mut: { consumedOnly: rbHistPair('2026-10-23', 1, 'e'.repeat(64), RB_ACCOUNT) } },
    { name: '历史项无日期', mut: { noDate: { init: { status: 'success', runId: 'plan-scheduler--fedcba9876543210', planNumber: 1, manifestHash: 'f'.repeat(64) }, fin: { status: 'success', planNumber: 1, manifestHash: 'f'.repeat(64) } } } },
    { name: '历史项非法日历日期（2026-02-30）', mut: { badDate: rbHistPair('2026-02-30', 1, '4'.repeat(64), RB_ACCOUNT) } },
    { name: '历史项未决（pending）', mut: { pending: { init: { status: 'pending', businessDate: '2026-10-23', runId: 'plan-scheduler-2026-10-23-fedcba9876543210', planNumber: 1, manifestHash: '1'.repeat(64) }, fin: { status: 'success', businessDate: '2026-10-23', runId: 'plan-scheduler-2026-10-23-fedcba9876543210', planNumber: 1, manifestHash: '1'.repeat(64) } } } },
    { name: '历史项异店账号', mut: { foreign: rbHistPair('2026-10-23', 1, '2'.repeat(64), '111111') } },
    { name: 'reopen 表任何 CID（含合法历史）', mut: { reopen: rbHistPair('2026-10-23', 1, '3'.repeat(64), RB_ACCOUNT) } },
  ];
  for (const c of cases) {
    await t.test(c.name, async () => {
      const extra = { consumed: {}, finalConsumed: {}, reopenConsumed: {} };
      if (c.mut.sameDay) { extra.consumed.x = c.mut.sameDay.init; extra.finalConsumed.x = c.mut.sameDay.fin; }
      if (c.mut.consumedOnly) { extra.consumed.u = c.mut.consumedOnly.init; }
      if (c.mut.noDate) { extra.consumed.nd = c.mut.noDate.init; extra.finalConsumed.nd = c.mut.noDate.fin; }
      if (c.mut.badDate) { extra.consumed.bd = c.mut.badDate.init; extra.finalConsumed.bd = c.mut.badDate.fin; }
      if (c.mut.pending) { extra.consumed.pd = c.mut.pending.init; extra.finalConsumed.pd = c.mut.pending.fin; }
      if (c.mut.foreign) { extra.consumed.fr = c.mut.foreign.init; extra.finalConsumed.fr = c.mut.foreign.fin; }
      if (c.mut.reopen) { extra.reopenConsumed.rp = c.mut.reopen.init; }
      const fx = makeRecoveryEnv(RB_NEW_REASON, extra);
      const res = await fx.runner.recoverShopDay('jianshang', DATE);
      assert.strictEqual(res.ok, false, '必须拒绝: ' + JSON.stringify(res));
      assert.match(String(res.reason), /^(recovery-readback-cross-cid-consumption|recovery-readback-reopen-consumption-present)/,
        '拒绝原因必须是既有精确门: ' + res.reason);
      const e = readJson(fx.ledgerFile).days[DATE].shops.jianshang.entries['1'];
      assert.strictEqual(e.status, 'unknown', '拒绝后条目必须保持原 unknown');
      assert.strictEqual(e.reason, RB_NEW_REASON);
      assert.strictEqual(fx.spy.calls.runPlan.length, 0);
    });
  }
  // 证据不足：unknown 条目携带两个精确原因之外的原因 → 不进入本支路（形状 3 能力缺失如实拒绝）。
  await t.test('非收敛原因的 unknown 不进入本支路', async () => {
    const fx = makeRecoveryEnv('some-other-unknown-reason');
    const res = await fx.runner.recoverShopDay('jianshang', DATE);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.reason, 'recovery-capability-unavailable');
    const e = readJson(fx.ledgerFile).days[DATE].shops.jianshang.entries['1'];
    assert.strictEqual(e.status, 'unknown');
    assert.strictEqual(fx.spy.calls.runPlan.length, 0);
  });
});

test('scheduled readback tick converges today, releases only a proven prior-day gate, and holds uncertainty', async t => {
  const publisher = require('./run-plans.cjs');

  const prior = '2026-10-24';
  const gate = 'read-only-recovery-required';
  const managementUrl = 'https://qianchuan.jinritemai.com/uni-prom/overall';
  const scenarios = [
    ...['later', 'duplicate-pages', 'drift', 'missing', 'sink-error', 'after-drift', 'failed', 'mismatch', 'open-error', 'total-drift', 'repeat-id', 'incomplete'].map(read => ({
      name: '敏敏旧日首份跨页 ' + read, minmin: true, date: prior, noFinal: true, read,
      expected: read === 'later' ? 'success' : 'unknown', publishes: read === 'later' ? 1 : 0,
    })),
    { name: 'prior-day identity timeout without a reopen table', date: prior, read: 'unique', omitReopen: true, reason: 'management-identity-hydrate-timeout', expected: 'success', publishes: 1 },
    { name: 'prior-day verified submission without optional reopen table', date: prior, read: 'unique', omitReopen: true, reason: 'management-row-read-failed', expected: 'success', publishes: 1 },
    { name: 'prior-day row timeout without a reopen table', date: prior, read: 'unique', omitReopen: true, expected: 'success', publishes: 1 },
    { name: 'same-day unreadable multi-page receipt verified with no resubmit', date: DATE, read:'unique', omitReopen:true, reason:'prior-scan-unreadable', expected:'success', publishes:0 },
    { name: 'same-day incomplete multi-page receipt verified without republishing', date: DATE, read:'unique', omitReopen:true, reason:'prior-incomplete', expected:'success', publishes:0 },
    { name: 'incomplete multi-page receipt still refuses duplicate rows', date: DATE, read:'duplicate', reason:'prior-incomplete', expected:'unknown', publishes:0 },
    { name: 'same-day row timeout without a reopen table', date: DATE, read: 'unique', omitReopen: true, expected: 'success' },
    { name: 'prior-day timeout still requires a unique row', date: prior, read: 'duplicate', omitReopen: true, expected: 'unknown' },
    { name: 'prior-day timeout rejects malformed reopen table', date: prior, read: 'unique', malformedReopen: true, expected: 'unknown' },
    { name: 'same-day unique row: records existing plan without submitting', date: DATE, read: 'unique', expected: 'success' },
    { name: 'prior-day unique row: only today’s new plan is dispatched', date: prior, read: 'unique', expected: 'success', publishes: 1 },
    { name: 'prior-day closure already persisted: restart releases without opening a page', date: prior, read: 'none', durable: true, expected: 'success', publishes: 1 },
    { name: 'duplicate row keeps same-day unknown', date: DATE, read: 'duplicate', expected: 'unknown' },
    { name: 'prior-day foreign live identity keeps today unknown', date: prior, read: 'foreign', expected: 'unknown' },
    { name: 'prior-day initial-only attempt closes with a positive row and no invented final consumption', date: prior, read: 'unique', noFinal: true, expected: 'success', publishes: 1 },
    { name: 'prior-day initial-only attempt stays held when the row does not prove publication', date: prior, read: 'invalid', noFinal: true, expected: 'unknown' },
    { name: 'a current-day published-store record prevents release after historical readback', date: prior, read: 'none', durable: true, todayPublished: true, expected: 'unknown' },
  ];
  for (const c of scenarios) {
    await t.test(c.name, async () => {
      const shop = { ...(c.minmin ? SHOPS.find(s => s.id === 'min') : RB_SHOP), accountId: null, plansPerShopPerDay: 1 };
      const env = makeEnv([shop]);
      env.writeCfg();
      const stateRoot = path.join(env.dataDir, 'publisher-state');
      const dir = path.join(stateRoot, 'shop-state', shop.name + '__' + RB_ACCOUNT);
      const { stateFile, attemptsFile, publishedFile } = {
        stateFile: path.join(dir, 'plan-publisher-state.json'),
        attemptsFile: path.join(dir, 'plan-publication-attempts.json'),
        publishedFile: path.join(dir, 'published-products.json'),
      };
      writeJson(path.join(dir, 'shop-identity.json'), { shop: shop.name, accountId: RB_ACCOUNT });
      const frozen = rbFrozen({
        businessDate: c.date, runId: 'plan-scheduler-' + c.date + '-0123456789abcdef',
        ...(c.minmin ? { roi: 13, productIds: ['p1'], productsPerPlan: 1 } : {}),
        nonce: 'fixture-nonce', commissionIncluded: true,
      });
      frozen.manifestHash = wf.manifestHash(frozen);
      const active = c.durable
        ? { status: 'published-success', planNumber: 1, frozen, planId: RB_PLAN_ID,
          recoveredBy: 'scheduled-readback-recovery', authorizedBy: 'recurring-user-policy', actionTaken: false }
        : { status: 'publish-unknown', planNumber: 1, frozen, authorizedBy: 'recurring-user-policy',
          reason: c.reason || (c.noFinal ? 'unknown-or-new-final-dialog' : RB_NEW_REASON) };
      const plan = { planNumber: 1, status: 'success', planId: RB_PLAN_ID, manifestHash: frozen.manifestHash };
      writeJson(stateFile, {
        businessDate: c.date, plans: c.durable ? [plan] : [], active,
        firstPublishedPlan: c.durable ? plan : null,
      });
      const consumed = { status: c.durable ? 'success' : 'unknown', runId: frozen.runId,
        businessDate: c.date, planNumber: 1, manifestHash: frozen.manifestHash };
      writeJson(attemptsFile, { consumed: { [RB_CID]: consumed }, finalConsumed: c.noFinal ? {} : { [RB_CID]: consumed }, ...(c.omitReopen ? {} : {reopenConsumed: c.malformedReopen ? [] : {}}) });
      const published = { publishedIds: c.durable ? frozen.productIds : [], plans: c.durable ? [{ planId: RB_PLAN_ID, date: c.date }] : [] };
      if (c.todayPublished) published.plans.push({ planId: '987654321099', date: DATE });
      writeJson(publishedFile, published);
      const reason = c.date === DATE ? (c.reason || RB_NEW_REASON) : gate;
      const at = new Date(T0).toISOString();
      const original = { status: 'unknown', plans: 0, lastAt: at, error: 'unknown:' + reason,
        entries: { 1: { planNumber: 1, status: 'unknown', reason, at } } };
      const ledgerFile = path.join(env.dataDir, 'ledger.json');
      writeJson(ledgerFile, { version: 1, days: { [DATE]: { shops: { [shop.id]: original } } } });
      const spy = makeSpyDeps();
      spy.deps.discoverAccount = async () => RB_ACCOUNT;
      spy.deps.proveSchedulerRelease = publisher.proveSchedulerReleaseProof;
      spy.deps.readDaySuccess = publisher.readDaySuccessForShop;
      spy.deps.resolvePublisherPaths = publisher.resolvePublisherStatePaths;
      spy.deps.currentSourceHash = publisher.currentPreOpenSourceHash;
      let opened = 0;
      const readAccountInPage = () => {};
      let page = 1;
      const tab = () => {}, rows = () => {}, pagination = () => {}, next = () => {};
      let snapshotRead = false;
      const pageId = () => page === 1 || c.read === 'repeat-id' ? '987654321097' : RB_PLAN_ID;
      const paging = { clickChengfangSubTab: () => tab, collectChengfangRowsInPage: rows,
        collectChengfangPaginationInPage: pagination, clickChengfangNextPageInPage: next };
      spy.deps.recoverPublicationReadback = (shopLike, date, options) =>
        publisher.recoverShopDayReadback(shopLike, date, { ...options, successManagementReadTimeoutMs: 5, readers: { ...(c.minmin ? paging : {}), readChengfangAccountInPage: readAccountInPage } });
      const runner = makeRunner(env, spy, { ms: T0 }, { readers: {
        openChengfangShop: async args => {
          opened++;
          assert.equal(args.readOnlyStatus, true);
          if (c.read === 'open-error') throw new Error('private-string');
          return { context: {}, target: { goto: async () => {}, evaluate: async (fn, name) => {
            if (c.minmin) {
              if (fn === tab) return { clicked: true, target: 'aurora-tab' };
              if (fn === next) { page++; return { clicked: true }; }
              if (fn === rows) return { rows: [{ id: c.read === 'after-drift' && snapshotRead ? RB_PLAN_ID : pageId() }] };
              if (fn === pagination) return { activePage: page, pageSize: 1,
                total: page === 2 && c.read === 'total-drift' ? 1 : 2, hasNext: page === 1 };
              if (fn === readAccountInPage && page === 2 && c.read === 'drift') return { accountId: '999999', url: managementUrl };
              if (fn === publisher.readManagementRowsInPage) {
                if (name.scan) snapshotRead = true;
                const hit = name.scan && c.read !== 'sink-error' && (c.read === 'duplicate-pages' || (page === 2 && c.read !== 'missing'));
                return { accountId: RB_ACCOUNT, ids: [pageId()],
                  controls: page === 1 ? { activeTab: '商品自选', start: '2026-12-10', end: '2026-12-16',
                    statusActive: false, searchActive: true, raw: 'private-string' } : { activeTab: 'private-string', start: '2026-02-30' },
                  rowCount: hit ? 1 : 0, rows: hit ? [{
                  planId: pageId(), planName: frozen.planName, productCount: 1, accountCount: 1,
                  roi: c.read === 'mismatch' ? 14 : 13, dailyBudget: 300, commissionIncluded: c.read === 'incomplete' ? null : true,
                  status: c.read === 'failed' ? '创建失败' : '已暂停',
                }] : [] };
              }
            }
            if (fn === readAccountInPage) return { accountId: c.read === 'foreign' ? '999999' : RB_ACCOUNT, url: managementUrl };
            assert.equal(fn, publisher.readManagementRowsInPage);
            assert.equal(name, frozen.planName);
            const row = { planName: name, planId: RB_PLAN_ID, productCount: 5, accountCount: 1,
              roi: 15, dailyBudget: 300, commissionIncluded: true, status: c.read === 'invalid' ? '创建失败' : '已暂停' };
            return { accountId: RB_ACCOUNT, rowCount: c.read === 'duplicate' ? 2 : 1, rows: [row] };
          } } };
        },
      } });
      const scanFile = path.join(env.dataDir, 'minmin-same-scan.jsonl');
      if (c.read === 'sink-error') fs.mkdirSync(scanFile, { recursive: true });
      await runner.tick();
      const rec = readJson(ledgerFile).days[DATE].shops[shop.id];
      assert.equal(opened, c.read === 'none' ? 0 : 1);
      assert.equal(rec.status, c.expected);
      assert.equal(spy.calls.runPlan.length, c.publishes || 0);
      if (!c.minmin || c.read === 'open-error') assert.equal(fs.existsSync(scanFile), false);
      if (c.minmin && c.read !== 'open-error' && c.read !== 'sink-error') {
        const rawScan = fs.readFileSync(scanFile, 'utf8');
        const scan = JSON.parse(rawScan);
        for (const secret of [RB_ACCOUNT, RB_PLAN_ID, '987654321097', frozen.planName, 'private-string', managementUrl])
          assert.equal(rawScan.includes(secret), false);
        assert.equal(scan.frozenNameSha256, crypto.createHash('sha256').update(frozen.planName).digest('hex'));
        assert.equal(scan.branch, 'aurora-tab');
        assert.equal(scan.settledIdentityMatch, true);
        assert.equal(scan.settledRouteMatch, true);
        assert.match(scan.scanId, /^[a-f0-9-]{36}$/);
        if (c.expected === 'unknown') assert.equal(scan.scanId, readJson(path.join(env.dataDir, 'minmin-recovery.jsonl')).scanId);
        const [first, second] = scan.pages;
        if (c.read === 'after-drift') {
          assert.equal(first.afterIdsMatch, false);
          assert.notEqual(first.after.idsSha256, first.idsSha256);
          assert.equal(first.snapshotIdsMatch, true);
        }
        if (c.read === 'drift') {
          assert.equal(second.identityMatch, false);
          assert.equal(second.exactHits, 'unknown');
        }
        if (c.read === 'missing') {
          assert.equal(scan.pages.length, 2);
          assert.equal(first.activeTab, '商品自选');
          assert.equal(first.covers20261210, true);
          assert.equal(first.statusActive, false);
          assert.equal(first.searchActive, true);
          assert.equal(second.activeTab, 'unknown');
          assert.equal(second.covers20261210, 'unknown');
          assert.notEqual(first.idsSha256, second.idsSha256);
          for (const [idx, item] of scan.pages.entries()) {
            assert.deepEqual([item.activePage, item.pageSize, item.total, item.rowCount, item.readableNames, item.exactHits],
              [idx + 1, 1, 2, 1, 1, 0]);
            assert.match(item.idsSha256, /^[a-f0-9]{64}$/);
            assert.equal(item.after.idsSha256, item.idsSha256);
            assert.equal(item.snapshotIdsSha256, item.idsSha256);
            for (const key of ['identityMatch', 'routeMatch', 'afterIdentityMatch', 'afterRouteMatch',
              'snapshotIdentityMatch', 'snapshotIdsMatch', 'afterIdsMatch']) assert.equal(item[key], true);
          }
        }
        if (c.read === 'later') assert.equal(second.exactHits, 1);
      }
      if (c.noFinal) assert.deepEqual(readJson(attemptsFile).finalConsumed, {});
      if (c.expected === 'unknown') {
        if (c.minmin) {
          const log = fs.readFileSync(path.join(env.dataDir, 'minmin-recovery.jsonl'), 'utf8');
          assert.doesNotMatch(log, /private-string/);
          const diag = JSON.parse(log);
          assert.equal(diag.code, ({ 'duplicate-pages': 'prior-duplicate', drift: 'prior-identity', missing: 'prior-no-row', 'sink-error': 'prior-no-row', 'after-drift': 'prior-pagination',
            failed: 'status=创建失败', mismatch: 'field-mismatch', 'open-error': 'other', 'total-drift': 'prior-pagination',
            'repeat-id': 'prior-id-drift', incomplete: 'prior-incomplete' })[c.read]);
          if (c.read === 'open-error') assert.equal(diag.phase, 'open');
          assert.equal(readJson(attemptsFile).consumed[RB_CID].status, 'unknown');
          assert.deepEqual(readJson(publishedFile), published);
        }
        if (c.malformedReopen) {
          assert.match(rec.error, /day-success-attempts-corrupt/);
          assert.deepEqual(rec.entries, original.entries);
        } else assert.deepEqual(rec, original);
        assert.deepEqual(readJson(stateFile).active, active);
      } else if (c.date === DATE) {
        assert.equal(rec.entries[1].planId, RB_PLAN_ID);
        assert.equal(rec.entries[1].recoveredBy, 'scheduled-readback-recovery');
      } else {
        assert.equal(rec.releasedFrom.entries[1].reason, gate);
        assert.equal(rec.releasedFrom.releaseProof.priorReadbackDate, prior);
        assert.equal(readJson(stateFile).businessDate, prior);
      }
      if (c.expected === 'success') {
        await runner.tick();
        assert.equal(opened, c.read === 'none' ? 0 : 1);
        assert.equal(spy.calls.runPlan.length, c.publishes || 0);
      }
    });
  }
});

test('敏敏分页快照只认可见的精确语义名，缺名拒绝', () => {
  const vm = require('node:vm');
  const read = require('./run-plans.cjs').readManagementRowsInPage;
  const visible = { getBoundingClientRect: () => ({ width: 1, height: 1 }) };
  const nav = { ...visible, innerText: 'ID：123456789' };
  const name = { ...visible, innerText: '合成计划', closest: () => cell };
  const cell = { ...visible, innerText: '合成计划 1 商品 1 抖音号', querySelectorAll: () => [name] };
  const row = { ...visible, getAttribute: () => '123456789012',
    innerText: cell.innerText + ' ROI 13 日预算 300 元 含达人佣金出价 已暂停', querySelectorAll: () => [cell] };
  const probe = vm.runInNewContext('(' + read.toString() + ')', {
    document: { querySelectorAll: sel => sel.startsWith('tr') ? [row] : [nav] },
    getComputedStyle: () => ({ visibility: 'visible' }),
  });
  const result = probe({ scan: true, name: '合成计划' });
  assert.equal(result.accountId, '123456789');
  assert.equal(result.ids[0], '123456789012');
  assert.equal(result.rows[0].productCount, 1);
  assert.equal(result.rows[0].status, '已暂停');
  assert.equal(probe({ scan: true, name: '合成' }).rowCount, 0);
  cell.querySelectorAll = () => [];
  assert.throws(() => probe({ scan: true, name: '合成计划' }), /scan-name-unreadable/);
});

test('敏敏同页控件只返回状态与日期，控件异常不影响精确匹配', () => {
  const read = require('./run-plans.cjs').readManagementRowsInPage;
  const el = props => ({ getBoundingClientRect: () => ({ width: 1, height: 1 }),
    getAttribute: () => null, matches: () => false, closest: () => null, ...props });
  const inputs = [el({ placeholder: '开始日期', value: '2026/12/01' }),
    el({ placeholder: '结束日期', value: '2026-12-09' }), el({ placeholder: '计划名称', value: 'private-string' })];
  let broken = false;
  const document = { querySelectorAll(sel) {
    if (sel.startsWith('[role="tab"]')) {
      if (broken) throw Error('private-string');
      return [el({ innerText: '全店托管加速新品爆发' })];
    }
    if (sel === 'input') return inputs;
    if (sel.startsWith('[aria-label="计划状态"]')) return [el({ getAttribute: () => '计划状态',
      querySelector: () => el({ innerText: '已暂停' }) })];
    return [];
  } };
  const probe = require('node:vm').runInNewContext('(' + read.toString() + ')',
    { document, getComputedStyle: () => ({ visibility: 'visible' }) });
  const scan = () => probe({ scan: true, name: '合成计划' });
  assert.deepEqual(JSON.parse(JSON.stringify(scan().controls)), { activeTab: '全店托管',
    start: '2026-12-01', end: '2026-12-09', statusActive: true, searchActive: true });
  assert.equal(probe('合成计划').controls, undefined);
  broken = true;
  assert.equal(scan().rowCount, 0);
});

test('全局选品数在巡查重建店铺后传入每次自动派发，保留 ROI 和预算', async () => {
  const env = makeEnv();
  env.writeCfg({ productsPerPlan: 10, plansPerShopPerDay: 1 });
  const spy = makeSpyDeps({});
  await makeRunner(env, spy, { ms: T0 }).tick();
  assert.strictEqual(spy.calls.runPlan.length, SHOPS.length);
  for (const c of spy.calls.runPlan) {
    assert.strictEqual(c.productsPerPlan, 10);
    assert.equal(c.useSuggestedRoi,true);
    assert.strictEqual(c.roi, c.shop === '敏敏高定私服' ? 13 : 15);
    assert.strictEqual(c.dailyBudget, 300);
  }
  for (const productsPerPlan of [0, 31, 1.5, '10']) {
    env.writeCfg({ productsPerPlan });
    assert.strictEqual(RUNNER.readDailyConfig(env.cfgFile).ok, false);
  }
});

test('发布后回读失败仅按精确原因核销已验证的成功记录，零派发', async () => {
  for (const reason of ['management-row-read-failed', 'management-row-read-failed-extra', 'prior-incomplete', 'prior-incomplete-extra']) {
    const fx = makeRecoveryEnv(reason, {});
    const result = await fx.runner.recoverShopDay('jianshang', DATE);
    assert.equal(result.ok, ['management-row-read-failed','prior-incomplete'].includes(reason), JSON.stringify(result));
    assert.equal(fx.spy.calls.runPlan.length, 0);
  }
});

test('同日第 2 条回读要与第 1 条各自的计划和确认记录对应', async () => {
  for (const drift of [false,true]) {
    const reason = 'management-row-read-failed';
    const fx = makeRecoveryEnv(reason);
    const paths = fx.spy.deps.resolvePublisherPaths().paths;
    const state = readJson(paths.stateFile), ledger = readJson(fx.ledgerFile);
    const firstId = '987654321012', priorHash = 'a'.repeat(64);
    const first = { planId:firstId, status:'success', planNumber:1, manifestHash:priorHash };
    const rec = ledger.days[DATE].shops.jianshang;
    rec.plans = 1;
    rec.entries = {1:{...first,recoveredBy:'scheduled-readback-recovery',convergedFrom:reason,confirmationId:'first'},2:{planNumber:2,status:'unknown',reason}};
    writeJson(fx.ledgerFile,ledger);
    const f = state.active.frozen;
    f.planNumber = state.active.planNumber = 2;
    f.manifestHash = wf.manifestHash(f);
    state.firstPublishedPlan = first;
    state.plans = [first,{planId:RB_PLAN_ID, status:'success',planNumber:2,manifestHash:f.manifestHash}];
    writeJson(paths.stateFile,state);
    const pair = rbHistPair(DATE,1,drift ? 'b'.repeat(64) : priorHash,RB_ACCOUNT);
    const attempts = readJson(paths.attemptsFile);
    for (const table of [attempts.consumed,attempts.finalConsumed]) {
      Object.assign(table[RB_CID],{planNumber:2,manifestHash:f.manifestHash});
      table.first = pair.init;
    }
    writeJson(paths.attemptsFile,attempts);
    const pub = readJson(paths.publishedFile);
    pub.plans.push({planId:firstId,date:DATE});
    writeJson(paths.publishedFile,pub);
    const result = await fx.runner.recoverShopDay('jianshang',DATE);
    assert.equal(result.ok,!drift,JSON.stringify(result));
    if (!drift) assert.equal((await fx.runner.recoverShopDay('jianshang',DATE)).idempotent,true);
    assert.equal(fx.spy.calls.runPlan.length,0);
  }
});

test('昨日有平台拒绝记录，仅在旧账和独立发布清单都证明后续成功时核对今日结果', async () => {
  for (const valid of [true,false]) {
    const date='2026-10-24', replacement='987654321099';
    const frozen=rbFrozen({confirmationId:'prev',businessDate:date,runId:'plan-scheduler-'+date+'-fedcba9876543210'});
    frozen.manifestHash=wf.manifestHash(frozen);
    const fact={reason:'发布失败',sha:'a'.repeat(64),active:{frozen},at:date+'T00:00:00Z',scan:{total:1,seen:1,hits:[]}};
    const rejected={...rbHistPair(date,1,frozen.manifestHash,RB_ACCOUNT).init,status:'failed',priorStatus:'unknown',platformRefusal:fact};
    const fx=makeRecoveryEnv('management-row-read-failed',{consumed:{prev:rejected},finalConsumed:{prev:rejected}});
    const ledger=readJson(fx.ledgerFile);
    ledger.days[date]={shops:{jianshang:{platformRefusals:{prev:fact},entries:{1:{planId:replacement,status:'success',at:date+'T01:00:00Z'}}}}};
    writeJson(fx.ledgerFile,ledger);
    const {publishedFile}=fx.spy.deps.resolvePublisherPaths().paths;
    const pub=readJson(publishedFile);
    if(valid) pub.plans.push({planId:replacement,date});
    writeJson(publishedFile,pub);
    const result=await fx.runner.recoverShopDay('jianshang',DATE);
    assert.equal(result.ok,valid,JSON.stringify(result));
    assert.equal(fx.spy.calls.runPlan.length,0);
  }
});

test('跨日回读保留原隔离记录，仅允许同店且商品完全不交叉', async () => {
  for (const overlap of [true,false]) {
    const prior='2026-10-23';
    const frozen=rbFrozen({confirmationId:'archived',businessDate:prior,runId:'plan-scheduler-'+prior+'-fedcba9876543210',
      productIds:[overlap?'p1':'old']});
    frozen.manifestHash=wf.manifestHash(frozen);
    const original={...rbHistPair(prior,1,frozen.manifestHash,RB_ACCOUNT).init,status:'unknown'};
    const archived={...original,status:'expired-unresolved',quarantine:{date:'2026-10-24',account:RB_ACCOUNT,original,active:{frozen}}};
    const fx=makeRecoveryEnv('management-row-read-failed',{consumed:{archived}});
    const result=await fx.runner.recoverShopDay('jianshang',DATE);
    assert.equal(result.ok,!overlap,JSON.stringify(result));
    assert.deepEqual(readJson(fx.spy.deps.resolvePublisherPaths().paths.attemptsFile).consumed.archived,archived);
    assert.equal(fx.spy.calls.runPlan.length,0);
  }
});

test('建议出价回读按原清单核验，不用跑动目标替换原价', async()=>{
  for(const [pricing,ok] of [[{roi:4.43,roiSource:'platform-24h'},true],[{roi:4.43},false],[{roi:0,roiSource:'platform-24h'},false]]) {
    const fx=makeRecoveryEnv(RB_NEW_REASON,{},pricing);
    const r=await fx.runner.recoverShopDay('jianshang',DATE);
    assert.equal(r.ok,ok,JSON.stringify(r));
    assert.equal(fx.spy.calls.runPlan.length,0);
  }
});

test('已暂停店未确认单份暂停前停止派发并登记复核，其它店不受影响', async () => {
  const env=makeEnv();
  env.writeCfg();
  const spy=makeSpyDeps({});
  const clock={ms:T0};
  const flightDir=path.join(env.root,'flight');
  const {EnableFlight}=require('../src/engine/enable-flight');
  const f=new EnableFlight(flightDir,()=>clock.ms);
  f.init();
  const runner=makeRunner(env,spy,clock,{flightDir});
  f.confirmPause('jin',f.pause('jin'));
  await runner.tick();
  assert.equal(byShop(spy,'瑾漂亮潮流服饰').length,1);
  assert.deepEqual(f.reviews().map(x=>x.shop),['jin']);
  assert.equal(byShop(spy,'敏敏高定私服').length,3);
  await runner.tick();
  assert.equal(byShop(spy,'瑾漂亮潮流服饰').length,1);
  const review=f.reviews()[0];f.reviewed(review.shop,review.token);
  await runner.tick();
  assert.equal(byShop(spy,'瑾漂亮潮流服饰').length,2);
  const r=realScheduler.loadLedger(runner.ledgerFile).days[realScheduler.shanghaiParts(T0).date].shops.jin;
  assert.equal(r.plans,2);
  assert.equal(r.entries[1].status,'success');
  assert.equal(r.entries[2].status,'success');
});

test('首页恢复入口重读同店保护状态，当天暂停可发布，跨日、换账号、停用时不再导航',async()=>{
  const env=makeEnv(),clock={ms:T0},flightDir=path.join(env.root,'flight');
  const f=new (require('../src/engine/enable-flight').EnableFlight)(flightDir,()=>clock.ms);
  f.init();env.writeCfg();
  const runner=makeRunner(env,makeSpyDeps({}),clock,{flightDir,readers:{openChengfangShop:a=>a}});
  const accountId='1880000000000001';
  const args=await runner.openShop({shopCfg:{...SHOPS[1],accountId}});
  const get=args.publisherManagementUrl;
  assert.equal(get(),require('./shop-profile.cjs').managementUrlFor({accountId}));
  env.writeCfg({enabled:false});assert.equal(get(),null);
  env.writeCfg({shops:[{...SHOPS[1],accountId:'1234567890123456'}]});assert.equal(get(),null);
  env.writeCfg();clock.ms+=86400000;assert.equal(get(),null);clock.ms=T0;
  f.confirmPause('min',f.pause('min'));assert.equal(get(),require('./shop-profile.cjs').managementUrlFor({accountId}));
});

test('历史隔离不能误封同店新日未提交份，也不能释放旧份、错号、篡改、已有提交',()=>{
  const {proveNoPublicationPreOpen:prove}=require('./run-plans.cjs');
  const root=tmpRoot(),state=path.join(root,'state'),attempts=path.join(root,'attempts');
  const prior='2026-10-23';
  const frozen=rbFrozen({confirmationId:'archived',businessDate:prior,runId:'plan-scheduler-'+prior+'-fedcba9876543210',productIds:['old']});
  frozen.manifestHash=wf.manifestHash(frozen);
  const original={...rbHistPair(prior,1,frozen.manifestHash,RB_ACCOUNT).init,status:'unknown'};
  const archived={...original,status:'expired-unresolved',quarantine:{date:'2026-10-24',account:RB_ACCOUNT,original,active:{frozen}}};
  const data={consumed:{archived}};
  const scope={shop:'fixture',accountId:RB_ACCOUNT,runId:RB_RUN_ID,planNumber:2};
  writeJson(state,{businessDate:DATE,plans:[{planNumber:1,status:'success'}]});
  writeJson(attempts,data);
  const check=(over={})=>prove(state,attempts,DATE,{...scope,...over}).ok;
  assert.equal(check(),true);
  assert.deepEqual(readJson(attempts),data);
  for(const over of [{planNumber:1},{accountId:'123456'},{runId:frozen.runId},{runId:null},{planNumber:null}])assert.equal(check(over),false);
  for(const mutate of [
    a=>a.consumed.archived.quarantine.date='2026-10-26',
    a=>a.consumed.archived.quarantine.active.frozen.productIds=['changed'],
    a=>a.consumed.archived.quarantine.original.planNumber=3,
    a=>a.consumed.archived.quarantine.original.status='success',
    a=>a.finalConsumed={archived:original},
    a=>a.consumed.current={...original,planNumber:2,businessDate:DATE},
  ]){
    const copy=structuredClone(data);mutate(copy);writeJson(attempts,copy);assert.equal(check(),false);
  }
});

test('已超标店逐份确认暂停，最后一份核验失败保留成功回执且不重新提交',async()=>{
  const env=makeEnv();env.writeCfg();
  const spy=makeSpyDeps({}),clock={ms:T0},flightDir=path.join(env.root,'flight');
  const f=new (require('../src/engine/enable-flight').EnableFlight)(flightDir,()=>clock.ms);
  f.init();f.confirmPause('jin',f.pause('jin'));
  const events=[],run=spy.deps.runPlan;
  spy.deps.runPlan=async(b,o)=>{
    const r=await run(b,o);
    if (b.shop==='瑾漂亮潮流服饰') {
      assert.equal(typeof o.checkPublishedPause,'function');
      events.push('publish'+o.planNumber);
      await new Promise(resolve=>setImmediate(resolve));
      events.push('pause'+o.planNumber);
      r.postPublishPause={planId:r.planId,confirmed:o.planNumber!==3};
    }
    return r;
  };
  const runner=makeRunner(env,spy,clock,{flightDir});
  await runner.tick();await runner.tick();
  assert.deepEqual(events,['publish1','pause1','publish2','pause2','publish3','pause3']);
  const r=realScheduler.loadLedger(runner.ledgerFile).days[realScheduler.shanghaiParts(T0).date].shops.jin;
  assert.equal(r.plans,3);assert.equal(r.entries[3].status,'success');
  assert.equal(r.entries[3].postPublishPause.confirmed,false);
  assert.deepEqual(f.reviews().map(x=>x.shop),['jin']);
});
test('开启与提交前取消重叠，只有同店同日完整零消费证据可纠正未知',async()=>{
 const env=makeEnv(),spy=makeSpyDeps({}),date=realScheduler.shanghaiParts(T0).date;
 env.writeCfg();
 const reason='scheduled-policy-drift-before-initial:shop-missing-from-current-config';
 const fact={status:'preparationClosed',phase:'preparing',runId:'plan-scheduler-'+date+'-abcdefabcdefabcd',shop:SHOPS[2].name,
  accountId:SHOPS[2].accountId,businessDate:date,planNumber:1,closedAt:new Date(T0-300).toISOString(),source:'scheduled-policy-cancel-before-initial',reason,
  zeroConsumptionProof:{initialConsumptions:0,finalConsumptions:0,reopenConsumptions:0,manualUnresolved:0,plansContainsNumber:false,confirmationConsumptionsRecorded:false},
  policyCancel:{kind:'pre-initial-policy-cancel',frozenDisposition:{clicked:false,consumed:false,confirmationId:'cid',manifestHash:'hash',businessDate:date,planNumber:1}}};
 spy.deps.recoverLocalPreparation=async(s,d,o)=>({ok:true,alreadyClosed:o.existingClosureOnly,status:fact.status,preparationClosure:fact,sourceHash:'a'.repeat(64)});
 spy.deps.currentSourceHash=()=> 'a'.repeat(64);
 const r=makeRunner(env,spy,{ms:T0});
 writeJson(r.ledgerFile,{days:{[date]:{shops:{jianshang:{plans:0,status:'unknown',entries:{1:{planNumber:1,status:'unknown',at:new Date(T0).toISOString(),reason}}}}}}});
 const recover=()=>r.recoverShopDay('jianshang',date);
 const before=fs.readFileSync(r.ledgerFile,'utf8');
 fact.policyCancel.frozenDisposition.clicked=true;assert.equal((await recover()).ok,false);
 fact.policyCancel.frozenDisposition.clicked=false;fact.zeroConsumptionProof.initialConsumptions=1;
 assert.equal((await recover()).ok,false);assert.equal(fs.readFileSync(r.ledgerFile,'utf8'),before);
 fact.zeroConsumptionProof.initialConsumptions=0;
 const result=await recover();assert.equal(result.ok,true,result.reason);assert.equal(result.rec.entries[1].status,'preparation-stopped');
 assert.equal(spy.calls.runPlan.length,0);
});

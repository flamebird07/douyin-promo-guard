'use strict';

/**
 * 推广值守 —— 3443 电商助手「推广值守」Tab 的后端调度服务（2026-09-15 接入真实操作模式）。
 *
 * 用户规则（唯一目标）：
 *   1) 每天 00:05 后检查当天是否暂停，暂停才作为当天首次开启（全店托管 + 商品自选，含昨日暂停的全部计划）；已开启零点击记完成；00:00–00:04:59 不强制开启；
 *   2) 08:00 后每 30 分钟检查：当天「账户整体消耗」÷ 当天「全店订单数」**严格超过** 1 元/单
 *      （整数分判定：费用分 > 订单数×100，恰好相等不暂停）时暂停乘方；
 *   3) 绝不删除广告；
 *   4) 界面日志必须包含：开启、判断数据、暂停、重试、回读、失败原因。
 *
 * 实现要点：
 * - **不重新实现业务逻辑**：本模块只做「进程内装配 + 日志转译 + HTTP 暴露」。
 *   调度、门槛、乘方读写、回读核验、有限重试全部复用推广控制项目已验证的
 *   `src/engine/monitor.js`（Monitor）、`src/engine/chengfang-runner.js`、
 *   `src/engine/chengfang-executor.js`。这样 3443 与 CLI 使用同一份经过测试的链路，
 *   不会出现"两份实现互相漂移"。
 * - 真实执行的最终开关仍在推广控制 `config.json`：
 *   `execution.realMode` + `monitor.chengfang.pauseEnabled` / `enableEnabled`
 *   （fail-closed：任一不满足即不会发出真实广告操作，日志会如实说明被哪一道门槛拦住）。
 *   本模块**不提供**任何绕过这些门槛的入口。
 * - 调度在 3443 进程内（Monitor 的 `_intervalLoop`，setTimeout 链），不依赖浏览器 Tab；
 *   刷新/切换 Tab/关闭页面既不重复启动也不停止后台值守；多页面观察同一实例。
 * - 重启语义（2026-10-09 客户要求）：服务启动时 watchDrill.boot() 自动启动推广值守一次（幂等；本次运行中人工停止后页面重开不恢复，下一次服务启动再次自动启动）；日志有界持久化到 JSONL。
 * - 日志安全：绝不记录 Cookie/令牌/敏感请求参数；统一 scrubbing；单行上限 2000 字符。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 推广控制主项目根目录解析：优先环境变量；再按部署位置探测（本文件位于
// bill-manager/ 且与 douyin-promo-guard 为兄弟目录）；最后按公开仓库内相对位置
// （integrations/bill-manager 向上两级 = 仓库根）探测，使公开仓库中的副本在
// 任意机器上都能装配同一份生产模块（不依赖本机绝对路径）。
function resolvePromoGuardDir() {
  const candidates = [
    process.env.PROMO_GUARD_DIR,
    path.join(__dirname, '..', 'douyin-promo-guard'),
    // 本副本位于 <仓库根>/integrations/bill-manager/ 时，向上两级即仓库根
    path.join(__dirname, '..', '..'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, 'src/engine/monitor.js'))) return c; } catch (_) { /* 探测失败换下一个 */ }
  }
  return candidates[0];
}
const PROMO_GUARD_DIR = resolvePromoGuardDir();
const promo = (rel) => require(path.join(PROMO_GUARD_DIR, rel));

const { shanghaiDate, shanghaiClockText } = promo('src/lib/time.js');
const { centsToYuan } = promo('src/lib/money.js');
const { compactUrls } = promo('src/lib/log.js');

const STATUS_TEXT = {
  idle: '未启动',
  reading: '检查中',
  waiting: '等待下一轮',
  waiting08: '等待下一轮',
  waiting_window: '等待每日窗口',
  enable_window: '每日开启中',
  failed: '检查失败',
  stopped: '已停止',
  blocked: '已阻塞',
};

// ── 敏感信息 scrubbing（与 server.js 同策略；日志永不写 Cookie 值）────────────
// 值匹配要求"不是中文开头"，避免把「Cookie 过期」这类正常说明文本整段吞掉。
// 2026-09-21：附带压缩超长 URL（千川管理页带大量 utm/埋点参数，单条可达数千字符）。
function scrub(msg) {
  let s = typeof msg === 'string' ? msg : String(msg);
  s = s
    .replace(/((?:cookie|token|secret|password|passwd|pwd|app_secret|api_key|apikey|sessionid|session_id)[=:\s"']+)(?![\u4e00-\u9fff])([^\s"',}{]{6,})/gi, '$1***')
    .replace(/(Bearer\s+)(?![\u4e00-\u9fff])[^\s]{20,}/gi, '$1***');
  s = compactUrls(s);
  return s.replace(/[\r]/g, '').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '').slice(0, 2000);
}

/**
 * 递归脱敏：对象/数组/错误/嵌套结构中的所有字符串均经 scrub。
 * 保留 `***` 标记；原始 Cookie/token/secret 值不得出现在任何展示或持久化出口。
 */
function scrubDeep(value, seen) {
  if (value == null) return value;
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: scrub(value.name), message: scrub(value.message), stack: scrub(value.stack || '') };
  }
  const guard = seen || new WeakSet();
  if (typeof value === 'object') {
    if (guard.has(value)) return '[circular]';
    guard.add(value);
    try {
      // 路径式循环检测（2026-09-24）：处理完即移出 guard——共享引用（如快照中
      // st.adState 与 st.shopRows[0].adState 为同一对象）各自得到一份脱敏副本，
      // 不再被误判成 [circular]；只有真正的环（祖先路径上再次遇到）才标记。
      if (Array.isArray(value)) {
        return value.map((v) => scrubDeep(v, guard));
      }
      const out = {};
      for (const k of Object.keys(value)) {
        out[k] = scrubDeep(value[k], guard);
      }
      return out;
    } finally {
      guard.delete(value);
    }
  }
  return scrub(String(value));
}

/**
 * 从今日暂停批次与每日开启记录推导广告当前开/关（2026-09-21 页面主信息）。
 * 多店铺：按 shopId 过滤开启相位记录，保持平台/店铺对应关系。
 * 依据是**本系统的执行记录**：最近一次回读确认的全量暂停 → 已暂停；其后若每日开启
 * 成功（跨日 07:00）→ 投放中；均无记录 → 未知。人工在千川端的开关不在此感知范围内
 * （下一轮巡查/批次回读会重新核对）。导出供测试直接覆盖各分支。
 * 注意：推广广告控制仅针对抖店（douyin）；拼多多店铺可出现在商品分析列表，但不参与广告控制。
 */
function deriveAdState(status, shop) {
  const b = shop && shop.batchToday;
  const pausedAt = b && b.allPausedConfirmed === true ? (b.lastBatchAt || null) : null;
  let enabledAt = null;
  let enabledTs = -Infinity;
  const shopId = shop && (shop.id || shop.shopId);
  for (const it of (status && status.monitor && status.monitor.enablePhaseToday) || []) {
    if (shopId && it.shopId && it.shopId !== shopId) continue;
    const r = it.record || {};
    if (r.status === 'success' && r.at) {
      const t = Date.parse(r.at);
      if (!Number.isNaN(t) && t > enabledTs) { enabledTs = t; enabledAt = r.at; }
    }
  }
  if (shop && shop.lastAdState) {
    // mixed 只作过渡观测，不是完成态：界面文案必须带待收敛/重新判定/重试中，不得显示为一次成功
    // on 的页面当前状态文案统一为“投放中”（“开启”是动作词；与历史推导分支一致，2026-11-05）
    const map = { on: { on: true, note: '投放中' }, off: { on: false, note: '暂停' }, mixed: { on: null, note: '混合（待收敛，非完成态）' }, unknown: { on: null, note: '未知' } };
    const m = map[shop.lastAdState] || map.unknown;
    // 展示时间必须与当前状态同源且仅有状态证据：只读观测优先，其次动作确认。
    // 无 adStateObservedAt / adStateConfirmedAt 时 at=null；不得用费用/订单采集时间（lastDataAt）冒充。
    const at = shop.adStateObservedAt || shop.adStateConfirmedAt || null;
    const evidenceKind = shop.adStateObservedAt ? 'read_only'
      : (shop.adStateConfirmedAt ? 'action_confirm' : null);
    const rec = shop.mixedReconcile || null;
    return {
      on: m.on,
      at,
      note: rec && rec.reconcileText && shop.lastAdState === 'mixed'
        ? `混合（${rec.reconcileText}，非完成态）` : m.note,
      state: shop.lastAdState,
      // mixed 永不作为完成态；完成只认 on/off 且由全量回读确认
      isCompletion: shop.lastAdState === 'on' || shop.lastAdState === 'off',
      reconcileState: rec ? rec.reconcileState : null,
      reconcileText: rec ? rec.reconcileText : null,
      unknownBlock: rec ? rec.unknownBlock === true : false,
      confirmedAt: shop.adStateConfirmedAt || null,
      observedAt: shop.adStateObservedAt || null,
      evidenceKind,
    };
  }
  const pt = pausedAt ? Date.parse(pausedAt) : NaN;
  const et = enabledAt ? Date.parse(enabledAt) : NaN;
  if (pausedAt && !Number.isNaN(pt) && (Number.isNaN(et) || pt >= et)) {
    return { on: false, at: pausedAt, note: '已暂停', state: 'off' };
  }
  if (enabledAt && !Number.isNaN(et)) return { on: true, at: enabledAt, note: '投放中', state: 'on' };
  return { on: null, at: null, note: '未知', state: 'unknown' };
}

/**
 * 多店铺快照行：每店独立 { id, displayName, platform, adState, ... }。
 * 推广广告控制仅抖店；拼多多行 adControl=false，界面不得假装支持广告开关。
 */
function buildShopRows(status) {
  const shops = (status && status.shops) || [];
  return shops
    .filter((s) => s && s.deleted !== true)
    .map((s) => {
      const ad = deriveAdState(status, s);
      const platform = s.platform || 'douyin';
      return {
        id: s.id,
        name: s.name || s.id,
        displayName: s.displayName || s.name || s.id,
        platform,
        platformLabel: platform === 'pinduoduo' ? '拼多多' : '抖店',
        // 推广广告控制仅抖店
        adControl: platform !== 'pinduoduo',
        adState: ad,
        lastDataAt: s.lastDataAt || (s.today && s.today.fetchedAt) || null,
        costCents: s.today && s.today.costCents != null ? s.today.costCents : null,
        orders: s.today && s.today.orders != null ? s.today.orders : null,
        // 千川可用余额（2026-09-27，账户级只读展示字段；null=本轮未读到，界面显示"未知"）
        balanceCents: s.today && s.today.balanceCents != null ? s.today.balanceCents : null,
        balanceAt: s.today && s.today.balanceAt ? s.today.balanceAt : null,
        // 余额终态与在途刷新（2026-10-31 竞态修正）：透传引擎字段，界面区分
        // ok/error/missing/skipped 与「本轮刷新中」，不再把陈旧/半成品读数当新读数。
        balanceStatus: s.today && s.today.balanceStatus ? s.today.balanceStatus : null,
        balanceReason: s.today && s.today.balanceReason ? scrub(String(s.today.balanceReason)) : null,
        refreshing: s.today && s.today.refreshing === true,
        thresholdCents: s.thresholdCents != null ? s.thresholdCents : null,
        // 账户身份状态（2026-09-25 阶段 6）：界面据此显示"待身份核验/已阻止"
        identityPending: s.identityPending === true,
        identityNote: s.identityNote ? scrub(String(s.identityNote)) : null,
        // 展示结构一律递归脱敏（today.blockedReason / today.reason / lastError / batchToday…）
        lastError: s.lastError ? scrub(String(s.lastError)) : null,
        today: s.today ? scrubDeep(s.today) : null,
        batchToday: s.batchToday ? scrubDeep(s.batchToday) : null,
      };
    });
}

function createWatchDrill(opts = {}) {
  const logLimit = opts.logLimit || 800;

  const drill = {
    shopName: opts.shopName || '—',
    shops: [],
    // 兼容字段：不再有"强制只读演练"语义（2026-09-15 起接入真实操作模式）
    realMode: false,
    state: {
      running: false,
      status: 'idle',
      roundNo: 0,
      startedAt: null,
      stoppedAt: null,
      lastCheckAt: null,
      nextRunAt: null,
      lastError: null,
      lastRound: null,       // 转译后的最近一轮（兼容；多店用 lastRounds）
      shopRows: [],          // 多店铺紧凑行
      lastRounds: {},        // shopId -> 最近一轮
      gates: null,           // 真实执行门槛快照（界面必须让用户看到是否真的会操作广告）
      enableTask: null,      // 独立每日开启任务状态（与 running 完全分离的生命周期）
      polling: null,         // 落地确认/回读的实际生效轮询配置（与执行器同源）
      cookieWriteback: null, // 最近一次会话 Cookie 回写结果（仅元信息，不含任何 Cookie 值）
      phase: null,           // Monitor 调度相位
      windowBlockReason: null,
      enablePhaseToday: [],
      shopDiscovery: null,   // 运行期店铺发现结果（含落盘成功/待重试；第 13 阶段补验证）
    },
    _logs: [],
    _seq: 0,
    _persistFile: opts.persistFile || null,
    _now: opts.nowFn || (() => Date.now()),
    _monitor: null,
    _unsubscribe: null,
    _config: opts.config || null,   // 只读配置缓存（供首次启动前展示真实模式）
    // ── 增量游标（2026-09-15 修复第 1 项）──────────────────────────────
    // 旧行为：`_lastActionsSeen = list.length` 这类**基于有界数组长度**的游标。
    // 数组会被 Monitor 裁剪（长度封顶），一旦被裁剪，`list.length` 不再增长，
    // 游标永远停在旧长度 → 新事件**永久漏日志**，或索引整体前移导致**重复日志**。
    // 修复：改用 Monitor 提供的单调递增 `evtSeq`，与数组长度完全解耦。
    _lastEvtSeq: 0,
    _lastCycleNo: 0,
    _lastJudgementCycleNo: 0,
    _lastEnableSeen: {},
    // 只读运行时版本指纹（require.resolve 路径 + 文件 sha256；无密钥）
    _runtimeFingerprint: null,
    // 卡点证据扫描结果缓存（仅服务端内部：key→本店截图文件映射；绝不进入快照/日志）
    _blockerEntries: [],
  };

  // ── 日志（内存有界 + JSONL 持久化）────────────────────────────────────────
  function restoreLogs() {
    try {
      const raw = fs.readFileSync(drill._persistFile, 'utf-8');
      const lines = raw.split(/\r?\n/).filter(Boolean).slice(-logLimit);
      for (const ln of lines) {
        const e = JSON.parse(ln);
        if (e && typeof e.seq === 'number' && typeof e.msg === 'string') {
          drill._logs.push({ seq: e.seq, t: e.t, level: e.level || 'info', msg: e.msg });
        }
      }
      drill._seq = drill._logs.reduce((m, l) => Math.max(m, l.seq), 0);
    } catch (_) { /* 无文件/损坏：从空日志开始，不阻塞 */ }
  }
  if (drill._persistFile) restoreLogs();

  function pushLog(level, msg) {
    drill._seq += 1;
    const e = { seq: drill._seq, t: new Date(drill._now()).toISOString(), level, msg: scrub(msg) };
    drill._logs.push(e);
    if (drill._logs.length > logLimit) drill._logs.splice(0, drill._logs.length - logLimit);
    if (drill._persistFile) {
      try {
        fs.appendFileSync(drill._persistFile, JSON.stringify(e) + '\n');
        const st = fs.statSync(drill._persistFile);
        if (st.size > 512 * 1024) {
          const keep = fs.readFileSync(drill._persistFile, 'utf-8').split(/\r?\n/).filter(Boolean).slice(-1000);
          fs.writeFileSync(drill._persistFile, keep.join('\n') + '\n');
        }
      } catch (_) { /* 持久化失败不影响运行 */ }
    }
    return e;
  }

  // ── 飞书通知（Hermes send；每轮巡查判断数据一条）────────────────────────
  // 链路：判断事件（每 30 分钟一轮，evtSeq 幂等去重）→ `hermes send --to <target>`
  // → Hermes 用其已绑定的飞书机器人投递。只发费用/订单/判定的文本摘要，
  // 绝不含 Cookie/密钥；发送失败只记 warn 日志并在 state.notify 如实展示，
  // 绝不影响值守调度本身。
  // 默认关闭：由生产装配方（server.js）显式开启，测试/公开仓库副本不触发真实发送。
  // 目标与 hermes 路径用环境变量指定（WATCH_NOTIFY_TARGET / HERMES_BIN）；公开副本
  // 不内置生产通知目标（target 未配置时保持 null，通知发送会被如实标记为失败）。
  const notifyOverride = opts.notify || {};
  const notifyCfg = Object.assign({
    enabled: false,
    target: process.env.WATCH_NOTIFY_TARGET || null,
    timeoutMs: 20000,
  });
  for (const k of Object.keys(notifyOverride)) {
    if (notifyOverride[k] !== undefined) notifyCfg[k] = notifyOverride[k];
  }
  function resolveHermesBin() {
    const candidates = [process.env.HERMES_BIN].filter(Boolean);
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return c; } catch (_) { /* 换下一个 */ }
    }
    return 'hermes'; // 交给 PATH 解析（公开仓库副本的机器）
  }
  drill._notify = {
    enabled: notifyCfg.enabled === true,
    target: notifyCfg.target,
    lastCycleNo: 0,
    lastAt: null,
    lastStatus: null, // 'ok' | 'failed'
    lastError: null,
  };
  const mixedStuckNotifyKeys = new Set();

  function defaultSpawnNotify(args, input) {
    return new Promise((resolve) => {
      let child;
      try {
        child = require('child_process').spawn(resolveHermesBin(), args, { windowsHide: true });
      } catch (e) {
        return resolve({ code: -1, stderr: String((e && e.message) || e) });
      }
      let err = '';
      const timer = setTimeout(() => { try { child.kill(); } catch (_) { /* 已退出 */ } }, notifyCfg.timeoutMs);
      child.stderr.on('data', (d) => { err += String(d); if (err.length > 4000) err = err.slice(-4000); });
      child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stderr: String((e && e.message) || e) }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr: err }); });
      child.stdin.on('error', () => { /* hermes 提前退出时的 EPIPE：结果以 close 为准 */ });
      child.stdin.end(input);
    });
  }
  const spawnNotify = opts.notifySpawn || defaultSpawnNotify;

  /**
   * 开关结果转译：只认显式字段（decision/metric/zeroClick/blocked/serial/outcome/persistence/targetAction），
   * 不按文案猜动作。返回 { head, line }。
   */
  function translateSwitchResult(j) {
    const dec = j.decision || null;
    const st = j.currentAdState || null;
    const zc = j.zeroClick === true;
    const serial = j.serial || null;
    const outcome = j.outcome || null;
    const blocked = j.blocked || null;
    const persist = j.persistence && j.persistence.ok === false ? 'persistence_blocked' : (outcome === 'persistence_blocked' ? 'persistence_blocked' : null);
    const dry = j.dryRun === true || outcome === 'dry' || outcome === 'dry_failed';
    const mixed = st === 'mixed';
    let actionWord = null;
    if (j.targetAction === 'enable' || dec === 'should_enable') actionWord = '开启';
    else if (j.targetAction === 'pause' || dec === 'should_pause') actionWord = '暂停';
    const safeReason = j.reason ? scrub(String(j.reason)) : '';

    let head;
    let line;
    // 优先级：持久化/串行门/身份数据/回读未确认 > 已达状态 > 计划动作
    if (persist) {
      head = '持久化阻止';
      line = `持久化失败（persistence_blocked），未发出或不释放${actionWord ? `；目标动作=${actionWord}` : ''}${safeReason ? `；${safeReason}` : ''}`;
    } else if (blocked === 'serial_gate' || (blocked && /serial/.test(String(blocked)))) {
      head = '串行门阻止';
      line = `同店动作串行门拒绝（不补点）${actionWord ? `，目标动作=${actionWord}` : ''}${safeReason ? `；${safeReason}` : ''}`;
    } else if (dec === 'data_blocked') {
      head = '数据/身份阻止';
      line = `数据或身份校验未通过 → 零动作${safeReason ? `；${safeReason}` : ''}`;
    } else if (dec === 'unknown_blocked' || st === 'unknown') {
      head = '状态未知';
      line = `当前广告状态 unknown → 零动作（fail-closed）${safeReason ? `；${safeReason}` : ''}`;
    } else if (serial === 'unknown' || outcome === 'partial') {
      head = mixed ? '重新判定' : '回读未确认';
      line = `动作可能已发出但回读未确认 → 保持阻塞，禁止补点${mixed ? '；本轮回读 mixed（非完成态）：用新鲜费用/订单/阈值重判后仅对侧修复一次' : ''}${actionWord ? `；目标动作=${actionWord}` : ''}${safeReason ? `；${safeReason}` : ''}`;
    } else if (mixed && (j.status === 'pending' || j.pending === true)) {
      // mixed 不是完成态，也不是成功：待收敛（等待下一次可信回读 + 重判/收敛动作）
      head = '待收敛';
      line = `当前 mixed 只是过渡观测（非完成态）→ 标待处理，零动作：须用本轮新鲜费用/订单/阈值重判后按对侧或统一暂停收敛，不把 mixed 报成本轮成功${safeReason ? `；${safeReason}` : ''}`;
    } else if (dec === 'equal_no_action') {
      head = '保持';
      const cmp = (Number.isSafeInteger(j.costCents) && Number.isSafeInteger(j.orders) && Number.isSafeInteger(j.thresholdCents))
        ? `${j.costCents} 分 = ${j.orders}×${j.thresholdCents} 分`
        : null;
      line = `${cmp ? `整数分判定 ${cmp}` : '等于阈值'} → 保持当前状态，零动作${safeReason ? `；${safeReason}` : ''}`;
    } else if (dec === 'already_on') {
      head = '已开启';
      line = `当前已开启 → 零点击（already_on）${safeReason ? `；${safeReason}` : ''}`;
    } else if (dec === 'already_off') {
      head = '已暂停';
      line = `当前已暂停 → 零点击（already_off）${safeReason ? `；${safeReason}` : ''}`;
    } else if (dec === 'should_enable') {
      head = dry ? '将开启（演练）' : '将开启';
      const cmp = (Number.isSafeInteger(j.costCents) && Number.isSafeInteger(j.orders) && Number.isSafeInteger(j.thresholdCents))
        ? `${j.costCents} 分 < ${j.orders}×${j.thresholdCents} 分`
        : null;
      line = `${cmp ? `整数分判定 ${cmp}；` : ''}${mixed ? 'mixed：只开启暂停项（对侧；mixed 非完成态，须全量回读确认才算收敛）' : '低于阈值'} → ${dry ? '演练枚举将开启' : '触发开启'}${safeReason ? `；${safeReason}` : ''}`;
    } else if (dec === 'should_pause') {
      head = dry ? '将暂停（演练）' : '将暂停';
      const cmp = (Number.isSafeInteger(j.costCents) && Number.isSafeInteger(j.orders) && Number.isSafeInteger(j.thresholdCents))
        ? `${j.costCents} 分 > ${j.orders}×${j.thresholdCents} 分`
        : null;
      const mixedNote = mixed
        ? (j.metric === 'equal'
          ? 'mixed：等于阈值按「统一暂停」收敛 off，仅点击仍开启的项（mixed 非完成态，须全量回读确认才算收敛）'
          : 'mixed：只暂停开启项（对侧；mixed 非完成态，须全量回读确认才算收敛）')
        : '高于阈值';
      line = `${cmp ? `整数分判定 ${cmp}；` : ''}${mixedNote} → ${dry ? '演练枚举将暂停' : '触发暂停'}${safeReason ? `；${safeReason}` : ''}`;
    } else if (j.status === 'blocked') {
      head = '本轮被拦下';
      line = `本轮被拦下；原因：${safeReason || '未知'}`;
    } else if (j.over === true && Number.isSafeInteger(j.costCents) && Number.isSafeInteger(j.orders) && Number.isSafeInteger(j.thresholdCents)) {
      head = dry ? '将暂停（演练）' : '将暂停';
      line = `整数分判定 ${j.costCents} 分 > ${j.orders}×${j.thresholdCents} 分${actionWord ? `，目标动作=${actionWord}` : ''}${safeReason ? `；${safeReason}` : ''}`;
    } else if (j.over !== true && Number.isSafeInteger(j.costCents) && Number.isSafeInteger(j.orders) && Number.isSafeInteger(j.thresholdCents)) {
      const exp = j.orders * j.thresholdCents;
      const op = j.costCents < exp ? '<' : (j.costCents === exp ? '=' : '>');
      head = op === '=' ? '保持' : (op === '<' ? '未超标' : '超标');
      line = `整数分判定 ${j.costCents} 分 ${op} ${j.orders}×${j.thresholdCents} 分${actionWord ? `，目标动作=${actionWord}` : '，零动作'}${zc ? '；zeroClick' : ''}${safeReason ? `；${safeReason}` : ''}`;
    } else {
      head = j.over === true ? '超标' : '未超标';
      line = `${actionWord ? `目标动作=${actionWord}` : '零动作'}${zc ? '；zeroClick' : ''}${safeReason ? `；${safeReason}` : ''}`;
    }
    return { head, line };
  }

  /** 组装一轮判断数据的推送文案（纯文本；主题/正文均经 scrub，无敏感信息）。 */
  function judgementNotify(j) {
    const at = j.at ? shanghaiClockText(new Date(j.at).getTime()) : '—';
    const lines = [];
    const t = translateSwitchResult(j);
    if (j.status === 'blocked') {
      lines.push(`第 ${j.cycleNo} 轮巡查被拦下，未得出费用/订单结论`);
      lines.push(`原因：${scrub(String(j.reason || '未知'))}`);
    } else {
      const cost = j.costCents == null ? '—' : `${centsToYuan(j.costCents)} 元`;
      const orders = j.orders == null ? '—' : `${j.orders} 单`;
      const perOrder = j.perOrderText || '—';
      lines.push(`第 ${j.cycleNo} 轮巡查数据（业务日期 ${j.businessDate || '—'}）`);
      lines.push(`店铺：${(drill.shops || []).map((s) => (s.platform === 'pinduoduo' ? '拼多多/' : '抖店/') + s.name).join('，') || drill.shopName}`);
      lines.push(`当天费用：${cost} ｜ 全店订单：${orders} ｜ 每单成本：${perOrder}`);
      lines.push(`判定：${t.line}`);
    }
    lines.push(`巡查时间：${at}`);
    const head = j.status === 'blocked' ? '本轮被拦下' : t.head;
    return {
      subject: scrub(`[推广值守] 第${j.cycleNo}轮 ${head}`),
      body: scrub(lines.join('\n')),
    };
  }

  async function notifyJudgement(j) {
    const n = drill._notify;
    if (!n.enabled || !j) return;
    const cycleNo = typeof j.cycleNo === 'number' ? j.cycleNo : 0;
    if (cycleNo && cycleNo <= n.lastCycleNo) return; // 幂等：同一轮只推一次
    if (cycleNo) n.lastCycleNo = cycleNo;
    const { subject, body } = judgementNotify(j);
    const r = await spawnNotify(
      ['send', '--to', n.target, '--subject', subject, '--file', '-'],
      body + '\n'
    );
    n.lastAt = new Date(drill._now()).toISOString();
    if (r && r.code === 0) {
      n.lastStatus = 'ok';
      n.lastError = null;
    } else {
      n.lastStatus = 'failed';
      n.lastError = scrub(String((r && (r.stderr || r.error)) || `hermes send 退出码 ${r ? r.code : '未知'}`));
      pushLog('warn', `飞书通知发送失败（第 ${j.cycleNo} 轮）：${n.lastError.slice(0, 200)}`);
    }
  }

  async function notifyMixedStuckGate(evt) {
    const n = drill._notify;
    if (!n.enabled || !evt) return;
    const shopId = String(evt.shopId == null ? '' : evt.shopId);
    const businessDate = String(evt.businessDate || '');
    const key = `mixed-stuck-gate:${shopId}:${businessDate}`;
    if (mixedStuckNotifyKeys.has(key)) return;
    mixedStuckNotifyKeys.add(key); // 同店同业务日只尝试一次；Monitor 侧另有持久去重。
    const shop = (drill.shops || []).find((s) => String(s.id) === shopId);
    const shopText = scrub(String((shop && shop.name) || shopId || '未知店铺'));
    const subject = scrub('[推广值守] mixed 连续 3 轮被首查门禁拦截');
    const body = scrub([
      `店铺：${shopText}`,
      `业务日期：${businessDate || '—'}`,
      '状态：广告状态连续 3 轮为 mixed，且费比控制被当日首查安全门禁拦截',
      '处置：仅告警与审计，未自动点击；请检查每日首查收敛链',
    ].join('\n'));
    const r = await spawnNotify(
      ['send', '--to', n.target, '--subject', subject, '--file', '-'],
      body + '\n'
    );
    n.lastAt = new Date(drill._now()).toISOString();
    if (r && r.code === 0) {
      n.lastStatus = 'ok';
      n.lastError = null;
    } else {
      n.lastStatus = 'failed';
      n.lastError = scrub(String((r && (r.stderr || r.error)) || `hermes send 退出码 ${r ? r.code : '未知'}`));
      pushLog('warn', `mixed 卡首查门禁告警发送失败（${shopText}/${businessDate || '—'}）：${n.lastError.slice(0, 200)}`);
    }
  }

  // ── 真实执行门槛快照（fail-closed 依据；界面必须可见）─────────────────────
  /**
   * 计算门槛快照（2026-09-15 修复第 6 项）。
   *
   * 旧行为：`gates` 只在 `ensureMonitor()` 装配时取一次，之后**永不更新**。
   * 结果是：运行中把 `realMode`/`pauseEnabled`/`enableEnabled` 改掉后，
   * 页面仍然显示旧的"会执行/不会执行"，与实际执行条件**不一致**——
   * 用户可能以为不会操作广告（实际会），或以为会操作（实际被拦住）。
   *
   * 修复：每次轮询 state 时**重新读取当前 Monitor 配置**（含实时 `realMode`），
   * 保证展示门槛 === 实际 gate。fail-closed：不做任何缓存上的乐观推断。
   */
  function computeGates() {
    const m = drill._monitor;
    // 未启动（无 Monitor）时也要读配置展示真实模式与门槛；
    // 但读取配置**绝不**启动调度/浏览器/广告动作（这里只做纯函数式读取）。
    const cfg = (m && m.config) || drill._config || {};
    const cf = (cfg.monitor && cfg.monitor.chengfang) || {};
    const exec = cfg.execution || {};
    // 2026-10-09：首查时刻（firstCheckMinuteOfDay，默认 5=00:05），与核心 chengfang-gate 同源口径。
    const _fcm = (Number.isInteger(cf.firstCheckMinuteOfDay) && cf.firstCheckMinuteOfDay >= 0 && cf.firstCheckMinuteOfDay <= 1439) ? cf.firstCheckMinuteOfDay : 5;
    const _fct = String(Math.floor(_fcm / 60)).padStart(2, '0') + ':' + String(_fcm % 60).padStart(2, '0');


    // 2026-09-15 修复第 2 项（第二轮）：复用**与执行器完全一致**的许可判断。
    // 旧行为：`pauseWillExecute = realMode && pauseEnabled` —— 只看 realMode 与开关，
    // **不含 dryRun**。于是"三开关全开 + dryRun=true"时页面显示"会执行"，
    // 而执行器（chengfang-gate）实际以 dryRun 拒绝 → 展示与执行不一致（危险误导）。
    // 修复：直接调用 chengfang-gate 的 resolveChengfang*Allowed（含 dryRun 检查），
    // 与 buildChengfangRequestGate 同源，杜绝两套近似逻辑漂移。
    const gate = (m && typeof m.gatePreview === 'function') ? m.gatePreview() : null;
    // 未装配 Monitor 时，直接调用**生产同一份**许可判断（chengfang-gate），
    // 保证「首次启动前的展示」与「运行中执行器」也是同一套逻辑（含 dryRun）。
    let realAllowedRes;
    let enableAllowedRes;
    if (gate) {
      realAllowedRes = { ok: gate.pauseAllowed, reason: gate.pauseReason };
      enableAllowedRes = { ok: gate.enableAllowed, reason: gate.enableReason };
    } else {
      try {
        const { resolveChengfangRealAllowed, resolveChengfangEnableAllowed } = require(path.join(PROMO_GUARD_DIR, 'src/engine/chengfang-gate.js'));
        realAllowedRes = resolveChengfangRealAllowed(cfg);
        enableAllowedRes = resolveChengfangEnableAllowed(cfg);
      } catch (_) {
        realAllowedRes = { ok: false, reason: '无法读取执行许可（未装配 Monitor 且 chengfang-gate 不可用）' };
        enableAllowedRes = { ok: false, reason: '无法读取执行许可（未装配 Monitor 且 chengfang-gate 不可用）' };
      }
    }
    const realAllowed = realAllowedRes.ok === true;
    const enableAllowed = enableAllowedRes.ok === true;

    // 真实模式以 Monitor 的实时 getter 为准（而非装配时的快照）
    const realMode = m ? m.realMode === true : exec.realMode === true;
    const pauseEnabled = cf.pauseEnabled === true;
    const enableEnabled = cf.enableEnabled === true;
    const dryRun = exec.dryRun === true;

    // 落地确认/回读轮询的**实际生效值**（2026-09-16 统一）：
    // 直接复用执行器同一份解析（src/lib/bounded-poll.js），页面展示值 === 执行器生效值，
    // 杜绝"页面/报告说 30 秒/3 秒、生产实际 15 秒/2 秒"的漂移。
    let polling;
    try {
      const { resolvePollingConfig } = require(path.join(PROMO_GUARD_DIR, 'src/lib/bounded-poll.js'));
      polling = resolvePollingConfig(exec);
    } catch (_) {
      polling = { timeoutMs: null, intervalMs: null, timeoutSource: 'unavailable', intervalSource: 'unavailable' };
    }

    return {
      realMode,
      pauseEnabled,
      enableEnabled,
      dryRun,
      polling,
      // 配置里声明的模式（供"首次启动前"如实展示；未知不臆断）
      configuredRealMode: exec.realMode === true,
      modeKnown: typeof exec.realMode === 'boolean',
      // 未知模式 → 待核实（不得默认宣称演练安全）
      modeText: (typeof exec.realMode !== 'boolean')
        ? '待核实（配置缺少 execution.realMode，不得据此认为安全）'
        : (realMode ? '真实执行' : '演练模式（不操作广告）'),
      scope: Array.isArray(cf.scope) ? cf.scope.slice() : [],
      // 2026-10-09 取消 enableHour/07:00 固定开启；改 firstCheckMinuteOfDay（默认 5=00:05）。
      firstCheckMinuteOfDay: _fcm,
      firstCheckTime: _fct,
      enableHour: cf.enableHour, // [废弃] 仅供兼容展示；调度与门槛不再读取
      enableSchedulerEnabled: cf.enableSchedulerEnabled === true,
      dailyStartHour: (cfg.schedule && cfg.schedule.dailyStartHour) || 8,
      intervalMinutes: (cfg.schedule && cfg.schedule.intervalMinutes) || 30,
      // 真实暂停/开启是否**当前**会落地 —— 由真实许可（含 dryRun）决定，与执行器一致
      pauseWillExecute: realAllowed,
      enableWillExecute: enableAllowed,
      // 拦截原因（展示层可直接显示"为什么不会执行"）
      pauseGateReason: realAllowed ? null : (realAllowedRes.reason || '未满足执行许可'),
      enableGateReason: enableAllowed ? null : (enableAllowedRes.reason || '未满足执行许可'),
      // 具体是哪一道门槛拦住的（界面必须可见）
      blockedBy: [
        exec.realMode !== true ? 'realMode 未开启' : null,
        dryRun ? 'execution.dryRun=true（演练）' : null,
        pauseEnabled !== true ? '暂停开关未开启' : null,
        enableEnabled !== true ? '开启开关未开启' : null,
      ].filter(Boolean),
      deleteAdEnabled: false, // 常量：本系统不存在删除广告的代码路径
    };
  }

  /** 运行中配置变更 → 立即刷新门槛并记一条"门槛变化"日志（界面/审计可见）。 */
  function refreshGates() {
    const next = computeGates();
    const prev = drill.state.gates;
    drill.state.gates = next;
    if (prev && (prev.realMode !== next.realMode
      || prev.pauseEnabled !== next.pauseEnabled
      || prev.enableEnabled !== next.enableEnabled
      || prev.pauseWillExecute !== next.pauseWillExecute
      || prev.enableWillExecute !== next.enableWillExecute)) {
      pushLog('warn',
        `门槛已变化（运行中配置变更）：realMode=${next.realMode} / 暂停开关=${next.pauseEnabled} / 开启开关=${next.enableEnabled}`
        + `；真实暂停${next.pauseWillExecute ? '会执行' : '不会执行'}，真实开启${next.enableWillExecute ? '会执行' : '不会执行'}。`);
    }
    return next;
  }

  /** 从 Monitor getStatus 提取独立每日开启任务状态（无 Monitor 时 null）。 */
  function syncEnableTask() {
    const m = drill._monitor;
    if (!m || typeof m.getStatus !== 'function') return null;
    const ms = m.getStatus().monitor || {};
    return ms.enableScheduler
      ? { ...ms.enableScheduler, firstCheckMinuteOfDay: ms.firstCheckMinuteOfDay, firstCheckTime: ms.firstCheckTime, dailyStartHour: ms.dailyStartHour }
      : null;
  }

  // ── Monitor 装配（延迟到首次 start，避免加载即触网/建状态）────────────────
  /**
   * 只读加载配置（2026-09-15 修复第 2 项，第二轮）。
   *
   * 用途：**首次启动前**也要能如实展示真实模式与门槛，否则用户看到的是默认 false，
   * 误以为"必然是演练、安全"。此函数只 `loadConfig()` 读磁盘并缓存到 `drill._config`，
   * **绝不** new Monitor、绝不 start 调度、绝不打开浏览器、绝不做任何广告动作。
   */
  function loadConfigReadOnly() {
    if (drill._config) return drill._config;
    if (opts.config) { drill._config = opts.config; return drill._config; }
    try {
      const { loadConfig } = promo('src/config.js');
      const r = loadConfig();
      drill._config = r.config;
    } catch (e) {
      // 读配置失败不阻塞：标记为未知（展示"待核实"），不得默认宣称演练安全
      pushLog('warn', `读取配置失败（模式待核实，不臆断为演练安全）：${(e && e.message) || String(e)}`);
      drill._config = {};
    }
    return drill._config;
  }

  function ensureMonitor() {
    if (drill._monitor) return drill._monitor;
    const { Monitor } = promo('src/engine/monitor.js');
    let cfgResult;
    if (opts.config) {
      // 测试注入：直接使用给定配置，不读磁盘
      cfgResult = { config: opts.config, pending: opts.pending || [], ready: true, sourcePath: opts.configSourcePath || 'injected' };
    } else {
      const { loadConfig } = promo('src/config.js');
      const r = loadConfig();
      // pending 非空时 Monitor.start() 会自行拒绝；此处不提前抛错，
      // 让界面能如实展示"配置不完整"的具体原因。
      cfgResult = { config: r.config, pending: r.pending, ready: r.ready, sourcePath: r.sourcePath };
    }

    const monitor = new Monitor(cfgResult, opts.adapters || null, {
      globalBrowserLock: promo('src/engine/global-browser-lock.js').createGlobalBrowserLock(),
      dataDir: opts.dataDir || path.join(PROMO_GUARD_DIR, 'data'),
      nowFn: opts.nowFn || undefined,
      delayFn: opts.delayFn || undefined,
      chengfangOpener: opts.chengfangOpener || undefined,
      // 测试可注入广告状态 fixture；生产缺省走 Monitor 默认读取
      readAdState: opts.readAdState || undefined,
    });
    drill._monitor = monitor;
    // 多店铺：结构化列表 + 兼容拼接名（仅用于标题；数据行绝不拼串）
    const activeShops = (cfgResult.config.shops || []).filter((s) => s && s.deleted !== true);
    drill.shops = activeShops.map((s) => ({
      id: s.id,
      name: s.displayName || s.name || s.id,
      platform: s.platform || 'douyin',
    }));
    drill.shopName = drill.shops.map((s) => s.name).join('、') || '—';
    drill.realMode = monitor.realMode === true;

    // 门槛快照（fail-closed 依据；界面必须可见；此后每轮 refreshGates 重读）
    const g = refreshGates();
    collectRuntimeFingerprint();
    pushLog('info',
      `值守装配完成 · 店铺 ${drill.shopName} · 模式：${monitor.realMode ? '真实执行' : '演练模式（不操作广告）'}`);
    pushLog('info',
      `门槛：realMode=${g.realMode} / 暂停开关=${g.pauseEnabled} / 开启开关=${g.enableEnabled}`
      + `；真实暂停${g.pauseWillExecute ? '会执行' : '不会执行'}，真实开启${g.enableWillExecute ? '会执行' : '不会执行'}`
      + `；控制范围=${g.scope.join('+') || '（未配置）'}；删除广告=永不执行。`);
    return monitor;
  }

  // ── Monitor → 日志转译（消费单调 evtSeq 事件流；含重试与回读）────────────
  // Monitor 内部已把每次真实批次结果写入 actions（含 counts/outcome/confirmReason/
  // remaining/details/actionType），这里只做**展示转译**，不改变任何执行语义。
  //
  // 2026-09-15 修复第 4 项：动作类型只认**显式字段** `actionType`/`action`。
  // 旧行为：`/enable/i.test(String(a.outcome || ''))` —— 用结果文本反推动作类型，
  // 于是 outcome 里只要出现 "enable" 字样就被判为"开启"，反之一切归为"暂停"。
  // 后果：**部分开启、开启失败、每日开启演练**会被误写成"暂停"（危险误导：
  // 用户以为系统在暂停广告，实际在开启）。修复后 `unknown` 如实报"未知"，
  // 绝不用文本猜测替代真实字段。
  const ACTION_LABEL = { pause: '暂停', enable: '开启', unknown: '未知动作' };
  function actionKindOf(a) {
    const raw = a && (a.actionType || a.action);
    return (raw === 'pause' || raw === 'enable') ? raw : 'unknown';
  }

  function describeBatch(a, kind) {
    const isPause = kind === 'pause';
    const isEnable = kind === 'enable';
    const counts = a.counts || {};
    const bits = [];
    if (counts.confirmed !== undefined) bits.push(`已确认 ${counts.confirmed}`);
    if (counts.failed !== undefined) bits.push(`失败 ${counts.failed}`);
    if (counts.unknown !== undefined) bits.push(`未知 ${counts.unknown}`);
    if (counts.skipped !== undefined) bits.push(`跳过 ${counts.skipped}`);
    if (a.remaining && typeof a.remaining.total === 'number') {
      bits.push(isPause ? `仍未暂停 ${a.remaining.total}` : (isEnable ? `仍未开启 ${a.remaining.total}` : `仍未落地 ${a.remaining.total}`));
    }
    const targetIds = Array.isArray(a.targets) ? a.targets : [];
    // 2026-09-15 修复第 1 项（第二轮）：targets 是**对象数组** [{view, planId}]，
    // 旧代码直接 `targets.join(',')` → 界面出现 "ID [object Object]"。
    // 修复：从对象里提取稳定 ID（planId / adId），无法提取时退回字符串化。
    const idOf = (t) => {
      if (t === null || t === undefined) return null;
      if (typeof t === 'string' || typeof t === 'number') return String(t);
      if (typeof t === 'object') {
        const v = t.planId !== undefined ? t.planId : (t.adId !== undefined ? t.adId : (t.id !== undefined ? t.id : null));
        return v === null ? null : String(v);
      }
      return String(t);
    };
    const ids = targetIds.map(idOf).filter((v) => v !== null && v !== '');
    // 动作标签：显式字段优先；未知则如实标注（绝不按 outcome 文本猜测）
    const label = ACTION_LABEL[kind] || '未知动作';
    const verb = kind === 'unknown' ? '将操作' : `将${label}`;
    return `${label}批次结果：${scrub(String(a.outcome || 'unknown'))}（${bits.join('，') || '无明细'}）`
      + `；目标 ${targetIds.length} 条${ids.length ? `（ID ${ids.slice(0, 5).join(',')}${ids.length > 5 ? '…' : ''}）` : ''}`
      + (isPause || isEnable ? `；本次动作=${label}` : `；本次动作=未知（actionType 未提供，未按结果文本猜测）`)
      + (a.confirmReason ? `；回读核验：${scrub(String(a.confirmReason))}` : '')
      + (a.error ? `；失败原因：${scrub(String(a.error))}` : '')
      + (kind === 'unknown' ? '' : `；${verb}，系统绝不删除广告。`);
  }

  /** 判断事件（判定 + 应执行的判断；来自 Monitor.judgements，每个巡查周期一条）。 */
  function describeJudgement(j) {
    const cost = j.costCents;
    const orders = j.orders;
    const thr = j.thresholdCents;
    const head = `第 ${j.cycleNo} 轮判断数据（周期 ${j.cycleNo}${j.trigger ? ` / ${j.trigger}` : ''}）：`;
    if (j.status === 'blocked') {
      return head + `本轮判断被拦下，未得出费用/订单结论；原因：${scrub(String(j.reason || '未知'))}`;
    }
    const perOrder = j.perOrderText ? `，每单 ${j.perOrderText}` : '';
    const body = `费用 ${centsToYuan(cost)} 元（${cost} 分），订单 ${orders} 单${perOrder}`;
    const t = translateSwitchResult(j);
    const extra = j.reason && !t.line.includes(scrub(String(j.reason))) ? `；${scrub(String(j.reason))}` : '';
    return head + `${body}；${t.line}` + extra;
  }

  /**
   * 命中事件（演练枚举 / 真实触发）。
   *
   * 2026-09-15 修复（第三轮）：dry 分支曾硬编码"将暂停 N 条乘方计划"，
   * 不读 `targetAction`，于是每日开启演练（targetAction='enable'）被误展示为
   * "将暂停"。现在动作标签只认**显式 targetAction 字段**：
   *   - 'pause' → 将暂停；'enable' → 将开启；
   *   - 缺失/未知 → 如实标注"未知动作/待核实"，绝不从 outcome/note 文本猜测。
   * 真实 trigger（如被时间窗口拦下）同样带 targetAction（Monitor 侧已补字段）。
   */
  function describeTrigger(t) {
    if (t.failed) {
      return `命中处理失败：${scrub(String(t.reason || '未知原因'))}${t.dryOutcome ? `（${t.dryOutcome}）` : ''}`;
    }
    const act = (t.targetAction === 'pause' || t.targetAction === 'enable') ? t.targetAction : null;
    const dataBits = [];
    if (t.costText !== undefined) dataBits.push(`费用 ${t.costText}`);
    if (t.orders !== undefined) dataBits.push(`订单 ${t.orders} 单`);
    const dataText = dataBits.length ? `${dataBits.join('，')}，` : '';
    const actionText = act === 'pause'
      ? `将暂停 ${t.targetCount || 0} 条乘方计划`
      : (act === 'enable'
        ? `将开启 ${t.targetCount || 0} 条乘方计划`
        : `未知动作/待核实（targetAction ${t.targetAction === undefined ? '缺失' : `为未识别值 ${JSON.stringify(t.targetAction)}`}，未按结果文本猜测），目标 ${t.targetCount || 0} 条乘方计划`);
    if (t.mode === 'dry') {
      return `命中（演练）：${dataText}${actionText}（演练不点击）${t.note ? `；${t.note}` : ''}`;
    }
    return `命中（真实）：${dataText}${actionText}`
      + (t.blocked ? `（未执行：${t.reason || '被门槛/窗口拦下'}）` : '')
      + (t.note ? `；${t.note}` : '');
  }

  /** 错误事件（失败原因，界面必须可见）。 */
  function describeError(e) {
    return `失败原因：${scrub(String(e.error))}${e.code ? ` [${scrub(String(e.code))}]` : ''}${e.scope ? `（${scrub(String(e.scope))}）` : ''}`;
  }

  /**
   * 过程事件转译（2026-09-15 修复第 1 项，第二轮）。
   *
   * 这些事件来自 runner/executor 的 `_audit`（原仅写审计文件），现已双写进事件流。
   * 按**明确 event 名**转译，覆盖用户点名的「重试 / 回读 / 暂停 / 开启相位」：
   *   - retry            → 重试
   *   - paused / plan    → 暂停（含回读确认结果）
   *   - view / readback  → 回读核验
   *   - identity         → 身份核验
   *   - abort / done     → 停止 / 完成
   *   - step / *enable*  → 开启相位
   * 未识别的 event 名按原样透出（绝不臆造语义、绝不静默丢弃）。
   */
  const PROCESS_LABEL = {
    retry: { label: '重试', level: 'warn' },
    paused: { label: '暂停', level: 'info' },
    view: { label: '回读核验', level: 'info' },
    readback: { label: '回读核验', level: 'info' },
    identity: { label: '身份核验', level: 'info' },
    abort: { label: '已停止', level: 'warn' },
    done: { label: '批次完成', level: 'info' },
    step: { label: '执行步骤', level: 'info' },
    enable: { label: '开启相位', level: 'info' },
    enable_phase: { label: '开启相位', level: 'info' },
    enable_done: { label: '开启相位完成', level: 'info' },
  };
  // 独立每日开启调度器的审计事件（kind='enable-scheduler'，按 kind 精确分派）
  const ENABLE_SCHEDULER_LABEL = {
    registered: { label: '每日开启任务登记', level: 'info' },
    stopped: { label: '每日开启任务停止', level: 'warn' },
    window_missed: { label: '每日开启错过窗口', level: 'warn' },
  };
  function describeProcess(p) {
    // 2026-09-16 修复：event='plan' 同时来自暂停和开启执行器；旧 PROCESS_LABEL.plan
    // 写死"暂停计划" → 开启事件也被翻译成暂停。改为按 kind 区分（kind 后缀 -enable=开启）。
    if (p.event === 'plan') {
      const isEnable = String(p.kind || '').endsWith('-enable');
      const label = isEnable ? '将开启目标' : '暂停计划';
      const bits = [];
      if (p.view) bits.push(`视图 ${p.view}`);
      if (p.mode) bits.push(`模式 ${p.mode}`);
      const tCount = Array.isArray(p.targets) ? p.targets.length : p.targets;
      if (tCount !== undefined) bits.push(`${tCount} 个目标`);
      if (p.note) bits.push(String(p.note));
      return `过程：${label}${bits.length ? `（${bits.join('，')}）` : ''}`;
    }
    if (p.kind === 'enable-scheduler' && p.event) {
      const em = ENABLE_SCHEDULER_LABEL[p.event] || null;
      const en = em ? em.label : `每日开启任务事件（${p.event}）`;
      const eb = [];
      if (p.nextRunAt) eb.push(`下次 ${p.nextRunAt}`);
      if (p.date) eb.push(`日期 ${p.date}`);
      if (p.reason) eb.push(p.reason);
      if (p.byUser !== undefined) eb.push(p.byUser ? '用户独立停用' : '非用户操作');
      return `过程：${en}${eb.length ? `（${eb.join('，')}）` : ''}` + (em ? '' : '；未识别事件名，按原样透出');
    }
    const ev = String(p.event || p.kind || 'unknown');
    // "*enable*" 家族一律归入开启相位（不逐字枚举）
    const meta = PROCESS_LABEL[ev] || (/enable/i.test(ev) ? { label: '开启相位', level: 'info' } : null);
    const name = meta ? meta.label : `过程事件（${ev}）`;
    const bits = [];
    if (p.view) bits.push(`视图 ${p.view}`);
    if (p.attempt !== undefined) bits.push(`第 ${p.attempt} 次`);
    if (p.confirmed !== undefined) {
      const c = Array.isArray(p.confirmed) ? p.confirmed.map((x) => (x && typeof x === 'object' ? (x.planId || x.adId || '') : x)).filter(Boolean) : p.confirmed;
      bits.push(`已确认 ${Array.isArray(c) ? c.length : c}`);
    }
    if (p.note) bits.push(String(p.note));
    if (p.reason) bits.push(`说明：${p.reason}`);
    if (p.error) bits.push(`失败原因：${p.error}`);
    const level = p.failed === true || p.error ? 'error' : (meta ? meta.level : 'info');
    return `过程：${name}${bits.length ? `（${bits.join('，')}）` : ''}` + (meta ? '' : '；未识别事件名，按原样透出');
  }

  /**
   * 增量同步（2026-09-15 修复第 1/2/3/4 项）。
   *
   * 游标使用 Monitor 的**单调递增 `evtSeq`**，与有界数组长度完全无关：
   *   - 即使 triggers/actions/recentErrors/judgements 被裁剪，新事件仍能持续接收；
   *   - 若在两次轮询之间发生了超出缓存的裁剪（丢了事件），依据 `dropped`
   *     记录一条**明确的日志缺口**，并继续同步，而不是永久漏日志或静默错位。
   */
  function syncFromMonitor() {
    const m = drill._monitor;
    if (!m) return;
    const st = drill.state;

    try {
      // -1) 运行期店铺发现（2026-09-29 第 13 阶段）：每次状态拉取触发带节流的 Cookie 目录
      // 扫描——新增抖店 Cookie 在一个拉取周期内进入配置与下方 shops/shopRows 展示；来源文件
      // 删除不删除店铺（合并规则见 shop-discovery）。仅读目录+合并配置，无页面/广告动作。
      // 第 13 阶段补验证：发现结果（含落盘是否成功/是否待重试）如实进入 /state.shopDiscovery，
      // 集成层不得在落盘失败时声称"持久化成功"；节流命中不覆盖上次结果。
      if (typeof m.requestShopDiscovery === 'function') {
        try {
          const disc = m.requestShopDiscovery();
          if (disc && disc.throttled !== true) {
            st.shopDiscovery = {
              at: new Date(drill._now()).toISOString(),
              added: Array.isArray(disc.added) ? disc.added.map((x) => scrub(String(x))) : [],
              ok: disc.ok === true,
              persisted: disc.persisted === true,
              pending: disc.pending === true,
              reason: disc.reason ? scrub(String(disc.reason)) : null,
            };
          }
        } catch (_) { /* 发现失败不阻塞状态拉取 */ }
      }

      // 0) 门槛每次轮询重读（运行中配置变更 → 界面立即反映；fail-closed）
      refreshGates();

      const status = m.getStatus();

      // 1) 调度相位 / 下次执行 / 今日开启相位
      // 独立每日开启任务状态（与 running=暂停值守 完全分离，界面分别展示）
      st.enableTask = status.monitor.enableScheduler
        ? { ...status.monitor.enableScheduler, firstCheckMinuteOfDay: status.monitor.firstCheckMinuteOfDay, firstCheckTime: status.monitor.firstCheckTime, dailyStartHour: status.monitor.dailyStartHour }
        : null;
      st.phase = status.monitor.phase;
      st.nextRunAt = status.monitor.nextRunAt;
      st.windowBlockReason = status.monitor.windowBlockReason ? scrub(String(status.monitor.windowBlockReason)) : null;
      st.lastCheckAt = status.monitor.lastCycleAt;
      st.enablePhaseToday = scrubDeep(status.monitor.enablePhaseToday || []);
      // 最近一次会话 Cookie 回写结果（仅元信息，绝不含 Cookie 值；仍递归脱敏）
      st.cookieWriteback = status.monitor.cookieWriteback ? scrubDeep(status.monitor.cookieWriteback) : null;
      st.polling = status.monitor.polling || (drill.state.gates && drill.state.gates.polling) || null;
      st.running = m.running === true;
      // 多店铺：每店独立广告状态与数据行（保持平台-店铺对应）
      st.shopRows = buildShopRows(status);
      // 第 13 阶段补验证：shops/shopName 与 shopRows 同源刷新（同一 status.shops、同一 deleted
      // 过滤），使运行期新增/来源删除后 /state 的 shops、shopRows、shopName 三处一致；旧行为仅在
      // 装配时赋值，运行期发现新店后 shops/shopName 会滞后于 shopRows。
      const activeStatusShops = (status.shops || []).filter((s) => s && s.deleted !== true);
      drill.shops = activeStatusShops.map((s) => ({
        id: s.id,
        name: s.displayName || s.name || s.id,
        platform: s.platform || 'douyin',
      }));
      drill.shopName = drill.shops.map((s) => s.name).join('、') || '—';
      st.adState = st.shopRows.length ? st.shopRows[0].adState : deriveAdState(status, (status.shops || [])[0]);
      const thrRule = (status.rules || []).find((r) => r.type === 'wholeShopCostPerOrder' && r.enabled !== false);
      st.thresholdCents = st.shopRows.length && st.shopRows[0].thresholdCents != null
        ? st.shopRows[0].thresholdCents
        : (thrRule ? thrRule.thresholdCents : null);
      // roundNo 取 Monitor 的真实周期号（每个完整 pollOnce 递增一次）
      const mCycleNo = (status.monitor && status.monitor.cycleNo) || m.cycleNo || 0;
      if (typeof mCycleNo === 'number' && mCycleNo >= 0) st.roundNo = mCycleNo;
      if (st.running) {
        st.status = (status.monitor.phase === 'enable_window') ? 'enable_window'
          : (status.monitor.phase === 'waiting_window' ? 'waiting' : 'reading');
      } else if (st.status !== 'reading') {
        st.status = 'idle';
      }

      // 2) 最近一轮展示数据（多店铺：每店独立 lastRounds；兼容 lastRound=第一店）
      st.lastRounds = st.lastRounds || {};
      const activeShopList = (status.shops || []).filter((x) => x && x.deleted !== true);
      for (const shop of activeShopList) {
        if (shop && shop.today) {
          const d = shop.today;
          const sw = translateSwitchResult(d);
          st.lastRounds[shop.id] = {
            shopId: shop.id,
            shopName: shop.displayName || shop.name || shop.id,
            roundNo: st.roundNo,
            businessDate: d.businessDate,
            costCents: d.costCents,
            costRaw: d.rawCostText ? scrub(String(d.rawCostText)) : null,
            costText: d.costText ? scrub(String(d.costText)) : null,
            orders: d.orders,
            perOrderText: d.perOrderText ? scrub(String(d.perOrderText)) : null,
            over: d.over === true,
            conclusion: d.over === true ? 'over' : 'under',
            conclusionText: scrub(sw.head),
            switchText: scrub(sw.line),
            decision: d.decision || null,
            zeroClick: d.zeroClick === true,
            reason: scrub(String(d.blockedReason || d.reason || '')) || null,
            fetchedAt: d.fetchedAt,
            pageUpdatedAt: d.pageUpdatedAt,
          };
        } else {
          st.lastRounds[shop.id] = st.lastRounds[shop.id] || { shopId: shop.id, shopName: shop.displayName || shop.name || shop.id, reason: null };
        }
      }
      const firstActive = activeShopList[0];
      if (firstActive && firstActive.today) {
        st.lastRound = st.lastRounds[firstActive.id];
        st.lastError = scrub(String(firstActive.today.blockedReason || firstActive.lastError || '')) || null;
      } else {
        st.lastError = st.lastRound && st.lastRound.reason ? scrub(String(st.lastRound.reason)) : (st.lastError ? scrub(String(st.lastError)) : null);
      }

      // 3) 事件流增量消费（唯一入口；游标 = evtSeq）
      const stream = (typeof m.getEventStream === 'function')
        ? m.getEventStream(drill._lastEvtSeq)
        : null;

      if (stream) {
        // 3a) 缺口先报：两次轮询之间被裁剪掉的事件必须**明确记录**，随后继续同步
        if (stream.droppedCount > 0) {
          const ranges = stream.dropped
            .map((d) => `${d.firstSeq}-${d.lastSeq}（${d.count} 条）`)
            .join('、');
          pushLog('warn',
            `日志缺口：上次同步后事件缓存发生裁剪，共丢失 ${stream.droppedCount} 条事件（序号 ${ranges}）；`
            + `后续事件继续同步，如需完整历史请查阅审计文件。`);
        }

        for (const evt of stream.events) {
          if (!evt || typeof evt.evtSeq !== 'number') continue;
          if (evt.evtSeq <= drill._lastEvtSeq) continue; // 幂等：绝不重复
          // 2026-09-15 修复第 1 项（第二轮）：**按显式 evtType 分派**。
          // 旧行为：靠字段形状猜类型（`evt.actionType !== undefined` 判批次），
          // 于是开启演练的 trigger（原携带 actionType:'enable'）被误判为批次，
          // 显示成"开启批次结果：unknown"——用户看到的是错的结论。
          // 修复：Monitor 为每条事件打上显式 evtType，消费方无歧义分派；
          // 仅当 evtType 缺失（旧 Monitor/兼容路径）才回退到形状推断。
          const type = evt.evtType || null;
          const isJudgement = type ? type === 'judgement' : (evt.kind === 'judgement');
          const isBatch = type ? type === 'batch' : (!isJudgement && (
            evt.actionType !== undefined || evt.action !== undefined
            || evt.outcome !== undefined || evt.counts !== undefined
            || evt.allPausedConfirmed !== undefined || evt.allEnabledConfirmed !== undefined
            || evt.allClosedConfirmed !== undefined
          ));
          const isTrigger = type ? type === 'trigger' : (!isJudgement && !isBatch && (
            evt.mode !== undefined || evt.failed !== undefined
            || evt.costText !== undefined || evt.targetCount !== undefined
          ));
          const isProcess = type ? type === 'process' : false;
          const isError = type
            ? type === 'error'
            : (!isJudgement && !isBatch && !isTrigger && !isProcess && typeof evt.error === 'string');

          if (isJudgement) {
            // 每个完整周期一条；超出缓存后仍能继续接收（evtSeq 游标）
            pushLog(evt.over === true ? 'warn' : 'info', describeJudgement(evt));
            // 飞书通知：同一轮只推一次（cycleNo 幂等），失败只记日志不影响值守
            notifyJudgement(evt).catch(() => {});
          } else if (isBatch) {
            // 批次结果事件（重试/回读结论随 outcome/confirmReason/remaining 一并进入日志）
            const kind = actionKindOf(evt);
            const ok = evt.allClosedConfirmed === true || evt.allPausedConfirmed === true
              || evt.allEnabledConfirmed === true || evt.outcome === 'ok';
            pushLog(ok ? 'info' : 'warn', describeBatch(evt, kind));
          } else if (isTrigger) {
            pushLog(evt.failed ? 'error' : (evt.mode === 'dry' ? 'info' : 'warn'), describeTrigger(evt));
          } else if (isProcess) {
            // 真实过程事件（runner/executor 的 retry/paused/view/identity/abort/done/step…）
            pushLog((evt.failed === true || evt.error) ? 'error' : 'info', describeProcess(evt));
            if (evt.kind === 'poll' && evt.step === 'mixed-stuck-gate') {
              notifyMixedStuckGate(evt).catch(() => {});
            }
          } else if (isError) {
            pushLog('error', describeError(evt));
          }
          drill._lastEvtSeq = evt.evtSeq;
        }
        // 即使本轮 events 为空，也要推进游标到当前最大序号（防止后续 dropped 判定错位）
        if (typeof stream.seq === 'number' && stream.seq > drill._lastEvtSeq
          && stream.events.length === 0) {
          drill._lastEvtSeq = stream.seq;
        }
      } else {
        // 兼容旧 Monitor（无事件流）：退化为按数组消费，并在日志中明确说明局限
        legacySyncByArray(status);
      }

      // 4) 开启相位状态变化（每次改为记一条，含失败/未知原因）
      for (const item of st.enablePhaseToday || []) {
        const rec = item.record || {};
        const key = `${item.shopId}:${rec.at || ''}`;
        if (drill._lastEnableSeen[item.shopId] === key) continue;
        drill._lastEnableSeen[item.shopId] = key;
        const label = { in_progress: '开启执行中', success: '开启成功', failed: '开启失败', unknown: '开启结果未知（需回读）', dry_done: '开启（演练，未点击）' }[rec.status] || rec.status;
        const lvl = rec.status === 'success' ? 'info' : (rec.status === 'failed' ? 'error' : (rec.status === 'unknown' ? 'warn' : 'info'));
        pushLog(lvl, `每日开启相位：${label}（店铺 ${item.shopId}，日期 ${rec.date || '—'}${rec.phase ? `，阶段 ${rec.phase}` : ''}）`
          + (rec.reason ? `；说明：${rec.reason}` : ''));
      }
    } catch (e) {
      pushLog('error', `状态同步异常：${(e && e.message) || String(e)}`);
    }
  }

  /**
   * 兼容路径（旧 Monitor 无 getEventStream）：按数组尾部消费。
   * 明确声明局限：有界数组被裁剪时可能漏事件——这也是必须升级 Monitor 的原因。
   */
  function legacySyncByArray(status) {
    const _harvest = (arr) => {
      const list = Array.isArray(arr) ? arr.slice().reverse() : [];
      return list;
    };
    const trig = _harvest(status.triggers);
    for (let i = drill._lastTriggersSeenLegacy || 0; i < trig.length; i += 1) {
      const t = trig[i];
      if (t) pushLog(t.failed ? 'error' : (t.mode === 'dry' ? 'info' : 'warn'), describeTrigger(t));
    }
    drill._lastTriggersSeenLegacy = trig.length;
    const acts = _harvest(status.actions);
    for (let i = drill._lastActionsSeenLegacy || 0; i < acts.length; i += 1) {
      const a = acts[i];
      if (!a) continue;
      const kind = actionKindOf(a);
      const ok = a.allClosedConfirmed === true || a.allPausedConfirmed === true || a.allEnabledConfirmed === true;
      pushLog(ok ? 'info' : 'warn', describeBatch(a, kind));
    }
    drill._lastActionsSeenLegacy = acts.length;
    const errs = _harvest(status.recentErrors);
    for (let i = drill._lastErrorSeenLegacy || 0; i < errs.length; i += 1) {
      const e = errs[i];
      if (e) pushLog('error', describeError(e));
    }
    drill._lastErrorSeenLegacy = errs.length;
    pushLog('warn', '当前 Monitor 未提供事件流（evtSeq）；已退化为按有界数组消费，可能漏事件。');
  }

  /**
   * 只读运行时版本指纹：require.resolve 实际解析路径 + 该路径字节 sha256。
   * 只写启动日志/只读状态；不写 Cookie、店铺 ID、令牌、密钥。
   * 不把工作区文件存在当作运行时已加载证据。
   */
  function collectRuntimeFingerprint() {
    if (drill._runtimeFingerprint) return drill._runtimeFingerprint;
    try {
      const fpMod = promo('src/lib/runtime-fingerprint.js');
      const fp = fpMod.computeRuntimeFingerprint([
        { id: 'watch-drill', path: __filename },
      ]);
      drill._runtimeFingerprint = fp;
      const line = fpMod.formatFingerprintLine(fp);
      pushLog('info', line);
      try { console.log(line); } catch (_) { /* 启动日志尽力而为 */ }
      return fp;
    } catch (err) {
      const fp = {
        buildMarker: null,
        at: new Date().toISOString(),
        pid: process.pid,
        ok: false,
        error: String((err && err.message) || err).slice(0, 160),
        files: [],
      };
      drill._runtimeFingerprint = fp;
      pushLog('warn', `运行时版本指纹不可用：${fp.error}`);
      return fp;
    }
  }

  // ── 对外操作 ─────────────────────────────────────────────────────────────
  /**
   * 服务启动装配（2026-09-15 上线；2026-10-09 客户要求改为自动启动值守）：
   * 3443 进程启动即调用，不依赖任何页面访问。
   * - 装配 Monitor（只读装配）；
   * - 按配置自动登记独立每日首次开启检查任务（重启自动恢复；用户独立停用除外）；
   * - **按客户要求自动启动推广值守一次**（幂等；本次运行中人工停止后页面重开不恢复；
   *   下一次服务启动再次自动启动）；
   * - 启动后台周期同步：无人打开页面也持续转译事件流并落盘值守日志。
   */
  function boot() {
    try { collectRuntimeFingerprint(); } catch (_) { /* 指纹失败不阻塞装配 */ }
    try {
      ensureMonitor();
    } catch (e) {
      pushLog('error', `值守装配失败（服务启动）：${(e && e.message) || String(e)}`);
      return snapshot();
    }
    const m = drill._monitor;
    // 费比暂停是最高业务优先级：服务启动必须先启动暂停巡查，再登记每日开启。
    try { refreshGates(); } catch (_) { /* 门槛快照失败不阻塞自动启动 */ }
    if (opts.autostartOnBoot !== false) {
      pushLog('info', '服务启动先启动推广值守（费比暂停最高优先级）；页面打开/关闭/刷新只读，不改变后台值守状态');
      start();
    }
    if (m.enableSchedulerShouldRun()) {
      const r = m.startEnableScheduler({ reason: '服务启动自动恢复' });
      if (r && r.ok === false) {
        pushLog('warn', `每日首次开启检查任务登记失败：${r.reason}`);
      } else {
        const t = (drill.state.enableTask = syncEnableTask()) || {};
        pushLog('info', `独立每日首次开启检查任务已登记：每日 ${t.firstCheckTime || '00:05'}（上海）后检查当天是否暂停，暂停才作为当天首次开启；`
          + `下次 ${t.nextRunAt || '—'}；与"启动值守"相互独立（停止值守不取消本任务）。`);
      }
    } else {
      const cf = (m.config.monitor && m.config.monitor.chengfang) || {};
      pushLog('info', cf.enableSchedulerEnabled === true
        ? '每日首次开启检查任务保持"用户独立停用"状态（服务重启不自动恢复，可在页面手动恢复）'
        : '独立每日首次开启检查任务未启用（monitor.chengfang.enableSchedulerEnabled=false）');
    }
    // 客户目标（2026-10-09 AD-AUTOSTART）：推广值守随主服务启动自动启动一次（幂等；
    // 本次运行中人工停止后页面重开不恢复；下一次服务启动再次自动启动）。
    // - 隔离逃逸：opts.autostartOnBoot === false 时不自动启动（仅供不希望 _intervalLoop
    //   干扰单店派发计数的隔离测试使用；生产服务启动不传该 opt，默认自动启动）。
    if (!drill._syncTimer) {
      drill._syncTimer = setInterval(() => { try { syncFromMonitor(); } catch (_) { /* 后台同步失败不影响运行 */ } }, 60 * 1000);
      if (typeof drill._syncTimer.unref === 'function') drill._syncTimer.unref();
    }
    if (drill._notify.enabled) {
      pushLog('info', `飞书通知已启用：每轮巡查数据经 Hermes（hermes send）推送至 ${drill._notify.target}；发送失败只记日志，不影响值守。`);
    }
    syncFromMonitor();
    return snapshot();
  }

  /** 独立每日开启任务：停用（页面控制；持久化，重启不自动恢复）。 */
  function stopEnableScheduler() {
    try {
      const m = ensureMonitor();
      const r = m.stopEnableScheduler({ byUser: true, reason: '页面独立停用' });
      pushLog(r && r.wasRunning ? 'warn' : 'info', `每日开启任务已停用（${r && r.wasRunning ? '此前运行中，已中止未派发的开启' : '此前未在运行'}）；暂停值守不受影响。`);
    } catch (e) {
      pushLog('error', `停用每日开启任务失败：${(e && e.message) || String(e)}`);
    }
    syncFromMonitor();
    return snapshot();
  }

  /** 独立每日开启任务：恢复（清除独立停用标记并重新登记）。 */
  function startEnableScheduler() {
    try {
      const m = ensureMonitor();
      const r = m.resumeEnableScheduler({ reason: '页面手动恢复' });
      if (r && r.ok === false) pushLog('warn', `每日开启任务恢复失败：${r.reason}`);
    } catch (e) {
      pushLog('error', `恢复每日开启任务失败：${(e && e.message) || String(e)}`);
    }
    syncFromMonitor();
    return snapshot();
  }

  function start() {
    const st = drill.state;
    if (st.running && drill._monitor && drill._monitor.running) {
      pushLog('info', '值守已在运行，忽略重复启动（不叠加调度循环）');
      return snapshot();
    }
    let monitor;
    try {
      monitor = ensureMonitor();
    } catch (e) {
      st.lastError = scrub(String((e && e.message) || e));
      pushLog('error', `值守启动失败：${st.lastError}（不启动调度）`);
      return snapshot();
    }
    const r = monitor.start();
    if (r && r.ok === false) {
      st.lastError = scrub(String(r.reason));
      pushLog('error', `值守启动被拒：${r.reason}`);
      return snapshot();
    }
    if (r && r.alreadyRunning) {
      pushLog('info', '值守已在运行，忽略重复启动（不叠加调度循环）');
    } else {
      st.startedAt = new Date(drill._now()).toISOString();
      st.stoppedAt = null;
      st.lastError = null;
      const g = st.gates || {};
      pushLog('info',
        `值守启动 · 店铺 ${(drill.shops || []).map((s) => (s.platform === 'pinduoduo' ? '拼多多/' : '抖店/') + s.name).join('，') || drill.shopName} · 模式：${monitor.modeLabel}；`
        + `每日 ${g.firstCheckTime || '00:05'} 后首查（暂停才作为当天首次开启，已开启零点击记完成），${String(g.dailyStartHour).padStart(2, '0')}:00 后每 ${g.intervalMinutes} 分钟费比检查；`
        + `规则：当天费用÷当天全店订单 严格超过 1 元/单（整数分 >）即暂停乘方；绝不删除广告。`);
    }
    syncFromMonitor();
    return snapshot();
  }

  function stop() {
    if (drill._monitor) {
      drill._monitor.stop();
      pushLog('info', '值守停止：不再开始新一轮；正在进行的操作按明确状态结束后停止（已发出的请求继续回读确认）');
    }
    const st = drill.state;
    st.running = false;
    st.stoppedAt = new Date(drill._now()).toISOString();
    st.status = 'idle';
    st.nextRunAt = null;
    return snapshot();
  }

  // ── 自动发布选品卡点证据：只读扫描 + 店铺数据投影（PROMO-AUTO-BLOCKER-VIEW-20261104）──
  // 唯一证据来源：plan-publisher 在选品页卡点时写入的失败现场截图——
  //   隔离店：<publisher>/shop-state/<slug>__<account>/blocker-evidence/latest.{json,png}
  //   legacy 默认店：<publisher>/blocker-evidence/latest.{json,png}
  // 纯 fs 只读（不写文件、不启动调度/浏览器、不读 Cookie）。严格白名单：
  // kind=screenshot、source=plan-publisher-selection-page、reason ∈ 两类不足30卡点、
  // 图片名固定 latest.png 且两文件实际存在；meta.reasonText 一律不信任，
  // 展示文案由服务端白名单映射——广告读取（千川/乘方）窗口形状永远不被认可。
  // 图片 URL 只携带服务端扫描产生的不透明 key；请求参数绝不参与本地路径拼接。
  const BLOCKER_PUBLISHER_DIR = (typeof opts.blockerPublisherDir === 'string' && opts.blockerPublisherDir)
    || path.join(PROMO_GUARD_DIR, 'plan-publisher');
  const BLOCKER_REASON_TEXT = Object.freeze({
    'still-not-30-valid': '商品不足30个',
    'catalog-exhausted-or-safe-pagination-boundary': '商品不足30个（目录/翻页边界）',
  });
  function tsOf(iso) { const t = Date.parse(typeof iso === 'string' ? iso : ''); return Number.isNaN(t) ? 0 : t; }
  function scanBlockerEvidence() {
    const out = [];
    const evDirs = [];
    try {
      const ssRoot = path.join(BLOCKER_PUBLISHER_DIR, 'shop-state');
      for (const name of fs.readdirSync(ssRoot)) {
        const full = path.join(ssRoot, name);
        try { if (fs.statSync(full).isDirectory()) evDirs.push(path.join(full, 'blocker-evidence')); } catch (_) { /* 不可读的店目录跳过 */ }
      }
    } catch (_) { /* shop-state 不存在 = 无隔离店证据 */ }
    evDirs.push(path.join(BLOCKER_PUBLISHER_DIR, 'blocker-evidence')); // legacy 默认店（非隔离目录）
    for (const evDir of evDirs) {
      let meta = null;
      try { meta = JSON.parse(fs.readFileSync(path.join(evDir, 'latest.json'), 'utf8')); } catch (_) { continue; }
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
      if (meta.kind !== 'screenshot') continue;
      if (meta.source !== 'plan-publisher-selection-page') continue;
      if (typeof meta.reason !== 'string' || !BLOCKER_REASON_TEXT[meta.reason]) continue;
      if (meta.image !== 'latest.png') continue;
      if (typeof meta.shop !== 'string' || !meta.shop.trim()) continue;
      const pngFile = path.join(evDir, 'latest.png'); // 文件名恒为服务端常量，绝不来自请求
      try { if (!fs.statSync(pngFile).isFile()) continue; } catch (_) { continue; }
      out.push({
        key: crypto.createHash('sha256').update(evDir).digest('hex').slice(0, 16),
        pngFile,
        shop: meta.shop.trim().slice(0, 60),
        reason: meta.reason,
        reasonText: BLOCKER_REASON_TEXT[meta.reason],
        capturedAt: (typeof meta.capturedAt === 'string' && !Number.isNaN(Date.parse(meta.capturedAt))) ? meta.capturedAt : null,
        businessDate: typeof meta.businessDate === 'string' ? meta.businessDate : null,
      });
    }
    return out;
  }
  function toBlockerView(e) {
    return {
      kind: 'screenshot',
      reason: e.reason,
      reasonText: e.reasonText,
      capturedAt: e.capturedAt,
      businessDate: e.businessDate,
      url: '/api/watch-drill/blocker-image?key=' + encodeURIComponent(e.key),
    };
  }
  /** 扫描结果投影为页面店铺数据：planPublishing.shops[] 逐店挂各自卡点；blocker 为当前店镜像。
   *  最小合并：只附加/刷新 blocker 与 shops 两个键，planPublishing 里既有的当日发布字段
   *  （status/plans/attempts 等，若由其它装配链路写入）一律原样保留，绝不整对象覆盖。 */
  function planPublishingView() {
    let entries = [];
    try { entries = scanBlockerEvidence(); } catch (_) { entries = []; }
    drill._blockerEntries = entries;
    const byShop = new Map();
    for (const e of entries) {
      const prev = byShop.get(e.shop);
      // 同名店多账户目录时取 capturedAt 最新一条（单店目录本身 latest 同名覆盖，有界）
      if (!prev || tsOf(e.capturedAt) > tsOf(prev.blocker.capturedAt)) {
        byShop.set(e.shop, { name: e.shop, blocker: toBlockerView(e) });
      }
    }
    const names = String(drill.shopName || '').split('、');
    const current = entries.filter((e) => names.includes(e.shop))
      .sort((a, b) => tsOf(b.capturedAt) - tsOf(a.capturedAt))[0] || null;
    const existing = drill.state.planPublishing && typeof drill.state.planPublishing === 'object' && !Array.isArray(drill.state.planPublishing)
      ? drill.state.planPublishing : {};
    return {
      ...existing,
      blocker: current ? toBlockerView(current) : null,
      shops: [...byShop.values()],
    };
  }

  function snapshot() {
    const st = drill.state;
    if (drill._monitor) {
      try {
        st.businessDate = shanghaiDate(drill._now());
        st.clock = shanghaiClockText(drill._now());
      } catch (_) { /* 时钟异常不阻塞快照 */ }
    }
    const m = drill._monitor;
    // 2026-09-15 修复第 2 项（第二轮）：**首次启动前**也读取配置展示真实模式。
    // 旧行为：未启动时 gates=null、realMode 回落到构造时的 false → 用户误以为
    // "必然是演练、安全"。修复：未启动时只读加载配置（不启动调度/浏览器/广告），
    // 用 computeGates() 如实展示 configuredRealMode 与门槛；未知模式显示"待核实"。
    let gates = st.gates;
    if (!m) {
      try {
        loadConfigReadOnly();
        gates = computeGates();
        st.gates = gates;
        drill.realMode = gates.realMode === true;
        drill.shopName = (drill._config && Array.isArray(drill._config.shops))
          ? (drill._config.shops.filter((s) => s && s.deleted !== true).map((s) => s.displayName || s.name || s.id).join('、') || '—')
          : drill.shopName;
        drill.shops = (drill._config && Array.isArray(drill._config.shops))
          ? drill._config.shops.filter((s) => s && s.deleted !== true).map((s) => ({
              id: s.id, name: s.displayName || s.name || s.id, platform: s.platform || 'douyin',
            }))
          : drill.shops;
        // 未装配 Monitor（boot 前）：如实展示"调度器未运行"；配置开关与停用标记未知不臆断
        if (!st.enableTask) {
          const cf = (drill._config && drill._config.monitor && drill._config.monitor.chengfang) || {};
          st.enableTask = {
            running: false, configEnabled: cf.enableSchedulerEnabled === true,
            stoppedByUser: null, phase: null, nextRunAt: null, lastRunAt: null,
            lastMissedReason: null,
            firstCheckMinuteOfDay: gates.firstCheckMinuteOfDay, firstCheckTime: gates.firstCheckTime,
            dailyStartHour: gates.dailyStartHour,
          };
        }
      } catch (_) { /* 读配置失败：保留 null/未知，不臆断 */ }
    }
    // 终态统一递归脱敏：snapshot 整包（含 shopRows.today/lastRounds/lastError/嵌套对象）不得含原始凭据
    return scrubDeep({
      shopName: drill.shopName,
      shops: drill.shops || [],
      shopRows: st.shopRows || [],
      // 运行期店铺发现结果（第 13 阶段补验证）：如实透出落盘成功/待重试，集成层不假称成功
      shopDiscovery: st.shopDiscovery || null,
      lastRounds: st.lastRounds || {},
      // 手动验证每日开启（2026-09-29 第 10 阶段）：异步状态可回读（running/done/failed）
      manualVerify: (m && typeof m.getManualEnableVerifyStatus === 'function')
        ? m.getManualEnableVerifyStatus()
        : (st.manualVerify || null),
      realMode: m ? m.realMode === true : (gates ? gates.realMode === true : drill.realMode),
      // 首次启动前也如实告知：模式是否已知、配置声明的模式是什么
      realModeKnown: gates ? gates.modeKnown !== false : false,
      modeText: gates ? gates.modeText : '待核实（尚未读取配置）',
      running: st.running,
      status: st.status,
      statusText: STATUS_TEXT[st.status] || st.status,
      roundNo: st.roundNo,
      cycleNo: m ? (m.cycleNo || 0) : 0,
      startedAt: st.startedAt,
      stoppedAt: st.stoppedAt,
      lastCheckAt: st.lastCheckAt,
      nextRunAt: st.nextRunAt,
      lastError: st.lastError,
      lastRound: st.lastRound,
      gates,
      enableTask: st.enableTask || null,
      polling: st.polling || (gates && gates.polling) || null,
      cookieWriteback: st.cookieWriteback || null,
      phase: st.phase,
      windowBlockReason: st.windowBlockReason,
      enablePhaseToday: st.enablePhaseToday,
      businessDate: st.businessDate || null,
      clock: st.clock || null,
      // 事件流游标（供界面/排障核对"日志是否真的连续"）
      evtSeq: m ? (m._evtSeq || 0) : 0,
      consumedEvtSeq: drill._lastEvtSeq,
      // 飞书通知（Hermes send）最近状态
      notify: {
        enabled: drill._notify.enabled,
        target: drill._notify.target,
        lastCycleNo: drill._notify.lastCycleNo,
        lastAt: drill._notify.lastAt,
        lastStatus: drill._notify.lastStatus,
        lastError: drill._notify.lastError,
      },
      // 广告开/关状态（今日执行记录推导）与当前生效阈值（页面主信息/控件回显）
      adState: st.adState || null,
      threshold: st.thresholdCents != null
        ? { cents: st.thresholdCents, yuan: st.thresholdCents / 100 }
        : null,
      // 只读运行时版本指纹（非敏感；require.resolve 路径 + 文件 sha256）
      runtimeFingerprint: drill._runtimeFingerprint || collectRuntimeFingerprint(),
      // 自动发布选品卡点证据投影（逐店；仅白名单内的选品页截图证据，无证据为 null/空）
      planPublishing: planPublishingView(),
    });
  }

  /**
   * 最近一次日志缺口（2026-09-15 修复第 3 项，第二轮）。
   *
   * 旧行为：从日志文本正则回读 "共丢失 N 条"，只能反映**最后一条**缺口日志，
   * 且与 Monitor 的真实计数脱节（写 1000 留 300 时只报 50）。
   * 修复：直接用 Monitor 的 `getEventStream().droppedCount`（= 累计裁剪 + 未消费区段），
   * 这才是当前消费游标之后的**真实**缺口；日志文本仅作为兜底（无 Monitor 时）。
   */
  function latestGap() {
    const m = drill._monitor;
    if (m && typeof m.getEventStream === 'function') {
      try {
        const s = m.getEventStream(drill._lastEvtSeq);
        if (typeof s.droppedCount === 'number') {
          // 无缺口时返回 null（与既有 HTTP 契约一致：gap=null 表示"未发生裁剪"）
          if (s.droppedCount === 0) return null;
          return { droppedCount: s.droppedCount, trimmedTotal: s.trimmedTotal || 0, source: 'eventStream' };
        }
      } catch (_) { /* 回退到日志文本 */ }
    }
    for (let i = drill._logs.length - 1; i >= 0; i -= 1) {
      const mm = /日志缺口：.*共丢失 (\d+) 条事件/.exec(drill._logs[i].msg);
      if (mm) return { at: drill._logs[i].t, droppedCount: Number(mm[1]), source: 'logText' };
    }
    return null;
  }

  /**
   * 危险确认弹窗的当前实测状态（2026-09-15 第 7 项）。
   * 开启（shop_enable / batch_enable）确认弹窗结构**尚未实测** →
   * 保守策略：出现任何未知确认弹窗一律阻断，绝不盲点"确定"。
   * 界面据此必须显示"阻断"而不是"会执行"。
   */
  const CONFIRM_DIALOG_MEASURED = {
    batch_pause: true,   // 实测「确定要暂停N条计划吗？」
    batch_enable: true,  // 2026-09-15 真机实测：商品自选批量开启**无确认弹窗**（点击即生效，回读确认）
    shop_disable: true,  // 实测「确定关闭乘方投放吗？」
    shop_enable: true,   // 2026-09-15 真机实测：「为保证投放的唯一性…受到互斥影响…」【再想想】【确定】
  };

  async function serveHttp(req, res) {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const readBody = (r) => new Promise((resolve) => {
      let raw = '';
      r.on('data', (c) => { raw += c; if (raw.length > 10000) r.destroy(); });
      r.on('end', () => { try { resolve(raw ? JSON.parse(raw) : null); } catch (_) { resolve(null); } });
      r.on('error', () => resolve(null));
    });
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch (_) { return send(400, { error: 'URL 非法' }); }
    const p = url.pathname;
    try {
      if (p === '/api/watch-drill/start' && req.method === 'POST') return send(200, { ok: true, state: start() });
      if (p === '/api/watch-drill/stop' && req.method === 'POST') return send(200, { ok: true, state: stop() });
      // 独立每日开启任务控制（与"启动值守"完全分离；页面提供独立按钮）
      if (p === '/api/watch-drill/daily-enable/start' && req.method === 'POST') return send(200, { ok: true, state: startEnableScheduler() });
      if (p === '/api/watch-drill/daily-enable/stop' && req.method === 'POST') return send(200, { ok: true, state: stopEnableScheduler() });
      // 手动验证每日开启（2026-09-29 第 10 阶段）：body={shopId}；单店任意时刻触发同一开启预检链。
      // 异步执行（HTTP 不悬挂），进度经 GET /state 的 manualVerify 字段回读；不改变自动排程。
      if (p === '/api/watch-drill/daily-enable/verify' && req.method === 'POST') {
        const body = await readBody(req);
        const shopId = body && body.shopId;
        if (!shopId) return send(400, { ok: false, error: '缺少 shopId' });
        const m2 = ensureMonitor();
        const r = m2.runManualEnableVerify(String(shopId));
        pushLog(r.ok ? 'info' : 'warn', `手动验证每日开启${r.ok ? '已启动' : '被拒绝'}：${shopId}${r.error ? ' · ' + r.error : ''}`);
        return send(r.ok ? 200 : 409, { ...r, state: snapshot() });
      }
      // 阈值调整（2026-09-21）：body 为 { thresholdCents } 或 { yuan }；点「确定」后才生效并落盘
      if (p === '/api/watch-drill/threshold' && req.method === 'POST') {
        const body = await readBody(req);
        let cents = null;
        if (body && body.thresholdCents != null) cents = Number(body.thresholdCents);
        else if (body && body.yuan != null) cents = Math.round(Number(body.yuan) * 100);
        if (cents == null || !Number.isFinite(cents)) {
          return send(400, { ok: false, error: '缺少有效阈值（thresholdCents 或 yuan）' });
        }
        const m2 = ensureMonitor();
        const r = m2.setRuleThreshold(cents);
        // 2026-09-21 用户要求：阈值确认后**立即**做一次数据抓取+判定+操作，并按当前
        // 时间重排下次半小时检查（pollNowAndReschedule：完成+30 分钟，跨日规则不变）。
        // 仅在阈值确实变化时触发（unchanged/失败不空跑巡查）；触发结果如实记日志，
        // 巡查失败不影响阈值本身已生效。
        let poll = null;
        if (r.ok && !r.unchanged && m2.running) {
          try {
            poll = await m2.pollNowAndReschedule('threshold-change');
            pushLog('info', `阈值变更联动巡查：${poll.ok ? `已完成（周期 ${poll.cycleNo}），下次检查 ${poll.nextRunAt ? poll.nextRunAt.replace('T', ' ').slice(0, 19) : '—'}（以本次完成时间为基准重排）` : `未执行：${poll.reason}`}`);
          } catch (e) {
            poll = { ok: false, reason: String((e && e.message) || e) };
            pushLog('warn', `阈值变更联动巡查失败：${poll.reason}（定时巡查不受影响）`);
          }
        }
        syncFromMonitor();
        pushLog(r.ok ? 'info' : 'warn', `阈值调整${r.ok ? '成功' : '失败'}：${r.ok ? `${r.from}分 → ${r.thresholdCents}分（${r.persisted ? '已落盘，重启后保持' : '仅内存生效（未落盘）'}）` : r.reason}`);
        return send(200, r.ok
          ? { ok: true, result: r, poll: poll ? { ok: !!poll.ok, cycleNo: poll.cycleNo, nextRunAt: poll.nextRunAt, reason: poll.reason } : null, state: snapshot() }
          : { ok: false, error: r.reason, state: snapshot() });
      }
      // 逐店只读更新 / 修改 / 删除（2026-09-24 多店铺生产接入）
      // 推广广告控制仅抖店；删除后调度器与手动接口都会再次检查活动列表。
      if (p === '/api/watch-drill/shop/refresh' && req.method === 'POST') {
        const body = await readBody(req);
        const shopId = body && body.shopId;
        if (!shopId) return send(400, { ok: false, error: '缺少 shopId' });
        const m2 = ensureMonitor();
        const r = await m2.refreshShopData(String(shopId));
        syncFromMonitor();
        pushLog(r.ok ? 'info' : 'warn', `单店立即更新（只读）${r.ok ? '完成' : '失败'}：${shopId}${r.reason ? ' · ' + r.reason : ''}`);
        return send(r.ok ? 200 : 400, { ...r, state: snapshot() });
      }
      if (p === '/api/watch-drill/shop/update' && req.method === 'POST') {
        const body = await readBody(req);
        const shopId = body && body.shopId;
        if (!shopId) return send(400, { ok: false, error: '缺少 shopId' });
        const m2 = ensureMonitor();
        const r = m2.updateShop(String(shopId), {
          displayName: body.displayName,
          name: body.name,
          thresholdCents: body.thresholdCents,
        });
        syncFromMonitor();
        pushLog(r.ok ? 'info' : 'warn', `单店修改${r.ok ? '已落盘' : '失败'}：${shopId}${r.reason ? ' · ' + r.reason : ''}${r.rolledBack ? '（内存已回滚）' : ''}`);
        return send(r.ok ? 200 : 400, { ...r, error: r.ok ? undefined : r.reason, state: snapshot() });
      }
      if (p === '/api/watch-drill/shop/delete' && req.method === 'POST') {
        const body = await readBody(req);
        const shopId = body && body.shopId;
        if (!shopId) return send(400, { ok: false, error: '缺少 shopId' });
        const m2 = ensureMonitor();
        const r = m2.deleteShop(String(shopId));
        syncFromMonitor();
        pushLog(r.ok ? 'warn' : 'error', `单店删除${r.ok ? '已落盘（历史与 Cookie 保留；不影响其他店在途任务）' : '失败'}：${shopId}${r.reason ? ' · ' + r.reason : ''}`);
        return send(r.ok ? 200 : 400, { ...r, error: r.ok ? undefined : r.reason, state: snapshot() });
      }
      if (p === '/api/watch-drill/state' && req.method === 'GET') { syncFromMonitor(); return send(200, { ok: true, state: snapshot() }); }
      if (p === '/api/watch-drill/logs' && req.method === 'GET') {
        syncFromMonitor();
        const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
        const logs = drill._logs.filter((l) => l.seq > since);
        const gap = latestGap();
        return send(200, {
          ok: true,
          seq: drill._seq,
          logs,
          gap,                                        // 明确的日志缺口（真实 droppedCount）
          droppedCount: gap ? gap.droppedCount : 0,   // 顶层直供：当前消费游标之后的真实缺口
          evtSeq: drill._monitor ? (drill._monitor._evtSeq || 0) : 0,
          consumedEvtSeq: drill._lastEvtSeq,
          confirmDialogs: CONFIRM_DIALOG_MEASURED, // 未实测的确认弹窗仍为阻断
        });
      }
      // 受控只读卡点截图路由：请求参数只接受服务端当场扫描出的不透明 key；
      // key→文件路径的映射由 scanBlockerEvidence 在服务端建立（文件名恒为 latest.png），
      // 未知 key、注入式路径、非 GET 一律 404，绝不打开任意本地文件。
      if (p === '/api/watch-drill/blocker-image') {
        if (req.method !== 'GET') return send(404, { error: 'Not Found' });
        const key = String(url.searchParams.get('key') || '');
        let fresh = [];
        try { fresh = scanBlockerEvidence(); } catch (_) { fresh = []; }
        drill._blockerEntries = fresh;
        const e = /^[0-9a-f]{16}$/.test(key) ? fresh.find((x) => x.key === key) : null;
        if (!e) return send(404, { error: '无匹配的卡点证据（未知 key 或证据已失效）' });
        let buf = null;
        try { buf = fs.readFileSync(e.pngFile); } catch (_) { return send(404, { error: '截图读取失败' }); }
        if (!buf || !buf.length || buf.length > 8 * 1024 * 1024) return send(503, { error: '截图文件为空或过大' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        return res.end(buf);
      }
      return send(404, { error: 'Not Found' });
    } catch (e) {
      return send(500, { error: String((e && e.message) || e).slice(0, 200) });
    }
  }

  return {
    start,
    stop,
    /** 服务启动装配：登记独立每日开启任务 + 后台周期同步（不启动暂停值守）。 */
    boot,
    /** 独立每日开启任务控制（与 start/stop 值守相互独立）。 */
    startEnableScheduler,
    stopEnableScheduler,
    snapshot,
    serveHttp,
    /** 显式同步（测试/调试用；HTTP 各接口内部已自动调用）。 */
    sync() { syncFromMonitor(); return snapshot(); },
    /** 重读门槛快照（运行中配置变更后立即反映）。 */
    refreshGates,
    /** 门槛快照（未启动时也只读读配置，不启动调度/浏览器/广告）。 */
    gates() { loadConfigReadOnly(); return computeGates(); },
    /** 事件流游标（排障/测试用）。 */
    get cursor() { return { evtSeq: drill._lastEvtSeq, cycleNo: drill._lastCycleNo }; },
    get state() { return drill.state; },
    get logs() { return drill._logs.slice(); },
    confirmDialogs: CONFIRM_DIALOG_MEASURED,
    _internal: drill,
    translateSwitchResult,
    /** 多店铺行构建（测试/界面复用）。 */
    buildShopRows,
  };
}

module.exports = { createWatchDrill, STATUS_TEXT, scrub, scrubDeep, deriveAdState, buildShopRows };

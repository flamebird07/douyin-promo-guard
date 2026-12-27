'use strict';

/**
 * 巨量千川只读读取器 v2（第五轮重构）。
 *
 * 页面证据（2026-09-13 实测，evidence/）：
 * - 入口：抖店首页顶部"巨量千川" → 新标签 qianchuan.jinritemai.com/home?aavid=<账户ID>；
 *   头部 class shop-name 两个元素（账户名"伊人美"+ ID），ID 兜底全文检索。
 * - 费用：首页 summaryCard "账户整体消耗(元)" = 乘方+标准投放+全域投放+品牌投放 分项之和；
 *   统计周期 datepicker 两 input = 当天；更新时间 refreshTime-*（数据概览区块）。
 * - 投放类型入口（覆盖表依据，实测）：
 *   · 全域投放：导航 data-e2e="…navigatormenu_uni_promotion" → /uni-prom（二级 tab 全域投放/标准投放）；
 *     行 tr.ovui-tr（含 .oc-switch 才是计划行），计划名 oc-typography-value-int，
 *     行内无计划ID → 点击计划名进详情页（新标签或同页）"计划ID：xxx"/URL adId 实测；
 *   · 标准投放：全域页二级 tab → /promotion-v2/standard，行内直接含"托管ID:<12-20位>"，
 *     状态词实测"已终止"（157 条，含分页）；
 *   · 乘方：导航 navigatormenu_overall → /uni-prom/overall 为**新建引导页**，
 *     无计划列表/开关（主文档 innerText 极少，未见 iframe 计划列表）——
 *     当天分项消耗 14.98→16.45 来自乘方，但控制对象本轮未定位 → 覆盖缺口；
 *   · 品牌投放：导航存在（navigatormenu_brand_promotion_bidding），本轮未接入读取 → 覆盖缺口。
 *
 * v2 修复（Codex 第五轮）：
 * - 行与稳定 ID 在行所在页当场绑定（行索引定位，同名计划各自独立，不按名称合并）；
 * - 返回列表后校验页码/行数，位置变化如实记录；
 * - 完整性元数据：total/已读行数/翻页轮数/行失败/未解析 全部如实返回；
 *   总数不符、翻页失败、游标不前进、解析失败、unresolved 非空 → complete=false，
 *   上层据此阻止"全店可关闭/已关闭"结论（不得把部分数据包装成完整清单）；
 * - 覆盖表：coverage 逐类型输出（费用分项↔管理入口↔对象↔ID↔开关↔完整性）；
 *   未接入类型（乘方/品牌）与读取不完整类型列入 coverageGaps → 零关闭；
 * - 资源清理：openQianchuanHome 任意初始化失败都关闭本次创建的浏览器；
 *   支持 browserFactory 注入（测试）。
 *
 * 安全：只读导航（入口/导航/tab/计划名/详情/翻页），绝不点击投放开关；
 * Cookie 只读加载；凭证零输出。closeAd 见 createQianchuanAdController（默认硬拒绝）。
 */

const { createHash } = require('node:crypto');
const fs = require('fs');
const path = require('path');
const { launchExecutableOption } = require('../login/browser-launch'); // MAC-1：edgePath 可选解析
const { AuthError, DataGuardError } = require('../lib/errors');
const { parseMoneyCents } = require('../lib/money');
const { shanghaiDate, shanghaiMs } = require('../lib/time');
const { resolveCookieFile, restoreDutyWorkCopy } = require('../login/session');
const { shopNamesOf } = require('../login/session');
const { buildAuthFailureSuffix } = require('../login/auth-failure-text');
const { fingerprintFile } = require('../login/cookie-writeback');
const { maskUrlQueries } = require('../lib/log');
const { checkpointQianchuanSessionCookies, discoverUnknownShopAccountId, probeQianchuanHeaderIdentityInPage } = require('../login/session-cookie-checkpoint');
const passiveCostOnly = Symbol('passiveCostOnly');
// COOKIE-PROCESS-ISOLATION-20261026：恢复候选专用独立浏览器进程工厂/关闭证明助手。
const { createCandidateBrowserFactory, closeBrowserProven } = require('../login/candidate-browser');
const { beginLauncherScope, runInLauncherScope, attestFromLauncherScope } = require('../lib/resource-attestation');
const { closableSideOfAd } = require('./ad-controller');
// AD-DOUDIAN-ARRIVAL-OVERLAY-20261019-F1：抖店首页营销浮窗有限处理（同页根证，与
// compass-order-reader 共用；本模块不写 Cookie、不改四层，循环依赖不存在）。
const { dismissDoudianArrivalOverlay } = require('./doudian-arrival-overlay');
// 抖店首页有界被动收敛语义（叶子模块，与登录侧独立候选验证共用同一份）。
const {
  isDoudianHomepageUrl,
  waitForDoudianHomepageSettled,
  sanitizePositiveMs,
  DEFAULT_SETTLE_TIMEOUT_MS,
  DEFAULT_SETTLE_INTERVAL_MS,
  MAX_SETTLE_ATTEMPTS,
} = require('../lib/settle-policy');

const { HOME_URL, openDoudianHomepage } = require('../lib/doudian-navigation');
const QC_HOME_MARKER = 'qianchuan.jinritemai.com';
const CONSUME_LABEL = '账户整体消耗';

// ── 抖店首页自动 SSO 收敛（R51）────────────────────────────────────
// 语义本体已下沉到 lib/settle-policy（45s/3s/严格首页判定/双保险限次），本模块只做
// 引用与原样再导出：登录侧的独立候选验证与主链必须共用**同一份**收敛语义，而登录
// 模块被本模块 require（反向 require 成循环依赖），故二者都指向该叶子模块。
// 根证仍是 reference-readonly-session.json：约 30s 才自动落首页，上界必须 > 实测值。

// 费用卡就绪等待的有界默认（仅在已打开页面上被动重读 DOM：不 reload、不点击、不导航、零网络请求）。
const DEFAULT_READINESS_TIMEOUT_MS = 60000;
const DEFAULT_READINESS_INTERVAL_MS = 3000;
// 独立硬限次（与墙钟 deadline 双保险）：仅在"墙钟单调前进"时才靠 deadline 收敛；一旦 nowFn
// 冻结/回拨（或 interval 非法导致 deadline 永不越过），必须靠限次收敛，绝不空转。
// maxAttempts = ceil(timeout/interval)+1，并夹到 [1, MAX_READINESS_ATTEMPTS]。
const MAX_READINESS_ATTEMPTS = 1000;

// SWITCH-CLICK-RETRY-20261103：切至账户视图点击的**有界**重试上限（只对非遮挡类瞬时错误）。
// 独立计数，不复用 attempt；同时受 maxAttempts/deadline 双重约束，绝不放大点击次数。
const SWITCH_CLICK_MAX_RETRIES = 2;

/**
 * 点击错误落盘清洗（SWITCH-CLICK-ERROR-20261103）：只留首行 + 前 300 字符，
 * URL 只留 origin+path（去 query/hash），cookie/token 一律打码。绝不把凭据写进 audit/app.log。
 */
function sanitizeClickErrorMessage(raw) {
  let s = String(raw == null ? '' : raw);
  s = s.split(/\r?\n/)[0] || '';
  s = s.replace(/https?:\/\/[^\s"'<>）)]+/gi, (u) => {
    try {
      const parsed = new URL(u);
      return `${parsed.origin}${parsed.pathname}`;
    } catch (_) {
      return '<url>';
    }
  });
  s = s.replace(/\b(cookie|set-cookie|token|access_token|refresh_token|sessionid|session_id|authorization)\b\s*[:=]\s*[^\s;,]+/gi, '$1=<redacted>');
  s = s.replace(/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer <redacted>');
  if (s.length > 300) s = `${s.slice(0, 300)}…`;
  return s;
}

/** 点击错误摘要：{ name, text, detail }，detail 直接拼进 fail message。 */
function describeSwitchClickError(error) {
  const name = String((error && error.name) || 'Error').replace(/[^\w.$-]/g, '').slice(0, 60) || 'Error';
  const text = sanitizeClickErrorMessage(error && error.message);
  return { name, text, detail: `｜click 错误：${name}: ${text}` };
}

/** target/page 已关闭：立即 fail，绝不重试（重试只会制造无意义点击）。 */
function isPageClosedError(error) {
  if (!error) return false;
  const name = String(error.name || '');
  if (name === 'TargetClosedError') return true;
  return /Target page, context or browser has been closed|Target closed|page has been closed/i.test(String(error.message || ''));
}

/**
 * Playwright 可重试的**瞬时**错误（不含遮挡类）：TimeoutError（非 intercepts）与
 * detached / not stable / not enabled / not visible。未知类型一律不可重试。
 */
function isRetryableSwitchClickError(error) {
  if (!error) return false;
  const name = String(error.name || '');
  const msg = String(error.message || '');
  if (name === 'TimeoutError') return !/intercepts pointer events/i.test(msg);
  return /not attached to the DOM|element is detached|element is not stable|not stable|element is not enabled|not enabled|element is not visible|not visible|element is outside of the viewport/i.test(msg);
}

/** 已知投放类型（来自首页 summaryCard 分项实测：乘方+标准+全域+品牌=整体）。 */
const KNOWN_AD_TYPES = [
  { type: 'overall', label: '乘方', entry: '导航"乘方"（/uni-prom/overall）' },
  { type: 'standard', label: '标准投放', entry: '全域投放页二级 tab"标准投放"（/promotion-v2/standard）' },
  { type: 'uni_promotion', label: '全域投放', entry: '导航"全域投放"（/uni-prom）' },
  { type: 'brand', label: '品牌投放', entry: '导航"品牌投放"' },
];

// ── 纯逻辑（可隔离测试）───────────────────────────────────────────

/** 从 summaryCard 文本提取账户整体消耗（"账户整体消耗(元)14.98相比上周期+70.03%"）。 */
function extractConsumeCentsFromCardText(text) {
  const m = /账户整体消耗\(元\)\s*([\d,]+(?:\.\d+)?)/.exec(text || '');
  if (!m) return { ok: false, reason: `卡片文本中未找到「${CONSUME_LABEL}(元)」数值: ${JSON.stringify((text || '').slice(0, 80))}` };
  const parsed = parseMoneyCents(m[1]);
  if (!parsed.ok) return { ok: false, reason: `消耗数值解析失败: ${JSON.stringify(m[1])}（${parsed.reason}）` };
  return { ok: true, cents: parsed.cents, rawText: m[1] };
}

/** 核验统计周期 datepicker 两个 input 均为当天（上海）。 */
function verifyStatPeriod(values, nowMs) {
  const today = shanghaiDate(nowMs);
  if (!Array.isArray(values) || values.length < 2) {
    return { ok: false, reason: '千川账户费用的当天日期证据尚未读到：不能将未知日期费用作为今天数据' };
  }
  const [s, e] = values;
  if (s !== today || e !== today) {
    return { ok: false, reason: `统计日期不是当天：统计周期实测 ${s} ~ ${e}，当前上海日期 ${today}` };
  }
  return { ok: true, businessDate: today };
}

/**
 * 单次**被动**探测千川首页费用就绪（绝不点击/滚动/reload/导航/网络请求）：
 * 读取统计周期 datepicker 与"账户整体消耗"卡片，返回两条守卫的判定与原始文本。
 * ready = 同一轮内统计周期为当天（上海）**且**卡片存在**且**数值可解析；
 * 任一不满足都视为未就绪（尤其严禁在周期为昨日/延期 UI 时直接采信）。
 */
async function probeQianchuanConsumeReadiness(target, nowMs) {
  let snapshot = null;
  let failure = null;
  try {
    const before = target.url();
    if (!isQianchuanHomeUrl(before)) {
      failure = '当前页面不是可信千川首页：拒绝读取费用';
    } else {
      snapshot = await target.evaluate(() => {
        const shopView = /店铺视图[：:]/.test(document.body ? document.body.innerText : '');
        const wrap = shopView ? null : document.querySelector('[class*="report-shortcuts-datepicker"]');
        const period = wrap ? [...wrap.querySelectorAll('input')].map(i => i.value) : null;
        const texts = shopView ? [] : [...document.querySelectorAll('[class*="summaryCard"]')]
          .map(c => (c.textContent || '').replace(/\s+/g, ' ').trim());
        const cardText = texts.find(text => text.includes('账户整体消耗')) || null;
        const updated = shopView ? null : document.querySelector('[class*="refreshTime"]');
        const breakdown = [];
        for (const text of texts) {
          const match = /(乘方计划消耗|标准投放消耗|全域投放消耗|品牌投放消耗|账户整体消耗)\(元\)\s*([\d,]+(?:\.\d+)?)/.exec(text);
          if (match) breakdown.push({ item: match[1], raw: match[2] });
        }
        const loginVisible = [...document.querySelectorAll('input[type="password"], input[placeholder*="手机"], input[placeholder*="验证码"], button, [class*="login"]')].some(el => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
            && (el.tagName === 'INPUT' || /^登录$/.test((el.textContent || '').trim()));
        });
        return { href: location.href, period, cardText, breakdown, updatedAtRaw: updated ? (updated.textContent || '').trim() : null, loginVisible, shopView };
      });
      if (target.url() !== before || !snapshot || snapshot.href !== before) failure = '费用探测期间页面导航：拒绝混用不同页面数据';
      else if (snapshot.loginVisible) failure = '千川首页存在可见登录控件：拒绝采信残留费用';
      else if (snapshot.shopView) failure = '千川仍处于店铺视图：不能将店铺整体消耗作为账户费用';
    }
  } catch (_) {
    failure = '千川费用 DOM evaluate 读取异常：本轮未取得日期与费用快照';
  }
  const period = snapshot ? snapshot.period : null;
  const cardText = snapshot ? snapshot.cardText : null;
  const scope = failure ? { ok: false, reason: failure } : verifyStatPeriod(period, nowMs);
  const parsed = cardText
    ? extractConsumeCentsFromCardText(cardText)
    : { ok: false, reason: `千川首页未找到"${CONSUME_LABEL}(元)"卡片（不替换成余额/预算/其他消耗指标）` };
  return { ...snapshot, period, scope, cardText, parsed, ready: scope.ok === true && parsed.ok === true };
}

/** 就绪上界失败时，按真实 DOM 事实给出与严格解析一致的 DataGuard 原因（不臆造数值）。 */
function readinessFailureReason(last) {
  if (!last || !last.scope || last.scope.ok !== true) return (last && last.scope && last.scope.reason) || '千川统计周期未就绪';
  if (!last.cardText) return `千川首页未找到"${CONSUME_LABEL}(元)"卡片（不替换成余额/预算/其他消耗指标）`;
  if (!last.parsed || last.parsed.ok !== true) return (last.parsed && last.parsed.reason) || '消耗数值解析失败';
  return '千川首页费用卡片未就绪';
}

/**
 * 有界被动就绪等待：在 openQianchuanHome 的固定等待之后，仅在**已存在的页面**上重复探测，
 * 直到（同一轮）统计周期为当天且"账户整体消耗(元)"卡片可解析，或到达上界。
 * 到达上界返回 { ok:false, reason }（调用方按 DataGuardError 处理），绝不部分采信。
 * 依赖注入：nowFn/sleep 可注入（离线测试）；默认 sleep 用 target.waitForTimeout（纯等待，无副作用）。
 *
 * POPUP-CLOSE-20261025：可选 overlayCloser（内部 hook，默认不存在=行为与旧版完全一致）：
 * 每轮探测前先对**已知介绍浮窗**做一次有界收口（复用 chengfang-reader 既有白名单关闭器），
 * 覆盖"读取开始前已有"与"等待期间晚到"两类浮窗。无浮窗时仅多一次只读探针、零点击、
 * 零额外固定等待；关闭结果只如实记录（overlayOutcomes），不改变就绪/失败判定口径。
 */
async function waitForQianchuanConsumeReady(target, opts = {}) {
  // 有限正参数归一化：非法 timeout/interval（0/负数/NaN/Infinity/非数）一律回落默认值，
  // 避免 0 造成零次等待、负数造成忙等。
  const timeoutMs = sanitizePositiveMs(opts.timeoutMs, DEFAULT_READINESS_TIMEOUT_MS);
  const intervalMs = sanitizePositiveMs(opts.intervalMs, DEFAULT_READINESS_INTERVAL_MS);
  const nowFn = opts.nowFn || (() => Date.now());
  const sleep = opts.sleep || ((ms) => target.waitForTimeout(ms));
  // 独立硬限次：即使 nowFn 冻结/回拨（deadline 永不越过）也保证有限次探测后收敛。
  const maxAttempts = Math.max(1, Math.min(MAX_READINESS_ATTEMPTS, Math.ceil(timeoutMs / intervalMs) + 1));
  const deadline = nowFn() + timeoutMs;
  const overlayCloser = typeof opts.overlayCloser === 'function' ? opts.overlayCloser : null;
  const overlayOutcomes = overlayCloser ? [] : null;
  let last = null;
  let attempts = 0;
  for (;;) {
    if (overlayCloser) {
      // 晚到浮窗收口：每轮探测前先跑一次既有白名单关闭器（含有限瞬态重读与点击后消失验证）。
      // 关闭失败（未知/多义/未消失）只如实记录，不放宽就绪口径，也不点任何业务 CTA。
      const closed = await overlayCloser();
      if (closed) overlayOutcomes.push({ dismissed: closed.dismissed === true, state: closed.state || null });
    }
    last = await probeQianchuanConsumeReadiness(target, nowFn());
    attempts += 1;
    if (last.ready) return { ...last, ok: true, attempts, cents: last.parsed.cents, ...(overlayOutcomes ? { overlayOutcomes } : {}) };
    if (attempts >= maxAttempts) break;                 // 硬限次上界：冻结/回拨时钟下也收敛
    if (!(nowFn() + intervalMs <= deadline)) break;     // 墙钟上界：再等也会越过上界，不再空转
    await sleep(intervalMs);
  }
  return { ok: false, attempts, reason: readinessFailureReason(last), ...(overlayOutcomes ? { overlayOutcomes } : {}) };
}

/** "更新于：09-13 11:17" → 补当前年份。 */
function normalizeQcUpdatedAt(text, nowMs) {
  const m = /更新于[：:]\s*(\d{2})-(\d{2})\s+(\d{2}:\d{2})/.exec(text || '');
  if (!m) return null;
  const year = new Date(nowMs).getFullYear();
  return `${year}-${m[1]}-${m[2]} ${m[3]}:00（千川"数据概览"区块更新时间，+08:00）`;
}

/** 从详情页文本提取计划ID（"计划ID：1794726122856516"），提取与比对分离保证精确。 */
function extractPlanIdFromDetail(text) {
  const m = /计划\s*ID[：:]\s*(\d{8,20})(?!\d)/.exec(text || '');
  return m ? m[1] : null;
}

/** 行内计划 ID（标准投放行："…日常销售托管ID:1813702913164419…"；无空格格式，避免误取达人"ID: 79863866"）。 */
function extractInlinePlanId(rowText) {
  const matches = [];
  const re = /ID[:：](\d{12,20})(?!\d)/g;
  let m;
  while ((m = re.exec(rowText || ''))) matches.push(m[1]);
  const uniq = [...new Set(matches)];
  if (uniq.length === 0) return { ok: false, reason: '行内无计划ID文本' };
  if (uniq.length > 1) return { ok: false, reason: `行内出现多个候选ID: ${uniq.join(',')}，无法唯一定位` };
  return { ok: true, planId: uniq[0] };
}

/** 千川行状态词归一化（实测词表；词表外返回 null，调用方 fail-closed）。 */
const QC_STATUS_WORDS = ['投放中', '已暂停', '已终止', '已结束', '审核中', '已下线', '未投放', '投放完成', '预算不足', '已拒绝', '暂停中', '已删除'];
function mapRowStatus(rowText) {
  for (const w of QC_STATUS_WORDS) {
    if ((rowText || '').includes(w)) return w;
  }
  return null;
}

/**
 * 可关闭语义（页面证据分离"投放开关状态"与"运行状态"）：
 * - 开关开启（switchChecked===true）= 处于投放侧 → 关闭目标（无论运行状态词、无论是否零消耗）；
 * - 开关未开启（false）= 已在关闭侧 → 无需操作；
 * - 开关未知（null/缺失）= 不得当作已关闭，也不得静默漏掉 → 计入覆盖缺口/未知侧。
 * 运行状态词仅作记录，不替代开关证据。
 */
const closableSideOf = closableSideOfAd;

/**
 * 覆盖表组装与完整性判定（纯函数）。
 * @param results 逐类型读取结果 [{type, total, rowsRead, withId, unresolvedCount, pagesVisited, pageFailures, truncated}]
 * @param configuredTypes 本次配置要读取的类型
 * @returns {{coverage, coverageGaps, complete}}
 */
function buildCoverage(results, configuredTypes, knownTypes = KNOWN_AD_TYPES) {
  const coverage = [];
  const gaps = [];
  let complete = true;
  for (const r of results || []) {
    const expectedRows = r.total;
    const rowDeficit = expectedRows !== null && expectedRows !== undefined && expectedRows !== r.rowsRead;
    const typeComplete = !rowDeficit && r.unresolvedCount === 0 && r.pageFailures === 0 && r.truncated !== true;
    coverage.push({
      type: r.type,
      entry: r.entry,
      total: expectedRows,
      rowsRead: r.rowsRead,
      withId: r.withId,
      unresolvedCount: r.unresolvedCount,
      pagesVisited: r.pagesVisited,
      complete: typeComplete,
      note: r.note || null,
    });
    if (!typeComplete) {
      complete = false;
      const why = [];
      if (rowDeficit) why.push(`已读 ${r.rowsRead}/${expectedRows} 行`);
      if (r.unresolvedCount > 0) why.push(`${r.unresolvedCount} 行未取得稳定ID`);
      if (r.pageFailures > 0) why.push(`${r.pageFailures} 次翻页/读取失败`);
      if (r.truncated) why.push('达到分页上限被截断');
      gaps.push({ type: r.type, reason: `类型「${r.type}」读取不完整：${why.join('；')}` });
    }
  }
  // 已知但本次未配置读取的类型 = 覆盖缺口（不能因当天消耗为零就认定没有开启的广告）
  for (const k of knownTypes) {
    if (!configuredTypes.includes(k.type)) {
      complete = false;
      gaps.push({ type: k.type, reason: `类型「${k.label}」（${k.type}）本次未接入读取：费用分项包含该类型，其开启状态未知，不得视为无广告` });
    }
  }
  return { coverage, coverageGaps: gaps, complete };
}

/**
 * 千川首页地址（文档证据：入口新标签 = /home?aavid=<账户ID>）。
 * 账户ID 已知 → 带 ?aavid 的精确直连；账户ID 未知（null）→ **不带账户ID的通用 /home**，
 * 用于同一已登录 Cookie 会话的只读后备，账户在该页运行时由正式调用链发现。
 */
function qianchuanHomeUrl(shopCfg) {
  const accountId = shopCfg && shopCfg.accountId ? String(shopCfg.accountId).trim() : '';
  return `https://qianchuan.jinritemai.com/home${accountId ? `?aavid=${encodeURIComponent(accountId)}` : ''}`;
}

/** 是否已真正落在千川首页（排除登录/授权中转页，避免把登录页当成功）。 */
function isQianchuanHomeUrl(u) {
  let parsed;
  try { parsed = new URL(u); } catch (_) { return false; }
  return parsed.origin === `https://${QC_HOME_MARKER}` && /^\/home\/?$/.test(parsed.pathname);
}

// ── 页面导航胶水（实机验证；browserFactory 可注入用于测试）─────────

/**
 * R41 scope(4)：唯一定位「巨量千川」入口。旧实现 `getByText(...,{exact:false}).first()`
 * 会命中 school.jinritemai 教程/帮助类同文字链接（2026-10-12 敏敏店实测被导航到教程页，
 * 又被上层误报为登录问题）。规则：
 *  1) 先精确文本匹配；0 命中才降级子串匹配（保持旧页面兼容）；
 *  2) 每个候选读取自身最近祖先 <a> 的 href，命中教程/帮助/客服类链接一律排除；
 *  3) 剩余 1 个 → 用它；>1 个 → **拒绝盲点**，如实报"无法唯一定位"；0 个 → 未找到入口。
 * 所有失败原因都是**导航事实**，绝不含"登录失效"字样——导航失败 ≠ 登录过期。
 */
const TUTORIAL_LINK_RE = /school\.jinritemai|doudian\/web\/article|\/help\/|tutorial|kefu/i;

async function entryCandidateHref(loc) {
  try {
    return await loc.evaluate((el) => {
      const a = el && el.closest ? el.closest('a') : null;
      return a && a.href ? String(a.href) : '';
    });
  } catch (_) { return ''; }
}

async function locateQianchuanEntry(page) {
  for (const mode of ['exact', 'contains']) {
    const loc = page.getByText('巨量千川', { exact: mode === 'exact' });
    const count = await loc.count().catch(() => 0);
    const chosen = [];
    for (let i = 0; i < count; i += 1) {
      const cand = loc.nth(i);
      const href = await entryCandidateHref(cand);
      if (href && TUTORIAL_LINK_RE.test(href)) continue;
      chosen.push(cand);
    }
    if (chosen.length === 1) return { ok: true, locator: chosen[0], matchMode: mode };
    if (chosen.length > 1) return { ok: false, reason: 'ambiguous', matchMode: mode, matchedCount: chosen.length };
  }
  return { ok: false, reason: 'not-found' };
}

/**
 * 抖店首页 → 点"巨量千川" → 千川首页（只读导航，有界重试）。
 *
 * 2026-09-21 实测：入口点击偶发"点击已派发但既不弹新标签也不导航"（当晚 21:00 实录：
 * target.url() 仍为 https://fxg.jinritemai.com/ffa/mshop/homepage/index → 整轮
 * "操作前重新读取"作废、零请求）。同一入口 19:35/20:09/20:42 三轮均正常，属间歇性。
 * 该步只读，因此：入口点击最多 3 次（每次回抖店首页重试，关掉非千川残留标签），
 * 再用同一已登录 Cookie 上下文直连兜底一次。直连必须落在千川首页且非登录页；
 * 否则如实失败（绝不把空页/登录页当作千川）。
 *
 * 2026-10-12 敏敏店实测新增判据：顶部「巨量千川」是 **无 href 的 JS 菜单**
 * （index_menuItem/index_menuTitle/menu-label DIV/SPAN），点击后本店会被带到
 * school 文章（doudian/web/article...）——这不是「瞬态无导航」，重复点击同一入口
 * 只会反复进教程（实录连点 3 次都到同一教程）。因此点击已确认被带到 school/帮助
 * 教程页时**立即结束同一入口重试**，直接转有界只读后备；只有真正的瞬态无导航才保留
 * 原有的多轮重试。
 *
 * 后备是**同一 context 的只读直连**：账户ID 已知时用既有 ?aavid 地址（并由既有 live
 * 校验把关）；账户ID 未知（accountId=null，新店/未绑定）时 qianchuanHomeUrl 返回
 * **不带账户ID的通用 /home**，账户由后续正式调用链在该页运行时（严格唯一头部）发现
 * 并与本店 Cookie 会话绑定。它不解析/复制 Cookie 值、不开另一 Cookie 会话、
 * 不借用他店身份、不填任意账号、不硬编码店名/账号——当此页是登录页时 isQianchuanHomeUrl
 * 会拒绝，绝不把登录页当成功。
 *
 * @returns {{ok:boolean, target?:object, url:string, mode?:string, attempts?:number, reason?:string}}
 */
async function reachQianchuanHome({ page, context, shopCfg, overlayOpts = {} }) {
  let lastUrl = null;
  let lastReason = '点击"巨量千川"后未到达千川';
  let overlayResult = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) {
      await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await page.waitForTimeout(3000);
    }
    // AD-DOUDIAN-ARRIVAL-OVERLAY-20261019-F1：点"巨量千川"入口前处置首页营销浮窗
    // （根证 2026-10-19：唯一可见 .ws-arrival-modal-wrap 拦截入口点击）。
    // 0 浮窗立即无操作；业务危险/多根/多控件 → 零点击阻断（含跳过只读兜底，需人工）；
    // 绝不点击"立即报名"或遮罩删除；探测异常非阻断，保持原链路行为。
    const overlay = await dismissDoudianArrivalOverlay(page, overlayOpts);
    overlayResult = overlay;
    if (overlay.blocked || overlay.status === 'still_present') {
      return {
        ok: false, url: page.url(),
        reason: `抖店首页营销浮窗处理受阻：${overlay.reason}；绝不点击浮窗内其他控件`,
        overlay: overlayResult,
      };
    }
    const located = await locateQianchuanEntry(page);
    if (!located.ok) {
      lastUrl = page.url();
      lastReason = located.reason === 'ambiguous'
        ? `无法唯一定位"巨量千川"入口（${located.matchMode} 匹配 ${located.matchedCount} 个候选）：停止导航，绝不盲点`
        : '抖店首页未找到"巨量千川"入口';
      continue;
    }
    const entry = located.locator;
    const popupPromise = page.waitForEvent('popup', { timeout: 25000 }).catch(() => null);
    let clickErr = null;
    try {
      await entry.click({ timeout: 15000 });
    } catch (e) {
      clickErr = e;
    }
    const popup = await popupPromise;
    await page.waitForTimeout(2000);
    const target = popup && !popup.isClosed() ? popup : page;
    await target.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
    await target.waitForTimeout(8000);
    const url = target.url();
    if (isQianchuanHomeUrl(url)) return { ok: true, target, url, mode: 'entry-click', attempts: attempt, overlay: overlayResult };
    lastUrl = url;
    lastReason = clickErr ? `点击"巨量千川"未成功：${(clickErr && clickErr.message) || clickErr}` : '点击"巨量千川"后未到达千川';
    // 非千川的残留标签先关掉，避免干扰下一次尝试（主页面保留）
    if (target !== page) await target.close().catch(() => {});
    // 点击已确认被带到 school/帮助教程页：结束同一入口重试（不再连点 3 次），转只读后备。
    if (!clickErr && TUTORIAL_LINK_RE.test(String(url || ''))) break;
  }
  // 有界只读后备（同 Cookie 上下文）：账户ID 未知时打开**不带账户ID的通用 /home**，
  // 供正式调用链在该页运行时严格唯一头部发现账户并与本店绑定。
  // R74：兜底在同一 context **新建本次 owned 的千川页**导航，绝不再 goto 覆盖原 FXG 主页
  //（旧实现把 cookieSession.identityPage 也变成了 QC 页，未知店铺检查点永远跳过保存）。
  // 原 FXG 页始终原样保留供身份复验；兜底失败的残留页由上层 browser.close 保守清理。
  let qcFallbackPage = null;
  try {
    qcFallbackPage = await context.newPage();
    await qcFallbackPage.goto(qianchuanHomeUrl(shopCfg), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await qcFallbackPage.waitForTimeout(6000);
  } catch (_) { qcFallbackPage = null; }
  const url = qcFallbackPage ? String(qcFallbackPage.url()) : '';
  if (qcFallbackPage && isQianchuanHomeUrl(url)) return { ok: true, target: qcFallbackPage, url, mode: 'direct-home-url', attempts: 4, overlay: overlayResult };
  lastUrl = url || lastUrl;
  lastReason = `${lastReason}（直连千川首页兜底亦未到达）`;
  return { ok: false, url: lastUrl || (page.url && page.url()) || '', reason: lastReason, overlay: overlayResult };
}

/**
 * 登录失效正证据判定：**只认 UI 语义结构**——明确登录页 URL、真实登录表单
 * （password/passport 输入）、登录 dialog、可见语义登录控件（button/role=button/
 * INPUT button|submit，或位于 form/dialog/login 容器内的 A）。
 * 教程/帮助正文出现「扫码登录」等字样**绝不是**失效证据：任何 body 文本 includes
 * 都不参与判定；普通段落、隐藏控件、纯文字链接一律按导航事实处理。
 * 本函数内嵌的页面探针会被序列化到真实页面上下文执行，必须自包含（无外部闭包）。
 *
 * AUTH-60S（FINAL 2026-11-02）：本函数只报告**瞬时**结构性证据（含 loginUrlKey=origin+pathname，
 * 去掉 query）；是否升级为最终登录失效（requiresLogin/AuthError）由 Monitor 的跨轮次
 * 连续观测决定——**任一正向证据**（URL / 可见表单 / 控件 / 对话框）连续 ≥60s 才 AUTH，
 * 强 UI 无即时旁路。loginUrl 命中时不再提前 return——必须继续探测可见表单/控件/对话框，
 * 供 Monitor 按稳定 key 连续计时。
 */
async function collectLoginExpiryEvidence(page) {
  const url = String(typeof page.url === 'function' ? page.url() : '');
  const ev = {
    loginUrl: /\/login|passport|signin|sso\.[a-z]*jinritemai|account\.[a-z]*doudian|verify.*login/i.test(url),
    loginUrlKey: null,
    loginFormVisible: false, loginControlVisible: false, loginDialogVisible: false,
  };
  if (ev.loginUrl) {
    // 跨轮次连续观测的 key：origin+pathname（strip query；query 含 token/redirect 等易变参数）。
    try {
      const u = new URL(url);
      ev.loginUrlKey = `${u.origin}${u.pathname}`;
    } catch (_) {
      ev.loginUrlKey = url.split('?')[0].split('#')[0] || null;
    }
  }
  try {
    const probe = await page.evaluate(() => {
      const needles = ['扫码登录', '登录抖音', '立即登录', '手机号登录', '请先登录'];
      const out = { loginForm: false, loginControl: false, loginDialog: false };
      // S6 2026-10-26：登录正证据必须来自**真实渲染可见**的元素。旧实现只查自身
      // computed style（隐藏祖先/收起容器内的控件会被误判可见），且 loginForm 用
      // querySelector 命中即 true（隐藏的 password 输入框也算登录表单），会把已登录
      // 页面上残留的隐藏登录组件误判为登录失效。可见性判据（保守，API 不可得一律
      // 判不可见，绝不凭空出具登录正证据）：
      //  1) 自身与全部祖先 computed style 不得 display:none / visibility:hidden；
      //  2) 布局盒尺寸非零（getBoundingClientRect width/height > 0）。
      const visible = (el) => {
        if (!el) return false;
        try {
          if (typeof getComputedStyle !== 'function') return false;
          let node = el;
          let hops = 0;
          while (node && node !== document && hops < 100) {
            const cs = getComputedStyle(node);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
            const parent = node.parentElement || (node.parentNode && node.parentNode.nodeType === 1 ? node.parentNode : null);
            node = parent;
            hops += 1;
          }
          if (typeof el.getBoundingClientRect !== 'function') return false;
          const rect = el.getBoundingClientRect();
          if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false;
        } catch (_) { return false; }
        return true;
      };
      const isControl = (el) => {
        const tag = String((el && el.tagName) || '').toUpperCase();
        let role = '';
        try { role = String((el && typeof el.getAttribute === 'function' && el.getAttribute('role')) || '').toLowerCase(); } catch (_) { role = ''; }
        if (role === 'button' || tag === 'BUTTON') return true;
        if (tag === 'INPUT') { let t = ''; try { t = String(el.type || '').toLowerCase(); } catch (_) {} return t === 'button' || t === 'submit'; }
        if (tag === 'A') { try { return !!(el.closest && el.closest('form, [role="dialog"], [class*="login"], [class*="passport"]')); } catch (_) { return false; } }
        return false;
      };
      const ctaText = (el) => {
        let txt = '';
        try { txt = String((el && (el.innerText || el.value || el.textContent)) || '').replace(/\s+/g, ' ').trim(); } catch (_) { txt = ''; }
        return txt.length > 0 && txt.length <= 12 && needles.some((n) => txt.includes(n));
      };
      try {
        // 遍历全部候选而非只看第一个：隐藏残留表单在前、真实可见表单在后时也能命中。
        if (typeof document.querySelectorAll === 'function') {
          const forms = document.querySelectorAll('input[type="password"], form [name*="passport"], [class*="login-form"] input');
          for (let i = 0; i < forms.length; i += 1) {
            if (visible(forms[i])) { out.loginForm = true; break; }
          }
        }
      } catch (_) { /* 探针降级 */ }
      try {
        const dlgs = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('[role="dialog"], dialog') : [];
        for (let i = 0; i < dlgs.length; i += 1) {
          let t = '';
          try { t = String((dlgs[i] && (dlgs[i].innerText || dlgs[i].textContent)) || ''); } catch (_) { t = ''; }
          if (needles.some((n) => t.includes(n)) && visible(dlgs[i])) { out.loginDialog = true; break; }
        }
      } catch (_) { /* 探针降级 */ }
      try {
        const nodes = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]') : [];
        for (let i = 0; i < nodes.length; i += 1) {
          if (ctaText(nodes[i]) && visible(nodes[i])) { out.loginControl = true; break; }
        }
      } catch (_) { /* 探针降级 */ }
      return out;
    });
    if (probe && typeof probe === 'object') {
      ev.loginFormVisible = probe.loginForm === true;
      ev.loginControlVisible = probe.loginControl === true;
      ev.loginDialogVisible = probe.loginDialog === true;
    }
  } catch (_) { /* 页面不可达或探针失败：不是登录证据 */ }
  const locProbe = async (factory) => {
    try {
      const node = typeof factory === 'function' ? factory() : null;
      if (node && typeof node.count === 'function' && (await node.count()) > 0) {
        const vis = node.isVisible ? (await node.isVisible().catch(() => false)) : false;
        return vis === true;
      }
    } catch (_) { /* 控件不可得 */ }
    return false;
  };
  if (!ev.loginControlVisible && typeof page.getByRole === 'function') {
    ev.loginControlVisible = await locProbe(() => page.getByRole('button', { name: '扫码登录' }));
  }
  if (!ev.loginFormVisible && typeof page.locator === 'function') {
    ev.loginFormVisible = await locProbe(() => page.locator('input[type="password"]'));
  }
  if (!ev.loginControlVisible && typeof page.getByText === 'function' && typeof page.evaluate === 'function') {
    try {
      const node = page.getByText('扫码登录');
      if (node && typeof node.count === 'function' && (await node.count()) > 0 && node.isVisible && (await node.isVisible().catch(() => false)) === true && typeof node.evaluate === 'function') {
        const sem = await node.evaluate((el) => {
          const tag = String((el && el.tagName) || '').toUpperCase();
          let role = '';
          try { role = String((el && typeof el.getAttribute === 'function' && el.getAttribute('role')) || '').toLowerCase(); } catch (_) { role = ''; }
          if (role === 'button' || tag === 'BUTTON') return true;
          if (tag === 'INPUT') { let t = ''; try { t = String(el.type || '').toLowerCase(); } catch (_) {} return t === 'button' || t === 'submit'; }
          if (tag === 'A') { try { return !!(el.closest && el.closest('form, [role="dialog"], [class*="login"], [class*="passport"]')); } catch (_) { return false; } }
          return false;
        });
        ev.loginControlVisible = sem === true;
      }
    } catch (_) { ev.loginControlVisible = ev.loginControlVisible === true; }
  }
  return ev;
}

/**
 * AUTH-60S（FINAL 2026-11-02）：把**瞬时**结构性登录证据挂到即将外抛的错误上，供 Monitor
 * 的跨轮次连续观测（任一正向证据按稳定 key 连续 ≥60s）做最终 AUTH 判定。reader 自身
 * 不给出最终登录失效结论；证据只含结构性布尔与去 query 的 URL key，
 * 绝不含 Cookie/令牌/完整 URL 参数。
 */
function withLoginEvidence(err, evidence) {
  if (err && evidence && typeof evidence === 'object') {
    err.loginEvidence = {
      loginUrl: evidence.loginUrl === true,
      loginUrlKey: typeof evidence.loginUrlKey === 'string' && evidence.loginUrlKey ? evidence.loginUrlKey : null,
      loginFormVisible: evidence.loginFormVisible === true,
      loginControlVisible: evidence.loginControlVisible === true,
      loginDialogVisible: evidence.loginDialogVisible === true,
    };
  }
  return err;
}

/**
 * 千川账户视图探针（页面内执行，只读；arg.click=true 时在同一次执行内关闭已证弹窗）。
 *
 * POPUP-SAFETY-20261031：弹窗安全判定必须与视图读取在同一次 DOM 快照内完成，
 * 判定通过时把唯一关闭按钮打上本次尝试专用标记（arg.tag），后续点击只认该标记。
 *
 * POPUP-ATOMIC-CLOSE-20261031（复核收尾）：标记只证明「同一节点」，不证明「同一语义」——
 * React 复用同一 DOM 节点时标记会留在被改写成业务按钮的节点上。因此关闭必须再走一次
 * `arg.click === true`：**在同一次同步页面执行内**重新校验完整契约 + 标记仍等于本次 tag，
 * 校验通过后立刻 `close.click()`，点击前不再给页面任何脚本插入机会（浏览器单线程）。
 * 点击后移除标记；任一步不满足 → 零点击并返回固定 reason token。
 *
 * 已证安全弹窗的完整契约（任一不满足 → safe=false，调用方零点击停止）：
 * - 全文档只有 1 个 button.close-button，且可见；
 * - 其直接父元素是可见的 .content；
 * - 关闭按钮不在 form 内，type 不是 submit/reset；
 * - 关闭按钮有明确标识：文本为 x/X/×，或 aria-label 为 关闭/close（其余文本一律拒绝）；
 * - .content 内除关闭按钮外，只有 2 个可见业务按钮（文本精确为 投放乘方 / 开启货款直投）
 *   和至多 1 个 a[href]；任何 input/select/textarea/[role=button]/其他按钮 → 拒绝；
 * - 所有可见对话框都必须包含该关闭按钮；
 * - 弹窗文本（剔除控件自身文本）不得出现 删除/暂停/终止/确认/确定/提交/不可恢复/永久。
 */
function readQianchuanAccountViewInPage(arg, getNativeListeners, retainBinding) {
  const tag = arg && typeof arg.tag === 'string' ? arg.tag : '';
  const wantClick = !!(arg && arg.click === true);
  const visible = el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const textOf = el => String((el && el.textContent) || '').trim();
  const classHas = (el, name) => !!(el && el.classList && typeof el.classList.contains === 'function' && el.classList.contains(name));
  const insideForm = el => {
    let cur = el && el.parentElement;
    while (cur) {
      if (String(cur.tagName || '').toUpperCase() === 'FORM') return true;
      cur = cur.parentElement;
    }
    return false;
  };
  const shopView = /店铺视图[：:]/.test(document.body ? document.body.innerText : '');
  const switchPresent = [...document.querySelectorAll('button')]
    .some(el => textOf(el) === '切至账户视图');
  const accountContent = [...document.querySelectorAll('[class*="summaryCard"]')]
    .some(el => visible(el) && (el.textContent || '').includes('账户整体消耗'));
  const popup = { present: false, safe: false, reason: 'none', closeTag: null, clicked: false };
  let bindingTarget;
  // 只在完整契约校验通过后赋值；点击阶段只认这个已校验节点。
  let verifiedClose = null;
  // 弹窗识别必须独立于 shopView / switchPresent：遮挡再观察时，浮层下的店铺视图
  // 文案与切换按钮可能不可见，唯一结构匹配的安全营销弹窗仍须能被识别与关闭。
  {
    const closes = [...document.querySelectorAll('button.close-button')];
    const visibleCloses = closes.filter(visible);
    const dialogs = [...document.querySelectorAll('[role="dialog"], dialog, [aria-modal="true"]')].filter(visible);
    // POPUP-PRESENT-ROOT-20261031：关闭钮/dialog 消失但已知根或遮罩仍在时不得判 present=false。
    let knownRootOrMaskVisible = false;
    {
      const walk = (el) => {
        if (!el || knownRootOrMaskVisible) return;
        if (visible(el) && classHas(el, 'overall-release-modal-v2-wrap')) {
          knownRootOrMaskVisible = true;
          return;
        }
        if (visible(el) && classHas(el, 'mask')) {
          let cur = el.parentElement;
          while (cur) {
            if (classHas(cur, 'overall-release-modal-v2-wrap')) {
              knownRootOrMaskVisible = true;
              return;
            }
            cur = cur.parentElement;
          }
        }
        const kids = el.children ? [...el.children] : [];
        for (const c of kids) walk(c);
      };
      if (document.body) walk(document.body);
    }
    popup.present = visibleCloses.length > 0 || dialogs.length > 0 || knownRootOrMaskVisible;
    const block = reason => { popup.safe = false; popup.reason = reason; };
    if (popup.present) {
      let uniqueClose = closes.length === 1 ? closes[0] : null;
      if (closes.length !== 1) {
        const hiddenByDisplay = el => {
          for (let cur = el; cur; cur = cur.parentElement) {
            if (getComputedStyle(cur).display === 'none') return true;
          }
          return false;
        };
        const hiddenCloses = closes.filter(hiddenByDisplay);
        popup.closeCounts = { total: closes.length, visible: visibleCloses.length, displayNone: hiddenCloses.length };
        // 只排除已由 CSS 禁止渲染的独立副本。零尺寸、遮挡或同根的重复关闭钮仍有歧义。
        if (visibleCloses.length === 1 && hiddenCloses.length === closes.length - 1) {
          const candidate = visibleCloses[0];
          const roots = [...document.querySelectorAll('.overall-release-modal-v2-wrap')];
          const renderedRoots = roots.filter(root => !hiddenByDisplay(root));
          if (renderedRoots.length === 1 && visible(renderedRoots[0]) &&
              renderedRoots[0].contains(candidate) &&
              hiddenCloses.every(close => !renderedRoots[0].contains(close))) {
            uniqueClose = candidate;
          }
        }
      }
      // Firefly's shop-data walkthrough has a closed shadow root. Escape dismisses
      // this step without selecting a control inside it.
      const tip = dialogs.length === 1 && dialogs[0];
      if (tip && !knownRootOrMaskVisible && closes.length === 0 && shopView && switchPresent &&
          tip.matches?.('.shepherd-element.shepherd-firefly-custom[role="dialog"][data-shepherd-step-id="shop-prom-data"][aria-describedby="shop-prom-data-description"]') &&
          tip.querySelector('.shepherd-content #shop-prom-data-description > firefly-react-content')) {
        popup.reason = 'shop-prom-data-guide';
      } else if (!uniqueClose) {
        block('close-not-unique');
        if (closes.length === 0) {
          // 只留同一快照的结构计数。疑似控件只用于诊断，不能成为关闭候选。
          const roots = [...document.querySelectorAll('.overall-release-modal-v2-wrap')];
          const masks = [...document.querySelectorAll('.mask')].filter(mask =>
            visible(mask) && roots.some(root => root !== mask && root.contains(mask)));
          const visibleRoots = roots.filter(visible);
          const scopes = [...visibleRoots, ...dialogs, ...roots.filter(root =>
            masks.some(mask => root.contains(mask)))];
          const visibleInScope = selector => [...document.querySelectorAll(selector)].filter(el =>
            scopes.some(scope => scope.contains(el)) && visible(el));
          const buttons = visibleInScope('button');
          const markerSelector = '.close-button, [aria-label="关闭"], [aria-label="close"]';
          const markers = visibleInScope(markerSelector).filter(el => el.tagName !== 'BUTTON');
          popup.zeroCloseStructure = {
            dialogs: dialogs.length,
            knownRoots: visibleRoots.length,
            knownMasks: masks.length,
            content: visibleInScope('.content').length,
            closeLabelButtons: visibleInScope('button[aria-label="关闭"], button[aria-label="close"]').length,
            closeMarkerNonButtons: markers.length,
            closeIcons: visibleInScope('iconpark-icon[name="oc-icon-close"]').length,
            marketingButtons: buttons.filter(el => ['投放乘方', '开启货款直投'].includes(textOf(el))).length,
          };
          if (dialogs.length > 0 && visibleRoots.length === 0) {
            const dialogLimit = 3;
            const nodeLimit = 32;
            popup.unknownDialogFingerprint = {
              version: 1,
              moreDialogs: dialogs.length > dialogLimit,
              dialogs: dialogs.slice(0, dialogLimit).map(dialog => {
                // 广度优先采样含根的前 32 个元素。只输出固定类别、计数和存在性。
                const nodes = [dialog];
                const shape = {
                  tag: ['DIV', 'SECTION', 'DIALOG'].includes(dialog.tagName) ? dialog.tagName : 'OTHER',
                  roleDialog: dialog.getAttribute('role') === 'dialog',
                  ariaModal: dialog.getAttribute('aria-modal') === 'true',
                  labelled: dialog.hasAttribute('aria-label') || dialog.hasAttribute('aria-labelledby'),
                  described: dialog.hasAttribute('aria-describedby'),
                  shepherd: classHas(dialog, 'shepherd-element'),
                  firefly: classHas(dialog, 'shepherd-firefly-custom'),
                  moreNodes: false,
                  buttons: 0,
                  roleButtons: 0,
                  fields: 0,
                  links: 0,
                  closeLabels: 0,
                  closeClasses: 0,
                  fireflyHosts: 0,
                };
                for (let i = 0; i < nodes.length; i += 1) {
                  const node = nodes[i];
                  const children = node.children;
                  const room = nodeLimit - nodes.length;
                  if (children.length > room) shape.moreNodes = true;
                  for (let j = 0; j < Math.min(children.length, room); j += 1) nodes.push(children[j]);
                  if (!visible(node)) continue;
                  const type = node.tagName;
                  if (type === 'BUTTON') shape.buttons += 1;
                  if (type !== 'BUTTON' && node.getAttribute('role') === 'button') shape.roleButtons += 1;
                  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(type)) shape.fields += 1;
                  if (type === 'A' && node.hasAttribute('href')) shape.links += 1;
                  if (['关闭', 'close'].includes(node.getAttribute('aria-label'))) shape.closeLabels += 1;
                  if (classHas(node, 'close-button')) shape.closeClasses += 1;
                  if (type === 'FIREFLY-REACT-CONTENT') shape.fireflyHosts += 1;
                }
                return shape;
              }),
            };
            const [dialog] = dialogs;
            const [first, second] = buttons;
            const [shape] = popup.unknownDialogFingerprint.dialogs;
            const secondText = textOf(second);
            // 仅对现场形态取证。这些节点不能被赋给 verifiedClose。
            if (dialogs.length === 1 && masks.length === 0 && shape.ariaModal &&
                !shape.shepherd && !shape.firefly && shape.fireflyHosts === 0 &&
                buttons.length === 2 && markers.length === 2 &&
                dialog.contains(first) && dialog.contains(second) &&
                markers.every(marker => first.contains(marker)) &&
                textOf(first) === '' && secondText !== '' && !/^(?:x|×|关闭|close)$/i.test(secondText) &&
                ['关闭', 'close'].includes(first.getAttribute('aria-label')) &&
                !first.hasAttribute('aria-labelledby') && first.getAttribute('type') === 'button' &&
                !first.form && !insideForm(first) && !first.disabled && !first.matches?.(':disabled')) {
              bindingTarget = { dialog, first, second, markers };
            }
          }
        }
      } else if (visibleCloses.length !== 1) {
        block('close-not-visible-unique');
      } else {
        const close = uniqueClose;
        const content = close.parentElement;
        if (!content || !classHas(content, 'content') || !visible(content)) {
          block('content-not-verified');
        } else if (String(close.getAttribute('type') || '') !== 'button') {
          // Must require explicit type=button (align chengfang v2).
          block('close-type');
        } else if (insideForm(close)) {
          block('close-inside-form');
        } else {
          // Known root: ancestor must include overall-release-modal-v2-wrap.
          let knownRoot = false;
          {
            let cur = close;
            while (cur) {
              if (classHas(cur, 'overall-release-modal-v2-wrap')) { knownRoot = true; break; }
              cur = cur.parentElement;
            }
          }
          const closeLabel = String(close.getAttribute('aria-label') || '').trim();
          // aria-label must be exactly CLOSE; empty never safe.
          const ariaOk = closeLabel === '关闭';
          let iconOk = false;
          try {
            const icons = close.querySelectorAll
              ? Array.prototype.slice.call(close.querySelectorAll('iconpark-icon'))
              : [];
            iconOk = icons.some(el => String(el.getAttribute('name') || '') === 'oc-icon-close');
          } catch (_) { iconOk = false; }
          if (!knownRoot) {
            block('root-not-known');
          } else if (!ariaOk) {
            block('close-aria');
          } else if (!iconOk) {
            block('close-icon');
          } else {
            const controls = [...content.querySelectorAll('button, [role="button"], a[href], input, select, textarea')];
            const business = controls.filter(el => el !== close && el.tagName === 'BUTTON');
            const links = controls.filter(el => el.tagName === 'A' && el.hasAttribute('href'));
            const others = controls.filter(el => el !== close && el.tagName !== 'BUTTON' && !(el.tagName === 'A' && el.hasAttribute('href')));
            if (others.length > 0) {
              block('unexpected-controls');
            } else if (business.length !== 2) {
              block('business-count');
            } else if (!business.every(visible)) {
              block('business-hidden');
            } else if (links.length > 1) {
              block('too-many-links');
            } else if (business.filter(el => textOf(el) === '投放乘方').length !== 1) {
              block('business-label');
            } else if (business.filter(el => textOf(el) === '开启货款直投').length !== 1) {
              block('business-label');
            } else if (dialogs.length > 0 && dialogs.some(dialog => !dialog.contains(close))) {
              block('dialog-not-owning-close');
            } else {
              let text = String(content.textContent || '');
              for (const c of controls) {
                const tt = String((c && c.textContent) || '');
                if (tt) text = text.split(tt).join('');
              }
              if (/删除|暂停|终止|确认|确定|提交|不可恢复|永久/.test(text)) {
                block('danger-text');
              } else if (!tag) {
                block('close-tag-missing');
              } else if (wantClick && close.getAttribute('data-qc-popup-close') !== tag) {
                block('close-tag-mismatch');
              } else {
                try {
                  close.setAttribute('data-qc-popup-close', tag);
                  popup.safe = true;
                  popup.reason = 'known-marketing-popup';
                  popup.closeTag = tag;
                  verifiedClose = close;
                } catch (_) {
                  block('close-tag-failed');

                }
              }
            }
          }
        }
      }
    }
  }
  // POPUP-ATOMIC-CLOSE-20261031：判定与点击在同一次同步页面执行内完成。
  // 上面所有结构/文本/标记校验都在本函数内先行返回；到这里页面脚本不可能再插入，
  // 因此不存在「判定时是营销弹窗、点击时已被替换」的窗口。点击后立即移除标记。
  if (wantClick && popup.safe === true && verifiedClose) {
    try {
      verifiedClose.click();
      popup.clicked = true;
    } catch (_) {
      popup.clicked = false;
      popup.safe = false;
      popup.reason = 'close-click-threw';
    }
    try { verifiedClose.removeAttribute('data-qc-popup-close'); } catch (_) { /* 清理失败不影响结论 */ }
  }
  const view = { href: location.href, shopView, switchPresent, accountContent, popup };
  if (arg?.passiveCost === true) {
    // 同一次 evaluate 内在原判定结束后取形态。只回传结构、枚举和计数。
    const labels = ['账户整体消耗', '乘方计划消耗', '标准投放消耗', '全域投放消耗', '品牌投放消耗'];
    const finish = (exit, item) => {
      view.sample = { exit, item };
      try {
        const find = name => [...document.querySelectorAll('[class*="' + name + '"]')];
        const headers = find('shop-name');
        const cards = find('summaryCard');
        const matches = labels.map(label => cards.filter(node => textOf(node).includes(label)));
        Object.assign(view.sample, {
          pickers: find('report-shortcuts-datepicker').length, headers: headers.length,
          idHeaders: headers.filter(node => /ID[:：]/.test(textOf(node))).length,
          refresh: find('refreshTime').length, cards: cards.length, hits: matches.map(list => list.length)
        });
        // 类名变化时仅定位标签文本所在元素，不参与 unique 或等待。
        const sources = matches.map(list => list.slice(-3));
        if (sources.some(list => !list.length) && document.createTreeWalker) {
          const walker = document.createTreeWalker(document.body, 4);
          for (let n = 0; n < 3000; n++) {
            const leaf = walker.nextNode();
            if (!leaf) break;
            const parent = leaf.parentElement;
            if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(parent.tagName)) continue;
            labels.forEach((label, i) => {
              if (!matches[i].length && sources[i].length < 3 && leaf.data.includes(label)) sources[i].push(parent);
            });
          }
        }
        // 仅保留布局词，CSS 模块随机后缀脱敏。未知业务类不回显。
        const layout = /^(?:summary|card|group|wrap|wrapper|container|row|col|box|list|item|content|data|report|overview|panel|flex|grid|section|outer|inner|body|root|main|index|layout|title|value|metric|dashboard|finance|cost|total|detail|ant|arco|byted|auxo|[-_]){1,12}$/i;
        const classes = node => String(node.className || '').split(/\s+/).filter(Boolean).slice(0, 5)
          .map(c => {
            if (c.length > 64) return '?';
            if (layout.test(c)) return c;
            const stem = c.replace(/[-_]+[a-zA-Z0-9]{3,12}$/, '');
            return layout.test(stem) ? stem + '-?' : '?';
          });
        const nodes = new Map();
        const describe = node => {
          if (nodes.has(node)) return nodes.get(node);
          if (nodes.size >= 32) return -1;
          const id = nodes.size;
          nodes.set(node, id);
          const text = String(node.innerText || '');
          const units = labels.map(label => {
            const pos = text.indexOf(label);
            if (pos < 0) return '-';
            const unit = /^(\s*)[（(]元[）)]/.exec(text.slice(pos + label.length));
            return !unit ? '?' : /[\r\n]/.test(unit[1]) ? 'N' : unit[1] ? 'S' : 'I';
          }).join('');
          const separators = [...text.matchAll(/[=＝+＋](?=\s*(?:账户整体|乘方计划|标准投放|全域投放|品牌投放)消耗)/g)]
            .slice(0, 8).map(m => m[0]).join('');
          view.sample.nodes.push({ classes: classes(node), units, separators });
          return id;
        };
        view.sample.nodes = [];
        view.sample.paths = sources.map(list => list.map(node => {
          const path = [];
          for (let i = 0; node && node !== document.body && i < 4; i++, node = node.parentElement) {
            path.push(describe(node));
          }
          return path;
        }));
      } catch (_) { view.sample.partial = true; }
      return view;
    };
    if (!bindingTarget || shopView || switchPresent || popup.reason !== 'close-not-unique') {
      return finish(!bindingTarget ? 'binding' : shopView ? 'shop-view' : switchPresent ? 'switch' : 'popup');
    }
    const { dialog } = bindingTarget;
    const [shape] = popup.unknownDialogFingerprint.dialogs;
    const counts = popup.zeroCloseStructure;
    if (shape.tag !== 'DIV' || !shape.roleDialog || !shape.labelled || shape.described || shape.moreNodes ||
        shape.roleButtons || shape.fields || shape.links || shape.closeLabels !== 3 || shape.closeClasses ||
        counts.content || counts.closeLabelButtons !== 1 || counts.closeIcons || counts.marketingButtons) return finish('dialog-shape');
    const outside = node => visible(node) && !dialog.contains(node) && !node.contains(dialog);
    const unique = (selector, pattern) => {
      const nodes = [...document.querySelectorAll(selector)].filter(node => pattern.test(textOf(node)));
      return nodes.length === 1 && outside(nodes[0]) ? nodes[0] : null;
    };
    const picker = unique('[class*="report-shortcuts-datepicker"]', /.*/);
    const inputs = picker ? [...picker.querySelectorAll('input')] : [];
    const header = unique('[class*="shop-name"]', /ID[:：]/);
    const ids = [...(header?.innerText || '').matchAll(/ID[:：]\s*(\d{8,20})(?!\d)/g)];
    const updated = unique('[class*="refreshTime"]', /.*/);
    const login = [...document.querySelectorAll('input[type="password"], input[placeholder*="手机"], input[placeholder*="账号"], input[placeholder*="验证码"], button, [class*="login"]')]
      .some(node => visible(node) && (node.tagName === 'INPUT' || /^登\s*录$/.test(textOf(node))));
    if (login) return finish('login');
    if (inputs.length !== 2) return finish(picker ? 'input-count' : 'picker');
    if (!inputs.every(outside)) return finish('input-outside');
    if (ids.length !== 1) return finish(header ? 'id-count' : 'header');
    if (!updated) return finish('refresh');
    // 仅允许等待尚未挂载的账户卡。隐藏、重复、弹窗内或格式异常的卡仍立即拒绝。
    if (!accountContent) {
      if (![...document.querySelectorAll('[class*="summaryCard"]')].some(node => textOf(node).includes('账户整体消耗'))) {
        view.waitForAccountCard = true;
      }
      return finish(view.waitForAccountCard ? 'account-absent' : 'account-hidden');
    }
    const breakdown = [];
    let cardText;
    for (const item of labels) {
      const card = unique('[class*="summaryCard"]', new RegExp(item));
      if (!card) return finish('card-unique-outside', item);
      const text = card.innerText.replace(/\s+/g, ' ').trim();
      const match = /^(.+?)\(元\)\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?=\s|相比|$)/.exec(text);
      if (!match) return finish('card-format', item);
      if (match[1] !== item) return finish('card-title', item);
      if (text.split(item).length !== 2) return finish('card-repeat', item);
      if (!cardText) cardText = text;
      breakdown.push({ item, raw: match[2] });
    }
    view.cost = { accountId: ids[0][1], period: inputs.map(input => input.value), updatedAtRaw: updated.innerText.trim(), cardText, breakdown };
    return finish('cost');
  }
  if (!bindingTarget) return view;
  return captureBinding(bindingTarget).then(binding => {
    popup.unknownDialogBinding = binding;
    return view;
  }, () => {
    popup.unknownDialogBinding = { version: 2, status: 'unavailable', reason: 'binding-capture-failed' };
    return view;
  });

  async function captureBinding({ dialog, first, second, markers }) {
    // 首次 await 前收齐同一个 DOM/React 快照。只输出受限源码前缀及静态摘要。
    const encoder = new TextEncoder();
    const fingerprints = [];
    const callbackIds = new Map();
    const callbacks = [];
    const callbackPrefixes = [];
    let callbackLimit = false;
    const digest = async value => {
      const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(value));
      return Array.from(new Uint8Array(bytes, 0, 16), b => b.toString(16).padStart(2, '0')).join('');
    };
    const fingerprint = (out, key, value, limit) => {
      if (typeof value !== 'string' || !value) return;
      if (value.length > limit) out[key] = 'oversize';
      else fingerprints.push(digest(value).then(hash => { out[key] = hash; }));
    };
    const own = (obj, key) => obj && Object.getOwnPropertyDescriptor(obj, key)?.value;
    const reactSlot = (obj, prefix) => {
      const key = Object.getOwnPropertyNames(obj).find(name => name.startsWith(prefix));
      return key ? own(obj, key) : undefined;
    };
    const reactProps = el => reactSlot(el, '__reactProps$') || reactSlot(el, '__reactEventHandlers$');
    const sourceOf = fn => Function.prototype.toString.call(fn);
    const callbackId = fn => {
      if (typeof fn !== 'function') return undefined;
      if (callbackIds.has(fn)) return callbackIds.get(fn);
      if (callbacks.length >= 48) {
        callbackLimit = true;
        return undefined;
      }
      const id = callbacks.length;
      callbackIds.set(fn, id);
      const source = sourceOf(fn);
      const record = { sourceLength: source.length, sourceTruncated: true };
      if (source.endsWith('{ [native code] }')) {
        record.opaque = true;
        record.sourceOmitted = 'opaque';
      } else {
        if (id < 6) fingerprints.push(digest(source).then(hash => { record.source = hash; }));
        else fingerprint(record, 'source', source, 65536);
        if (id < 6) {
          // 遇到可能含凭证的字面量、注释、转义或查询片段就停止。只读取函数表示，不读取闭包值。
          const head = source.slice(0, 1025);
          const boundary = head.search(/['"`/\\?#]|[^\x09\x0a\x0d\x20-\x7e]|\b\d{6,}|[\w$]{32,}|\b(?:cookie|token|secret|password|passwd|pwd|api_?key|session_?id|sessionid_ss|ttwid|csrf|authorization)\s*[:=]/i);
          callbackPrefixes[id] = head.slice(0, boundary < 0 ? 1024 : Math.min(boundary, 1024));
          if (boundary >= 0 && boundary < 1024) record.sourceOmitted = 'privacy';
        } else {
          record.sourceOmitted = 'callback-budget';
        }
      }
      callbacks.push(record);
      return id;
    };
    const handlerKeys = ['onClick', 'onClickCapture', 'onClose', 'onCancel', 'onDismiss', 'onOpenChange', 'onVisibleChange'];
    const handlers = props => {
      const result = {};
      for (const key of handlerKeys) {
        const id = callbackId(own(props, key));
        if (id !== undefined) result[key] = id;
      }
      return Object.keys(result).length ? result : undefined;
    };
    const safePath = url => /^\/home\/?$/.test(url.pathname) ? url.pathname : 'other';
    const page = new URL(location.href);
    const assets = new Map();
    let assetsLimited = false;
    const addScript = (src, kind) => {
      if (typeof src !== 'string' || src.length > 4096) return;
      let url;
      try { url = new URL(src, page); } catch (_) { return; }
      if (!['http:', 'https:'].includes(url.protocol)) return;
      const path = url.origin + url.pathname;
      if (assets.has(path)) {
        assets.get(path)[kind] = true;
      } else if (assets.size >= (kind === 'dom' ? 16 : 40)) {
        assetsLimited = true;
      } else {
        const asset = { [kind]: true };
        fingerprint(asset, 'path', path, 4096);
        assets.set(path, asset);
      }
    };
    const scripts = document.querySelectorAll('script[src]');
    for (let i = 0; i < Math.min(64, scripts.length); i += 1) addScript(scripts[i].getAttribute('src'), 'dom');
    const resources = performance.getEntriesByType('resource');
    // 动态 chunk 往往在后段，先取最近的一段 Resource Timing。
    for (let i = resources.length - 1; i >= Math.max(0, resources.length - 256); i -= 1) {
      if (resources[i].initiatorType === 'script') addScript(resources[i].name, 'timing');
    }

    const tagOf = el => ['BUTTON', 'DIV', 'SECTION', 'DIALOG', 'SPAN', 'svg', 'path', 'BODY', 'HTML']
      .includes(el.tagName) ? el.tagName : 'OTHER';
    const childIndex = el => {
      let index = 0;
      for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (++index === 128) return null;
      }
      return index;
    };
    const domOnClick = (node, prototype) => {
      const ownDescriptor = Object.getOwnPropertyDescriptor(node, 'onclick');
      // 跳过节点上的自定义 getter。仅在没有遮蔽属性时读取浏览器的 DOM0 槽。
      if (ownDescriptor) return callbackId(ownDescriptor.value);
      const getter = prototype && Object.getOwnPropertyDescriptor(prototype, 'onclick')?.get;
      return callbackId(getter?.call(node));
    };
    const nodeRecord = el => {
      const inlineClick = el.hasAttribute('onclick');
      const prototype = [globalThis.HTMLElement, globalThis.SVGElement, globalThis.MathMLElement]
        .find(type => type && el instanceof type)?.prototype;
      const record = {
        tag: tagOf(el), index: childIndex(el), inlineClick,
        // 有 inline 属性时不读 onclick getter，以免浏览器惰性编译它。
        domOnClick: inlineClick ? undefined : domOnClick(el, prototype),
        react: handlers(reactProps(el)),
        reactDelegation: reactSlot(el, '_reactListening') === true,
      };
      if (inlineClick) fingerprint(record, 'inlineSource', el.getAttribute('onclick'), 4096);
      if (el === dialog || el === first || markers.includes(el)) {
        fingerprint(record, 'classes', el.getAttribute('class'), 1024);
        const label = el.getAttribute('aria-label');
        record.closeLabel = label === '关闭' ? 'zh' : label === 'close' ? 'en' : 'none';
        record.closeClass = classHas(el, 'close-button');
      }
      return record;
    };
    const domChain = (el, stop) => {
      const nodes = [];
      let cur = el;
      while (cur && cur !== stop && nodes.length < 24) {
        nodes.push(cur);
        cur = cur.parentElement;
      }
      return { nodes, complete: cur === stop };
    };
    const buttonChain = domChain(first, null);
    const liveProps = reactProps(first);
    const onClick = own(liveProps, 'onClick');
    const retain = typeof retainBinding === 'function' && typeof onClick === 'function' &&
      sourceOf(onClick) === 'function H(n){null==I||I(n)}';
    const listenerRefs = [];
    let listenerRefsLimited = false;
    const markerChains = markers.map(marker => {
      const chain = domChain(marker, first);
      return { complete: chain.complete, nodes: chain.nodes.map(nodeRecord) };
    });
    const dom = {
      dialogAt: buttonChain.nodes.indexOf(dialog),
      complete: buttonChain.complete,
      buttonToRoot: buttonChain.nodes.map(nodeRecord),
      markersToButton: markerChains,
      documentDelegation: reactSlot(document, '_reactListening') === true,
      documentOnClick: domOnClick(document, globalThis.Document?.prototype),
      windowOnClick: typeof window === 'undefined' ? undefined : domOnClick(window, globalThis.Window?.prototype),
      unlistedNativeListeners: 'unobservable',
    };
    const native = { status: 'unavailable', reason: 'page-evaluate-has-no-listener-api' };
    if (typeof getNativeListeners === 'function') {
      const nodes = [...buttonChain.nodes, document, globalThis.window];
      native.status = 'captured';
      delete native.reason;
      native.listeners = [];
      let inspected = 0;
      if (!buttonChain.complete || first.getRootNode?.() !== document) native.limited = 'dom-path';
      for (const [index, node] of nodes.entries()) {
        const at = index < buttonChain.nodes.length ? index : (node === document ? 'document' : 'window');
        try {
          const list = getNativeListeners(node).click || [];
          inspected += 1;
          for (const [listenerIndex, item] of list.entries()) {
            const listener = own(item, 'listener');
            const capture = own(item, 'useCapture') === true;
            // 为 document/window 留独立预算，祖先代理监听不能占满全程配额。
            const retainListener = retain && (typeof at === 'number' ?
              listenerRefs.length < 24 : listenerIndex < 8);
            if (retainListener) listenerRefs.push({ at, capture, listener });
            else if (retain) listenerRefsLimited = true;
            if (native.listeners.length >= 16) {
              native.limited = 'listener-limit';
              if (!retainListener) break;
              continue;
            }
            const entry = { at, capture };
            if (typeof listener === 'function') {
              const source = sourceOf(listener);
              fingerprints.push(digest(source).then(hash => { entry.source = hash; }));
            }
            else entry.source = 'unavailable';
            native.listeners.push(entry);
          }
        } catch (_) {
          native.limited = 'listener-query-failed';
          listenerRefsLimited = true;
        }
      }
      if (inspected === 0) {
        native.status = 'unavailable';
        native.reason = 'cdp-listener-query-failed';
      } else {
        dom.unlistedNativeListeners = native.limited ? 'partial' : 'enumerated';
      }
    }
    dom.nativeClick = native;

    let fiber = reactSlot(first, '__reactFiber$') || reactSlot(first, '__reactInternalInstance$');
    const alternate = own(fiber, 'alternate');
    if (liveProps && own(fiber, 'memoizedProps') !== liveProps &&
        own(alternate, 'memoizedProps') === liveProps) fiber = alternate;
    const react = {
      hostPropsMatch: !!liveProps && own(fiber, 'memoizedProps') === liveProps,
      rootCurrent: null,
      buttonToRoot: [],
      termination: 'no-button-fiber',
    };
    const seen = new Set();
    const fiberRefs = [];
    while (fiber) {
      if (seen.has(fiber) || seen.size >= 128) {
        react.termination = seen.has(fiber) ? 'return-cycle' : 'frame-limit';
        break;
      }
      seen.add(fiber);
      const stateNode = own(fiber, 'stateNode');
      const kind = own(fiber, 'tag');
      if (retain) fiberRefs.push(fiber, own(fiber, 'memoizedProps'), stateNode, kind);
      const type = own(fiber, 'type');
      const component = typeof type === 'function' ? type : own(type, 'render') || own(type, 'type');
      const frame = {
        kind: Number.isInteger(kind) && kind >= 0 && kind <= 64 ? kind : null,
        domAt: buttonChain.nodes.indexOf(stateNode),
        dialog: stateNode === dialog,
        handlers: handlers(own(fiber, 'memoizedProps')),
      };
      if (typeof component === 'function') fingerprint(frame, 'component', sourceOf(component), 65536);
      react.buttonToRoot.push(frame);
      if (kind === 3) {
        const current = own(stateNode, 'current');
        react.termination = 'host-root';
        react.rootCurrent = current ? current === fiber : null;
        react.rootCurrentIdentity = !current ? 'unavailable' :
          current === fiber ? 'same-fiber' : current === own(fiber, 'alternate') ? 'alternate' : 'other';
        break;
      }
      const parent = Object.getOwnPropertyDescriptor(fiber, 'return');
      if (!parent || !parent.value || typeof parent.value !== 'object') {
        react.termination = !parent ? 'return-missing' : !('value' in parent) ? 'return-accessor' :
          parent.value == null ? 'return-ended-before-host-root' : 'return-invalid';
        break;
      }
      fiber = parent.value;
    }
    react.truncated = ['return-cycle', 'frame-limit'].includes(react.termination);
    const result = {
      version: 2, status: 'captured', path: safePath(page),
      build: { scripts: [...assets.values()], limited: assetsLimited || scripts.length > 64 || resources.length > 256 },
      firstButton: {
        index: 0, textKind: 'empty', ariaLabelKind: 'close', labelledBy: false,
        type: 'button', formAssociated: false, disabled: false, descendantMarkers: markers.length,
      },
      dom, react, callbacks, callbackLimit,
    };
    // 回调编号复用本次快照的 v2 Map。额外的原生监听采用独立编号，避免同源码异对象混淆。
    const keep = retain && react.hostPropsMatch && react.rootCurrent === true &&
      dom.buttonToRoot[0].react?.onClick === 1 && react.buttonToRoot[0].domAt === 0 &&
      react.buttonToRoot[0].handlers?.onClick === 1;
    if (keep) {
      const nativeIds = new Map();
      const sources = [];
      const entries = listenerRefs.map(({ at, capture, listener }) => {
        if (typeof listener !== 'function') return [at, Number(capture), null];
        if (callbackIds.has(listener)) return [at, Number(capture), callbackIds.get(listener)];
        if (!nativeIds.has(listener)) {
          const index = sources.length;
          nativeIds.set(listener, index);
          sources.push(null);
          fingerprints.push(digest(sourceOf(listener)).then(hash => { sources[index] = hash; }));
        }
        return [at, Number(capture), -1 - nativeIds.get(listener)];
      });
      const clicks = frames => frames.flatMap((frame, at) => {
        const props = frame?.react ?? frame?.handlers;
        return props?.onClick === undefined && props?.onClickCapture === undefined ? [] :
          [[at, props.onClick ?? null, props.onClickCapture ?? null]];
      });
      const propagation = {
        dom: clicks(dom.buttonToRoot),
        fiber: clicks(react.buttonToRoot),
        portals: react.buttonToRoot.flatMap((frame, index) => frame.kind === 4 ? [index] : []),
        reactLimited: callbackLimit || !buttonChain.complete,
        native: { entries, sources, limited: listenerRefsLimited || !buttonChain.complete ||
          first.getRootNode?.() !== document || native.status !== 'captured' },
      };
      // 此引用数组只在本次 CDP 对象内使用。审计只取得可序列化的摘要与编号。
      const refs = [document, dialog, first, second, ...markers, ...buttonChain.nodes,
        ...fiberRefs, ...callbackIds.keys(), ...listenerRefs.flatMap(x => [x.at, x.capture, x.listener])];
      // 同时核对监听所处位置及 React handler 键，防止同一组函数被换绑。
      const shape = JSON.stringify([dom, react]);
      retainBinding({ refs, shape, propagation, onClick,
        callbacks: [...callbackIds.keys()].slice(0, 6) });
    }
    await Promise.all(fingerprints);
    // 同时计入 reason 作为审计 JSON 字符串时的转义，留出结构、指纹和外层字段空间。
    const encodedSize = () => encoder.encode(JSON.stringify(JSON.stringify(result))).length;
    const budget = keep ? 10500 : 13824;
    if (encodedSize() > budget && react.buttonToRoot.length > 24) {
      react.tailKinds = react.buttonToRoot.splice(24).map(frame => frame.kind);
    }
    if (encodedSize() > budget && result.build.scripts.length) {
      result.build.scripts = [];
      result.build.limited = true;
    }
    if (encodedSize() > budget && native.listeners?.length) {
      native.listeners = [];
      native.limited = 'audit-budget';
      dom.unlistedNativeListeners = 'partial';
    }
    for (const chain of [...dom.markersToButton, dom]) {
      const nodes = chain.nodes || chain.buttonToRoot;
      while (encodedSize() > budget && nodes.length > 1) {
        nodes.pop();
        chain.omittedNodes = (chain.omittedNodes || 0) + 1;
        chain.complete = false;
      }
    }
    while (encodedSize() > budget && react.buttonToRoot.length > 1) {
      (react.tailKinds ??= []).unshift(react.buttonToRoot.pop().kind);
    }
    for (const [id, prefix] of callbackPrefixes.entries()) {
      if (prefix === undefined) continue;
      const record = callbacks[id];
      const remaining = Math.max(0, Math.floor((budget - encodedSize()) / (callbackPrefixes.length - id)));
      // 预留字段名、引号及额外的 JSON 转义空间。
      if (remaining < 64) {
        record.sourceOmitted = 'audit-budget';
        continue;
      }
      record.sourcePrefix = prefix.slice(0, Math.floor((remaining - 64) / 3));
      record.sourceTruncated = record.sourcePrefix.length !== record.sourceLength;
      if (record.sourcePrefix.length < prefix.length) record.sourceOmitted = 'audit-budget';
      else if (record.sourceTruncated && !record.sourceOmitted) record.sourceOmitted = 'prefix-limit';
    }
    return result;
  }
}

const closureDigest = source => createHash('sha256').update(source).digest('hex');

async function inspectUnknownDialogClosure(session, objectId, group) {
  const properties = async id => {
    if (!id) throw new Error('missing CDP object');
    const result = await session.send('Runtime.getProperties', {
      objectId: id, ownProperties: true, generatePreview: false,
    });
    if (result.exceptionDetails) throw new Error('unreadable CDP object');
    return result;
  };
  const field = (items, name) => items?.find(item => item.name === name)?.value;
  const call = async (id, functionDeclaration, args = []) => {
    const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
      objectId: id, functionDeclaration, arguments: args, objectGroup: group,
      returnByValue: true, silent: true, throwOnSideEffect: true,
    });
    if (exceptionDetails) throw new Error('CDP read failed');
    return result?.value;
  };
  const lexical = async (internal, name) => {
    const scopes = await properties(field(internal, '[[Scopes]]')?.objectId);
    const ordered = scopes.result.filter(item => /^\d+$/.test(item.name))
      .sort((a, b) => Number(a.name) - Number(b.name));
    for (const entry of ordered.slice(0, 8)) {
      const scope = entry.value;
      // 遇到动态解析或全局作用域就停止，不替 lexical I 猜全局同名值。
      if (!/^(?:Closure|Block|Script|Module|Eval)(?: |$)/.test(scope?.description || '')) break;
      const { result } = await properties(scope.objectId);
      const item = result.find(prop => prop.name === name);
      if (item) return item.value;
    }
    return undefined;
  };
  const snapshot = (await properties(objectId)).result;
  const wrapper = field(snapshot, 'onClick');
  if (!wrapper?.objectId) return undefined;
  const callbacks = field(snapshot, 'callbacks').objectId;
  const internal = (await properties(wrapper.objectId)).internalProperties;
  const binding = await lexical(internal, 'I');
  if (!binding) return { status: 'unavailable', reason: 'lexical-I-unreadable' };

  let debuggerEnabled = false;
  const scripts = new Map();
  const summarize = async value => {
    if (value.subtype === 'null') return { record: { type: 'null' } };
    if (value.type !== 'function') return { record: { type: 'other', valueType: value.type } };
    const source = await call(value.objectId, 'function () { return Function.prototype.toString.call(this); }');
    if (typeof source !== 'string') throw new Error('function source unavailable');
    const head = source.slice(0, 160);
    const boundary = head.search(/['"`/\\?#]|[^\x09\x0a\x0d\x20-\x7e]|\b\d{6,}|[\w$]{32,}|\b(?:cookie|token|secret|password|passwd|pwd|api_?key|session_?id|sessionid_ss|ttwid|csrf|authorization)\s*[:=]/i);
    const prefix = boundary < 0 ? head : head.slice(0, boundary);
    const equals = await call(callbacks, `function (candidate) {
      'use strict';
      return [1, 3, 4, 5].map(id => typeof this[id] === 'function' ? this[id] === candidate : null);
    }`, [{ objectId: value.objectId }]);
    if (!Array.isArray(equals) || equals.length !== 4) throw new Error('identity comparison unavailable');
    const details = (await properties(value.objectId)).internalProperties;
    const location = field(details, '[[FunctionLocation]]')?.value;
    const record = {
      type: 'function', source: closureDigest(source).slice(0, 32),
      sourcePrefix: prefix, sourceTruncated: prefix.length !== source.length,
      sameCallback: { 1: equals[0], 3: equals[1], 4: equals[2], 5: equals[3] },
      script: { status: 'location-unavailable' },
    };
    if (location?.scriptId) {
      try {
        if (!debuggerEnabled) {
          await session.send('Debugger.enable');
          debuggerEnabled = true;
          await session.send('Debugger.setSkipAllPauses', { skip: true });
        }
        if (!scripts.has(location.scriptId)) {
          const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: location.scriptId });
          if (typeof scriptSource !== 'string') throw new Error('script source unavailable');
          scripts.set(location.scriptId, closureDigest(scriptSource));
        }
        record.script = { sha256: scripts.get(location.scriptId), line: location.lineNumber, column: location.columnNumber };
      } catch (_) {
        record.script = { status: 'source-unavailable' };
      }
    }
    return { record, source, details };
  };
  const unchanged = async (first, current) => {
    if (!current || first.type !== current.type || first.subtype !== current.subtype) return false;
    if (!!first.objectId !== !!current.objectId) return false;
    if (first.objectId) {
      return await call(first.objectId, 'function (other) { "use strict"; return this === other; }',
        [{ objectId: current.objectId }]) === true;
    }
    return Object.is(first.value, current.value) && first.unserializableValue === current.unserializableValue;
  };

  const first = await summarize(binding);
  const evidence = { status: 'captured', binding: first.record };
  if (first.record.type === 'function') {
    // 只追一层。限 V8 bound target 或无局部声明、单个简单调用的转发器。
    // 若语法超出可辨范围，记录未识别，避免把猜测的词法名当成真实调用目标。
    const target = field(first.details, '[[TargetFunction]]');
    const signature = /^(?:(?:function\s*([\w$]*)\s*)?\(\s*([\w$]*)\s*\)|([\w$]+)\s*(?==>))\s*(=>)?\s*/.exec(first.source);
    let callee;
    if (signature && (signature[1] !== undefined || signature[4])) {
      const body = first.source.slice(signature[0].length);
      const block = /^\{\s*(?:return\s+)?([\s\S]*?)\s*;?\s*\}$/.exec(body);
      const expression = block?.[1] ?? (signature[4] ? body : '');
      const simple = /^(?:null\s*==\s*([\w$]+)\s*\|\|\s*)?([A-Za-z_$][\w$]*)\((?:[\w$ ,]*|[\w$]+,\s*[\w$]+\([\w$ ,]*\))\)$/.exec(expression);
      if (simple && (!simple[1] || simple[1] === simple[2]) &&
          !signature.slice(1, 4).includes(simple[2])) callee = simple[2];
    }
    const inner = target || (callee && await lexical(first.details, callee));
    if (inner) {
      const end = await summarize(inner);
      const latest = target ?
        field((await properties(binding.objectId)).internalProperties, '[[TargetFunction]]') :
        await lexical((await properties(binding.objectId)).internalProperties, callee);
      if (!await unchanged(inner, latest)) return { status: 'unavailable', reason: 'binding-changed' };
      evidence.inner = { via: target ? 'bound-target' : 'lexical-callee', ...end.record };
    } else {
      evidence.inner = { status: callee ? 'callee-unreadable' : 'forwarding-target-unidentified' };
    }
  }
  const latest = await lexical((await properties(wrapper.objectId)).internalProperties, 'I');
  if (!await unchanged(binding, latest)) return { status: 'unavailable', reason: 'binding-changed' };
  return evidence;
}

async function refreshUnknownDialogBinding(target, popup) {
  if (popup.unknownDialogBinding?.status !== 'captured') return popup;
  const native = popup.unknownDialogBinding.dom.nativeClick;
  let session;
  let timer;
  const group = 'qianchuan-unknown-dialog';
  try {
    const context = target.context?.();
    if (typeof context?.newCDPSession !== 'function') {
      native.reason = 'cdp-session-interface-unavailable';
      return popup;
    }
    const before = target.url();
    session = await context.newCDPSession(target);
    const probe = async () => {
      // 无 tag 的探测不会标记按钮。CDP 对象持有同一次同步快照的真实引用。
      const response = await session.send('Runtime.evaluate', {
        expression: `(async () => {
          const api = typeof getEventListeners === 'function' ? getEventListeners : undefined;
          const nativeAPI = api && Function.prototype.toString.call(api) === 'function getEventListeners() { [native code] }';
          const read = (${readQianchuanAccountViewInPage.toString()});
          const listeners = nativeAPI ? api : undefined;
          let retained;
          const view = await read({}, listeners, snapshot => { retained = snapshot; });
          return {
            onClick: retained?.onClick, callbacks: retained?.callbacks,
            async finish() {
              if (!retained) return { popup: view.popup };
              let latest;
              const next = await read({}, listeners, snapshot => { latest = snapshot; });
              if (view.href !== next.href || !latest || retained.shape !== latest.shape ||
                  retained.refs.length !== latest.refs.length ||
                  !retained.refs.every((ref, i) => ref === latest.refs[i])) return { changed: true };
              return { popup: view.popup, propagation: retained.propagation };
            },
          };
        })()`,
        includeCommandLineAPI: true, awaitPromise: true, objectGroup: group, silent: true, timeout: 750,
      });
      if (response.exceptionDetails || !response.result?.objectId) throw new Error('CDP snapshot unavailable');
      const objectId = response.result.objectId;
      let closure;
      const expected = popup.unknownDialogBinding;
      const wasWrapper = expected.react.rootCurrent === true && expected.react.hostPropsMatch === true &&
        expected.dom.buttonToRoot[0].react?.onClick === 1 &&
        expected.callbacks[1]?.source === '5f236bfaccb3140d21c0b2f502bfcf41';
      if (wasWrapper) {
        try {
          closure = await inspectUnknownDialogClosure(session, objectId, group);
        } catch (_) {
          closure = { status: 'unavailable', reason: 'cdp-closure-read-failed' };
        }
      }
      const finished = await session.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: 'function () { return this.finish(); }',
        awaitPromise: true, returnByValue: true, objectGroup: group, silent: true,
      });
      if (finished.exceptionDetails) throw new Error('CDP validation unavailable');
      const observed = finished.result?.value;
      if (wasWrapper && !observed?.propagation) return { changed: true };
      return { ...observed, closure };
    };
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('CDP capture timeout')), 3000);
    });
    const { popup: observed, propagation, closure, changed } = await Promise.race([probe(), deadline]);
    const binding = observed?.unknownDialogBinding;
    const observedNative = binding?.dom?.nativeClick;
    if (!changed && target.url() === before && observed?.reason === 'close-not-unique' &&
        binding?.status === 'captured' && observedNative) {
      if (propagation && closure) {
        binding.closureI = closure;
        binding.clickPropagation = propagation;
        // 优先保留 I 和 v2 回调映射。审计预算不足时标记传播记录为部分采样。
        const size = () => Buffer.byteLength(JSON.stringify(JSON.stringify(binding)));
        while (size() > 13824 && propagation.native.entries.length) {
          propagation.native.entries.pop();
          propagation.native.limited = true;
        }
        while (size() > 13824 && propagation.fiber.length) {
          propagation.fiber.pop();
          propagation.fiberLimited = true;
        }
        if (size() > 13824) binding.clickPropagation = { status: 'audit-budget' };
      }
      if (observedNative.reason === 'page-evaluate-has-no-listener-api') {
        observedNative.reason = 'cdp-listener-api-unavailable';
      }
      return observed;
    }
    native.reason = 'cdp-snapshot-unavailable-or-changed';
    popup.unknownDialogBinding.closureI = { status: 'unavailable', reason: 'snapshot-changed' };
  } catch (_) {
    native.reason = 'cdp-session-or-evaluate-failed';
    popup.unknownDialogBinding.closureI = { status: 'unavailable', reason: 'cdp-snapshot-read-failed' };
  } finally {
    clearTimeout(timer);
    if (session) {
      // Detach releases all remote references and this session's Debugger state.
      try { await session.detach(); } catch (_) { /* 页面可能已关闭 */ }
    }
  }
  return popup;
}

async function readBlockedCost(target, identityPage, context, shopCfg, before, opts, diag) {
  let changed = false;
  const invalidate = () => { changed = true; };
  const original = identityPage.url();
  try {
    target.on('framenavigated', invalidate);
    identityPage.on('framenavigated', invalidate);
    let previous;
    let waits = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let snapshot;
      for (;;) {
        diag.stage = 'navigation';
        if (changed || target.url() !== before || identityPage.url() !== original) return null;
        diag.stage = 'snapshot';
        diag.round = attempt + 1;
        diag.waits = waits;
        diag.sample = { exit: 'evaluate-unavailable' };
        snapshot = await target.evaluate(readQianchuanAccountViewInPage, { passiveCost: true });
        diag.sample = snapshot?.sample || { exit: 'unavailable' };
        if (snapshot?.href !== before || changed || target.url() !== before) {
          diag.guard = snapshot?.href !== before ? 'href' : changed ? 'event' : 'target-url';
          return null;
        }
        if (attempt !== 0 || !snapshot.waitForAccountCard) break;
        diag.stage = 'missing-account-card';
        if (waits >= 6) return null;
        waits += 1;
        await target.waitForTimeout(500);
      }
      const cost = snapshot?.cost;
      if (!cost) return null;
      diag.stage = 'account-url';
      const query = new URL(before).searchParams.getAll('aavid');
      if (query.length && (query.length !== 1 || query[0] !== cost.accountId)) return null;
      diag.stage = 'identity-or-login';
      const observed = await target.evaluate(probeQianchuanHeaderIdentityInPage);
      const identity = await discoverUnknownShopAccountId({ context, identityPage, target, shopCfg, url: before, observed });
      const evidence = await collectLoginExpiryEvidence(target);
      if (evidence.loginUrl || evidence.loginControlVisible || evidence.loginFormVisible || evidence.loginDialogVisible ||
          !identity.ok || identity.accountId !== cost.accountId || identity.shopName !== shopCfg.id || changed ||
          target.isClosed() || identityPage.isClosed() || identityPage.url() !== original || target.url() !== before) return null;
      diag.stage = 'drift';
      if (previous && JSON.stringify(previous) !== JSON.stringify(cost)) return null;
      previous = cost;
      if (!attempt) await target.waitForTimeout(250);
    }
    const now = (opts.nowFn || Date.now)();
    diag.stage = 'period-or-stamp';
    const scope = verifyStatPeriod(previous.period, now);
    const stamp = /^更新于[：:]\s*(\d{2}-\d{2})\s+([01]\d:[0-5]\d|2[0-3]:[0-5]\d)$/.exec(previous.updatedAtRaw);
    if (!scope.ok || !stamp || stamp[1] !== scope.businessDate.slice(5)) return null;
    diag.stage = 'freshness';
    const age = now - shanghaiMs(scope.businessDate, stamp[2]);
    const limit = Math.min(30, opts.snapshotMaxAgeMinutes ?? 30);
    if (!(age >= 0 && age <= limit * 60000)) return null;
    diag.stage = 'amount';
    const parsed = extractConsumeCentsFromCardText(previous.cardText);
    const amounts = previous.breakdown.map(entry => parseMoneyCents(entry.raw));
    if (!parsed.ok || amounts.length !== 5 || amounts.some(value => !value.ok || !Number.isSafeInteger(value.cents) || value.cents < 0) ||
        parsed.cents !== amounts[0].cents || parsed.cents !== amounts.slice(1).reduce((sum, value) => sum + value.cents, 0)) return null;
    return { ...previous, parsed, scope, ok: true };
  } finally {
    diag.navigated = changed;
    target.off('framenavigated', invalidate);
    identityPage.off('framenavigated', invalidate);
  }
}

// 形态只决定是否值得等，不授予点击权限。等待中不调用任何关闭器。
function isMinjiePendingDialog(view) {
  const p = view?.popup;
  const z = p?.zeroCloseStructure;
  return view.shopView === false && view.switchPresent === false &&
    p?.present === true && p.safe === false && p.reason === 'close-not-unique' &&
    p.closeCounts?.total === 0 && z?.dialogs === 1 && z.knownRoots === 0 &&
    z.knownMasks === 0 && z.content === 0 && z.closeLabelButtons === 1 &&
    z.closeMarkerNonButtons === 2 && z.closeIcons === 0 && z.marketingButtons === 0;
}

async function waitForMinjieDialogExit(target, shopCfg, before, deadline, nowFn, sleep) {
  let changed = false;
  const invalidate = () => { changed = true; };
  const ids = new URL(before).searchParams.getAll('aavid');
  let account = null;
  let clear = false;
  const valid = () => !changed && target.url() === before && nowFn() < deadline;
  target.on('framenavigated', invalidate);
  try {
    for (let n = 0; n <= 6 && valid(); n++) {
      if (n) {
        if (nowFn() + 500 >= deadline) break;
        await sleep(500);
        if (!valid()) break;
      }
      const header = await target.evaluate(probeQianchuanHeaderIdentityInPage);
      if (!valid() || header?.unique !== true || header.loginVisible !== false ||
          !/^\d{8,20}$/.test(header.accountId) ||
          (ids.length && (ids.length !== 1 || ids[0] !== header.accountId)) ||
          (shopCfg.accountId && String(shopCfg.accountId) !== header.accountId) ||
          (account && account !== header.accountId)) break;
      account = header.accountId;
      const login = await collectLoginExpiryEvidence(target);
      if (!valid() || login.loginUrl || login.loginControlVisible || login.loginFormVisible || login.loginDialogVisible) break;
      if (!n) continue;
      const frame = await target.evaluate(readQianchuanAccountViewInPage, {});
      if (!valid() || frame?.href !== before) break;
      if (!clear && isMinjiePendingDialog(frame)) continue;
      if (frame.popup?.present !== false || frame.popup.reason !== 'none' ||
          frame.popup.clicked !== false || frame.shopView !== false ||
          frame.switchPresent !== false || frame.accountContent !== true) break;
      if (clear) return frame;
      clear = true;
    }
    return null;
  } finally {
    target.off('framenavigated', invalidate);
  }
}

async function ensureQianchuanAccountView(target, shopCfg, opts = {}) {
  const timeoutMs = sanitizePositiveMs(opts.readinessTimeoutMs, DEFAULT_READINESS_TIMEOUT_MS);
  const intervalMs = sanitizePositiveMs(opts.readinessIntervalMs, DEFAULT_READINESS_INTERVAL_MS);
  const nowFn = opts.nowFn || (() => Date.now());
  const sleep = opts.sleep || (ms => target.waitForTimeout(ms));
  const deadline = nowFn() + timeoutMs;
  const maxAttempts = Math.min(MAX_READINESS_ATTEMPTS, Math.ceil(timeoutMs / intervalMs) + 1);
  const expectedName = String((shopCfg && (shopCfg.compassShopName || shopCfg.name)) || '').trim();
  let switched = false;
  let popupClosed = false;
  let guideDismissed = false;
  let sharedOverlayDismissed = false;
  let blockedSwitchUrl = null;
  // SWITCH-CLICK-RETRY-20261103：独立的有界重试计数（只对非遮挡类瞬时错误）。
  let switchClickRetries = 0;
  let reason = '千川视图内容未就绪或结构未识别：未取得账户数据';
  const closeCountDetail = popup => {
    const counts = popup.closeCounts;
    if (popup.reason !== 'close-not-unique' || !counts) return '';
    const detail = `，关闭按钮总数=${counts.total}、可见=${counts.visible}、display:none 隐藏=${counts.displayNone}`;
    const structure = popup.zeroCloseStructure ? `，零候选 DOM=${JSON.stringify(popup.zeroCloseStructure)}` : '';
    const fingerprint = popup.unknownDialogFingerprint
      ? `，未知对话框指纹=${JSON.stringify(popup.unknownDialogFingerprint)}`
      : '';
    const binding = popup.unknownDialogBinding
      ? `，未知对话框绑定证据=${JSON.stringify(popup.unknownDialogBinding)}`
      : '';
    return detail + structure + fingerprint + binding;
  };
  const fail = async message => {
    const evidence = await collectLoginExpiryEvidence(target);
    if (evidence.loginUrl || evidence.loginControlVisible || evidence.loginFormVisible || evidence.loginDialogVisible) {
      throw withLoginEvidence(new AuthError('千川视图读取遇到登录页或登录控件：尚未取得账户数据'), evidence);
    }
    throw withLoginEvidence(new DataGuardError(message), evidence);
  };
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const before = target.url();
    if (!isQianchuanHomeUrl(before)) return fail('千川视图导航未停留在可信首页：未取得账户数据');
    if (blockedSwitchUrl !== null && before !== blockedSwitchUrl) {
      return fail('千川受阻切换再观察期间发生导航：停止后续点击');
    }
    let view;
    const closeTag = `qc-popup-${attempt}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      view = await target.evaluate(readQianchuanAccountViewInPage, { tag: closeTag });
    } catch (_) {
      return fail('千川视图 DOM 读取异常：未执行其他导航或按钮操作');
    }
    if (!view || view.href !== before || target.url() !== before) {
      return fail('千川视图探测期间发生导航：拒绝混用不同页面数据');
    }
    if (attempt === 0 && opts.waitForMinjieDialogExit === true && !opts[passiveCostOnly] &&
        shopCfg?.id === '敏姐女装定制' && expectedName === shopCfg.id && isMinjiePendingDialog(view)) {
      const fresh = await waitForMinjieDialogExit(target, shopCfg, before, deadline, nowFn, sleep).catch(() => null);
      if (fresh) view = fresh;
    }
    const shopView = view.shopView || view.switchPresent;
    const evidence = await collectLoginExpiryEvidence(target);
    if (evidence.loginUrl || evidence.loginControlVisible || evidence.loginFormVisible || evidence.loginDialogVisible) {
      throw withLoginEvidence(new AuthError('千川视图读取遇到登录页或登录控件：尚未取得账户数据'), evidence);
    }
    if (target.url() !== before) return fail('千川视图核验期间发生导航：未取得账户数据');
    const popup = view.popup || { present: false, safe: false, reason: 'none', closeTag: null };
    if (popup.reason === 'shop-prom-data-guide') {
      if (guideDismissed || !expectedName) return fail('千川店铺数据引导未能收口');
      const title = target.getByText('店铺视图：' + expectedName, { exact: true });
      if (await title.count() !== 1 || !await title.isVisible() || target.url() !== before) {
        return fail('千川店铺数据引导的店铺身份未核实');
      }
      const guide = target.locator('.shepherd-element.shepherd-firefly-custom[role="dialog"][data-shepherd-step-id="shop-prom-data"][aria-describedby="shop-prom-data-description"]').filter({
        has: target.locator('.shepherd-content #shop-prom-data-description > firefly-react-content'),
      });
      try {
        if (await guide.count() === 1 && await guide.isVisible()) {
          await guide.press('Escape', { timeout: Math.min(timeoutMs, 2000) });
          await guide.waitFor({ state: 'hidden', timeout: Math.min(timeoutMs, 3000) });
        }
      } catch (_) { return fail('千川店铺数据引导关闭未获确认'); }
      if (target.url() !== before) return fail('千川店铺数据引导关闭期间发生导航');
      guideDismissed = true;
      continue;
    }
    let closedThisRound = false;
    // 任何可见弹窗都必须先被证明是已证营销弹窗：未知/不唯一/结构不符/危险文本 → 立即零点击停止。
    // 已证弹窗的关闭不依赖店铺视图是否已渲染（实测浮窗可能先于店铺视图出现并遮挡切换按钮）。
    if (popup.present) {
      if (popupClosed) {
        return fail('千川营销弹窗关闭后仍存在：停止后续点击，未点击业务按钮');
      }
      // 只接受本次尝试生成的标记（页面不得自造标记，避免选择器注入/旧标记残留）。
      if (popup.safe !== true || popup.closeTag !== closeTag) {
        let detail = '';
        if (popup.reason === 'close-not-unique' && popup.closeCounts?.total === 0 && shopCfg?.id === '敏姐女装定制') {
          const diag = { stage: 'not-entered' };
          if (attempt === 0 && opts[passiveCostOnly] && !shopView && expectedName === shopCfg.id && !shopCfg.accountId) {
            diag.stage = 'start';
            const passive = await opts[passiveCostOnly](before, diag).catch(() => {
              diag.stage += '-exception';
              return null;
            });
            if (passive) return { passive };
          }
          detail = '，费用只读=' + diag.stage;
          if ('navigated' in diag) {
            try { detail += '，费用采样=' + JSON.stringify(diag); }
            catch (_) { detail += '，费用采样=unavailable'; }
          }
        }
        const observed = await refreshUnknownDialogBinding(target, popup);
        return fail(`千川营销弹窗未通过安全判定（${String(popup.reason || 'unknown')}）${detail}${closeCountDetail(observed)}：停止后续点击，未点击业务按钮`);
      }
      // POPUP-ATOMIC-CLOSE-20261031：关闭不再用「按标记选择器二次定位 + click」——
      // 那一步会重新解析选择器，节点被 React 复用/标记被搬走时仍可能落到业务按钮。
      // 改为在同一次页面执行内重新校验完整契约并立即点击：校验不通过 → 零点击。
      let closed;
      try {
        closed = await target.evaluate(readQianchuanAccountViewInPage, { tag: closeTag, click: true });
      } catch (_) {
        return fail('千川营销弹窗关闭执行异常：未执行关闭，未尝试其他按钮');
      }
      if (target.url() !== before) return fail('千川弹窗关闭期间发生导航：未执行视图切换');
      // POPUP-CLOSE-RESULT-20261031：evaluate 空值/畸形必须 fail-closed，绝不当「自行消失」。
      if (!closed || typeof closed !== 'object' || !closed.popup || typeof closed.popup !== 'object') {
        return fail('千川营销弹窗关闭结果异常：未执行关闭，未尝试其他按钮');
      }
      if (closed.popup.clicked === true) {
        popupClosed = true;
        closedThisRound = true;
        reason = '千川营销弹窗已关闭但店铺视图未恢复：未取得账户数据';
      } else if (closed.popup.present === false) {
        // 仅在结果结构完整且未点击时，才允许「自行消失」软路径。
        closedThisRound = true;
        reason = '千川营销弹窗已自行消失：本轮未执行视图切换';
      } else {
        const observed = await refreshUnknownDialogBinding(target, closed.popup);
        return fail(`千川营销弹窗关闭未执行（${String(closed.popup.reason || 'unknown')}）${closeCountDetail(observed)}：未点击业务按钮`);
      }
    }
    // 等账户卡片及切换按钮时，复用乘方的通用浮窗处理。旧弹窗与店铺引导
    // 优先由上面的专用合约处理；关闭后须重新观察页面，不能使用关闭前的读数。
    if (!closedThisRound && !popup.present && (shopView || !view.accountContent)
        && nowFn() < deadline) {
      let overlay;
      try {
        overlay = await closeKnownQianchuanOverlays(target, Math.max(0, deadline - nowFn()));
      } catch (_) {
        return fail('千川通用浮窗检查失败：未继续操作账户视图');
      }
      if (target.url() !== before) return fail('千川浮窗检查期间发生导航：未取得账户数据');
      if (overlay.state !== 'none' && overlay.state !== 'untrusted') {
        return fail(`千川通用浮窗检查受阻（${overlay.state}）：未继续操作账户视图`);
      }
      if (overlay.dismissed) {
        closedThisRound = true;
        sharedOverlayDismissed = true;
        reason = '千川已关闭浮窗，但账户视图尚未就绪：未取得账户数据';
      }
    }
    // 遮挡再观察：唯一已证安全营销弹窗可在店铺视图/切换按钮被浮层遮住（不可见）时
    // 关闭；或浮层已消失且店铺视图+切换按钮恢复。二者皆无 → fail-closed。
    if (blockedSwitchUrl !== null && !switched) {
      const shopRestored = view.shopView && view.switchPresent;
      // 刚关闭已证弹窗的那一轮允许继续等页面重渲染（只读观察，零点击，受尝试次数约束）。
      if (!shopRestored && !closedThisRound && !popupClosed && !sharedOverlayDismissed) {
        return fail('千川受阻切换未取得同页店铺视图及唯一已证营销弹窗的新鲜证据：停止后续点击');
      }
    }
    // POPUP-EXPECTED-NAME-20261031：账户内容早退前也必须有目标店名；空名一律 fail-closed。
    if (!closedThisRound && !shopView && view.accountContent === true) {
      if (!expectedName) {
        return fail('千川店铺视图缺少目标店铺名：停止读取，不选择其他账户');
      }
      return { switched };
    }
    if (!closedThisRound && shopView) {
      if (!expectedName) {
        return fail('千川店铺视图缺少目标店铺名：停止读取，不选择其他账户');
      }
      let identityOk;
      try {
        const title = target.getByText(`店铺视图：${expectedName}`, { exact: true });
        identityOk = await title.count() === 1 && await title.isVisible();
      } catch (_) {
        return fail('千川店铺视图身份读取异常：停止读取，不选择其他账户');
      }
      if (!identityOk) return fail('千川店铺视图身份与目标店铺不一致或不唯一：停止读取，不选择其他账户');
    }
    if (!closedThisRound && shopView && !switched) {
      reason = '千川店铺视图未找到唯一的“切至账户视图”按钮：未执行切换';
      const button = target.getByRole('button', { name: '切至账户视图', exact: true, includeHidden: true });
      let count;
      try { count = await button.count(); } catch (_) {
        return fail('千川“切至账户视图”按钮定位失败：未执行切换');
      }
      if (count > 1) return fail('千川“切至账户视图”按钮重名：无法唯一定位，未执行切换');
      if (count === 1) {
        if (target.url() !== before) return fail('千川切换前发生导航：未执行切换');
        if (view.popup.present) {
          return fail('千川营销弹窗关闭后仍存在：停止后续点击，未点击业务按钮');
        }
        try {
          // 不强制点击；Playwright 的可见、启用和命中测试保护被遮挡的按钮。
          await button.click({ timeout: Math.min(timeoutMs, 10000) });
          switched = true;
          reason = '千川切换后账户视图内容未就绪或结构未识别：未读取店铺汇总，未取得账户数据';
        } catch (error) {
          // SWITCH-CLICK-ERROR-20261103：真实错误（name+清洗后 message）必须落盘，禁止吞掉。
          const errInfo = describeSwitchClickError(error);
          const failSwitch = message => fail(`${message}${errInfo.detail}`);
          // 2026-11-21 浮窗证据捕获：点击超时（用户实测：千川首页有带「跳过」的浮窗挡按钮）
          // 时，dump 可信首页上的浮层候选与「跳过」控件身份到 plan-publisher/overlay-diag.log
          // （只读探针，零点击）——人工据此判断浮窗类型并决定是否加入白名单。绝不盲点未知浮窗。
          if (error && error.name === 'TimeoutError') {
            try {
              const { handleChengfangOverlayInPage: overlayProbe } = require('./chengfang-reader');
              const diag = await target.evaluate(overlayProbe, { click: false }).catch(e => ({ probeError: String((e && e.message) || e).slice(0, 120) }));
              const fs2 = require('fs');
              const dir2 = path.join(__dirname, '..', '..', 'plan-publisher');
              fs2.mkdirSync(dir2, { recursive: true });
              fs2.writeFileSync(require('path').join(dir2, 'overlay-diag.log'),
                new Date().toISOString() + ' [switch-account-view-timeout] url=' + String(target.url()).slice(0, 100) + '\n' + JSON.stringify(diag, null, 1) + '\n\n',
                { flag: 'a' });
              console.warn('[qianchuan-reader] switch-timeout overlay-diag written');
            } catch (_) { /* 诊断失败不影响原 fail-closed 路径 */ }
          }
          const urlChanged = target.url() !== before;
          const popupStillOpen = !!(view.popup && view.popup.present);
          // 遮挡类（原有路径，行为不变）：TimeoutError + intercepts pointer events → 有界再观察。
          if (!popupClosed && !sharedOverlayDismissed && blockedSwitchUrl === null && error && error.name === 'TimeoutError'
            && /intercepts pointer events/i.test(String(error.message)) && !urlChanged) {
            blockedSwitchUrl = before;
            reason = '千川视图切换被遮挡：未在有界再观察内确认并关闭唯一已证营销弹窗';
          } else if (urlChanged || isPageClosedError(error) || switched) {
            // 导航已发生 / 页面已关闭 / 已 switched：立即停，绝不重试。
            return failSwitch('千川“切至账户视图”按钮不可操作或切换导航失败：未尝试其他按钮');
          } else if (popupStillOpen || blockedSwitchUrl !== null || popupClosed || sharedOverlayDismissed) {
            // 弹窗未证安全 / 遮挡再观察中 / 弹窗已关：维持原 fail-closed，不重试。
            return failSwitch('千川“切至账户视图”按钮不可操作或切换导航失败：未尝试其他按钮');
          } else if (isRetryableSwitchClickError(error) && switchClickRetries < SWITCH_CLICK_MAX_RETRIES) {
            // 非遮挡类瞬时错误：走循环下一轮（重新 evaluate 视图 / 核对身份 / 校验唯一性 / 检查弹窗）。
            switchClickRetries += 1;
            reason = `千川“切至账户视图”点击瞬时失败（已重试 ${switchClickRetries}/${SWITCH_CLICK_MAX_RETRIES} 次，未尝试其他按钮）${errInfo.detail}`;
          } else {
            // 未知错误类型或重试次数用尽：立即 fail，message 带最后一次真实错误文本。
            return failSwitch('千川“切至账户视图”按钮不可操作或切换导航失败：未尝试其他按钮');
          }
        }
      }
    }
    if (attempt + 1 >= maxAttempts || !(nowFn() + intervalMs <= deadline)) break;
    await sleep(intervalMs);
  }
  return fail(reason);
}

/**
 * Cookie → 抖店首页 → 登录检查 → 点"巨量千川" → 千川落地页。
 * 任意初始化失败都会关闭本次创建的浏览器后抛错；成功返回后由调用者负责释放。
 */
async function openQianchuanHome(loginCfg, shopCfg, opts = {}) {
  let browser = null;
  const launchScope = beginLauncherScope('qianchuan-home');
  // COOKIE-PROCESS-ISOLATION-20261026：本次 open 内的店铺浏览器启动/关闭助手。
  // 恢复链切换候选前必须先关闭当前店铺浏览器进程（不能带着旧 Cookie 活着），恢复成功
  // 重载新工作副本前必须启动**全新**店铺浏览器进程；每次启动都同步登记 onResource 收口
  // 句柄（同一早期所有权协议，重开的新进程同样登记，绝不留无主进程）。
  const shopBrowserIdentities = [];
  // COOKIE-PROCESS-ISOLATION-20261026 校正：店铺浏览器启动也经同一"每次全新实例"工厂包装
  // （对象身份查重）：注入工厂在恢复后返回**同一个旧浏览器对象**（复用旧进程）→ 在
  // addCookies 之前拒绝（关闭并抛错，走既有 catch 收口），绝不带着旧 Cookie 进程重载。
  // 生产默认 fallbackLaunch 每次 chromium.launch 全新进程，行为不变。onResource 早登记
  // 语义由工厂内部同步完成（与下方候选工厂同一协议），launcher 范围证明照旧包住启动调用。
  const launchBrowser = () => {
    const { chromium } = require('playwright');
    const headless = opts.headless !== false;
    const executable = launchExecutableOption(loginCfg);
    // macOS 排程发布的商品目录曾向无头 Shell 返回空响应。完整 Chromium 提供同一无头入口。
    return chromium.launch({
      headless,
      ...executable,
      ...(opts.useFullChromium === true && headless && !executable.executablePath ? { channel: 'chromium' } : {}),
      args: ['--window-size=1920,1080'],
    });
  };
  const shopBrowserFactory = createCandidateBrowserFactory({
    injectedFactory: typeof opts.browserFactory === 'function' ? opts.browserFactory : null,
    fallbackLaunch: launchBrowser,
    onResource: typeof opts.onResource === 'function' ? opts.onResource : null,
  });
  const launchShopBrowser = async () => {
    const opened = await runInLauncherScope(launchScope, () => shopBrowserFactory());
    shopBrowserIdentities.push(opened);
    return opened;
  };
  // 关闭当前店铺浏览器并给出证明；先摘引用（关闭后绝不再被当作活会话/不被重复收口），
  // 未获证明时保留给出错出口再试关闭。
  const closeShopBrowserProven = async () => {
    if (!browser) return true;
    const closing = browser;
    browser = null;
    const ok = await closeBrowserProven(closing);
    if (!ok) browser = closing;
    return ok;
  };
  // D22R 协作取消（回读截止透传）：Monitor 的 300s 读取 deadline 触发后，本函数绝不再
  // 启动任何新的店铺/候选浏览器进程（恢复链每个候选都是一次全新 chromium.launch，5+5 个
  // 候选可远超父 deadline）。截止后继续开进程只会让 work 长期不 settle、收口门永远无法
  // 凭真实关闭证明推进。取消只阻断"新进程启动/新候选链"，不动任何既有等待与关闭语义；
  // 抛出的 DataGuardError 走既有 catch 收口（browser 已创建时照常 close）。
  const assertReadNotCancelled = () => {
    const t = opts.cancelToken;
    if (t && typeof t === 'object' && t.cancelled === true) {
      throw new DataGuardError(`回读截止已到：会话开启被协作取消（${t.reason || 'read-deadline'}），不再启动新的浏览器/候选进程`);
    }
  };
  // 候选专用浏览器工厂：每个恢复候选一份全新独立浏览器进程（显式注入优先；测试用
  // browserFactory 包装并强制每次新实例；生产默认 Playwright chromium.launch，每次调用
  // 即每次全新进程）。绝不把当前/历史店铺浏览器共享给候选验证（forbiddenBrowsers 拒绝）。
  // D22R 内层通用启动门：外壳的 assertReadNotCancelled 检查点不能阻止工厂内部的 INNER
  // 新进程——无论显式注入的 restoreCandidateBrowserFactory 还是默认工厂，每次候选进程
  // 启动前都在此处再查一次取消令牌（已取消 → 拒绝调用底层工厂，零新进程；不关闭任何
  // 外来所有者的进程）。注入的恢复器（restoreRunner）拿到的正是这层包装后的工厂。
  const baseCandidateBrowserFactory = typeof opts.restoreCandidateBrowserFactory === 'function'
    ? opts.restoreCandidateBrowserFactory
    : createCandidateBrowserFactory({
      injectedFactory: typeof opts.browserFactory === 'function' ? opts.browserFactory : null,
      fallbackLaunch: launchBrowser,
      onResource: typeof opts.onResource === 'function' ? opts.onResource : null,
    });
  const candidateBrowserFactory = async () => {
    assertReadNotCancelled();
    return baseCandidateBrowserFactory();
  };
  try {
    assertReadNotCancelled();
    const resolved = resolveCookieFile(loginCfg, shopCfg.cookieFile);
    // 会话 Cookie 回写所需的元信息（2026-09-16 用户明确授权）：
    // 记录**本次实际加载的精确文件路径**与会话开始时的指纹（size/mtime/sha256）。
    // 指纹用于回写前的冲突保护：会话期间用户重新登录/其他进程写入 → 保留较新文件。
    // 这里只记录路径与指纹，不读取、不输出任何 Cookie 值。
    const cookieSession = {
      filePath: resolved.path,
      dir: resolved.dir,
      readOnly: resolved.readOnly,
      startFingerprint: fingerprintFile(resolved.path),
    };
    browser = await launchShopBrowser();
    // AD-COOKIE-FOUR-TIER-20261019-F1：会话打开收口（含恢复成功后的有界一次重试）。
    const openFxgSession = async () => {
      const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, timezoneId: 'Asia/Shanghai' });
      try {
        const cookies = JSON.parse(fs.readFileSync(resolved.path, 'utf-8'));
        await ctx.addCookies(cookies);
        const pg = await ctx.newPage();
        await openDoudianHomepage(pg, { beforeAttempt: assertReadNotCancelled });
        await pg.waitForTimeout(5000);
        // R51：自动 SSO 中转（/login/common → 首页，实测 ~30s）不得在 5s 处被判伪过期。
        // 空首页不代表登录完成；地址与可见身份均就绪才继续。
        // 上界到达才做登录正证据分类（真过期仍 AuthError；其余按导航事实 DataGuard）。
        const settled = await waitForDoudianHomepageSettled(pg, { ...opts, homeShopId: shopCfg.id, expectedShopNames: shopNamesOf(shopCfg) });
        return { ctx, pg, settled };
      } catch (e) {
        try { await ctx.close(); } catch (_) { /* 关闭失败不掩盖原始错误 */ }
        throw e;
      }
    };
    // 收敛失败的既有分类（与旧实现逐字同口径）：page-closed / 登录正证据 / 导航事实。
    // AUTH-60S：分类结果携带瞬时结构性证据（含 loginUrlKey），最终 AUTH 判定归 Monitor。
    const classifySettleFailure = async (sess) => {
      if (sess.settled.reason === 'settle-page-closed') return { kind: 'page-closed', restore: null, evidence: null };
      const evidence = await collectLoginExpiryEvidence(sess.pg);
      if (evidence.loginUrl || evidence.loginControlVisible || evidence.loginFormVisible || evidence.loginDialogVisible) {
        return { kind: 'login', restore: null, evidence };
      }
      return { kind: 'nav', restore: null, evidence };
    };
    let sess = await openFxgSession();
    let fail = sess.settled.ok ? null : await classifySettleFailure(sess);
    // 仅明确登录失效正证据进入四层恢复链（导航/页面关闭类一律不触碰 Cookie）：
    // 值守工作副本当前字节排除（刚在本浏览器验证失败）→ 恢复副本 → 匹配店铺最近原始快照；
    // 候选先在隔离新上下文独立验证（正确店名+有效登录），验证通过才按冻结基线 CAS 提升
    //（保留上一版；验证期间并发新登录胜出）；成功重载恢复副本有界重试一次；全部失败
    // 如实保留原 AuthError，不盲覆盖、不跨店猜文件、不循环。opts.restoreOnAuthFailure===false 关闭。
    // S8 2026-10-26：恢复配额下沉为**整次 open 调用共享**（初始收敛与千川账户视图阶段
    // 合计至多一次）：初始阶段已用过 → 千川阶段的 AuthError 不再二次恢复；反之亦然。
    let restoreUsed = false;
    const runRestoreChain = async () => {
      if (restoreUsed) return { ok: false, reason: '本次打开的四层恢复配额已用尽（初始收敛与千川阶段共享一次）' };
      restoreUsed = true;
      try {
        const runner = opts.restoreRunner || restoreDutyWorkCopy;
        return await runner(loginCfg, shopCfg.cookieFile, {
          shopCfg,
          excludeWorkCopy: true,
          // fix3：店铺显式登记 authRecoveryPolicy=fix3-four 时走固定四份收紧口径；
          // 未登记店铺保持既有五层恢复语义不变。
          candidatePolicy: opts.restoreCandidatePolicy || (shopCfg && shopCfg.authRecoveryPolicy) || undefined,
          // fix3：对照店 checkLogin（排除全局误判）与 auth 结案回调由调用方注入；
          // 未注入时模块保持「未结案」fail-closed，绝不擅自宣告 auth 结案。
          controlCheck: opts.restoreControlCheck,
          onAuthClosedOut: opts.onAuthClosedOut,
          candidateBrowserFactory,
          forbiddenBrowsers: shopBrowserIdentities.slice(),
          verify: opts.restoreVerify,
          vaultModule: opts.restoreVaultModule,
          vaultRoots: opts.restoreVaultRoots,
          recoveryDir: opts.restoreRecoveryDir,
          nowFn: opts.nowFn,
          audit: opts.audit,
          // D22R：把本调用的取消令牌透传给恢复链（默认验证器/恢复循环据此停后续候选、
          // 拒绝取消后的失败缓存与提升；缺令牌时行为与旧版完全一致）。
          cancelToken: opts.cancelToken,
        });
      } catch (e) {
        return { ok: false, reason: '恢复链异常（未回显可能含凭据的异常详情）' };
      }
    };
    if (fail && fail.kind === 'login' && opts.restoreOnAuthFailure !== false) {
      await sess.ctx.close();
      // 候选切换前先关闭当前店铺浏览器进程（不能带着旧 Cookie 进程活着等候选验证）；
      // 关闭未获证明 → 阻断恢复（绝不重叠会话/绝不带旧进程继续）。
      const browserClosed = await closeShopBrowserProven();
      if (!browserClosed) {
        throw new AuthError('登录失效后原店铺浏览器进程关闭未获证明：阻断四层恢复（绝不重叠会话/绝不带着旧 Cookie 进程继续）');
      }
      assertReadNotCancelled();
      const restore = await runRestoreChain();
      fail.restore = restore;
      // D22R：恢复链自身被协作取消（restore.cancelled）≠ "全部候选登录无效"。不得包装成
      // AuthError——那会把"读取被截止取消"伪装成需要重新扫码的登录失效证据。按既有
      // DataGuardError + 取消原因如实外抛；已创建的店铺进程由既有 catch/finally 收口。
      if (restore.cancelled === true) {
        throw new DataGuardError(`回读截止已到：登录恢复链被协作取消（${(opts.cancelToken && opts.cancelToken.reason) || 'read-deadline'}）：不再继续启动浏览器/候选进程`);
      }
      if (restore.ok) {
        // 恢复提升已更新工作副本：刷新会话指纹基线（提升后字节即新基线），并在**全新
        // 店铺浏览器进程**上有界重试一次（旧进程已关闭，绝不复用旧 Cookie 进程重载）。
        assertReadNotCancelled();
        cookieSession.startFingerprint = fingerprintFile(resolved.path);
        browser = await launchShopBrowser();
        sess = await openFxgSession();
        fail = sess.settled.ok ? null : await classifySettleFailure(sess);
      }
    }
    let context = sess.ctx;
    let page = sess.pg;
    if (fail) {
      if (fail.kind === 'page-closed') {
        throw new DataGuardError(`抖店主页面在自动登录收敛期内被关闭；按导航事实处理，需人工核实`);
      }
      if (fail.kind === 'login') {
        // fix3：全候选不可用且对照店 checkLogin 已排除误判 → auth 结案，并把证据挂到
        // 错误对象上供 Monitor 释放该店串行门（不堵其他店）。fix3-four 路径的文案
        // 一律不含扫码类结论（结案/未结案都不含），见 auth-failure-text。
        const closed = !!(fail.restore && fail.restore.authClosedOut === true);
        const suffix = buildAuthFailureSuffix({
          policy: fail.restore ? fail.restore.policy : undefined,
          authClosedOut: closed,
          // fix3 文案拆分：区分「对照店检查未提供」与「未通过」，见 auth-failure-text。
          controlCheckSkipped: !!(fail.restore && fail.restore.controlCheck && fail.restore.controlCheck.skipped === true),
          restoreReason: fail.restore ? fail.restore.reason : undefined,
        });
        const restoreNote = fail.restore ? suffix.restoreNote : '';
        const tail = suffix.tail;
        const authErr = new AuthError(`登录失效：抖店页面在 ${sess.settled.attempts} 次有界收敛（上限 ${Math.round(sanitizePositiveMs(opts.settleTimeoutMs, DEFAULT_SETTLE_TIMEOUT_MS) / 1000)}s）后仍命中登录页地址或可见登录控件/表单（当前 ${sess.settled.hint}）${tail}${restoreNote}`);
        if (fail.restore && fail.restore.policy === 'fix3-four') {
          // 即使未结案也随错误交付证据包（含四份健康表/判定），供值守审计与人工复核。
          authErr.authClosure = { authClosedOut: fail.restore.authClosedOut === true, evidence: fail.restore.evidence || null };
        }
        throw withLoginEvidence(authErr, fail.evidence);
      }
      throw withLoginEvidence(new DataGuardError(`抖店主页面在有界自动登录收敛期内未到达首页就绪条件（${sess.settled.attempts} 次探测，${sess.settled.hint}）；未见登录正证据，按导航事实处理，需人工核实`), fail.evidence);
    }
    // S8 2026-10-26：千川账户视图阶段补齐同一四层恢复链。此前 ensureQianchuanAccountView
    // 在千川入口抛出的 AuthError 直接外抛，已保存的有效同店候选从未被尝试（已核读源码
    // 核实的缺口）。约束：仅在 genuine AuthError（登录正证据语义）上触发，且先在同一
    // target 上重新取证复核（S6 修复后的同一探针）；恢复配额与初始收敛共享（整次 open
    // 至多一次）；恢复成功 → 刷新指纹基线 → 重开干净上下文 → 按原链路重走 FXG→千川与
    // 同一身份核验；旧上下文必须先被证明关闭（close 抛错或页面仍开放一律阻断恢复，
    // 绝不重叠会话）；导航/DataGuard/超时类错误绝不触发恢复；恢复失败/异常/禁用/重试
    // 仍失效 → 如实保留认证错误并收口资源，绝不伪造成功。
    let reached = null;
    let qcFailure = null;
    for (let round = 0; round < 2; round += 1) {
      assertReadNotCancelled();
      reached = await reachQianchuanHome({
        page: sess.pg, context: sess.ctx, shopCfg,
        // 地址门复用 SSO 收敛已严格核验的首页地址（重试轮 goto 目标即该首页；点击时刻
        // 仍由浮窗模块页内 location.href 严格 host/path 复核兜底），避免额外地址读取扰动链路。
        overlayOpts: {
          urlHint: sess.settled.url,
          sleep: opts.overlaySleep, maxRounds: opts.overlayMaxRounds, intervalMs: opts.overlayIntervalMs,
        },
      });
      if (!reached.ok) {
        qcFailure = new DataGuardError(`${reached.reason}（当前: ${reached.url}）；若需额外登录/授权请先人工完成一次`);
        break;
      }
      try {
        const costOnly = opts[passiveCostOnly] && reached.mode === 'entry-click' && page !== reached.target;
        const result = await ensureQianchuanAccountView(reached.target, shopCfg, {
          ...opts, [passiveCostOnly]: costOnly && ((before, diag) => readBlockedCost(reached.target, page, context, shopCfg, before, opts, diag)),
        });
        if (result.passive) return { browser, target: reached.target, passive: result.passive };
        break;
      } catch (e) {
        if (!(e instanceof AuthError) || round === 1) { qcFailure = e; break; }
        // 同一 target 重新取证复核：没有新鲜登录正证据就不恢复（原 AuthError 原样上抛）。
        const reconfirm = await collectLoginExpiryEvidence(reached.target);
        const positive = reconfirm.loginUrl || reconfirm.loginControlVisible
          || reconfirm.loginFormVisible || reconfirm.loginDialogVisible;
        if (!positive || opts.restoreOnAuthFailure === false || restoreUsed) { qcFailure = e; break; }
        // 旧上下文必须先被证明关闭：close 抛错或页面仍报告未关闭 → 阻断恢复重开。
        let closedOk = true;
        try { await sess.ctx.close(); } catch (_) { closedOk = false; }
        if (closedOk && typeof sess.pg.isClosed === 'function') {
          try { if (sess.pg.isClosed() !== true) closedOk = false; } catch (_) { closedOk = false; }
        }
        if (!closedOk) {
          qcFailure = withLoginEvidence(new AuthError(`${e.message}；原会话上下文关闭未获证明：阻断四层恢复重开，绝不重叠会话`), e.loginEvidence);
          break;
        }
        // 会话中段恢复同样先关闭当前店铺浏览器进程：候选切换与重载都不得复用旧 Cookie 进程。
        const browserClosed = await closeShopBrowserProven();
        if (!browserClosed) {
          qcFailure = withLoginEvidence(new AuthError(`${e.message}；原店铺浏览器进程关闭未获证明：阻断四层恢复重开，绝不重叠会话`), e.loginEvidence);
          break;
        }
        assertReadNotCancelled();
        const restore = await runRestoreChain();
        // D22R：会话中段恢复链被协作取消 → 同样不得包装成 AuthError（取消不是登录失效
        // 证据）；按 DataGuardError + 取消原因处理，已建进程仍由 finally/catch 收口。
        if (restore.cancelled === true) {
          qcFailure = new DataGuardError(`回读截止已到：会话中段恢复链被协作取消（${(opts.cancelToken && opts.cancelToken.reason) || 'read-deadline'}）：不再继续启动浏览器/候选进程`);
          break;
        }
        if (!restore.ok) {
          qcFailure = withLoginEvidence(new AuthError(`${e.message}；四层恢复未取得可验证候选（${restore.reason || '未提升'}），工作副本现状未被盲覆盖`), e.loginEvidence);
          break;
        }
        // 恢复提升已更新工作副本：刷新指纹基线（提升后字节即新基线），启动全新店铺浏览器
        // 进程重开干净上下文重走全链路（旧进程已关闭，绝不复用旧 Cookie 进程重载）。
        assertReadNotCancelled();
        cookieSession.startFingerprint = fingerprintFile(resolved.path);
        browser = await launchShopBrowser();
        sess = await openFxgSession();
        if (!sess.settled.ok) {
          const reopenFail = await classifySettleFailure(sess);
          qcFailure = reopenFail.kind === 'login'
            ? withLoginEvidence(new AuthError(`恢复重开后抖店登录仍失效（当前 ${maskUrlQueries(sess.pg.url())}）：本次恢复已结束，当前会话仍未通过验证`), reopenFail.evidence)
            : withLoginEvidence(new DataGuardError(`恢复重开后抖店主页面在有界自动登录收敛期内未到达首页就绪条件（${sess.settled.attempts} 次探测，${sess.settled.hint}）；未见登录正证据，按导航事实处理，需人工核实`), reopenFail.evidence);
          break;
        }
        context = sess.ctx;
        page = sess.pg;
      }
    }
    if (qcFailure) throw qcFailure;
    const target = reached.target;
    // AD-DOUDIAN-ARRIVAL-OVERLAY：浮窗关闭标记以非枚举属性挂到本次 cookieSession
    // （与 R73 identityPage 同口径，不进 JSON 序列化），随同一会话上下文进入
    // 入口/收尾两处检查点。Cookie 持久化链路不变：仅到达千川并经严格身份正证据
    // 成立后由 checkpointQianchuanSessionCookies 写 guard 工作副本，绝不在首页保存。
    if (reached.overlay) {
      Object.defineProperty(cookieSession, 'arrivalOverlay', {
        value: {
          stage: 'qianchuan-home',
          status: reached.overlay.status,
          closed: reached.overlay.closed === true,
          clickedCount: reached.overlay.clickedCount,
          rounds: reached.overlay.rounds,
        },
        enumerable: false, configurable: true, writable: true,
      });
    }
    // R73：把原抖店身份页以**非枚举临时引用**挂到本次 cookieSession 上，供会话检查点在
    // 未知 accountId 时于同一 context 的原抖店页取严格语义店铺名正证据（自动发现账户）；
    // 后续复用同一 cookieSession 的检查点（如乘方链路）同样可取得。非枚举：不进入
    // JSON 序列化，不改变既有返回字段；检查点缺失该引用时按原有约定跳过，零写入。
    Object.defineProperty(cookieSession, 'identityPage', {
      value: page, enumerable: false, configurable: true, writable: true,
    });
    // D52：把本次可信 open 的候选验证能力（候选专用独立浏览器工厂 + 本次全部店铺浏览器
    // 身份禁止列表）以**非枚举临时引用**挂到本次 cookieSession 上（与 R73 identityPage
    // 同口径：不进 JSON 序列化、不改变既有返回字段、只随同一会话进入后续 Cookie 检查点）。
    // 供乘方链路（openChengfangShop）的 manager-ready/错误收尾检查点取得同一能力；缺失
    // 该引用时检查点维持自身 fail-closed（绝不借用业务浏览器/上下文，绝不自启真实浏览器）。
    // 工厂闭包绑定本次 open 的取消门与 shopBrowserIdentities，不跨店/跨 open 串用。
    Object.defineProperty(cookieSession, 'candidateVerifyCapability', {
      value: {
        candidateBrowserFactory,
        forbiddenBrowsers: () => shopBrowserIdentities.slice(),
      },
      enumerable: false, configurable: true, writable: true,
    });
    const cookieCheckpoint = { saved: false, skipped: true, reason: '检查点延迟到关闭前：不在首次业务读取前创建并行验证会话' };
    // R87 关闭前收尾检查点登记：把同一检查点实现登记到以本次 owned browser 为键的 WeakMap，
    // 供 closeBrowser 在关闭前以**当前时刻事实**（同 context + 严格可信 URL + 新鲜语义身份）
    // 再保存一次。管理/发布/发现共用 closeBrowser 均走同一检查；未知/非受支持页面由检查点自身
    // 安全跳过。登记失败不影响本次打开结果；绝不 monkeypatch browser.close、不引入全局服务。
    try {
      const runFinalize = opts.sessionCheckpoint || checkpointQianchuanSessionCookies;
      browserFinalizers.set(browser, {
        // D5G：收尾检查点的写前候选验证必须经**候选专用独立浏览器工厂**（每个候选
        // 全新进程），并把本次全部店铺浏览器身份列为禁止返回实例——绝不借用本次
        // 主业务浏览器/context.browser() 做检查点验证，也绝不关闭外部健康主浏览器。
        finalize: () => runFinalize({
          context,
          cookieSession,
          target,
          shopCfg,
          audit: opts.audit,
          candidateBrowserFactory,
          forbiddenBrowsers: shopBrowserIdentities.slice(),
        }),
      });
    } catch (_) { /* 登记失败不改变打开结果 */ }
    return { browser, context, page, target, cookieSession, navMode: reached.mode, cookieCheckpoint };
  } catch (e) {
    // 可信"未创建"（2026-10-23 验收边界 1 收紧）：证明只能由**包住 launcher 调用的范围**出具。
    // 失败严格发生在进入 factory/launch 之前（Cookie 解析、指纹读取等）才可登记；一旦进入过
    // launcher，即使局部 browser 仍为 null，也无法排除其内部已创建资源后再 reject，故**绝不**
    // 出具证明——Monitor 据此保持 unknown 保守阻断，而不是被一句"没拿到句柄"放行。
    // browser 已创建时同理走收口句柄（真实连接状态判定），不由本函数标记。
    if (e && typeof e === 'object') attestFromLauncherScope(launchScope, e);
    // 任意初始化失败：关闭本次创建的浏览器，再抛出原始错误
    if (browser) await browser.close().catch(() => {});
    throw e;
  }
}

/**
 * 本次 owned 浏览器 → 关闭前收尾保存处理器（R87/R89）。仅登记 openQianchuanHome 成功返回的
 * browser。**同一个已登记 promise 同时包含收尾最终化与 browser.close()**：重复/并发 closeBrowser
 * 复用同一 promise，故至多 save 1 次、close 1 次。登记项不再删除，保留已完成 promise，由 WeakMap
 * 键（本次 owned browser）的生命周期自然释放，因此已结束后再次调用也不会二次最终化或二次关闭。
 * 收尾最终化抛错既不吞掉调用方原业务错误，也不阻止关闭；未登记 browser 的原关闭行为不变。
 * 绝不 monkeypatch browser.close，不引入全局服务。
 */
const browserFinalizers = new WeakMap();

async function closeBrowser(browser) {
  if (browser && typeof browser === 'object') {
    const entry = browserFinalizers.get(browser);
    if (entry) {
      let p = entry.promise;
      if (!p) {
        p = (async () => {
          // 收尾保存失败/异常绝不阻止正常关闭，也不改变已确认的业务结果。
          try { await entry.finalize(); } catch (_) { /* ignore */ }
          await browser.close().catch(() => {});
        })();
        entry.promise = p;
      }
      await p;
      return;
    }
  }
  await browser.close().catch(() => {});
}

/** 读取千川头部账户 ID 与账户名。 */
async function readQianchuanAccountId(target) {
  return target.evaluate(() => {
    const out = { accountId: null, accountName: null };
    const nameEl = document.querySelector('[class*="shop-name"]');
    if (nameEl) {
      const t = (nameEl.textContent || '').trim();
      const m = /ID[:：]\s*(\d{8,20})/.exec(t);
      if (m) out.accountId = m[1];
      else if (t && !/^ID/.test(t)) out.accountName = t;
    }
    if (!out.accountId) {
      const m = /ID[:：]\s*(\d{8,20})/.exec(document.body ? document.body.innerText : '');
      if (m) out.accountId = m[1];
    }
    return out;
  }).then((r) => (r && r.accountId ? { accountId: r.accountId, accountName: r.accountName || null } : null)).catch(() => null);
}

// ── 页面内行收集（生产函数，供 evaluate 与 DOM fixture 测试共用）────

/**
 * 在千川计划列表页 DOM 中收集当前页的计划行。
 * 只收含投放开关（.oc-switch）的 tr.ovui-tr（排除表头/汇总行）；
 * 计划名取 oc-typography-value-int；开关选中态 = oc-switch--checked；
 * 行内计划ID（标准投放行）与行文本一并返回；每行带 rowIndex（供行定位）。
 */
function collectQianchuanRowsInPage() {
  const out = { rows: [], total: null };
  const m = /共\s*(\d+)\s*条记录|共\s*(\d+)\s*条/.exec(document.body.innerText || '');
  if (m) out.total = Number(m[1] || m[2]);
  const trs = document.querySelectorAll('tr.ovui-tr');
  let rowIndex = 0;
  for (const tr of trs) {
    if (String(tr.className || '').includes('ovui-t-summary')) continue;
    const sw = tr.querySelector('.oc-switch');
    if (!sw) continue; // 表头/非计划行
    const nameEl = tr.querySelector('[class*="oc-typography-value-int"]');
    let name = nameEl ? (nameEl.textContent || '').trim() : null;
    const rowText = (tr.textContent || '').replace(/\s+/g, ' ');
    // 标准投放行的第一个 typography 元素可能是预算列（如 "5,000.00"）——
    // 此时从行文本首段提取计划名（到行内 ID 或动作词之前）
    if (!name || /^[\d,.\-]+$/.test(name)) {
      const nm = /^(.*?)\s*(?:ID[:：]\s*\d{12,20}|编辑|复制|已终止|已暂停|投放中)/.exec(rowText);
      name = nm && nm[1].trim() ? nm[1].trim().slice(0, 60) : name;
    }
    const swCls = String(sw.className || '');
    out.rows.push({
      rowIndex,
      name,
      switchChecked: swCls.includes('oc-switch--checked'),
      rowText: rowText.slice(0, 400),
    });
    rowIndex += 1;
  }
  return out;
}

// ── 费用读取器 ────────────────────────────────────────────────────

/**
 * 千川首页和费用读取共用乘方的白名单浮窗处理。
 * chengfang-reader 顶部 require 本模块，顶层反向 require 会成循环依赖；因此这里在
 * **读函数执行时** lazy require——彼时两模块均已完成初始化。已有关闭器
 * dismissKnownChengfangOverlays / handleChengfangOverlayInPage 支持千川首页 /home 路径上
 * overall-release-modal-v2-wrap 介绍浮窗（唯一 button.close-button[aria-label="关闭"]），
 * 并自带未知/多义/危险阻断、有限瞬态重读与点击后消失验证；本函数不扩大关闭范围、
 * 不点任何业务 CTA（投放乘方/开启货款直投）。
 */
function closeKnownQianchuanOverlays(target, transientBudgetMs = 3000) {
  const { dismissKnownChengfangOverlays } = require('./chengfang-reader');
  return dismissKnownChengfangOverlays({
    page: target, maxRounds: 2, transientBudgetMs: Math.min(3000, transientBudgetMs),
  });
}

function createQianchuanCostReader(p) {
  const loginCfg = p.loginCfg;
  const nowFn = p.nowFn || (() => Date.now());
  const evidenceDir = p.evidenceDir || path.join(__dirname, '..', '..', 'evidence');
  // 会话开启可注入（离线测试）：默认仍是真实 openQianchuanHome；注入仅替换入口，不改任何守卫。
  const openSession = p.openSession || openQianchuanHome;
  return {
    connected: true,
    source: 'promo-page',
    kind: 'cost',
    async readCostSummary({ shopCfg }) {
      const { browser, target, passive } = await openSession(loginCfg, shopCfg, { ...p, [passiveCostOnly]: true });
      try {
        // Cookie 文件绑定决定店铺归属；页面账户 ID 仅为可选观测，缺失/不同均不得拒绝费用数据。
        const acct = passive || await readQianchuanAccountId(target);
        const accountId = acct && acct.accountId ? acct.accountId : null;

        // POPUP-CLOSE-20261025：介绍浮窗收口（读取开始前 + 就绪等待每轮 + 截图前）。
        // 无浮窗时只多两次只读探针、零点击、零无条件固定等待；关闭不成功不声称成功，
        // 结果如实随返回值记录（introOverlay），不改变费用/周期/身份任何既有口径。
        const runOverlayClose = async () => {
          try { return await closeKnownQianchuanOverlays(target); } catch (_) { return null; }
        };
        // 有界被动就绪等待（客户实测：卡片/周期延时导致 04:15、13:41 UTC 即刻漏读）：
        // 固定初等等待后仅在已打开页面上重读 DOM，等**同一轮**周期=当天且账户整体消耗卡可解析；
        // 上界到达即按 DataGuard 失败（零请求、不替换余额、不放宽任何守卫）。
        const ready = passive || await waitForQianchuanConsumeReady(target, {
          timeoutMs: p.readinessTimeoutMs,
          intervalMs: p.readinessIntervalMs,
          nowFn,
          sleep: p.sleep,
          overlayCloser: runOverlayClose,
        });
        if (!ready.ok) throw new DataGuardError(ready.reason);

        // 截图前再次处理晚到浮窗；未消失时保留实际诊断，不声称已关闭。
        const finalOverlay = passive ? { dismissed: false, state: 'close-not-unique' } : await runOverlayClose();

        const { period, scope, cardText, parsed, updatedAtRaw, breakdown } = ready;
        const pageUpdatedAt = normalizeQcUpdatedAt(updatedAtRaw || '', nowFn());

        try {
          if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
          await target.screenshot({ path: path.join(evidenceDir, `qc-cost-${Date.now()}.png`), timeout: 8000 });
        } catch (_) { /* 不阻塞 */ }

        return {
          source: 'promo-page',
          kind: 'cost',
          shopId: shopCfg.id,
          shopIdAttribution: '配置归因：千川页不展示店铺ID/店铺名；shopId 取自配置，身份经"抖店首页入口授权进入该千川账户"链路核验',
          accountId,
          accountName: (acct && acct.accountName) || null,
          accountIdAttribution: passive ? '原抖店同上下文唯一店名与千川唯一头部 ID 双轮核验；未关闭弹窗' : accountId
            ? '页面可选观测：千川头部 ID 元素（class shop-name）/正文 ID 兜底；不参与费用采集聚属'
            : '页面未读到账户ID（可选观测缺失，不阻断费用采集；归属以 shopCfg.cookieFile 为准）',
          businessDate: scope.businessDate,
          dateScopeEvidence: `统计周期 datepicker 实测 ${JSON.stringify(period)}（当天单日）`,
          fetchedAt: new Date(nowFn()).toISOString(),
          pageUpdatedAt,
          pageUpdatedAtNote: pageUpdatedAt ? null : '千川页未见更新时间',
          rawText: parsed.rawText,
          cardText,
          breakdown,
          coverageNote: '账户整体消耗包含乘方/标准投放/全域投放/品牌投放四分项（实测之和吻合）；'
            + '页面未发现账户切换器；账户与店铺绑定经抖店首页入口授权链路（页面不展示店铺名/店铺ID，属间接证据）',
          valueCents: parsed.cents,
          introOverlay: {
            duringWait: (ready.overlayOutcomes || []).slice(),
            final: finalOverlay ? { dismissed: finalOverlay.dismissed === true, state: finalOverlay.state || null } : null,
          },
        };
      } finally {
        await closeBrowser(browser);
      }
    },
  };
}

// ── 广告清单读取器（多类型覆盖 + 行绑定 ID + 完整性元数据）─────────

const ADS_PAGE_SIZE = 10;

/** 类型入口定义：navigate(ctx,target) 在当前千川 tab 内进入该类型列表页。 */
const AD_TYPE_ENTRIES = {
  uni_promotion: async (target) => {
    await target.evaluate(() => {
      const el = [...document.querySelectorAll('[data-e2e]')].find((e) => /navigatormenu_uni_promotion/.test(e.getAttribute('data-e2e') || ''));
      if (el) el.click();
    });
    await target.waitForTimeout(10000);
  },
  standard: async (target) => {
    // 先到全域投放页，再点二级 tab"标准投放"
    await target.evaluate(() => {
      const el = [...document.querySelectorAll('[data-e2e]')].find((e) => /navigatormenu_uni_promotion/.test(e.getAttribute('data-e2e') || ''));
      if (el) el.click();
    });
    await target.waitForTimeout(9000);
    const clicked = await target.evaluate(() => {
      const els = [...document.querySelectorAll('body *')].filter((el) => {
        const own = Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent.trim()).join('');
        return own === '标准投放';
      });
      const el = els.find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.y < 250; });
      if (el) { el.click(); return true; }
      return false;
    }).catch(() => false);
    if (!clicked) throw new DataGuardError('未找到"标准投放"二级 tab');
    await target.waitForTimeout(10000);
    await target.waitForFunction(() => /promotion-v2\/standard/.test(location.href), { timeout: 15000 }).catch(() => {});
  },
  brand: async (target) => {
    // 实测（2026-09-13）：/brand_bid/promotion/standard，标题"推广管理"；
    // 本账户"共0条"、0 开关、消耗 0.00 —— 完整空清单证据，可认定无对象。
    await target.evaluate(() => {
      const el = [...document.querySelectorAll('[data-e2e]')].find((e) => /brand_promotion/.test(e.getAttribute('data-e2e') || ''));
      if (el) el.click();
    });
    await target.waitForTimeout(10000);
    await target.waitForFunction(() => /brand_bid/.test(location.href), { timeout: 15000 }).catch(() => {});
  },
};

function createQianchuanAdListReader(p) {
  const loginCfg = p.loginCfg;
  const nowFn = p.nowFn || (() => Date.now());
  const evidenceDir = p.evidenceDir || path.join(__dirname, '..', '..', 'evidence');
  const configuredTypes = (p.adTypes && p.adTypes.length ? p.adTypes : ['uni_promotion', 'standard']);
  // 快照缓存：以调用方 scanId 为键（同一次分页扫描复用同一快照；
  // scanId 变化=强制新扫描，操作前重核/终态回读各自取得新快照，不依赖 TTL）。
  let cache = null; // {shopKey, scanId, data}

  /**
   * 读取单个类型列表：逐页收集行。跨页按行内计划ID精确去重（同一计划翻页重叠
   * 不得重复计入；同名不同ID的计划保留为独立行，不按名称合并）。
   * 返回 {rows, total, pagesVisited, pageFailures, truncated, dupSkipped}。
   */
  async function collectTypeRows(context, target, type) {
    const entry = AD_TYPE_ENTRIES[type];
    if (!entry) throw new DataGuardError(`未知千川投放类型: ${type}`);
    await entry(target);
    const rows = [];
    let total = null;
    let pagesVisited = 0;
    let pageFailures = 0;
    let truncated = false;
    let dupSkipped = 0;
    const maxPages = (p.maxAdPages ?? 50);
    const seenKeys = new Set();
    while (pagesVisited < maxPages) {
      const appeared = await target.waitForFunction(() => document.body && /共\s*\d+\s*条/.test(document.body.innerText), { timeout: 20000 }).then(() => true).catch(() => false);
      if (!appeared) { pageFailures += 1; break; }
      pagesVisited += 1;
      const pageData = await target.evaluate(collectQianchuanRowsInPage).catch(() => null);
      if (!pageData) { pageFailures += 1; break; }
      if (total === null && pageData.total !== null) total = pageData.total;
      for (const row of pageData.rows) {
        const inline = extractInlinePlanId(row.rowText);
        // 去重键：行内计划ID（精确）；无行内ID时用行文本前缀（全域行详情解析在后续步骤，逐行独立）
        const key = inline.ok ? `id:${inline.planId}` : `txt:${row.rowText.slice(0, 150)}`;
        if (seenKeys.has(key)) { dupSkipped += 1; continue; }
        seenKeys.add(key);
        rows.push({ ...row, adType: type, pageVisit: pagesVisited });
      }
      // 翻页判定：以 total 对账；无下一页可点 = 到末页
      const expectedPages = total !== null ? Math.ceil(total / ADS_PAGE_SIZE) : null;
      if (expectedPages !== null && pagesVisited >= expectedPages) break;
      if (pagesVisited >= maxPages) { truncated = true; break; }
      const clicked = await target.evaluate(() => {
        // 实测分页结构：ul.ovui-page-turner > li.ovui-page-turner__item，
        // 下一页 = 含 .ovui-page-turner__next-icon 的 li（禁用态带 --disabled 类）。
        // 事件绑定在 li 上，点内部 svg 图标不会翻页（实测踩坑）。
        const lis = document.querySelectorAll('li.ovui-page-turner__item');
        for (const li of lis) {
          if (!li.querySelector('.ovui-page-turner__next-icon')) continue;
          if (String(li.className || '').includes('--disabled')) return false; // 到末页
          li.click();
          return true;
        }
        return false;
      }).catch(() => false);
      if (!clicked) break;
      await target.waitForTimeout(6000);
    }
    return { rows, total, pagesVisited, pageFailures, truncated, dupSkipped };
  }

  /** 当场解析某行稳定ID：优先行内ID（标准投放），否则点击该行计划名进详情（全域投放）。 */
  async function resolveRowPlanId(context, target, type, row) {
    const inline = extractInlinePlanId(row.rowText);
    if (inline.ok) return { planId: inline.planId, via: 'row-inline-text' };
    // 详情路径：用行索引精确定位该行，再点行内计划名（同名计划互不影响）
    for (let attempt = 1; attempt <= 2; attempt++) {
      let popup = null;
      const onPopup = (pg) => { popup = pg; };
      context.on('page', onPopup);
      try {
        if (attempt === 2) {
          await target.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          await target.waitForTimeout(8000);
        }
        const rowLoc = target.locator('tr.ovui-tr:not(.ovui-t-summary)').filter({ has: target.locator('.oc-switch') }).nth(row.rowIndex);
        const nameLoc = rowLoc.locator('[class*="oc-typography-value-int"]').first();
        await nameLoc.waitFor({ state: 'visible', timeout: 12000 });
        const popupPromise = context.waitForEvent('page', { timeout: 15000 }).catch(() => null);
        const navPromise = target.waitForURL(/uni-prom\/detail|adId=\d+/, { timeout: 15000 }).catch(() => null);
        await nameLoc.click({ timeout: 8000 });
        popup = await popupPromise;
        await navPromise;
        await target.waitForTimeout(1500);
        const detailPage = popup && !popup.isClosed() ? popup : target;
        await detailPage.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
        await detailPage.waitForTimeout(6000);
        const info = await detailPage.evaluate(() => {
          const body = document.body ? document.body.innerText : '';
          const m = /计划\s*ID[：:]\s*(\d{8,20})(?!\d)/.exec(body);
          const u = /adId=(\d{8,20})(?!\d)/.exec(location.href);
          return { planId: m ? m[1] : (u ? u[1] : null), url: location.href.slice(0, 130) };
        }).catch(() => null);
        if (popup && !popup.isClosed()) await popup.close().catch(() => {});
        else await target.goBack().catch(() => {});
        await target.waitForTimeout(5000);
        // 返回列表位置校验：URL 应回到该类型列表路由
        const backOk = await target.evaluate((t) => {
          const u = location.href;
          if (t === 'standard') return /promotion-v2\/standard/.test(u);
          return /uni-prom/.test(u) && !/detail/.test(u);
        }, type).catch(() => false);
        if (info && info.planId) {
          return { planId: info.planId, via: 'detail-page', backOk };
        }
      } catch (_) {
        if (popup && !popup.isClosed()) await popup.close().catch(() => {});
        else await target.goBack().catch(() => {});
        await target.waitForTimeout(4000);
      } finally {
        context.off('page', onPopup);
      }
    }
    return null;
  }

  return {
    connected: true,
    source: 'promo-page',
    kind: 'ads',
    pageSize: ADS_PAGE_SIZE,
    configuredTypes,
    /**
     * 分页读取。快照语义：同一 scanId 复用同一次完整扫描（避免逐页重复爬取）；
     * scanId 变化/缺失 → 强制新扫描（操作前重核与终态回读各自取得新快照，不靠 TTL）。
     * 快照含 scanId/抓取时间；扫描期间跨日（开始/结束上海日期不一致）→ crossDayScan=true，
     * 上层据此阻止（触发数据为上一日期口径）。
     */
    async listAdPage({ shopCfg, pageNo = 1, scanId = null }) {
      const shopKey = `${shopCfg.id}|${shopCfg.accountId || ''}`;
      const reqScan = scanId || `scan-${nowFn()}-${Math.random().toString(36).slice(2, 8)}`;
      if (!cache || cache.shopKey !== shopKey || cache.scanId !== reqScan) {
        cache = { shopKey, scanId: reqScan, data: await this._collectAll(shopCfg, reqScan) };
      }
      const d = cache.data;
      const start = (pageNo - 1) * ADS_PAGE_SIZE;
      return {
        ...d,
        scanId: d.scanId,
        pageNo,
        hasNext: start + ADS_PAGE_SIZE < d.ads.length,
        ads: d.ads.slice(start, start + ADS_PAGE_SIZE),
      };
    },

    async _collectAll(shopCfg, scanId) {
      const startedAt = nowFn();
      const startedDate = shanghaiDate(startedAt);
      const { browser, context, target } = await openQianchuanHome(loginCfg, shopCfg, p);
      try {
        const acct = await readQianchuanAccountId(target);
        const accountId = acct ? acct.accountId : null;
        const ads = [];
        const typeResults = [];
        for (const type of configuredTypes) {
          let collected;
          try {
            collected = await collectTypeRows(context, target, type);
          } catch (e) {
            typeResults.push({ type, entry: (KNOWN_AD_TYPES.find((k) => k.type === type) || {}).entry || type, total: null, rowsRead: 0, withId: 0, unresolvedCount: 1, pageFailures: 1, truncated: false, note: e.reason || e.message });
            continue;
          }
          let unresolvedCount = 0;
          let withId = 0;
          for (const row of collected.rows) {
            const statusWord = mapRowStatus(row.rowText);
            const side = closableSideOf(row);
            const idInfo = await resolveRowPlanId(context, target, type, row);
            if (!idInfo) {
              unresolvedCount += 1;
              ads.push({
                adId: null, name: row.name, adType: type,
                status: statusWord, switchChecked: row.switchChecked,
                idResolved: false,
                closableNow: side === 'closable', alreadyClosedSide: side === 'closed_side', switchUnknown: side === 'unknown',
                unresolvedReason: '未取得稳定ID（禁止用名称/行号替代）',
              });
              continue;
            }
            withId += 1;
            ads.push({
              adId: idInfo.planId,
              name: row.name,
              adType: type,
              status: statusWord,
              switchChecked: row.switchChecked,
              idResolved: true,
              idVia: idInfo.via,
              backOk: idInfo.backOk,
              closableNow: side === 'closable',
              alreadyClosedSide: side === 'closed_side',
              switchUnknown: false,
            });
          }
          typeResults.push({
            type,
            entry: (KNOWN_AD_TYPES.find((k) => k.type === type) || {}).entry || type,
            total: collected.total,
            rowsRead: collected.rows.length,
            withId,
            unresolvedCount,
            pagesVisited: collected.pagesVisited,
            pageFailures: collected.pageFailures,
            truncated: collected.truncated,
            dupSkipped: collected.dupSkipped,
          });
        }
        const { coverage, coverageGaps, complete } = buildCoverage(typeResults, configuredTypes);
        const statusDistribution = {};
        for (const a of ads) statusDistribution[a.status || '未知'] = (statusDistribution[a.status || '未知'] || 0) + 1;
        try {
          if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
          await target.screenshot({ path: path.join(evidenceDir, `qc-ads-${startedAt}.png`), timeout: 8000 });
        } catch (_) { /* 不阻塞 */ }
        const endedDate = shanghaiDate(nowFn());
        return {
          source: 'promo-page',
          kind: 'ads',
          scanId: scanId || `scan-${startedAt}`,
          scanStartedAt: new Date(startedAt).toISOString(),
          crossDayScan: endedDate !== startedDate,
          scanDates: `${startedDate} → ${endedDate}`,
          shopId: shopCfg.id,
          shopIdAttribution: '配置归因：千川页不展示店铺ID；经抖店首页入口授权链路核验',
          accountId,
          businessDate: endedDate,
          dateScopeEvidence: '全域投放/标准投放列表 URL dr 参数与统计周期均为当天（实测）',
          fetchedAt: new Date(nowFn()).toISOString(),
          ads,
          adCountTotal: ads.length,
          statusDistribution,
          closableCount: ads.filter((a) => a.closableNow === true).length,
          closedSideCount: ads.filter((a) => a.alreadyClosedSide === true).length,
          coverage,
          coverageGaps,
          listComplete: complete,
          listCompleteNote: complete
            ? '配置的投放类型均已完整读取（总数对账一致、无未解析行、无翻页失败）'
            : '清单读取不完整（见 coverageGaps）——不得据此得出"全店可关闭/已关闭"结论',
          statusWordCalibration: '实测词表：全域"已暂停"、标准"已终止"；其他词 fail-closed（状态词不替代开关证据）',
        };
      } finally {
        await closeBrowser(browser);
      }
    },
  };
}

// ── 广告控制器（verifyIdentity/getAd/closeAd；closeAd 本轮硬拒绝）──

function createQianchuanAdController(p) {
  const loginCfg = p.loginCfg;
  const nowFn = p.nowFn || (() => Date.now());
  return {
    connected: true,
    source: 'promo-page',
    closeRealNotVerified: true,
    async verifyIdentity({ shopCfg }) {
      const { browser, target } = await openQianchuanHome(loginCfg, shopCfg, p);
      try {
        const acct = await readQianchuanAccountId(target);
        return {
          ok: Boolean(acct && acct.accountId),
          pageShopId: shopCfg.id,
          pageShopName: shopCfg.compassShopName || shopCfg.name || null,
          pageAccountId: acct ? acct.accountId : null,
          pageAccountName: acct ? acct.accountName : null,
          attribution: '千川页身份=账户ID页面实测 + 抖店首页入口授权链路（页面不展示店铺名/店铺ID）',
          reason: acct && acct.accountId ? null : '千川页面未读到账户ID',
        };
      } finally {
        await closeBrowser(browser);
      }
    },
    /**
     * @param p {page, shopCfg, adId} —— shopCfg 必传（详情页 URL 需要 accountId），统一契约。
     * 返回：found/status/closableNow/alreadyClosedSide/switchUnknown。
     * 精确核验：详情页"计划ID"提取后与 adId 全等比对（无前缀/子串匹配），
     * 并核验详情页账户ID（若有）与配置一致。
     */
    /**
     * 按投放类型分派读取（第六轮）：
     * - uni_promotion（全域手工计划）：直达详情页 /uni-prom/detail?aavid&adId（已实测），
     *   "计划ID"提取后与目标全等比对（无前缀/子串），页面账户与配置比对；
     * - standard / brand：进入对应列表页，按行内计划ID（托管ID）逐页定位行，
     *   读行级状态词 + 开关选中态（详情页不展示开关）；
     * - 其他/未知类型：明确拒绝（不把托管ID当全域计划ID，也不猜测路径）。
     */
    async getAd({ page, shopCfg, adId, adType }) {
      if (!adId || !/^\d{8,20}$/.test(String(adId))) return { found: false };
      if (!adType || !AD_TYPE_ENTRIES[adType]) {
        throw new DataGuardError(`未知投放类型「${adType || '(缺失)'}」：adType 必须与稳定ID 一并贯穿（uni_promotion/standard/brand），拒绝猜测路径`);
      }
      const aavid = String((shopCfg && shopCfg.accountId) || '').trim();
      if (!aavid) throw new AuthError('配置缺少千川账户ID（accountId），无法读取计划状态');
      const { browser, context, target } = await openQianchuanHome(loginCfg, shopCfg, p);
      try {
        if (adType === 'uni_promotion') {
          const url = `https://qianchuan.jinritemai.com/uni-prom/detail?aavid=${aavid}&adId=${adId}`;
          await target.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await target.waitForTimeout(9000);
          const info = await target.evaluate((want) => {
            const body = document.body ? document.body.innerText : '';
            const ids = [];
            const re1 = /计划\s*ID[：:]\s*(\d{8,20})(?!\d)/g;
            let m;
            while ((m = re1.exec(body))) ids.push(m[1]);
            const re2 = /aavid=(\d{8,20})/.exec(location.href);
            const accountOnPage = re2 ? re2[1] : null;
            const status = ['投放中', '已暂停', '已终止', '已结束', '审核中', '已下线', '未投放'].find((w) => body.includes(w)) || null;
            return { pagePlanIds: ids, accountOnPage, status };
          }, String(adId)).catch(() => null);
          if (!info) return { found: false, adType };
          if (!info.pagePlanIds.includes(String(adId))) return { found: false, adType, reason: '详情页计划ID与目标不一致' };
          if (info.accountOnPage && info.accountOnPage !== aavid) {
            return { found: false, adType, reason: `详情页账户(${info.accountOnPage})与配置账户(${aavid})不一致` };
          }
          const closedWords = ['已暂停', '已终止', '已结束', '已下线', '已删除'];
          const alreadyClosedSide = info.status ? closedWords.includes(info.status) : false;
          return {
            found: true,
            adType,
            status: info.status || '未知状态（词表外）',
            switchChecked: null,
            switchUnknown: true,
            switchNote: '全域详情页不展示开关，以状态词判定（列表行开关证据见清单快照）',
            closableNow: info.status ? info.status === '投放中' : false,
            alreadyClosedSide,
            accountIdMatched: true,
          };
        }
        // standard / brand：列表页按行内计划ID 定位行（读状态词 + 开关）
        const entry = AD_TYPE_ENTRIES[adType];
        await entry(target);
        const maxPages = (p.maxAdPages ?? 50);
        for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
          const appeared = await target.waitForFunction(() => document.body && /共\s*\d+\s*条/.test(document.body.innerText), { timeout: 20000 }).then(() => true).catch(() => false);
          if (!appeared) return { found: false, adType, reason: '列表页未渲染' };
          const pageData = await target.evaluate(collectQianchuanRowsInPage).catch(() => null);
          if (!pageData) return { found: false, adType, reason: '行收集失败' };
          for (const row of pageData.rows) {
            const inline = extractInlinePlanId(row.rowText);
            if (inline.ok && inline.planId === String(adId)) {
              const statusWord = mapRowStatus(row.rowText);
              return {
                found: true,
                adType,
                status: statusWord || '未知状态（词表外）',
                switchChecked: row.switchChecked,
                closableNow: row.switchChecked === true,
                alreadyClosedSide: row.switchChecked === false,
                accountIdMatched: true,
              };
            }
          }
          if (pageData.total !== null && pageNo * ADS_PAGE_SIZE >= pageData.total) break;
          const clicked = await target.evaluate(() => {
            const lis = document.querySelectorAll('li.ovui-page-turner__item');
            for (const li of lis) {
              if (!li.querySelector('.ovui-page-turner__next-icon')) continue;
              if (String(li.className || '').includes('--disabled')) return false;
              li.click();
              return true;
            }
            return false;
          }).catch(() => false);
          if (!clicked) break;
          await target.waitForTimeout(6000);
        }
        return { found: false, adType, reason: '列表页逐页未找到该计划ID' };
      } finally {
        await closeBrowser(browser);
      }
    },
    async closeAd() {
      // 本轮不调用真实关闭：realMode=false 时 monitor 不会走到这里；
      // 此处再加一道硬保险，防止任何路径误触真实投放开关。
      // 关闭实现方案（供下一轮实机验证，见 HANDOFF）：列表行定位 → 行内 .oc-switch 点击
      // → 处理可能的确认弹窗（结构未知，待实测）→ 回读详情状态 + 列表行开关类。
      throw new Error('真实关闭未启用（realMode=false，且开关点击路径未经真实验证；确认弹窗结构未知）。本轮仅演练。');
    },
  };
}

module.exports = {
  createQianchuanCostReader,
  createQianchuanAdListReader,
  createQianchuanAdController,
  openQianchuanHome,
  ensureQianchuanAccountView,
  readQianchuanAccountViewInPage,
  closeBrowser,
  readQianchuanAccountId,
  extractConsumeCentsFromCardText,
  verifyStatPeriod,
  probeQianchuanConsumeReadiness,
  waitForQianchuanConsumeReady,
  readinessFailureReason,
  DEFAULT_READINESS_TIMEOUT_MS,
  DEFAULT_READINESS_INTERVAL_MS,
  MAX_READINESS_ATTEMPTS,
  sanitizePositiveMs,
  normalizeQcUpdatedAt,
  extractPlanIdFromDetail,
  extractInlinePlanId,
  mapRowStatus,
  closableSideOf,
  buildCoverage,
  collectQianchuanRowsInPage,
  locateQianchuanEntry,
  reachQianchuanHome,
  qianchuanHomeUrl,
  isQianchuanHomeUrl,
  isDoudianHomepageUrl,
  waitForDoudianHomepageSettled,
  collectLoginExpiryEvidence,
  withLoginEvidence,
  DEFAULT_SETTLE_TIMEOUT_MS,
  DEFAULT_SETTLE_INTERVAL_MS,
  MAX_SETTLE_ATTEMPTS,
  QC_STATUS_WORDS,
  KNOWN_AD_TYPES,
  CONSUME_LABEL,
};

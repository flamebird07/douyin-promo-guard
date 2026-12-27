'use strict';

/**
 * 抖店首页「有界被动收敛」策略（叶子模块：零依赖，只读语义常量 + 纯等待例程）。
 *
 * 为什么单独成模块：主链（adapters/qianchuan-reader）require 登录模块，登录模块
 * （login/session、login/session-cookie-checkpoint）反向 require 主链会成循环依赖。
 * 独立候选验证必须复用与主链**同一份**收敛语义（同一上界/同一间隔/同一严格首页判定/
 * 同一双保险限次），故把这份语义下沉为叶子，由三方共同引用，杜绝两处各自演进再失配。
 *
 * 根证 reference-readonly-session.json（2026-10-15 只读复测）：同一已保存 Cookie 装入
 * 全新无头 Edge 后，DOMContentLoaded 后 5s/15s 仍在 /login/common（自动 SSO 中转），
 * 30s 才自动落到 /ffa/mshop/homepage/index，全程零人工/零点击/零写入。任何小于实测
 * 收敛点的等待上界都会把「仍在自动 SSO 的中转」误判成登录失效（FALSE-EXPIRED）。
 *
 * 安全：仅读取地址与可见身份/登录控件，绝不点击/不导航/不 reload/零额外请求；不写 Cookie；
 * 不输出任何凭据值。
 */

const HOME_HOST = 'fxg.jinritemai.com';
const HOME_PATH_PREFIX = '/ffa/mshop/homepage';
const DEFAULT_SETTLE_TIMEOUT_MS = 45000;
const DEFAULT_SETTLE_INTERVAL_MS = 3000;
const MAX_SETTLE_ATTEMPTS = 1000;

/** 是否已真正落在抖店首页：严格 origin+path 解析（防 lookalike 域名/子串伪造，
 *  如 https://fxg.jinritemai.com.evil.test/ffa/mshop/homepage/index 不得算成功）。 */
function isDoudianHomepageUrl(u) {
  if (typeof u !== 'string' || u.length === 0) return false;
  let p;
  try { p = new URL(u); } catch (_) { return false; }
  return p.origin === `https://${HOME_HOST}` && /^\/ffa\/mshop\/homepage(?:\/index)?\/?$/.test(p.pathname);
}

function probeDoudianHomepageReadyInPage(expected) {
  function hidden(el) {
    const r = el.getBoundingClientRect(), css = getComputedStyle(el);
    if (css.display === 'none') return 'display-none';
    if (css.visibility === 'hidden') return 'visibility-hidden';
    if (!(r.width > 0 && r.height > 0)) return 'zero-size';
    return null;
  }
  const login = document.querySelectorAll('input[type="password"], input[placeholder*="手机"], input[placeholder*="验证码"], button, [class*="login"]');
  const loginVisible = [...login].some(el => !hidden(el) &&
    (el.tagName === 'INPUT' || /^登录$/.test((el.textContent || '').trim())));
  const nodes = [...document.querySelectorAll('[class*="index_userName"], [class*="index_headerShopName"]')];
  // 新版顶栏使用 userName-<hash>。仅接受可见且与配置完全一致的店名。
  const modern = [...document.querySelectorAll('[class^="userName-"], [class*=" userName-"]')].filter(el => !hidden(el));
  nodes.push(...modern);
  const ready = !loginVisible && nodes.some(el => !hidden(el) && (el.textContent || '').trim());
  let identity = 'unknown', blocker = 'none', opacityZero = false;
  try {
    const visible = nodes.filter(el => !hidden(el));
    opacityZero = visible.some(el => getComputedStyle(el).opacity === '0');
    const values = selector => visible.filter(el => el.matches(selector))
      .map(el => (el.innerText || '').trim().split('\n')[0].trim()).filter(Boolean);
    const primary = values('[class*="index_userName"]').concat(modern.map(el => (el.textContent || '').trim()));
    const names = new Set(primary.length ? primary : values('[class*="index_headerShopName"]'));
    if (!nodes.length) identity = 'absent';
    else if (!visible.length) identity = hidden(nodes[0]);
    else if (!names.size) identity = 'empty';
    else if (names.size > 1) identity = 'multiple';
    else if (!expected?.length) identity = 'unchecked';
    else identity = expected.includes([...names][0]) ? 'match' : 'mismatch';
    for (const [code, selector] of [
      ['captcha-frame', 'iframe[src*="captcha"]'], ['captcha-class', '[class*="captcha"]'],
      ['verify-wrap', '[class*="verify-wrap"]'], ['dialog', '[role="dialog"]'], ['modal', '[aria-modal="true"]'],
    ]) {
      if ([...document.querySelectorAll(selector)].some(el => !hidden(el) &&
        (!['dialog', 'modal'].includes(code) || /登录|安全验证|风控|验证码|滑块|访问异常/.test(el.innerText)))) {
        blocker = code;
        break;
      }
    }
  } catch (_) { /* 诊断失败不改变原判定 */ }
  if (modern.length && (identity !== 'match' || opacityZero || blocker !== 'none' ||
      modern.some(el => !expected?.includes((el.textContent || '').trim())))) {
    return { ready: false, identity, loginVisible, blocker, opacityZero };
  }
  return { ready, identity, loginVisible, blocker, opacityZero };
}

const labels = new Map(Object.entries({
  absent: '没有找到店名节点', 'display-none': '店名节点未显示（display:none）',
  'visibility-hidden': '店名节点被隐藏（visibility:hidden）', 'zero-size': '店名节点尺寸为零',
  empty: '店名为空', multiple: '检测到多个店名', mismatch: '店名与配置不一致',
  unchecked: '没有可比对的店名', match: '店名匹配', unknown: '无法确认页面状态',
  navigation: '没有停留在受信首页', closed: '页面已关闭', changed: '探测时页面发生跳转',
}));
const blockers = new Map(Object.entries({
  'captcha-frame': '验证码框', 'captcha-class': '验证码元素', 'verify-wrap': '验证区域',
  dialog: '验证对话框', modal: '验证弹窗',
}));

// 只允许固定枚举和布尔值离开探针；不记录正文、实际名称、异常或 URL。
function diagnosticOf(raw) {
  return {
    identity: labels.has(raw?.identity) ? raw.identity : 'unknown',
    loginVisible: raw?.loginVisible === true,
    blocker: blockers.has(raw?.blocker) ? raw.blocker : 'none',
    opacityZero: raw?.opacityZero === true,
  };
}

function homeHint(d) {
  const hints = [];
  if (d.loginVisible) hints.push('仍显示登录控件');
  if (blockers.has(d.blocker)) hints.push('检测到' + blockers.get(d.blocker));
  hints.push(labels.get(d.identity));
  if (d.opacityZero) hints.push('店名节点透明');
  return hints.join('，');
}

/** 归一化有限正毫秒：非有限（NaN/Infinity）或非正（0/负数）一律回落默认值（避免 0 造成零等待、
 *  负数造成不死循环/忙等）。 */
function sanitizePositiveMs(v, fallback) {
  const n = Number(v);
  return (Number.isFinite(n) && n > 0) ? n : fallback;
}

/**
 * 有界被动等待抖店首页地址与可见身份就绪（零点击/零导航/零请求），
 * 空首页或可见登录控件不会仅凭 URL 放行，等待仍受同一时限约束。
 * 双保险上界：墙钟 deadline（nowFn 单调前进时）+ 独立硬限次（nowFn 冻结/回拨也收敛）。
 * 页面被关闭 → 有界返回 {ok:false, reason:'settle-page-closed'}，绝不空转。
 * 依赖注入：settleNowFn/settleSleep 可注入（离线测试，免真实等待）。
 */
async function waitForDoudianHomepageSettled(page, opts = {}) {
  const timeoutMs = sanitizePositiveMs(opts.settleTimeoutMs, DEFAULT_SETTLE_TIMEOUT_MS);
  const intervalMs = sanitizePositiveMs(opts.settleIntervalMs, DEFAULT_SETTLE_INTERVAL_MS);
  const nowFn = opts.settleNowFn || opts.nowFn || (() => Date.now());
  const sleep = opts.settleSleep || opts.sleep || ((ms) => page.waitForTimeout(ms));
  const maxAttempts = Math.max(1, Math.min(MAX_SETTLE_ATTEMPTS, Math.ceil(timeoutMs / intervalMs) + 1));
  const deadline = nowFn() + timeoutMs;
  const urlNow = () => {
    try { return String(page.url()); } catch (_) { return ''; }
  };
  const pageClosed = () => {
    try { return typeof page.isClosed === 'function' ? page.isClosed() === true : false; } catch (_) { return true; }
  };
  let attempts = 0;
  let url = urlNow();
  let diagnostic;
  const finish = (ok, reason) => {
    const hint = homeHint(diagnostic);
    if (typeof opts.audit === 'function' && (!ok || diagnostic.blocker !== 'none' ||
        diagnostic.opacityZero || ['multiple', 'mismatch'].includes(diagnostic.identity))) {
      try {
        const event = { kind: 'homepage-probe', shopId: opts.homeShopId, attempts, ready: ok, diagnostic, hint };
        Promise.resolve(opts.audit(event)).catch(() => {});
      } catch (_) { /* 审计不可改变结果 */ }
    }
    return { ok, url, attempts, diagnostic, hint, ...(ok ? { waited: attempts > 1 } : { reason }) };
  };
  for (;;) {
    attempts += 1;
    url = urlNow();
    if (pageClosed()) {
      diagnostic = diagnosticOf({ identity: 'closed' });
      return finish(false, 'settle-page-closed');
    }
    diagnostic = diagnosticOf({ identity: 'navigation' });
    if (isDoudianHomepageUrl(url)) {
      let raw;
      try { raw = await page.evaluate(probeDoudianHomepageReadyInPage, opts.expectedShopNames); }
      catch (_) { /* 上下文切换或读取失败，末次观察为未知 */ }
      diagnostic = diagnosticOf(raw);
      if (raw === true || raw?.ready === true) {
        if (!pageClosed() && urlNow() === url) return finish(true);
        diagnostic = diagnosticOf({ identity: 'changed' });
      }
    }
    if (attempts >= maxAttempts) break;              // 硬限次上界：冻结/回拨时钟下也收敛
    const remaining = deadline - nowFn();
    if (!(remaining > 0)) break;
    try { await sleep(Math.min(intervalMs, remaining)); } catch (_) { /* 页面关闭等：下一轮 pageClosed 收敛 */ }
  }
  return finish(false, 'settle-timeout');
}

/**
 * 收敛后的「身份探针」轮询节拍：复用同一间隔语义，避免各处硬编码 2000ms 各自漂移。
 * 返回 { intervalMs, sleepOnce }；sleepOnce 由调用方 await（离线测试注入自己的 sleep）。
 */
function settlePacing(opts = {}) {
  const intervalMs = sanitizePositiveMs(opts.settleIntervalMs, DEFAULT_SETTLE_INTERVAL_MS);
  const timeoutMs = sanitizePositiveMs(opts.settleTimeoutMs, DEFAULT_SETTLE_TIMEOUT_MS);
  const maxAttempts = Math.max(1, Math.min(MAX_SETTLE_ATTEMPTS, Math.ceil(timeoutMs / intervalMs) + 1));
  return { intervalMs, timeoutMs, maxAttempts };
}

module.exports = {
  HOME_HOST,
  HOME_PATH_PREFIX,
  DEFAULT_SETTLE_TIMEOUT_MS,
  DEFAULT_SETTLE_INTERVAL_MS,
  MAX_SETTLE_ATTEMPTS,
  isDoudianHomepageUrl,
  sanitizePositiveMs,
  waitForDoudianHomepageSettled,
  settlePacing,
};

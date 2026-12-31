'use strict';

// Standalone deterministic publisher entry. Nothing is loaded from the project
// root, no browser is opened, and no state is written until main() is called.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const wf = require('./plan-workflow.cjs');
const guard = require('./direct-draft-controller.cjs');

// ── 通用浮窗清扫（2026-11-21，用户指令：出现的浮窗立即点掉——优先「跳过」，其次右上角叉）──
// 页面内执行的单轮清扫：扫描可见浮层控件，按 跳过家族 > 右上角关闭（aria/class close、×✕）
// 优先级点击（最深节点优先），单轮最多 maxClicks 次。危险业务文本守卫：控件或其浮层根
// 带删除/暂停/终止/提交等文本时绝不点（那是业务按钮不是浮窗叉）。零猜测：只点文本/标签
// 明确匹配的控件。调用方负责多轮复扫与等待。
function overlaySweepInPage(opts) {
  const maxClicks = (opts && Number.isInteger(opts.maxClicks)) ? opts.maxClicks : 3;
  const visible = (el) => {
    try { const r = el.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; } catch (_) { return false; }
  };
  const clsOf = (el) => String((el.className && el.className.baseVal !== undefined) ? el.className.baseVal : (el.className || ''));
  const txt = (el) => String(el.textContent || '').replace(/\s+/g, ' ').trim();
  const SKIP_RE = /^(跳过|跳过引导|我知道了|知道了|关闭|不再提示|以后再说|暂不|暂不开启|×|✕)$/;
  const closeHint = (el) => {
    const cls = clsOf(el);
    const al = String((el.getAttribute && el.getAttribute('aria-label')) || '');
    const title = String((el.getAttribute && el.getAttribute('title')) || '');
    return /close|Close|关闭|叉|dialog-close|modal-close|popup__close|icon[-_]?close/i.test(cls + ' ' + al + ' ' + title);
  };
  const DANGER = /(删除|暂停|终止|不可恢复|确认发布|提交|报名|去开启|立即投放|授权登录|扫码登录|重新登录|去设置)/;
  const depth = (el) => { let d = 0; let n = el; while (n && n !== document.body) { d += 1; n = n.parentElement; } return d; };
  const inPopupChrome = (el) => {
    for (let n = el, i = 0; n && n !== document.body && i < 12; n = n.parentElement, i++) {
      if (/ovui-popup|guideAnchor|GuideAnchor|c-lib-guide|firefly-popper|shepherd|tour[-_]/i.test(clsOf(n))) return true;
    }
    return false;
  };
  // 左侧蓝色引导卡（「乘方商品投放升级」+ 跳过/下一步）常挂在商品抽屉的祖先里。
  // 整页祖先文本会同时含「已选 n/30」和「下一步」，旧逻辑因此把「跳过」当成抽屉控件跳过。
  // 卡片本身不含「已选」，尺寸也远小于抽屉：这种「跳过」必须点。
  const guideSkipCard = (el) => {
    if (!/^跳过(引导)?$/.test(txt(el))) return false;
    for (let n = el, i = 0; n && n !== document.body && i < 8; n = n.parentElement, i++) {
      let r = null; try { r = n.getBoundingClientRect(); } catch (_) { continue; }
      if (r.width < 180 || r.height < 72 || r.width > 560 || r.height > 400) continue;
      const card = txt(n);
      if (!/跳过/.test(card) || !/下一步/.test(card)) continue;
      if (/已选\s*\d+\s*\/\s*/.test(card) || /当前商品已选/.test(card) || /为商品添加抖音号/.test(card)) continue;
      return true;
    }
    return false;
  };
  const all = Array.prototype.slice.call(document.querySelectorAll('button, a, [role="button"], span, div, svg, i, em')).filter(visible);
  const picked = [];
  for (const el of all) {
    if (picked.length >= maxClicks * 3) break;
    const t = txt(el);
    const isSkip = SKIP_RE.test(t);
    const guideSkip = isSkip && guideSkipCard(el);
    // 2026-11-22 实机：ovui-popup / guideAnchor 全屏遮罩经常只有 aria-label/class 关闭叉，
    // 文本为空或仅有符号；放宽 close 判定，但必须落在 popup/guide chrome 内（或原有空文本+hint）。
    const isClose = !isSkip && closeHint(el) && (t.length === 0 || t.length <= 2 || SKIP_RE.test(t) || inPopupChrome(el));
    if (!isSkip && !isClose) continue;
    // 危险守卫：控件自身文本或最近浮层祖先文本带危险业务词 → 绝不点
    // 工作面排除：控件位于 drawer/panel（流程工作面，如商品目录抽屉）内 → 不是浮窗，绝不点
    // 例外：真正的 popup/shepherd chrome 且 DOM 上不在工作抽屉内（常见为 body 级 portal）
    // 才允许点。抽屉面板自身若也带 ovui-popup 类，仍按工作面处理，绝不点其叉。
    let inWorkSurface = false;
    let root = el;
    for (let i = 0; i < 14 && root && root !== document.body; i++) {
      const cls = clsOf(root);
      const tt = txt(root);
      if (/已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(tt) && /下一步/.test(tt)) { inWorkSurface = true; break; }
      if (/当前商品已选/.test(tt) || /为商品添加抖音号/.test(tt)) { inWorkSurface = true; break; }
      if (/oc-drawer|ovui-drawer(?!__wrap)|drawer|panel/i.test(cls)) {
        try {
          const rr = root.getBoundingClientRect();
          if (rr.width >= 400 && rr.height >= 400) { inWorkSurface = true; break; }
        } catch (_) { inWorkSurface = true; break; }
      }
      root = root.parentElement || root;
    }
    // 工作抽屉内的关闭叉不点。引导卡上的「跳过」除外（见 guideSkipCard）。
    if (inWorkSurface && !guideSkip) continue;
    // 浮层判定（放宽，2026-11-21 用户截图实证）：跳过控件的祖先链里存在 position:fixed/absolute
    // 且面积可观的浮层容器即可（UNI_PROM 蓝色引导卡不带 modal/guide 类名也能接住）。
    root = el;
    let hasFloatRoot = false;
    for (let i = 0; i < 10 && root && root !== document.body; i++) {
      let cs = null; try { cs = getComputedStyle(root); } catch (_) {}
      let r = null; try { r = root.getBoundingClientRect(); } catch (_) {}
      if (cs && (cs.position === 'fixed' || cs.position === 'absolute') && r && r.width >= 200 && r.height >= 100) { hasFloatRoot = true; break; }
      if (/ovui-popup|guideAnchor|GuideAnchor|shepherd/i.test(clsOf(root))) { hasFloatRoot = true; break; }
      root = root.parentElement || root;
    }
    if (!hasFloatRoot && !guideSkip) continue; // 不在定位浮层里的零散控件 → 不动
    if (DANGER.test(txt(root)) || DANGER.test(t)) continue;
    picked.push({ el, kind: isSkip ? 'skip' : 'close', text: t.slice(0, 12), d: depth(el), rootCls: String(root.className || '').slice(0, 60) });
  }
  // 最深优先（点叶子控件而不是它的容器），跳过家族优先于关闭
  picked.sort((a, b) => (a.kind === b.kind ? b.d - a.d : (a.kind === 'skip' ? -1 : 1)));
  let clicked = 0;
  const actions = [];
  for (const p of picked) {
    if (clicked >= maxClicks) break;
    try { p.el.click(); clicked += 1; actions.push({ kind: p.kind, text: p.text, cls: p.rootCls }); } catch (_) {}
  }
  // 2026-11-22 live7：页面里常驻的 ovui-popup__lock/mask 节点可能 width/height>0 但
  // opacity:0 / pointer-events:none，被当成遮罩后触发无意义 Escape，关掉账号绑定抽屉。
  const popupMaskPresent = Array.prototype.slice.call(document.querySelectorAll('[class*="ovui-popup__mask"],[class*="ovui-popup__lock"]')).some((el) => {
    if (!visible(el)) return false;
    let cs = null; try { cs = getComputedStyle(el); } catch (_) { return false; }
    if (!cs) return false;
    if (cs.pointerEvents === 'none') return false;
    const op = Number(cs.opacity);
    if (Number.isFinite(op) && op <= 0.05) return false;
    return true;
  });
  return { clicked, actions, popupMaskPresent: !!popupMaskPresent };
}
const { createConfirmationServer } = require('./confirmation-ui.cjs');
const shopProfile = require('./shop-profile.cjs');

const ROOT = __dirname;
const STATE_FILE = path.join(ROOT, 'plan-publisher-state.json');
const PUBLISHED_FILE = path.join(ROOT, 'published-products.json');
const ATTEMPTS_FILE = path.join(ROOT, 'plan-publication-attempts.json');
const LOCK_FILE = path.join(ROOT, 'plan-publisher.lock');
const SEED_FILE = path.join(ROOT, 'fixtures', 'published-plan-seed.json');
const CREATION_URL = 'https://qianchuan.jinritemai.com' + wf.BUSINESS.creationUrl;

// The publisher's ONE storage authority is THIS module's own directory (ROOT).
// The external adapter project root (guard.resolveProjectRoot) exists only to
// read config/cookie and require the reader; it is NEVER a write authority for
// publisher state / history / attempts / lock / seed / guidance. main() must use
// this derived path (not shopStatePaths(..., adapterRoot, ...)) so the legacy
// default keeps reading the SAME flat files in place and every generic shop stays
// isolated under ROOT/shop-state/<slug>__<account>/.
function publisherStatePaths(profile, legacyDefault) {
  return shopProfile.shopStatePaths(profile, ROOT, { legacy: legacyDefault === true });
}

// Internal scheduled-entry path helper ONLY: carries the offline test's o.stateRoot DI
// so runScheduledPlan can write into a throwaway tree without ever widening the public
// publisherStatePaths API (which stays ROOT-only, two arguments).
function scheduledStatePaths(profile, legacyDefault, stateRoot) {
  return shopProfile.shopStatePaths(profile, stateRoot || ROOT, { legacy: legacyDefault === true });
}

// Navigation-only account hint for the EXISTING openChengfangShop fallback. A
// shop's local config row may be account-less (e.g. 敏敏本机: accountId null), yet
// the host has ALREADY verified the real 千川 account from the live header (a
// frozen profile account, or the CLI `--account` run parameter). Copy that config
// row preserving EVERY field so the reader's existing 抖店→千川 home fallback can
// target the account instead of mistaking the auto school.jinritemai.com page for
// a popup — WITHOUT rewriting the navigation. This is a HINT, never
// authentication: the live session is still re-proven by verifyLiveIdentity
// AFTER the browser opens, and the CLI/live match gate is unchanged. A KNOWN local
// account that contradicts the hint is refused; when both sides are unknown the
// hint stays null (never guessed). Pure: the input object is never mutated and no
// Cookie / config file is read or written.
function navigationShopCfg(shopCfg, accountHint) {
  const src = shopCfg && typeof shopCfg === 'object' ? shopCfg : {};
  const configured = src.accountId == null || String(src.accountId) === '' ? null : String(src.accountId);
  const hint = accountHint == null || String(accountHint) === '' ? null : String(accountHint);
  if (configured !== null && hint !== null && configured !== hint) {
    const error = new Error('nav-account-hint-conflicts-with-configured:' + configured + '!=' + hint);
    error.code = 'shop-profile-invalid';
    error.reason = 'nav-account-hint-conflicts-with-configured';
    throw error;
  }
  return { ...src, accountId: configured !== null ? configured : hint };
}

// 真实管理入口（客户 2026-10-11 实测）：旧 /uni-prom/overall 重定向首页；正确为
// /overall-prom?aavid=<账户>&campaignType=1。ctx.managementUrl 可覆盖（多店）。
const MANAGEMENT_URL = 'https://qianchuan.jinritemai.com/overall-prom?aavid=' + wf.BUSINESS.accountId + '&campaignType=1';
const POLL_MS = 500;

function atomicWrite(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function acquireLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const recoveryFile = file + '.recovery';
  const token = crypto.randomBytes(16).toString('hex');
  const writeOwnedLock = (recoveryToken = null) => {
    if (fs.existsSync(recoveryFile)) {
      let marker=null;try{marker=JSON.parse(fs.readFileSync(recoveryFile,'utf8'));}catch(_){}
      if(!recoveryToken||!marker||marker.token!==recoveryToken)throw new Error('publisher-lock-recovery-in-progress');
    }
    const fd = fs.openSync(file, 'wx', 0o600);
    const record = { pid: process.pid, startedAt: new Date().toISOString(), token };
    try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); }
    catch (error) { try { fs.closeSync(fd); } catch (_) {} try { fs.unlinkSync(file); } catch (_) {} throw error; }
    if (fs.existsSync(recoveryFile)) {
      let marker=null;try{marker=JSON.parse(fs.readFileSync(recoveryFile,'utf8'));}catch(_){}
      if(recoveryToken&&marker&&marker.token===recoveryToken)return {fd,record};
      try { fs.closeSync(fd); } finally {
        try { const current = JSON.parse(fs.readFileSync(file, 'utf8')); if (current.token === token) fs.unlinkSync(file); } catch (_) {}
      }
      throw new Error('publisher-lock-recovery-race');
    }
    return { fd, record };
  };
  let owned;
  try { owned = writeOwnedLock(); }
  catch (initial) {
    if (!initial || initial.code !== 'EEXIST') throw initial;
    if (fs.existsSync(recoveryFile)) throw new Error('publisher-lock-recovery-in-progress');
    let staleText, stale, stat;
    try {
      staleText = fs.readFileSync(file, 'utf8');
      stat = fs.statSync(file);
      stale = JSON.parse(staleText);
      const tokenValid=typeof stale?.token==='string'&&/^[a-f0-9]{32}$/.test(stale.token);
      const legacyValid=stale&&stale.token==null&&typeof stale.startedAt==='string'&&Number.isFinite(Date.parse(stale.startedAt));
      if (!stale || !Number.isSafeInteger(stale.pid) || stale.pid <= 0 || !tokenValid&&!legacyValid) throw new Error('invalid-lock-record');
    } catch (_) { throw new Error('publisher-lock-owner-unknown'); }
    try { process.kill(stale.pid, 0); throw new Error('publisher-lock-owner-active'); }
    catch (probe) {
      if (probe && probe.message === 'publisher-lock-owner-active') throw probe;
      if (!probe || probe.code !== 'ESRCH') throw new Error('publisher-lock-owner-unknown');
    }
    const recoveryToken = crypto.randomBytes(16).toString('hex');
    let recoveryFd;
    try {
      recoveryFd = fs.openSync(recoveryFile, 'wx', 0o600);
      fs.writeFileSync(recoveryFd, JSON.stringify({ pid: process.pid, token: recoveryToken })); fs.fsyncSync(recoveryFd);
    } catch (_) { if (recoveryFd != null) try { fs.closeSync(recoveryFd); } catch (_) {} throw new Error('publisher-lock-recovery-in-progress'); }
    try {
      const latestText = fs.readFileSync(file, 'utf8');
      const latestStat = fs.statSync(file);
      const latest = JSON.parse(latestText);
      if (latestText !== staleText || latest.pid !== stale.pid || latest.token !== stale.token || latestStat.dev !== stat.dev || latestStat.ino !== stat.ino) throw new Error('publisher-lock-owner-changed-during-recovery');
      try { process.kill(stale.pid, 0); throw new Error('publisher-lock-owner-active'); }
      catch (probe) {
        if (probe && probe.message === 'publisher-lock-owner-active') throw probe;
        if (!probe || probe.code !== 'ESRCH') throw new Error('publisher-lock-owner-unknown');
      }
      fs.unlinkSync(file);
      owned = writeOwnedLock(recoveryToken);
    } catch (error) {
      try { fs.closeSync(recoveryFd); } catch (_) {}
      try {
        const marker = JSON.parse(fs.readFileSync(recoveryFile, 'utf8'));
        if (marker.token === recoveryToken) fs.unlinkSync(recoveryFile);
      } catch (_) {}
      throw error;
    }
    try { fs.closeSync(recoveryFd); } catch (_) {}
    try { const marker = JSON.parse(fs.readFileSync(recoveryFile, 'utf8')); if (marker.token === recoveryToken) fs.unlinkSync(recoveryFile); } catch (_) {}
  }
  const { fd } = owned;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { fs.closeSync(fd); }
    finally {
      try { const current = JSON.parse(fs.readFileSync(file, 'utf8')); if (current.token === token && current.pid === process.pid) fs.unlinkSync(file); } catch (_) {}
    }
  };
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function until(read, accept, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (accept(last)) return last;
    await sleep(POLL_MS);
  }
  throw new Error(label + '-timeout');
}

function listManualUnresolved(attempts) {
  const initial = Object.entries((attempts && attempts.consumed) || {}).filter(([, r]) => r && ['pending', 'dispatched', 'unknown'].includes(r.status));
  const final = Object.entries((attempts && attempts.finalConsumed) || {}).filter(([, r]) => r && ['pending', 'unknown'].includes(r.status));
  return [...initial.map(([id, record]) => ({ kind: 'initial', id, record })), ...final.map(([id, record]) => ({ kind: 'final', id, record }))];
}
function shouldRunReadOnlyRecovery(state, attempts) {
  return listManualUnresolved(attempts).length > 0 || wf.hasUnresolvedPlan(state || {});
}
// 消费前置拒绝只有在耐久账本里**没有**该确认号的任何记录时，才是可证明的零消费
// 前置失败；账本不可读或已有记录一律不得据此放行（保持未知/只读恢复语义）。
const PRE_CONSUME_ZERO_PROOF_MAPS = ['consumed', 'finalConsumed', 'reopenConsumed'];
const PRE_CONSUME_ZERO_PROOF_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function preConsumeZeroProofSameSnapshot(expected, actual) {
  for (const name of PRE_CONSUME_ZERO_PROOF_MAPS) {
    let left;
    let right;
    try {
      left = JSON.stringify(expected[name]);
      right = JSON.stringify(actual[name]);
    } catch (_) { return false; }
    if (left !== right) return false;
  }
  return true;
}

function loadPreConsumeZeroProofStore(attemptsFile, strict) {
  // Distinguish a genuinely missing ledger from any read/format failure first. A default
  // from the shared loader is never accepted as proof when the file actually exists.
  let text = null;
  let missing = false;
  try { text = fs.readFileSync(attemptsFile, 'utf8'); }
  catch (error) {
    if (error && error.code === 'ENOENT') missing = true;
    else return { ok: false, reason: 'attempts-unreadable' };
  }
  if (missing) {
    // Historical/manual entry keeps treating a missing ledger as zero consumption. The
    // scheduled closure path opts into strict mode and must observe real three tables.
    if (strict) return { ok: false, reason: 'attempts-missing' };
    return { ok: true, missing: true, store: { consumed: {}, finalConsumed: {}, reopenConsumed: {} } };
  }
  let rawParsed = null;
  try { rawParsed = JSON.parse(text); }
  catch (_) { return { ok: false, reason: 'attempts-json-invalid' }; }
  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    return { ok: false, reason: 'attempts-store-unreadable' };
  }
  for (const name of PRE_CONSUME_ZERO_PROOF_MAPS) {
    if (!Object.prototype.hasOwnProperty.call(rawParsed, name)
      || !rawParsed[name] || typeof rawParsed[name] !== 'object' || Array.isArray(rawParsed[name])) {
      return { ok: false, reason: 'attempts-store-incomplete' };
    }
  }
  let verified = null;
  try { verified = guard.loadAttemptsStore(attemptsFile); }
  catch (_) { return { ok: false, reason: 'attempts-loader-failed' }; }
  // The production loader returns the parsed store itself (plus a finalConsumed default);
  // never guess an .ok/.store/.attempts wrapper here. The verified read must match the
  // exact three-table snapshot analyzed above.
  if (!verified || typeof verified !== 'object' || Array.isArray(verified)
    || !preConsumeZeroProofSameSnapshot(rawParsed, verified)) {
    return { ok: false, reason: 'attempts-loader-mismatch' };
  }
  return { ok: true, missing: false, store: rawParsed };
}

function preConsumeRefusalIsZeroConsumption(status, attemptsFile, confirmationId, phaseProof, opts) {
  if (status !== 'pre-consume-refused') return false;
  if (typeof confirmationId !== 'string' || confirmationId.trim() === '') return false;
  const p = phaseProof || {};
  if (p.preConsume !== true || p.consumptionTouched !== false || p.clickAttempted !== false) return false;
  const businessDate = typeof p.businessDate === 'string' ? p.businessDate : '';
  if (!PRE_CONSUME_ZERO_PROOF_DATE_RE.test(businessDate)) return false;
  const planNumber = Number(p.planNumber);
  if (!Number.isInteger(planNumber) || planNumber < 1) return false;
  const runId = p.runId == null ? '' : String(p.runId);
  const loaded = loadPreConsumeZeroProofStore(attemptsFile, !!(opts && opts.strict === true));
  if (!loaded.ok) return false;
  const store = loaded.store;
  for (const name of PRE_CONSUME_ZERO_PROOF_MAPS) {
    const map = store[name];
    if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
    // Own-key existence is the proof boundary: a present key is never zero, even if null.
    if (Object.prototype.hasOwnProperty.call(map, confirmationId)) return false;
    for (const [key, record] of Object.entries(map)) {
      if (runId && String(key) === runId) return false;
      if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
      const recordDate = typeof record.businessDate === 'string' ? record.businessDate : '';
      if (!PRE_CONSUME_ZERO_PROOF_DATE_RE.test(recordDate)) return false;
      if (runId && String(record.runId || '') === runId) return false;
      if (record.confirmationId != null && String(record.confirmationId) === confirmationId) return false;
      if (recordDate === businessDate) {
        const recordPlan = Number(record.planNumber);
        if (!Number.isInteger(recordPlan) || recordPlan === planNumber) return false;
      }
      // A dated record that is clearly another day cannot be this attempt and is kept.
    }
  }
  return true;
}
// ── R42 scope(S8/B)：当日「准备阶段停滞」的安全收口（preparationClosed ≠ 发布成功）──────
// 正式排程 run 在 preparing 相位抛异常时，只有能从**确实存在的记录**正面证明
// 「从未进入任何消费」才允许收口为 preparation-stopped：
//   * 状态文件可读、当日、active 严格 preparing，携带符合正式排程来源的 runId；
//   * active 完全没有 frozen/confirmationId/manifestHash/planId/nonce；
//   * plans / confirmationConsumptions 为已存在数组且不含本份号或本 runId；
//   * attempts 三张表（consumed/finalConsumed/reopenConsumed）无任何本 runId 或同日同份号记录
//     （任何状态都算消费痕迹，pending/unknown 也不例外）；
//   * 无任何手动未决（listManualUnresolved 严格为空）。
// 缺失/损坏文件的"记录缺席"一律不当作证明：文件不可读即拒绝（保持 unknown）。
const SCHEDULED_RUN_ORIGIN_RE = /^plan-scheduler-(\d{4}-\d{2}-\d{2})-[0-9a-f]{16}$/;
function provePreparationZeroConsumption(stateRaw, attempts, businessDate) {
  const a = (stateRaw && stateRaw.active) || null;
  if (!a || a.status !== 'preparing') return { ok: false, reason: 'not-preparing-phase' };
  // R42 scope(S9)：日状态级未决旗标（与 hasUnresolvedPlan 的 s.unknown / s.pending 同一语义面）
  // 是消费疑点：一律禁止收口，绝不把带旗标的 preparing 当"零消费"。
  if (stateRaw.unknown || stateRaw.pending) return { ok: false, reason: 'day-state-unresolved-flag-present' };
  if (String(stateRaw.businessDate || '') !== String(businessDate)) return { ok: false, reason: 'state-business-date-mismatch' };
  // 2026-11-21 手动入口适配：manual main() 写 preparing 时不带 active.businessDate
  //（scheduled 路径才写）。scheduled 遗留仍强制逐字相等；manual 遗留（runId 为
  // MANUAL origin）只在字段**缺失**时放行——字段存在则照旧强制相等。
  const scheduledOrigin = SCHEDULED_RUN_ORIGIN_RE.exec(String(a.runId || ''));
  const manualOrigin = wf.MANUAL_RUN_ORIGIN_RE.exec(String(a.runId || ''));
  if (!scheduledOrigin && !manualOrigin && String(a.runId || '') !== '') return { ok: false, reason: 'run-origin-not-scheduled' };
  if (scheduledOrigin && String(a.businessDate || '') !== String(businessDate)) return { ok: false, reason: 'active-business-date-mismatch' };
  if (scheduledOrigin && scheduledOrigin[1] !== String(businessDate)) return { ok: false, reason: 'run-origin-not-scheduled' };
  const planNumber = Number(a.planNumber);
  if (!Number.isInteger(planNumber) || planNumber < 1) return { ok: false, reason: 'active-plan-number-invalid' };
  const runId = String(a.runId || '');
  if (a.frozen || a.confirmationId != null || a.manifestHash != null || a.planId != null || a.nonce != null) {
    return { ok: false, reason: 'confirmation-artifacts-present' };
  }
  if (!Array.isArray(stateRaw.plans)) return { ok: false, reason: 'plans-list-unreadable' };
  if (stateRaw.plans.some(p => p && Number(p.planNumber) === planNumber)) return { ok: false, reason: 'plan-number-already-in-plans' };
  if (!Array.isArray(stateRaw.confirmationConsumptions)) return { ok: false, reason: 'confirmation-consumptions-unreadable' };
  if (stateRaw.confirmationConsumptions.some(r => r && (String(r.runId || '') === runId
    || (String(r.businessDate || '') === String(businessDate) && Number(r.planNumber) === planNumber)))) {
    return { ok: false, reason: 'confirmation-consumption-recorded' };
  }
  // F1：手动 UI 发布事实同样是消费面（本日本份任何记录都禁止收口）。字段存在但不是数组
  // 属于错型：一律不可知，绝不把"读不出来"当成"没有"。
  if (stateRaw.manualUiPublicationFacts !== undefined && !Array.isArray(stateRaw.manualUiPublicationFacts)) {
    return { ok: false, reason: 'manual-publication-facts-unreadable' };
  }
  if (Array.isArray(stateRaw.manualUiPublicationFacts)
    && stateRaw.manualUiPublicationFacts.some(r => r && (String(r.runId || '') === runId
      || (String(r.businessDate || '') === String(businessDate) && Number(r.planNumber) === planNumber)))) {
    return { ok: false, reason: 'manual-publication-recorded' };
  }
  if (!attempts || typeof attempts !== 'object' || !attempts.consumed || typeof attempts.consumed !== 'object') {
    return { ok: false, reason: 'attempts-store-unreadable' };
  }
  for (const mapName of ['consumed', 'finalConsumed', 'reopenConsumed']) {
    for (const rec of Object.values(attempts[mapName] || {})) {
      if (!rec) continue;
      if (String(rec.runId || '') === runId) return { ok: false, reason: mapName + '-consumption-for-run' };
      if (String(rec.businessDate || '') === String(businessDate) && Number(rec.planNumber) === planNumber) {
        return { ok: false, reason: mapName + '-consumption-for-same-day-plan' };
      }
    }
  }
  if (listManualUnresolved(attempts).length > 0) return { ok: false, reason: 'manual-unresolved-present' };
  return {
    ok: true, planNumber, runId,
    proof: { initialConsumptions: 0, finalConsumptions: 0, reopenConsumptions: 0, manualUnresolved: 0, plansContainsNumber: false, confirmationConsumptionsRecorded: false },
  };
}

// ── F1-R2：本地准备恢复专用的**严格**消费面判据（不改变旧证明/loader 语义）────────────
// 旧 guard.loadAttemptsStore 会把缺失的 finalConsumed/reopenConsumed 默认补成空表——那是
// "首次尝试"的全局初始化语义，R127 等旧路径依赖它。但"准备阶段零消费"是一个**正面证明**：
// 三张表必须原始存在且是对象，缺表/错型一律不可知（绝不把读不出来当成零）。因此只在本地
// 恢复（及其幂等分支）使用下面这个严格 reader，不改全局 loader。
const LOCAL_ATTEMPTS_TABLES = ['consumed', 'finalConsumed', 'reopenConsumed'];
function readStrictLocalAttemptsStore(file, { allowMissingReopen = false } = {}) {
  let text;
  try {
    if (!fs.existsSync(file)) return { ok: false, reason: 'local-recovery-attempts-file-missing' };
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, reason: 'local-recovery-attempts-unreadable:' + scheduledErrorText(error) };
  }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (error) { return { ok: false, reason: 'local-recovery-attempts-malformed' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'local-recovery-attempts-malformed' };
  }
  for (const name of LOCAL_ATTEMPTS_TABLES) {
    if (!Object.prototype.hasOwnProperty.call(parsed, name)) {
      if (allowMissingReopen && name === 'reopenConsumed') continue;
      return { ok: false, reason: 'local-recovery-attempts-table-missing:' + name };
    }
    const table = parsed[name];
    if (!table || typeof table !== 'object' || Array.isArray(table)) {
      return { ok: false, reason: 'local-recovery-attempts-table-malformed:' + name };
    }
  }
  return { ok: true, attempts: parsed };
}

// 不要求 active 仍是 preparing（幂等分支 active 已是 preparation-stopped），只核对"本 runId/
// 同日同份"在全部消费面（plans/confirmationConsumptions/manualUiPublicationFacts/三表/手动未决/
// 日级 unknown·pending）都没有任何记录。三表仍要求原始存在且为对象。
function proveLocalPreparationNoConsumption(stateRaw, attempts, businessDate, expected) {
  const date = String(businessDate || '');
  const runId = String((expected && expected.runId) || '');
  const planNumber = Number(expected && expected.planNumber);
  const scheduled = SCHEDULED_RUN_ORIGIN_RE.exec(runId);
  const manual = wf.MANUAL_RUN_ORIGIN_RE.exec(runId);
  // 2026-11-21：scheduled origin 内嵌业务日必须一致；manual origin 内嵌**自身启动日**，
  // 允许跨午夜（启动在 23:xx、业务日为次日）——manual 遗留的零消费由三表/发布/手动事实面
  // 全空证明承担，origin 只做形态校验。
  if (scheduled && scheduled[1] !== date) return { ok: false, reason: 'run-origin-not-scheduled' };
  if (!scheduled && !manual && runId !== '') return { ok: false, reason: 'run-origin-not-scheduled' };
  if (!Number.isInteger(planNumber) || planNumber < 1) return { ok: false, reason: 'active-plan-number-invalid' };
  if (!stateRaw || typeof stateRaw !== 'object' || Array.isArray(stateRaw)) return { ok: false, reason: 'state-malformed' };
  if (stateRaw.unknown || stateRaw.pending) return { ok: false, reason: 'day-state-unresolved-flag-present' };
  if (String(stateRaw.businessDate || '') !== date) return { ok: false, reason: 'state-business-date-mismatch' };
  if (!Array.isArray(stateRaw.plans)) return { ok: false, reason: 'plans-list-unreadable' };
  if (stateRaw.plans.some(p => p && Number(p.planNumber) === planNumber)) return { ok: false, reason: 'plan-number-already-in-plans' };
  if (!Array.isArray(stateRaw.confirmationConsumptions)) return { ok: false, reason: 'confirmation-consumptions-unreadable' };
  if (stateRaw.confirmationConsumptions.some(r => r && (String(r.runId || '') === runId
    || (String(r.businessDate || '') === date && Number(r.planNumber) === planNumber)))) {
    return { ok: false, reason: 'confirmation-consumption-recorded' };
  }
  if (!Array.isArray(stateRaw.manualUiPublicationFacts)) return { ok: false, reason: 'manual-publication-facts-unreadable' };
  if (stateRaw.manualUiPublicationFacts.some(r => r && (String(r.runId || '') === runId
    || (String(r.businessDate || '') === date && Number(r.planNumber) === planNumber)))) {
    return { ok: false, reason: 'manual-publication-recorded' };
  }
  if (!attempts || typeof attempts !== 'object' || Array.isArray(attempts)) return { ok: false, reason: 'attempts-store-unreadable' };
  for (const name of LOCAL_ATTEMPTS_TABLES) {
    if (!attempts[name] || typeof attempts[name] !== 'object' || Array.isArray(attempts[name])) {
      return { ok: false, reason: 'attempts-table-unreadable:' + name };
    }
  }
  for (const mapName of LOCAL_ATTEMPTS_TABLES) {
    for (const rec of Object.values(attempts[mapName])) {
      if (!rec) continue;
      if (String(rec.runId || '') === runId) return { ok: false, reason: mapName + '-consumption-for-run' };
      if (String(rec.businessDate || '') === date && Number(rec.planNumber) === planNumber) {
        return { ok: false, reason: mapName + '-consumption-for-same-day-plan' };
      }
    }
  }
  if (listManualUnresolved(attempts).length > 0) return { ok: false, reason: 'manual-unresolved-present' };
  return { ok: true };
}

// 独立发布事实面：published-products.json 不是 day-state / attempts 的一部分，必须单独读。
// 生产原生形状是 {seeded,seededFrom,publishedIds:[],plans:[{planId,date}]}（wf.appendPublished
// 只写 planId/date，没有 businessDate/planNumber/runId）。因此：
//  * 顶层必须是对象；publishedIds 必须原始存在且为数组（null/缺失/错型一律不可知，绝不把
//    "读不出来"当零——也不接受 productIds 之类的替代字段）；
//  * plans 必须是数组，单条必须是对象；日期取原生 date（若同时带 businessDate 且冲突 → 拒绝）；
//    无日期/非法日期 = 无法归因，不可知；
//  * 历史日记录原样忽略（旧历史保留，不影响本日恢复）；
//  * 本日记录：同 runId 或同份号 → 拒绝；其余必须能用**同店 day-state 既有 success 记录**的
//    planId 逐条证明它属于其它已完成份号，否则拒绝（当前份/不明来源绝不放过）。这样已成功
//    第 1 份的店仍可恢复第 2/3 份，但任何无法归因的当日发布事实都阻止"零发布"声明。
function proveLocalPublishedStoreClean(file, businessDate, runId, planNumber, statePlans) {
  let text;
  try {
    if (!fs.existsSync(file)) return { ok: false, reason: 'local-recovery-published-store-missing' };
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, reason: 'local-recovery-published-store-unreadable:' + scheduledErrorText(error) };
  }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (error) { return { ok: false, reason: 'local-recovery-published-store-corrupt' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'local-recovery-published-store-malformed' };
  }
  // 实际 schema：publishedIds 是必填数组。null/缺失/非数组一律拒绝，绝不默认补成 []。
  if (!Object.prototype.hasOwnProperty.call(parsed, 'publishedIds') || !Array.isArray(parsed.publishedIds)) {
    return { ok: false, reason: 'local-recovery-published-ids-unreadable' };
  }
  if (!Array.isArray(parsed.plans)) return { ok: false, reason: 'local-recovery-published-plans-unreadable' };
  const successes = (Array.isArray(statePlans) ? statePlans : []).filter(p => p && typeof p === 'object'
    && !Array.isArray(p) && String(p.status || '') === 'success'
    && Number.isInteger(Number(p.planNumber)) && Number(p.planNumber) >= 1
    && p.planId != null && String(p.planId) !== '');
  for (const p of parsed.plans) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      return { ok: false, reason: 'local-recovery-published-plan-malformed' };
    }
    const hasNativeDate = p.date != null && String(p.date) !== '';
    const hasBusinessDate = p.businessDate != null && String(p.businessDate) !== '';
    if (hasNativeDate && hasBusinessDate && String(p.date) !== String(p.businessDate)) {
      return { ok: false, reason: 'local-recovery-published-date-conflict' };
    }
    const recordDate = hasNativeDate ? String(p.date) : (hasBusinessDate ? String(p.businessDate) : '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(recordDate)) {
      return { ok: false, reason: 'local-recovery-published-date-unreadable' };
    }
    if (recordDate !== String(businessDate)) continue; // 历史日：原样保留，不影响本日证明
    if (p.planNumber != null && Number(p.planNumber) === Number(planNumber)) {
      return { ok: false, reason: 'local-recovery-published-plan-recorded' };
    }
    if (runId && String(p.runId || '') === String(runId)) {
      return { ok: false, reason: 'local-recovery-published-run-recorded' };
    }
    // 本日记录必须能被同店 day-state 的既有 success planId 精确归因到**另一**已完成份号。
    const planId = p.planId == null ? '' : String(p.planId);
    if (planId === '') return { ok: false, reason: 'local-recovery-published-plan-unattributed' };
    const owner = successes.find(s => String(s.planId) === planId);
    if (!owner) return { ok: false, reason: 'local-recovery-published-plan-unattributed' };
    if (Number(owner.planNumber) === Number(planNumber)) {
      return { ok: false, reason: 'local-recovery-published-plan-recorded' };
    }
    if (p.planNumber != null && Number(p.planNumber) !== Number(owner.planNumber)) {
      return { ok: false, reason: 'local-recovery-published-plan-unattributed' };
    }
  }
  return { ok: true };
}

// ── S108：「早于当前业务日且完整已结束」的旧日闭环判定 ─────────────────────────
// 日期不同本身绝不是零发布证明。旧 store 必须**正面**自证闭环：active 为终态
// published-success、frozen 自洽（同旧业务日/份号/64hex manifest/confirmationId/nonce/
// accountId 齐备）、plans 每条都是互不重复的旧日 success 且覆盖 frozen 份号；attempts 侧
// （见下）再核对旧日 success 消费与 frozen CID 闭环逐一吻合。任何当前日痕迹（plans/确认/
// 手动/三表消费）、旧日未决（pending/dispatched/unknown）、缺 frozen 计划的成功记录、
// 日级 unknown/pending 含混旗标、身份/manifest 冲突一律拒绝。只读、绝不改写旧 store，
// 原成功与全部 nonce/CID 保留。字段要求以现网实际形状（actual-prior-day-shape）为准，
// 不强求真实结构中不存在的字段（如 plans[].businessDate 可为 null、frozen 无 shop 字段）。
const PRIOR_DAY_CLOSED_ACTIVE_STATUS = 'published-success';
const PRIOR_DAY_HEX64_RE = /^[a-f0-9]{64}$/;
const VERIFIED_INITIAL_ONLY_CID = Symbol('verifiedInitialOnlyCid');
function provePriorDayStateClosure(raw, date, bindAccount, bindShop) {
  const prior = String(raw.businessDate);
  if (raw.unknown === true || raw.pending === true) return { ok: false, reason: 'proof-prior-day-ambiguous' };
  const a = raw.active;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, reason: 'proof-prior-day-unclosed' };
  if (String(a.status || '') !== PRIOR_DAY_CLOSED_ACTIVE_STATUS) return { ok: false, reason: 'proof-prior-day-unclosed' };
  const f = a.frozen;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return { ok: false, reason: 'proof-prior-day-unclosed' };
  if (String(f.businessDate || '') !== prior) return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
  const fPlan = Number(f.planNumber);
  const aPlan = Number(a.planNumber);
  if (!Number.isInteger(fPlan) || fPlan < 1 || fPlan !== aPlan) return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
  if (typeof f.confirmationId !== 'string' || f.confirmationId.trim() === '') return { ok: false, reason: 'proof-prior-day-unclosed' };
  if (!PRIOR_DAY_HEX64_RE.test(String(f.manifestHash || '').toLowerCase())) return { ok: false, reason: 'proof-prior-day-unclosed' };
  if (f.nonce == null || String(f.nonce) === '') return { ok: false, reason: 'proof-prior-day-unclosed' };
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(String(f.runId || ''))) return { ok: false, reason: 'proof-prior-day-unclosed' };
  if (f.accountId == null || String(f.accountId) === '') return { ok: false, reason: 'proof-prior-day-unclosed' };
  if (bindAccount != null && String(f.accountId) !== String(bindAccount)) return { ok: false, reason: 'proof-prior-day-account-mismatch' };
  // 真实结构的 frozen 没有 shop 字段：绝不能虚构一个强制 shop。只有 frozen **显式**带 shop
  // 且与本次 scope 店不同，才按跨店身份拒绝（也不借另一店的闭环）。
  if (f.shop != null && String(f.shop).trim() !== '' && bindShop != null
    && String(f.shop).trim() !== String(bindShop).trim()) {
    return { ok: false, reason: 'proof-prior-day-shop-mismatch' };
  }
  // frozen 必须自洽：manifestHash 不是"看起来像 64hex"就够，还要等于用同一 frozen 字段
  // 重算出的 manifest（与 publisher 自己的 freezePlan 同一算法），杜绝伪造/被改的冻结体。
  let frozenManifestOk = false;
  try { frozenManifestOk = String(wf.manifestHash(f)).toLowerCase() === String(f.manifestHash).toLowerCase(); }
  catch (_) { frozenManifestOk = false; }
  if (!frozenManifestOk) return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
  const planNumbers = [];
  const planManifestByNumber = new Map();
  for (const p of raw.plans) {
    if (String(p.status) !== 'success') return { ok: false, reason: 'proof-prior-day-unclosed' };
    const n = Number(p.planNumber);
    if (!Number.isInteger(n) || n < 1 || planNumbers.includes(n)) return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
    planNumbers.push(n);
    const pb = p.businessDate == null ? '' : String(p.businessDate);
    if (pb !== '') {
      if (pb === date) return { ok: false, reason: 'proof-consumption-artifacts-present' };
      if (pb !== prior) return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
    }
    if (p.manifestHash != null && String(p.manifestHash) !== '') {
      const mh = String(p.manifestHash).toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(mh)) return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
      planManifestByNumber.set(n, mh);
    }
  }
  if (!planNumbers.includes(fPlan)) return { ok: false, reason: 'proof-prior-day-unclosed' };
  if (planManifestByNumber.has(fPlan) && planManifestByNumber.get(fPlan) !== String(f.manifestHash).toLowerCase()) {
    return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
  }
  const cc = Array.isArray(raw.confirmationConsumptions) ? raw.confirmationConsumptions : [];
  if (cc.some((r) => r && String(r.businessDate || '') === date)) return { ok: false, reason: 'proof-consumption-artifacts-present' };
  const mu = Array.isArray(raw.manualUiPublicationFacts) ? raw.manualUiPublicationFacts : [];
  if (mu.some((r) => r && String(r.businessDate || '') === date)) return { ok: false, reason: 'proof-consumption-artifacts-present' };
  return {
    ok: true,
    closure: {
      sourceBusinessDate: prior, planNumbers, planManifestByNumber,
      frozenPlanNumber: fPlan, confirmationId: f.confirmationId,
      manifestHash: String(f.manifestHash).toLowerCase(),
      runId: String(f.runId),
    },
  };
}
// attempts 侧的旧日闭环复核：当前日任何痕迹拒绝；任何 pending/dispatched/unknown 未决拒绝；
// frozen CID 必须在 consumed **和 finalConsumed** 中都以 success 闭环（旧日/份号/runId/manifest
// 逐字一致）；旧日每个被信任的 success 消费都必须有同一 CID 的 final success 闭环且逐字段一致；
// 旧日出现过的每个份号与 plans 声明的每个份号都必须有 success 消费；reopen 若出现也不得引入
// 身份/份号/manifest 冲突。历史其它日的终态 success/failed（含带已知 resolution 的 failed）
// 只作旧事实保留，绝不改写、也不整体误拒。
function provePriorDayAttemptsClosure(rawAttempts, closure, date, verifiedInitialOnlyCid) {
  const prior = closure.sourceBusinessDate;
  const consumed = (rawAttempts && rawAttempts.consumed) || {};
  const finalConsumed = (rawAttempts && rawAttempts.finalConsumed) || {};
  const reopenConsumed = (rawAttempts && rawAttempts.reopenConsumed) || {};
  const successByPlan = new Set();
  const seenPriorPlans = new Set();
  const priorSuccessCids = [];
  const sameHash = (a, b) => typeof a === 'string' && PRIOR_DAY_HEX64_RE.test(a.toLowerCase())
    && PRIOR_DAY_HEX64_RE.test(String(b || '').toLowerCase()) && a.toLowerCase() === String(b).toLowerCase();
  for (const [mapName, map] of [['consumed', consumed], ['finalConsumed', finalConsumed], ['reopenConsumed', reopenConsumed]]) {
    for (const [cid, rec] of Object.entries(map)) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      if (String(rec.businessDate || '') === date) return { ok: false, reason: 'proof-consumption-artifacts-present' };
      const st = String(rec.status || '');
      if (st === 'pending' || st === 'dispatched' || st === 'unknown') return { ok: false, reason: 'proof-prior-day-unresolved' };
      if (String(rec.businessDate || '') !== prior) continue; // 其它历史日：只保留终态事实
      const n = Number(rec.planNumber);
      if (mapName === 'consumed') {
        if (!Number.isInteger(n) || n < 1) return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
        seenPriorPlans.add(n);
        if (st !== 'success') continue;
        successByPlan.add(n);
        if (!PRIOR_DAY_HEX64_RE.test(String(rec.manifestHash || '').toLowerCase())) {
          return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
        }
        if (closure.planManifestByNumber.has(n)
          && String(rec.manifestHash).toLowerCase() !== closure.planManifestByNumber.get(n)) {
          return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
        }
        priorSuccessCids.push(cid);
      } else if (mapName === 'finalConsumed' && st === 'success') {
        // 旧日 final success 必须落在已闭合的计划上且与 plans manifest 一致；同 CID 的
        // initial success 匹配在下面逐 CID 复核。
        if (!Number.isInteger(n) || n < 1 || !closure.planNumbers.includes(n)) {
          return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
        }
        if (!PRIOR_DAY_HEX64_RE.test(String(rec.manifestHash || '').toLowerCase())) {
          return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
        }
        if (closure.planManifestByNumber.has(n)
          && String(rec.manifestHash).toLowerCase() !== closure.planManifestByNumber.get(n)) {
          return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
        }
      } else if (mapName === 'reopenConsumed') {
        if (!Number.isInteger(n) || n < 1) return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
        if (st === 'success' && !closure.planNumbers.includes(n)) {
          return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
        }
        if (rec.manifestHash != null && String(rec.manifestHash) !== '') {
          if (!PRIOR_DAY_HEX64_RE.test(String(rec.manifestHash).toLowerCase())) {
            return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
          }
          if (closure.planManifestByNumber.has(n)
            && String(rec.manifestHash).toLowerCase() !== closure.planManifestByNumber.get(n)) {
            return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
          }
        }
      }
    }
  }
  // frozen CID 的 initial 消费：必须 success 且业务日/份号/manifest/runId 与 frozen 全部一致。
  const cidRec = consumed[closure.confirmationId];
  if (!cidRec || typeof cidRec !== 'object' || String(cidRec.status) !== 'success') return { ok: false, reason: 'proof-prior-day-cid-unclosed' };
  if (String(cidRec.businessDate || '') !== prior || Number(cidRec.planNumber) !== closure.frozenPlanNumber) {
    return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
  }
  if (!sameHash(cidRec.manifestHash, closure.manifestHash)) return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
  if (String(cidRec.runId || '') === '' || String(cidRec.runId) !== closure.runId) {
    return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
  }
  // 每个旧日 success（含 frozen CID）通常都要求 final 闭环。仅独立发布面已核实
  // 原始 final/reopen 均缺席的只读回读成功，才可用该 CID 的实际平台计划证明闭环。
  for (const cid of priorSuccessCids) {
    const ini = consumed[cid];
    const fin = finalConsumed[cid];
    if (cid === verifiedInitialOnlyCid && cid === closure.confirmationId
      && fin === undefined && reopenConsumed[cid] === undefined) continue;
    if (!fin || typeof fin !== 'object' || String(fin.status) !== 'success'
      || String(fin.businessDate || '') !== prior || Number(fin.planNumber) !== Number(ini.planNumber)) {
      return { ok: false, reason: 'proof-prior-day-final-unclosed' };
    }
    if (!sameHash(fin.manifestHash, ini.manifestHash)) return { ok: false, reason: 'proof-prior-day-manifest-conflict' };
    if (String(fin.runId || '') === '' || String(fin.runId) !== String(ini.runId || '')) {
      return { ok: false, reason: 'proof-prior-day-identity-mismatch' };
    }
  }
  for (const n of seenPriorPlans) if (!successByPlan.has(n)) return { ok: false, reason: 'proof-prior-day-unclosed' };
  for (const n of closure.planNumbers) if (!successByPlan.has(n)) return { ok: false, reason: 'proof-prior-day-unclosed' };
  return { ok: true };
}

// ── 预导航打开失败的"从未发布"证明（R43/S43）─────────────────────────────────
// 正式排程 run 在 openShop 抛错（尚未取得任何活动页，结构上不可能有发布/消费）时，只有对当日
// day-state 与 attempts store **新鲜回读**、正面证明"无任何发布/消费记录"才可返回可安全重试的
// unsubmitted：**只认耐久状态/尝试事实，绝不认错误文本**（例如 ERR_CONNECTION_CLOSED）。
//   允许收口：state 文件缺失（本店从未在此留下发布），或 active 处于 pre-consumption 相位
//   （pending/preparing/preparation-stopped）且不含任何 frozen/CID/manifestHash/planId/nonce；
//   plans 无 success、confirmationConsumptions 无本日记录、attempts 三表无本日记录。
//   拒绝收口（保持原 failed）：文件不可读/损坏、任一消费痕迹、未决发布相位、本日成功记录。
// 返回 { ok, proof? , reason? }。proof 与调度器 strictNoPublicationProof 形状逐字一致。
// A quarantined initial attempt is never a successful or retryable submission.
// Only a different, later business day may prove absence for its own exact plan.
function separateQuarantine(rec, cid, date, account, runId) {
  const realDay = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
    Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
  try {
    const q = rec.quarantine, old = q.active.frozen, original = q.original;
    return !!account && !!runId && realDay(date) && realDay(rec.businessDate) && realDay(q.date) &&
      rec.businessDate < q.date && q.date <= date && q.account === account && old.accountId === account &&
      old.businessDate === rec.businessDate && old.planNumber === rec.planNumber &&
      old.confirmationId === cid && old.runId === rec.runId && old.runId !== runId &&
      original.status === 'unknown' && original.runId === old.runId &&
      original.businessDate === old.businessDate && original.planNumber === old.planNumber &&
      original.manifestHash === old.manifestHash && rec.manifestHash === old.manifestHash &&
      Array.isArray(old.productIds) && old.productIds.length > 0 && wf.manifestHash(old) === old.manifestHash;
  } catch { return false; }
}

function proveNoPublicationPreOpen(stateFile, attemptsFile, businessDate, scope) {
  const date = String(businessDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, reason: 'proof-date-invalid' };
  // scope is OPTIONAL and only NARROWS the proof to ONE exact business plan:
  //   { planNumber, accountId?, shop?, runId? } — used to resume a later plan whose pre-open
  //   failed while an EARLIER same-day plan already succeeded (the blanket "any success on the
  //   day" ban would wrongly permanently seal that recoverable remainder). Absent scope = whole-day.
  //   When shop/accountId/planNumber/runId are supplied they are echoed back into the returned
  //   proof so a downstream consumer can bind it to the EXACT run it came from (never a bare
  //   generic flag). Absent fields are echoed as null so an unbound proof can never satisfy a
  //   bound retry.
  const sc = scope && typeof scope === 'object' && !Array.isArray(scope) ? scope : null;
  const scopedPlan = sc && Number.isInteger(sc.planNumber) && sc.planNumber >= 1 ? sc.planNumber : null;
  const bindShop = sc && typeof sc.shop === 'string' && sc.shop.trim() !== '' ? sc.shop.trim() : null;
  const bindAccount = sc && sc.accountId != null && String(sc.accountId) !== '' ? String(sc.accountId) : null;
  const bindRunId = sc && typeof sc.runId === 'string' && sc.runId !== '' ? sc.runId : null;
  // Raw bytes actually read this run; fed into a deterministic sourceHash so a later mutation
  // can re-verify the SAME store contents (changed / deleted bytes => a different hash => refuse).
  let stateText = null, attemptsText = null;
  let priorClosure = null;
  if (fs.existsSync(stateFile)) {
    let text;
    try { text = fs.readFileSync(stateFile, 'utf8'); }
    catch (_) { return { ok: false, reason: 'proof-state-unreadable' }; }
    stateText = text;
    let raw;
    try { raw = JSON.parse(text); }
    catch (_) { return { ok: false, reason: 'proof-state-unreadable' }; }
    // A PRESENT-but-malformed day-state (JSON null / array / scalar) is NOT evidence of "never
    // published": only a real object with the expected schema may prove absence. Missing file
    // (never created) stays a valid proof; corrupt/malformed must refuse.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'proof-state-malformed' };
    // MANDATORY day-state schema: a present file must carry a REAL businessDate for THIS day and a
    // REAL plans array with well-formed entries. The mere ABSENCE of a known consumption key is
    // never treated as "no consumption" (an unrelated object like {lostState:1} must refuse).
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw.businessDate || ''))) return { ok: false, reason: 'proof-state-malformed' };
    if (String(raw.businessDate) !== date) {
      // S108: a different date is by itself NEVER sufficient proof. A strictly-earlier, fully
      // closed day-state may INDEPENDENTLY prove the CURRENT day's zero publication only after
      // positive structural closure verification (state side now, attempts side below). A
      // future day keeps the original refusal; an unclosed / ambiguous / conflicting old day
      // refuses exactly like the same-day path never releasing on stale labels.
      if (String(raw.businessDate) > date) return { ok: false, reason: 'proof-state-date-mismatch' };
      if (!Array.isArray(raw.plans)) return { ok: false, reason: 'proof-state-malformed' };
      if (raw.plans.some(p => !p || typeof p !== 'object' || Array.isArray(p) || !Number.isInteger(Number(p.planNumber)) || Number(p.planNumber) < 1)) {
        return { ok: false, reason: 'proof-state-malformed' };
      }
      if (raw.confirmationConsumptions !== undefined && !Array.isArray(raw.confirmationConsumptions)) return { ok: false, reason: 'proof-state-malformed' };
      if (raw.manualUiPublicationFacts !== undefined && !Array.isArray(raw.manualUiPublicationFacts)) return { ok: false, reason: 'proof-state-malformed' };
      const pc = provePriorDayStateClosure(raw, date, bindAccount, bindShop);
      if (!pc.ok) return pc;
      priorClosure = pc.closure;
    }
    if (!priorClosure) {
    if (!Array.isArray(raw.plans)) return { ok: false, reason: 'proof-state-malformed' };
    if (raw.plans.some(p => !p || typeof p !== 'object' || Array.isArray(p) || !Number.isInteger(Number(p.planNumber)) || Number(p.planNumber) < 1)) {
      return { ok: false, reason: 'proof-state-malformed' };
    }
    const plans = raw.plans;
    if (raw.confirmationConsumptions !== undefined && !Array.isArray(raw.confirmationConsumptions)) return { ok: false, reason: 'proof-state-malformed' };
    if (raw.manualUiPublicationFacts !== undefined && !Array.isArray(raw.manualUiPublicationFacts)) return { ok: false, reason: 'proof-state-malformed' };
    // S45 scoped boundary: a target plan T may be resumed when every publication/consumption
    // artifact on the day belongs ONLY to an EARLIER plan that already succeeded. An artifact is
    // tolerated iff it is unambiguously bound to a plan number < T that is a confirmed success in
    // `plans`; an artifact bound to T, to a later plan, or UNBOUND/ambiguous (no numeric
    // planNumber) is a real consumption risk and refuses. Unscoped (whole-day) keeps the blanket ban.
    const successPlanNumbers = new Set(plans.filter(p => String(p.status) === 'success').map(p => Number(p.planNumber)));
    const artifactRefusesTarget = (planNo) => {
      if (scopedPlan == null) return true;
      if (!Number.isInteger(planNo)) return true;
      if (planNo === scopedPlan) return true;
      if (planNo < scopedPlan && successPlanNumbers.has(planNo)) return false;
      return true;
    };
    if (raw.firstPublishedPlan != null) {
      const fp = raw.firstPublishedPlan;
      if (typeof fp !== 'object' || Array.isArray(fp) || artifactRefusesTarget(Number(fp.planNumber))) {
        return { ok: false, reason: 'proof-consumption-artifacts-present' };
      }
    }
    const a = raw.active || null;
    if (a != null && (typeof a !== 'object' || Array.isArray(a))) return { ok: false, reason: 'proof-state-malformed' };
    if (a) {
      if (a.frozen || a.confirmationId != null || a.manifestHash != null || a.planId != null || a.nonce != null) {
        if (artifactRefusesTarget(Number(a.planNumber))) return { ok: false, reason: 'proof-consumption-artifacts-present' };
      }
      const st = String(a.status || '');
      if (st && !['pending', 'preparing', 'preparation-stopped'].includes(st) && artifactRefusesTarget(Number(a.planNumber))) {
        return { ok: false, reason: 'proof-unresolved-publication-phase:' + st };
      }
    }
    // A plan record is a consumption artifact if it succeeded OR carries a planId/manifestHash.
    const planConsumed = (p) => !!p && (String(p.status) === 'success' || p.planId != null || p.manifestHash != null);
    if (scopedPlan != null) {
      if (plans.some(p => Number(p.planNumber) === scopedPlan && planConsumed(p))) return { ok: false, reason: 'proof-plans-contain-success' };
    } else if (plans.some(planConsumed)) {
      return { ok: false, reason: 'proof-plans-contain-success' };
    }
    const cc = Array.isArray(raw.confirmationConsumptions) ? raw.confirmationConsumptions : [];
    if (cc.some(r => r && String(r.businessDate || '') === date && (scopedPlan == null || r.planNumber == null || Number(r.planNumber) === scopedPlan))) {
      return { ok: false, reason: 'proof-confirmation-consumption-recorded' };
    }
    const mu = Array.isArray(raw.manualUiPublicationFacts) ? raw.manualUiPublicationFacts : [];
    if (mu.some(r => r && String(r.businessDate || '') === date && (scopedPlan == null || r.planNumber == null || Number(r.planNumber) === scopedPlan))) {
      return { ok: false, reason: 'proof-manual-publication-recorded' };
    }
    } // end same-day (unwrapped prior) checks — identical to the shipped R43/S43 logic
  }
  if (fs.existsSync(attemptsFile)) {
    // Validate the RAW store shape BEFORE trusting guard.loadAttemptsStore (whose ENOENT path
    // silently fills absent maps and would read a malformed present file as "empty first try").
    let rawAttempts;
    try { attemptsText = fs.readFileSync(attemptsFile, 'utf8'); rawAttempts = JSON.parse(attemptsText); }
    catch (_) { return { ok: false, reason: 'proof-attempts-unreadable' }; }
    if (!rawAttempts || typeof rawAttempts !== 'object' || Array.isArray(rawAttempts)) return { ok: false, reason: 'proof-attempts-malformed' };
    for (const mapName of ['consumed', 'finalConsumed', 'reopenConsumed']) {
      const m = rawAttempts[mapName];
      if (m !== undefined && (!m || typeof m !== 'object' || Array.isArray(m))) return { ok: false, reason: 'proof-attempts-malformed' };
    }
    let store;
    try { store = guard.loadAttemptsStore(attemptsFile); }
    catch (_) { return { ok: false, reason: 'proof-attempts-unreadable' }; }
    // A present consume record MUST itself be well-formed: real YYYY-MM-DD businessDate, numeric
    // planNumber, and a recognised status. A record whose scope is missing/invalid is UNKNOWN — it
    // can never be silently dropped as "not for this day/plan" — so any such record refuses.
    const RECOGNIZED_ATTEMPT_STATUS = new Set(['pending', 'dispatched', 'unknown', 'success', 'failed']);
    for (const mapName of ['consumed', 'finalConsumed', 'reopenConsumed']) {
      for (const [cid, rec] of Object.entries(store[mapName] || {})) {
        // loadAttemptsStore also rejects any final/reopen entry for the quarantined CID.
        if (mapName === 'consumed' && rec?.status === 'expired-unresolved' && !priorClosure &&
            scopedPlan && bindShop && separateQuarantine(rec, cid, date, bindAccount, bindRunId)) continue;
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)
          || !/^\d{4}-\d{2}-\d{2}$/.test(String(rec.businessDate || ''))
          || !Number.isInteger(Number(rec.planNumber)) || Number(rec.planNumber) < 1
          || !RECOGNIZED_ATTEMPT_STATUS.has(String(rec.status || ''))) {
          return { ok: false, reason: 'proof-attempt-record-malformed' };
        }
        if (String(rec.businessDate) !== date) continue;
        if (scopedPlan != null && Number(rec.planNumber) !== scopedPlan) continue;
        return { ok: false, reason: 'proof-attempt-record-for-date' };
      }
    }
    if (priorClosure) {
      // S108: the prior-day closure must ALSO close on the attempts side: no current-day trace,
      // no unresolved pending/dispatched/unknown anywhere, the frozen CID success-bound, and
      // every prior-day plan number backed by a success consumption with matching manifest.
      const pa = provePriorDayAttemptsClosure(rawAttempts, priorClosure, date, sc?.[VERIFIED_INITIAL_ONLY_CID]);
      if (!pa.ok) return pa;
    }
  }
  if (priorClosure && attemptsText == null) return { ok: false, reason: 'proof-prior-day-attempts-missing' };
  const proofOut = {
    ok: true,
    proof: {
      method: 'pre-navigation-open-failed', businessDate: date,
      opened: false, stateProven: true, attemptsProven: true,
      shop: bindShop, accountId: bindAccount, planNumber: scopedPlan, runId: bindRunId,
      sourceHash: preOpenSourceHash(stateText, attemptsText),
    },
  };
  // Read-back annotation only — the closure facts stay in the ORIGINAL store (untouched, with
  // every nonce/CID preserved); this never becomes a second state system.
  if (priorClosure) {
    proofOut.proof.priorDayClosure = {
      sourceBusinessDate: priorClosure.sourceBusinessDate,
      planNumbers: priorClosure.planNumbers.slice(),
    };
  }
  return proofOut;
}

// Deterministic content hash of the two stores a zero-publication proof actually read. An absent
// file maps to a distinct sentinel (never conflated with an empty/whitespace file), so a later
// mutation-time re-read that finds CHANGED or DELETED bytes yields a different hash and refuses.
const PRE_OPEN_ABSENT_SENTINEL = '\u0000ABSENT\u0000';
function preOpenSourceHash(stateText, attemptsText) {
  const s = stateText == null ? PRE_OPEN_ABSENT_SENTINEL : ('S:' + stateText);
  const a = attemptsText == null ? PRE_OPEN_ABSENT_SENTINEL : ('A:' + attemptsText);
  return sha256Hex(s + '\u0001' + a);
}

function readStoreTextSafe(file) {
  try { return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null; }
  catch (_) { return undefined; } // unreadable: distinct from absent, so a re-read never falsely matches
}

// Recompute the proof's sourceHash straight from the CURRENT on-disk stores. A caller that must
// re-verify at mutation time under its own lock uses this to detect changed/deleted bytes.
// F1-R2：本地准备恢复还要把**独立发布事实面** published-products.json 与（一般店的）
// shop-identity.json 纳入同一 CAS。额外文件可选：缺省仍是原来两文件哈希（旧路径语义不变）；
// 传入 extraFiles 时，任一文件不可读 → null（拒绝），缺失用独立哨兵（绝不等同空文件）。
function currentPreOpenSourceHash(stateFile, attemptsFile, extraFiles) {
  const s = readStoreTextSafe(stateFile);
  const a = readStoreTextSafe(attemptsFile);
  if (s === undefined || a === undefined) return null;
  const base = preOpenSourceHash(s, a);
  if (!Array.isArray(extraFiles) || extraFiles.length === 0) return base;
  const parts = ['BASE:' + base];
  for (const file of extraFiles) {
    if (typeof file !== 'string' || file === '') return null;
    const text = readStoreTextSafe(file);
    if (text === undefined) return null;
    parts.push('E:' + (text == null ? PRE_OPEN_ABSENT_SENTINEL : text));
  }
  return sha256Hex(parts.join('\u0001'));
}

// Deterministic sha256 (hex) of an entry's recorded reason — the ONLY quantity used to bind a
// release proof to the EXACT scheduler entry it targets (never a bare/reused boolean flag).
function sha256Hex(text) { return crypto.createHash('sha256').update(String(text == null ? '' : text)).digest('hex'); }

function readSchedulerLedgerRaw(ledgerFile) {
  let text;
  try { text = fs.readFileSync(ledgerFile, 'utf8'); }
  catch (_) { return { ok: false, reason: 'release-ledger-unreadable' }; }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (_) { return { ok: false, reason: 'release-ledger-corrupt' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.days || typeof parsed.days !== 'object' || Array.isArray(parsed.days)) {
    return { ok: false, reason: 'release-ledger-corrupt' };
  }
  return { ok: true, ledger: parsed };
}

const PRE_INITIAL_POLICY_CANCEL_REASON = 'scheduled-policy-drift-before-initial:policy-disabled-or-not-autoconfirmed';
function provePreInitialPolicyCancelState(stateFile, attemptsFile, businessDate, scope) {
  const date = String(businessDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, reason: 'policy-cancel-date-invalid' };
  const sc = scope && typeof scope === 'object' ? scope : {};
  const planNumber = Number(sc.planNumber);
  if (!Number.isInteger(planNumber) || planNumber < 1) return { ok: false, reason: 'policy-cancel-plan-invalid' };
  const shop = String(sc.shop || '').trim();
  const account = sc.accountId == null || String(sc.accountId) === '' ? null : String(sc.accountId);
  let stateText = null, attemptsText = null;
  try {
    if (!fs.existsSync(stateFile)) return { ok: false, reason: 'policy-cancel-state-missing' };
    stateText = fs.readFileSync(stateFile, 'utf8');
    if (!fs.existsSync(attemptsFile)) return { ok: false, reason: 'policy-cancel-attempts-missing' };
    attemptsText = fs.readFileSync(attemptsFile, 'utf8');
  } catch (_) { return { ok: false, reason: 'policy-cancel-state-unreadable' }; }
  let raw = null, attempts = null;
  try { raw = JSON.parse(stateText); attempts = JSON.parse(attemptsText); }
  catch (_) { return { ok: false, reason: 'policy-cancel-state-unreadable' }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'policy-cancel-state-malformed' };
  if (String(raw.businessDate || '') !== date) return { ok: false, reason: 'policy-cancel-date-mismatch' };
  if (raw.unknown === true || raw.pending === true) return { ok: false, reason: 'policy-cancel-day-unresolved' };
  if (!Array.isArray(raw.plans) || raw.plans.length !== 0) return { ok: false, reason: 'policy-cancel-plans-not-empty' };
  if (!Array.isArray(raw.confirmationConsumptions)) return { ok: false, reason: 'policy-cancel-state-malformed' };
  if (raw.confirmationConsumptions.some(r => r && String(r.businessDate || '') === date)) {
    return { ok: false, reason: 'policy-cancel-confirmation-consumed' };
  }
  if (raw.manualUiPublicationFacts !== undefined
    && (!Array.isArray(raw.manualUiPublicationFacts)
      || raw.manualUiPublicationFacts.some(r => r && String(r.businessDate || '') === date))) {
    return { ok: false, reason: 'policy-cancel-manual-publication-present' };
  }
  if (raw.firstPublishedPlan != null) return { ok: false, reason: 'policy-cancel-first-published-present' };
  const a = raw.active;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, reason: 'policy-cancel-active-malformed' };
  if (String(a.status || '') !== 'preparation-stopped') return { ok: false, reason: 'policy-cancel-active-not-preparation-stopped' };
  if (Number(a.planNumber) !== planNumber) return { ok: false, reason: 'policy-cancel-plan-mismatch' };
  if (String(a.reason || '') !== PRE_INITIAL_POLICY_CANCEL_REASON) return { ok: false, reason: 'policy-cancel-reason-mismatch' };
  if (a.frozen || a.confirmationId != null || a.manifestHash != null || a.planId != null
    || a.nonce != null || (a.runId != null && String(a.runId) !== '')) {
    return { ok: false, reason: 'policy-cancel-artifacts-present' };
  }
  if (a.businessDate != null && String(a.businessDate) !== date) return { ok: false, reason: 'policy-cancel-active-date-mismatch' };
  if (a.accountId != null && String(a.accountId) !== '' && account !== null && String(a.accountId) !== account) {
    return { ok: false, reason: 'policy-cancel-account-mismatch' };
  }
  if (a.shop != null && String(a.shop).trim() !== '' && shop !== '' && String(a.shop).trim() !== shop) {
    return { ok: false, reason: 'policy-cancel-shop-mismatch' };
  }
  if (!attempts || typeof attempts !== 'object' || Array.isArray(attempts)) return { ok: false, reason: 'policy-cancel-attempts-malformed' };
  const RECOGNIZED = new Set(['pending', 'dispatched', 'unknown', 'success', 'failed']);
  for (const mapName of ['consumed', 'finalConsumed', 'reopenConsumed']) {
    const m = attempts[mapName];
    // S127: `consumed` is the guard store's REQUIRED map; `finalConsumed` / `reopenConsumed` are
    // optional and a legitimate legacy store simply omits the ones it never used (guard's own
    // loader treats an absent optional map as an empty store). Only an ABSENT optional map is
    // read as empty here; null / array / scalar stays malformed, and `consumed` staying absent
    // stays malformed. This is a read-only proof: nothing is ever written back to the source.
    if (m === undefined && mapName !== 'consumed') continue;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return { ok: false, reason: 'policy-cancel-attempts-malformed' };
    for (const rec of Object.values(m)) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)
        || !/^\d{4}-\d{2}-\d{2}$/.test(String(rec.businessDate || ''))
        || !Number.isInteger(Number(rec.planNumber)) || Number(rec.planNumber) < 1
        || !RECOGNIZED.has(String(rec.status || ''))) {
        return { ok: false, reason: 'policy-cancel-attempt-record-malformed' };
      }
      if (String(rec.businessDate) === date) return { ok: false, reason: 'policy-cancel-attempt-record-for-date' };
    }
  }
  return {
    ok: true,
    proof: {
      method: 'pre-initial-policy-cancel', businessDate: date, shop, planNumber,
      accountId: account, stateActiveStatus: 'preparation-stopped',
      stateReasonHash: sha256Hex(PRE_INITIAL_POLICY_CANCEL_REASON),
      sourceHash: preOpenSourceHash(stateText, attemptsText),
      zeroConsumptionProof: {
        initialConsumptions: 0, finalConsumptions: 0, reopenConsumptions: 0,
        manualUnresolved: 0, plansContainsNumber: false, confirmationConsumptionsRecorded: false,
      },
    },
  };
}

// The ONLY supported way to release a per-day terminal `failed`/`blocked` scheduler entry for
// the CURRENT business day without a raw ledger edit. A valid proof binds:
//   (a) the EXACT current ledger entry (shop + date + plan + record status + entry status +
//       sha256 of the entry's own recorded reason), and
//   (b) an independent fresh zero-publication re-proof at the SAME shop/date/plan scope
//       (proveNoPublicationPreOpen with that exact plan scope).
// It never splices a different reason/fact, never another shop/date/plan, never an unauthenticated
// or arbitrary claim: unknown/frozen/consumed/in-progress entries are structurally rejected.
function proveSchedulerReleaseProof(ledgerFile, statePaths, spec) {
  const s = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {};
  const businessDate = String(s.businessDate || '');
  const shop = String(s.shop || '').trim();
  const planNumber = s.planNumber;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) return { ok: false, reason: 'release-date-invalid' };
  if (!shop) return { ok: false, reason: 'release-shop-missing' };
  if (!Number.isInteger(planNumber) || planNumber < 1) return { ok: false, reason: 'release-plan-invalid' };
  if (!statePaths || !statePaths.stateFile || !statePaths.attemptsFile) return { ok: false, reason: 'release-state-paths-missing' };
  const led = readSchedulerLedgerRaw(ledgerFile);
  if (!led.ok) return led;
  const day = led.ledger.days[businessDate];
  const rec = day && day.shops && day.shops[shop];
  if (!rec || typeof rec !== 'object') return { ok: false, reason: 'release-no-current-entry' };
  const entry = rec.entries && rec.entries[String(planNumber)];
  if (!entry || typeof entry !== 'object') return { ok: false, reason: 'release-no-current-entry' };
  // S56: failed-permanent is releasable ONLY when the bound entry is exactly preparation-stopped
  // (3 proven preparation stops, zero publication) — all other failed-permanent shapes stay sealed.
  // S57: one further zero-publication shape — entry 'unsubmitted' whose recorded reason is a
  // scheduler pre-navigation open failure AND whose OWN durable retryHistory carries a matching
  // record (same planNumber + exact reason + proof.method 'pre-navigation-open-failed'). The bare
  // 'unsubmitted' label or an arbitrary error string never suffices; the history binding is
  // re-verified at mutation time in applySchedulerReleaseToRecord.
  let entryProvenanceMethod = null;
  let policyCancelProof = null;
  const priorReadbackGate = rec.status === 'unknown' && entry.status === 'unknown'
    && entry.reason === 'read-only-recovery-required';
  if (priorReadbackGate) {
    if (planNumber !== 1 || rec.plans !== 0 || Object.keys(rec.entries).join(',') !== '1'
      || entry.planNumber !== 1 || rec.error !== 'unknown:' + entry.reason
      || !Number.isFinite(Date.parse(entry.at)) || wf.shanghaiDate(Date.parse(entry.at)) !== businessDate
      || entry.runId != null || entry.startedAt != null
      || [entry, rec].some(x => ['confirmationId', 'planId', 'manifestHash', 'nonce', 'frozen']
        .some(k => x[k] != null))
      || !/^\d{6,24}$/.test(String(s.accountId || ''))) {
      return { ok: false, reason: 'release-prior-readback-entry-unbound' };
    }
    entryProvenanceMethod = 'prior-day-readback-closed';
  }
  if (rec.status === 'failed-permanent' && entry.status === 'unsubmitted') {
    const entryReasonText = typeof entry.reason === 'string' ? entry.reason : '';
    if (!entryReasonText.startsWith('scheduled-pre-navigation-open-failed:')) {
      return { ok: false, reason: 'release-entry-not-prepublication:' + entry.status };
    }
    const history = Array.isArray(rec.retryHistory) ? rec.retryHistory : [];
    const proven = history.some((h) => h && typeof h === 'object'
      && Number(h.planNumber) === planNumber
      && h.reason === entryReasonText
      && h.proof && typeof h.proof === 'object' && !Array.isArray(h.proof)
      && h.proof.method === 'pre-navigation-open-failed');
    if (!proven) return { ok: false, reason: 'release-entry-provenance-unbound' };
    entryProvenanceMethod = 'pre-navigation-open-failed';
  }
  // S126: the EXACT legacy pre-initial policy-cancel unknown shape. Everything here is strict:
  // record unknown/plans 0, exactly one entry '1' unknown with the exact cancel reason, rec.error
  // equal to 'unknown:'+reason, no entry/rec artifacts, and an independent fresh day-state proof
  // (preparation-stopped plan 1, no runId/frozen/CID/nonce, zero plans/consumed attempts).
  if (rec.status === 'unknown' && entry.status === 'unknown' && !priorReadbackGate) {
    if (Number(planNumber) !== 1) return { ok: false, reason: 'release-policy-cancel-plan-not-first' };
    if (Number(rec.plans) !== 0) return { ok: false, reason: 'release-policy-cancel-plans-not-zero' };
    if (!rec.entries || typeof rec.entries !== 'object' || Array.isArray(rec.entries)) return { ok: false, reason: 'release-policy-cancel-entries-malformed' };
    const keys = Object.keys(rec.entries);
    if (keys.length !== 1 || keys[0] !== '1') return { ok: false, reason: 'release-policy-cancel-entry-not-unique' };
    if (Number(entry.planNumber) !== 1) return { ok: false, reason: 'release-policy-cancel-entry-plan-mismatch' };
    if (String(entry.reason || '') !== PRE_INITIAL_POLICY_CANCEL_REASON) return { ok: false, reason: 'release-policy-cancel-reason-mismatch' };
    if (String(rec.error || '') !== 'unknown:' + PRE_INITIAL_POLICY_CANCEL_REASON) return { ok: false, reason: 'release-policy-cancel-error-mismatch' };
    if (entry.confirmationId != null || entry.planId != null || entry.manifestHash != null
      || entry.nonce != null || entry.frozen) return { ok: false, reason: 'release-policy-cancel-entry-artifacts' };
    if (rec.confirmationId != null || rec.frozen || rec.nonce != null) return { ok: false, reason: 'release-policy-cancel-record-artifacts' };
    const st = provePreInitialPolicyCancelState(statePaths.stateFile, statePaths.attemptsFile, businessDate, {
      planNumber, accountId: s.accountId, shop,
    });
    if (!st.ok) return { ok: false, reason: st.reason };
    if (st.proof.stateReasonHash !== sha256Hex(entry.reason)) return { ok: false, reason: 'release-policy-cancel-entry-source-mismatch' };
    policyCancelProof = st.proof;
    entryProvenanceMethod = 'pre-initial-policy-cancel';
  }
  const policyCancel = entryProvenanceMethod === 'pre-initial-policy-cancel';
  if (!priorReadbackGate && !policyCancel && rec.status !== 'failed' && rec.status !== 'blocked' && !(rec.status === 'failed-permanent' && (entry.status === 'preparation-stopped' || entry.status === 'unsubmitted'))) return { ok: false, reason: 'release-record-not-terminal-failure:' + String(rec.status) };
  if (!priorReadbackGate && !policyCancel && entry.status !== 'failed' && entry.status !== 'preparation-stopped' && entry.status !== 'unsubmitted') return { ok: false, reason: 'release-entry-not-prepublication:' + String(entry.status) };
  const extraFiles = Array.isArray(s.sourceExtraFiles) ? s.sourceExtraFiles : [];
  const { stateFile, attemptsFile } = statePaths;
  const sourceHash = currentPreOpenSourceHash(stateFile, attemptsFile, extraFiles);
  let verifiedInitialOnlyCid;
  if (priorReadbackGate) {
    if (!statePaths.publishedFile || !extraFiles.includes(statePaths.publishedFile)) {
      return { ok: false, reason: 'release-prior-readback-source-missing' };
    }
    let raw, published;
    try {
      raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      published = JSON.parse(fs.readFileSync(statePaths.publishedFile, 'utf8'));
    } catch (_) { return { ok: false, reason: 'release-prior-readback-source-unreadable' }; }
    const active = raw?.active;
    const matching = Array.isArray(published?.plans) ? published.plans.filter(p => p?.planId === active?.planId) : [];
    const ids = new Set(Array.isArray(published?.publishedIds) ? published.publishedIds.map(String) : []);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw?.businessDate || '')) || raw.businessDate >= businessDate
      || active?.recoveredBy !== 'scheduled-readback-recovery' || active.actionTaken !== false
      || active.authorizedBy !== 'recurring-user-policy' || !/^\d{12,20}$/.test(String(active.planId || ''))
      || matching.length !== 1 || matching[0].date !== raw.businessDate
      || !Array.isArray(raw.plans) || !raw.plans.some(p => p?.planId === active.planId && Number(p.planNumber) === Number(active.planNumber)
        && p.manifestHash === active.frozen?.manifestHash)
      || !Array.isArray(active.frozen?.productIds) || !active.frozen.productIds.length
      || !active.frozen.productIds.every(id => ids.has(String(id)))) {
      return { ok: false, reason: 'release-prior-readback-not-durable' };
    }
    if (active.recoveredFrom === 'unknown-or-new-final-dialog' && active.planNumber === 1 && raw.plans.length === 1) {
      verifiedInitialOnlyCid = active.frozen.confirmationId;
    }
  }
  const pub = proveNoPublicationPreOpen(stateFile, attemptsFile, businessDate, {
    planNumber, accountId: s.accountId, shop: s.publisherShop || shop, [VERIFIED_INITIAL_ONLY_CID]: verifiedInitialOnlyCid,
  });
  if (!pub.ok) return { ok: false, reason: pub.reason };
  if (priorReadbackGate && !pub.proof.priorDayClosure) return { ok: false, reason: 'release-prior-readback-source-missing' };
  if (statePaths.publishedFile && extraFiles.includes(statePaths.publishedFile)) {
    const raw = readStoreTextSafe(stateFile);
    let plans;
    try { plans = raw === null ? [] : JSON.parse(raw).plans; }
    catch (_) { return { ok: false, reason: 'release-state-unreadable' }; }
    const published = proveLocalPublishedStoreClean(statePaths.publishedFile, businessDate, null, planNumber, plans);
    if (!published.ok) return published;
  }
  if (sourceHash === null || sourceHash !== currentPreOpenSourceHash(stateFile, attemptsFile, extraFiles)
    || pub.proof.sourceHash !== currentPreOpenSourceHash(stateFile, attemptsFile)) {
    return { ok: false, reason: 'release-source-drift' };
  }
  if (policyCancel && String(pub.proof.sourceHash) !== String(policyCancelProof.sourceHash)) {
    return { ok: false, reason: 'release-policy-cancel-source-drift' };
  }
  // Bind the entry's OWN recorded runId when it carries one; a legacy entry (no runId) stays null
  // — we never invent or splice a runId from an unrelated closure.
  const entryRunId = (typeof entry.runId === 'string' && entry.runId)
    ? entry.runId
    : ((typeof entry.preparationRunId === 'string' && entry.preparationRunId) ? entry.preparationRunId : null);
  const proof = {
    status: 'scheduler-release-prepublication',
    method: 'scheduler-release-prepublication',
    businessDate, shop, planNumber,
    accountId: s.accountId == null ? null : String(s.accountId),
    recStatus: String(rec.status),
    entryStatus: String(entry.status),
    entryReasonHash: sha256Hex(entry.reason),
    entryAt: entry.at != null ? String(entry.at) : null,
    entryRunId,
    // S57: only set (and only trusted) for the failed-permanent / unsubmitted pre-navigation
    // shape proven above from the record's OWN durable retry history.
    entryProvenanceMethod,
    // S126: only set for the exact legacy pre-initial policy-cancel unknown shape, carrying the
    // independent fresh day-state proof (not just the error string / 6-zero booleans).
    policyCancelProof,
    ...(priorReadbackGate ? { priorReadbackDate: pub.proof.priorDayClosure.sourceBusinessDate } : {}),
    // Fresh-source re-read anchors: the mutation-time releaser recomputes the source hash from
    // these exact bound paths and refuses on any changed / deleted bytes.
    sourceHash,
    sourceExtraFiles: extraFiles,
    sourceStateFile: statePaths.stateFile,
    sourceAttemptsFile: statePaths.attemptsFile,
    publicationProof: pub.proof,
  };
  return { ok: true, proof };
}

// 严格零消费证明判据：六个字段必须恰好为规定值。缺字段/其它值/非对象一律不算证明——
// 恢复入口与账本释放只认这个结构，绝不凭 status 文字或任意异常原因收口。
function strictZeroConsumptionProof(p) {
  return !!p && typeof p === 'object' && !Array.isArray(p)
    && p.initialConsumptions === 0 && p.finalConsumptions === 0 && p.reopenConsumptions === 0
    && p.manualUnresolved === 0 && p.plansContainsNumber === false && p.confirmationConsumptionsRecorded === false;
}

// Durable, data-preserving close: re-loads BOTH files fresh (absence/corruption = refuse),// re-proves zero consumption under the caller's lock, appends one bounded
// preparationClosureFacts record and flips active preparing → preparation-stopped.
// Nothing else is touched: plans / lastSelected / attempted / cursor / hints / history and the
// attempts store are all preserved verbatim. Idempotent by runId + businessDate.
function applyProvenPreparationClose(stateFile, attemptsFile, businessDate, closure, opts) {
  const o = opts || {};
  const now = typeof o.nowMs === 'function' ? o.nowMs() : Date.now();
  let raw;
  try { raw = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch (error) { return { closed: false, reason: 'preparation-close-state-unreadable:' + scheduledErrorText(error) }; }
  // R42 scope(S9/S10)：**任何**调用方（只读恢复与 scheduled-run-catch 一视同仁）都必须确认
  // attempts 文件确实存在才可收口——guard loader 的 ENOENT→空 store 是"首次尝试"的全局初始
  // 语义，不得改、也不新增任何存储初始化机制；但准备收口证明绝不把"文件缺失/被删"当作
  // 零消费证据。缺失即拒绝（保持原 preparing/unknown），损坏仍由严格 schema 校验拒绝。
  if (!fs.existsSync(attemptsFile)) {
    return { closed: false, reason: 'preparation-close-attempts-file-missing' };
  }
  let attempts;
  if (typeof o.attemptsLoader === 'function') {
    // F1-R2：本地准备恢复传入严格 reader（三表必须原始存在且为对象）。旧调用方不传，
    // 仍走 guard.loadAttemptsStore 的既有语义，R127 等路径不受影响。
    const loaded = o.attemptsLoader(attemptsFile);
    if (!loaded || loaded.ok !== true) {
      return { closed: false, reason: String((loaded && loaded.reason) || 'preparation-close-attempts-unreadable') };
    }
    attempts = loaded.attempts;
  } else {
    try { attempts = guard.loadAttemptsStore(attemptsFile); }
    catch (error) { return { closed: false, reason: 'preparation-close-attempts-unreadable:' + scheduledErrorText(error) }; }
  }
  const chk = provePreparationZeroConsumption(raw, attempts, businessDate);
  if (!chk.ok) return { closed: false, reason: 'preparation-close-recheck-failed:' + chk.reason };
  // F1-R3：本地恢复路径可传入**写前**严格复验（可选）。它在状态真正落盘之前重读全部证明面
  // （state/attempts/published/identity 字节 + 严格三表 + 发布事实 + 消费面），与已证明快照
  // 不一致就拒绝——绝不允许"先写 state 再回读哈希"这种伪 CAS。旧调用方不传，默认行为与
  // R127 等既有语义完全不变。
  if (typeof o.preWriteCheck === 'function') {
    let pre;
    try { pre = o.preWriteCheck(); }
    catch (error) { return { closed: false, reason: 'preparation-close-pre-write-check-failed:' + scheduledErrorText(error) }; }
    if (!pre || pre.ok !== true) {
      return { closed: false, reason: String((pre && pre.reason) || 'preparation-close-pre-write-check-refused') };
    }
  }
  const fact = {
    status: 'preparationClosed', phase: 'preparing',
    reason: String(closure.reason || (raw.active && raw.active.reason) || 'preparing-exception'),
    source: String(closure.source || 'read-only-recovery'),
    runId: chk.runId, planNumber: chk.planNumber, businessDate: String(businessDate),
    shop: String(closure.shop || ''), accountId: String(closure.accountId == null ? '' : closure.accountId),
    zeroConsumptionProof: chk.proof, closedAt: new Date(now).toISOString(),
  };
  raw.preparationClosureFacts = Array.isArray(raw.preparationClosureFacts) ? raw.preparationClosureFacts.slice(-9) : [];
  if (!raw.preparationClosureFacts.some(f => f && String(f.runId) === fact.runId && String(f.businessDate) === fact.businessDate)) {
    raw.preparationClosureFacts.push(fact);
  }
  raw.active = {
    status: 'preparation-stopped', planNumber: chk.planNumber, runId: chk.runId, businessDate: String(businessDate),
    originalPhase: 'preparing', reason: fact.reason, source: fact.source, closedAt: fact.closedAt,
  };
  atomicWrite(stateFile, raw);
  return { closed: true, fact };
}

// ── F1：排程遗留 preparing 的**本地**准备恢复（无浏览器、无 Cookie、纯文件）────────────
// 真实故障（2026-10-18 瑾漂亮）：进程在 preparing 相位被杀，scheduler 侧只留下
// entries[1].status=in-progress，tick 直接终态 unknown 后再也不派发；而 publisher 侧
// active 仍是 preparing（runId=plan-scheduler-<date>-<16hex>），既有的
// recoverShopDayReadback 先 openShop/直播身份，Cookie 失效时永远走不到它的 preparing 收口
// 分支。本入口不打开浏览器、不读任何 Cookie/账号配置，只做两件事：
//   1) 复用既有**严格零消费正面证明** provePreparationZeroConsumption（同店同日同份号、
//      排程 origin、无 frozen/CID/manifest/planId/nonce、plans/confirmationConsumptions 无
//      本份、attempts 三表无本 runId/同日同份、无手动未决、无日 unknown/pending 旗标）；
//   2) 复用既有**耐久收口** applyProvenPreparationClose（锁内新鲜重读两文件后再证明一次，
//      保留 plans/attempts/history 原样，只把 active 翻成 preparation-stopped 并追加
//      preparationClosureFacts）。
// 缺失/损坏/错型文件一律不可知（绝不当成"零消费"）；startedAt 很旧或进程消失本身**不是**
// 证据，绝不据此清状态。身份解析只接受：一般店自己的 shop-identity.json（唯一、同名同账户）；
// legacy 默认根只由 wf.BUSINESS 现有默认 profile 精确绑定——绝不猜第一个目录、绝不硬编码店名。
// 公开的 publisherStatePaths 仍是 ROOT-only 两参数权威，本入口只经内部 scheduledStatePaths。
// 同一店名的隔离目录前缀扫描（只读）。用于两件事：账户未知时的唯一候选定位，以及
// legacy 默认根绑定前的歧义/冲突检查（同名隔离目录存在即拒绝，绝不猜第一个目录）。
function scanSameNameShopStateDirs(shop, root) {
  const base = path.join(root, 'shop-state');
  let names = [];
  try { names = fs.existsSync(base) ? fs.readdirSync(base) : []; }
  catch (error) { return { ok: false, reason: 'local-recovery-state-root-unreadable' }; }
  const prefix = shopProfile.shopSlug({ shop }).replace(/__pending$/, '') + '__';
  return { ok: true, names: names.filter(name => name.startsWith(prefix)) };
}

// legacy 扁平根内的显式身份元数据（若存在）必须与默认 profile 完全一致；冲突即拒绝。
// 默认 profile 只来自 wf.BUSINESS，不硬编码店名/账户，也不要求用户补 accountId。
function legacyRootIdentityConflict(root, legacyProfile, shop) {
  const identityFile = path.join(root, 'shop-identity.json');
  if (!fs.existsSync(identityFile)) return { ok: true };
  let identity;
  try { identity = JSON.parse(fs.readFileSync(identityFile, 'utf8')); }
  catch (error) { return { ok: false, reason: 'local-recovery-legacy-identity-corrupt' }; }
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    return { ok: false, reason: 'local-recovery-legacy-identity-malformed' };
  }
  if (String(identity.shop || '') !== String(shop)) {
    return { ok: false, reason: 'local-recovery-legacy-identity-shop-conflict' };
  }
  if (String(identity.accountId == null ? '' : identity.accountId) !== String(legacyProfile.accountId)) {
    return { ok: false, reason: 'local-recovery-legacy-identity-account-conflict' };
  }
  return { ok: true };
}

function resolveLocalPreparationState(shop, accountId, stateRoot) {
  const root = stateRoot || ROOT;
  let legacyProfile;
  try { legacyProfile = shopProfile.profileFromBusiness(wf.BUSINESS); }
  catch (error) { return { ok: false, reason: 'local-recovery-legacy-profile-invalid' }; }
  const isLegacyShop = String(shop) === String(legacyProfile.shop);
  const scan = scanSameNameShopStateDirs(shop, root);
  if (!scan.ok) return scan;
  if (accountId !== null) {
    if (isLegacyShop && String(accountId) === String(legacyProfile.accountId)) {
      // legacy 根只在"没有任何同名隔离目录"时才是唯一权威；存在同名隔离目录即视为歧义，
      // 因为无法从目录名/店名证明哪一份才是本店当日的真实状态。
      if (scan.names.length > 0) {
        return { ok: false, reason: 'local-recovery-legacy-isolated-dir-present:' + scan.names[0] };
      }
      const conflict = legacyRootIdentityConflict(root, legacyProfile, shop);
      if (!conflict.ok) return conflict;
      return { ok: true, legacy: true, accountId: String(accountId), paths: scheduledStatePaths(legacyProfile, true, root), identityFile: path.join(root, 'shop-identity.json') };
    }
    const profile = shopProfile.buildShopProfile({ shop, accountId, creationPath: wf.BUSINESS.creationPath });
    const paths = scheduledStatePaths(profile, false, root);
    if (!fs.existsSync(paths.dir)) {
      return { ok: true, legacy: false, absent: true, accountId, paths, reason: 'local-recovery-state-dir-missing' };
    }
    const identityFile = path.join(paths.dir, 'shop-identity.json');
    if (!fs.existsSync(identityFile)) return { ok: false, reason: 'local-recovery-identity-file-missing' };
    let identity;
    try { identity = JSON.parse(fs.readFileSync(identityFile, 'utf8')); }
    catch (error) { return { ok: false, reason: 'local-recovery-identity-file-corrupt' }; }
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return { ok: false, reason: 'local-recovery-identity-file-malformed' };
    const identityAccount = identity.accountId == null ? '' : String(identity.accountId);
    if (!/^\d{6,24}$/.test(identityAccount)) return { ok: false, reason: 'local-recovery-identity-account-invalid' };
    const same = shopProfile.assertSameShopIdentity({ shop, accountId }, { shop: identity.shop, accountId: identityAccount });
    if (!same.ok) return { ok: false, reason: 'local-recovery-identity-conflict:' + same.reason };
    return { ok: true, legacy: false, accountId: identityAccount, paths, identityFile };
  }
  // 账户未知（生产 legacy 店配置 accountId=null，用户无需额外补账户）：只有店名与
  // wf.BUSINESS 默认 profile **精确相等**时才绑定 legacy 扁平根，并使用该 profile 已冻结的
  // 可信账户作为身份；任何同名隔离目录/根内身份元数据冲突一律拒绝。
  if (isLegacyShop) {
    if (scan.names.length > 0) {
      return { ok: false, reason: 'local-recovery-legacy-isolated-dir-present:' + scan.names[0] };
    }
    const conflict = legacyRootIdentityConflict(root, legacyProfile, shop);
    if (!conflict.ok) return conflict;
    return { ok: true, legacy: true, accountId: String(legacyProfile.accountId), paths: scheduledStatePaths(legacyProfile, true, root), identityFile: path.join(root, 'shop-identity.json') };
  }
  // 一般店账户未知：只按本店 own 的 shop-identity.json（目录名前缀 + 店名精确 + 合法账户）定位。
  // 前缀命中但 identity 缺失/损坏/店名冲突/账户非法 → 一律不可知；多候选 → 拒绝（绝不猜第一家）。
  const candidates = [];
  for (const name of scan.names) {
    const dir = path.join(root, 'shop-state', name);
    const identityFile = path.join(dir, 'shop-identity.json');
    if (!fs.existsSync(identityFile)) return { ok: false, reason: 'local-recovery-identity-file-missing:' + name };
    let identity;
    try { identity = JSON.parse(fs.readFileSync(identityFile, 'utf8')); }
    catch (error) { return { ok: false, reason: 'local-recovery-identity-file-corrupt:' + name }; }
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return { ok: false, reason: 'local-recovery-identity-file-malformed:' + name };
    if (String(identity.shop || '') !== shop) return { ok: false, reason: 'local-recovery-identity-shop-conflict:' + name };
    const account = identity.accountId == null ? '' : String(identity.accountId);
    if (!/^\d{6,24}$/.test(account)) return { ok: false, reason: 'local-recovery-identity-account-invalid:' + name };
    candidates.push({ dir, account, identityFile });
  }
  if (candidates.length > 1) return { ok: false, reason: 'local-recovery-identity-ambiguous:' + candidates.length };
  if (candidates.length === 0) return { ok: true, legacy: false, absent: true, accountId: null, paths: null, reason: 'local-recovery-no-shop-state' };
  const only = candidates[0];
  const profile = shopProfile.buildShopProfile({ shop, accountId: only.account, creationPath: wf.BUSINESS.creationPath });
  return { ok: true, legacy: false, accountId: only.account, paths: scheduledStatePaths(profile, false, root), identityFile: only.identityFile };
}

function resolvePublisherStatePaths(shopLike, stateRoot) {
  const shop = String(shopLike?.shop || shopLike?.name || '').trim();
  if (!shop) return { ok: false, reason: 'local-recovery-shop-missing' };
  const accountId = shopLike?.accountId == null || shopLike.accountId === '' ? null : String(shopLike.accountId);
  const resolved = resolveLocalPreparationState(shop, accountId, stateRoot);
  if (!resolved.ok || !resolved.paths) return resolved;
  return { ...resolved, sourceExtraFiles: [resolved.paths.publishedFile, resolved.identityFile].filter(Boolean) };
}

function nextBusinessDate(date) {
  const midnight = new Date(date + 'T00:00:00Z');
  midnight.setUTCDate(midnight.getUTCDate() + 1);
  return midnight.toISOString().slice(0, 10);
}

function recordCatalogEnd(paths, business, businessDate, page) {
  if (!Number.isInteger(page) || page < 1) throw new Error('catalog-end-page-invalid');
  const restDate = nextBusinessDate(businessDate);
  const fact = { shop: business.shop, accountId: business.accountId, businessDate, restDate, page };
  atomicWrite(path.join(paths.dir, 'catalog-rest-days', restDate + '.json'), fact);
  return fact;
}

function readCatalogRest(shopLike, date, stateRoot) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('catalog-rest-date-invalid');
  const scoped = resolvePublisherStatePaths(shopLike, stateRoot);
  if (!scoped.ok) throw new Error(scoped.reason);
  if (!scoped.paths) return null;
  const file = path.join(scoped.paths.dir, 'catalog-rest-days', date + '.json');
  let fact;
  try { fact = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (fact.restDate !== date || nextBusinessDate(fact.businessDate) !== date
    || fact.shop !== (shopLike.shop || shopLike.name) || fact.accountId !== scoped.accountId
    || !Number.isInteger(fact.page) || fact.page < 1) throw new Error('catalog-rest-invalid');
  return fact;
}

async function recoverLocalPreparationClose(shopLike, businessDate, opts) {
  const o = opts || {};
  const nowMs = typeof o.nowMs === 'function' ? o.nowMs : () => Date.now();
  const shop = String((shopLike && (shopLike.shop || shopLike.name)) || '').trim();
  const date = String(businessDate || '');
  if (!shop) return { ok: false, status: 'failed', reason: 'local-recovery-shop-missing', shop, businessDate: date };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, status: 'failed', reason: 'local-recovery-business-date-invalid', shop, businessDate: date };
  const stateRoot = o.stateRoot || ROOT;
  const cfgAccount = shopLike && shopLike.accountId != null && String(shopLike.accountId) !== '' ? String(shopLike.accountId) : null;
  let resolved;
  try { resolved = resolveLocalPreparationState(shop, cfgAccount, stateRoot); }
  catch (error) { return { ok: false, status: 'failed', reason: 'local-recovery-identity-resolution-failed:' + scheduledErrorText(error), shop, businessDate: date }; }
  if (!resolved.ok) return { ok: false, status: 'refused', reason: resolved.reason, shop, businessDate: date, accountId: cfgAccount };
  if (resolved.absent) {
    return { ok: true, status: 'nothingToRecover', reason: resolved.reason, shop, businessDate: date, accountId: resolved.accountId, legacy: resolved.legacy };
  }
  const paths = resolved.paths;
  const accountId = resolved.accountId;
  // CAS 覆盖：状态 + attempts + 独立发布事实面 +（一般店的）identity 字节。任何一项在收口后
  // 被改写/删除，sourceHash 都会变化，账本侧拒绝映射。
  const extraFiles = [paths.publishedFile];
  if (resolved.identityFile) extraFiles.push(resolved.identityFile);
  const bind = (extra) => Object.assign({
    shop, businessDate: date, accountId, legacy: resolved.legacy,
    stateFile: paths.stateFile, attemptsFile: paths.attemptsFile, publishedFile: paths.publishedFile,
    sourceExtraFiles: extraFiles.slice(),
  }, extra || {});
  if (!fs.existsSync(paths.stateFile)) return bind({ ok: true, status: 'nothingToRecover', reason: 'local-recovery-state-file-missing' });
  let releaseLock = null;
  try { releaseLock = acquireLock(paths.lockFile); }
  catch (error) {
    const text = scheduledErrorText(error);
    const busy = /publisher-lock-owner-active|publisher-lock-recovery-in-progress|publisher-lock-recovery-race|publisher-lock-owner-changed|publisher-lock-owner-unknown|invalid-lock-record/.test(text);
    // 锁忙=真实 publisher worker 在途：不抢占、不删除、零改写，交给后续 tick。
    return bind({ ok: false, status: busy ? 'locked' : 'failed', reason: 'local-recovery-publisher-lock-' + (busy ? 'busy:' : 'acquire-failed:') + text });
  }
  try {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')); }
    catch (error) { return bind({ ok: false, status: 'refused', reason: 'local-recovery-state-unreadable:' + scheduledErrorText(error) }); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bind({ ok: false, status: 'refused', reason: 'local-recovery-state-malformed' });
    // 根内显式元数据（若存在）必须与解析出的可信身份一致，冲突即拒绝（绝不借用其它店状态）。
    if (raw.shop != null && String(raw.shop) !== shop) {
      return bind({ ok: false, status: 'refused', reason: 'local-recovery-state-shop-conflict' });
    }
    if (raw.accountId != null && String(raw.accountId) !== String(accountId)) {
      return bind({ ok: false, status: 'refused', reason: 'local-recovery-state-account-conflict' });
    }
    if (String(raw.businessDate || '') !== date) {
      return bind({ ok: true, status: 'unknown', reason: 'local-recovery-state-business-date-mismatch:' + String(raw.businessDate || '') });
    }
    const a = raw.active;
    if (!a || typeof a !== 'object' || Array.isArray(a)) return bind({ ok: true, status: 'nothingToRecover', reason: 'local-recovery-no-active' });
    // 幂等：publisher 已耐久收口（前次本地恢复/正式 catch 写入）。D：不能只凭"最后一条 fact"
    // 直接复用——必须把 active 的 runId/业务日/份号与**唯一**耐久 fact 精确匹配，并重新核对
    // 三表/发布/确认/手动/日旗标是否有新增消费；任何新增/损坏/被改都拒绝，零再改写。
    if (a.status === 'preparation-stopped') {
      const activeRunId = String(a.runId || '');
      const activePlan = Number(a.planNumber);
      const activeOrigin = SCHEDULED_RUN_ORIGIN_RE.exec(activeRunId);
      if (!activeOrigin || activeOrigin[1] !== date) {
        return bind({ ok: true, status: 'unknown', reason: 'local-recovery-closed-active-run-invalid' });
      }
      if (!Number.isInteger(activePlan) || activePlan < 1) {
        return bind({ ok: true, status: 'unknown', reason: 'local-recovery-closed-active-plan-invalid' });
      }
      if (String(a.businessDate || '') !== date) {
        return bind({ ok: true, status: 'unknown', reason: 'local-recovery-closed-active-date-mismatch' });
      }
      if (o.planNumber != null && String(o.planNumber) !== String(activePlan)) {
        return bind({ ok: true, status: 'unknown', reason: 'local-recovery-plan-number-mismatch' });
      }
      const facts = (Array.isArray(raw.preparationClosureFacts) ? raw.preparationClosureFacts : [])
        .filter(f => f && f.status === 'preparationClosed' && f.phase === 'preparing'
          && String(f.businessDate || '') === date
          && String(f.runId || '') === activeRunId
          && Number(f.planNumber) === activePlan
          && String(f.shop || '') === shop
          && String(f.accountId || '') === String(accountId)
          && strictZeroConsumptionProof(f.zeroConsumptionProof));
      if (facts.length === 0) return bind({ ok: true, status: 'unknown', reason: 'local-recovery-closed-without-durable-fact' });
      if (facts.length !== 1) return bind({ ok: true, status: 'unknown', reason: 'local-recovery-closed-fact-ambiguous:' + facts.length });
      const fact = facts[0];
      // 幂等返回也必须基于**同一份新鲜字节**：先取哈希，再重读/复核全部证明面，最后再取一次
      // 哈希并要求两者相等；任何期间漂移都拒绝，绝不把未复核的新字节包装成新证明。
      const hashBefore = currentPreOpenSourceHash(paths.stateFile, paths.attemptsFile, extraFiles);
      if (typeof hashBefore !== 'string') return bind({ ok: true, status: 'unknown', reason: 'local-recovery-source-hash-unavailable' });
      const attemptsStrict = readStrictLocalAttemptsStore(paths.attemptsFile);
      if (!attemptsStrict.ok) return bind({ ok: false, status: 'refused', reason: attemptsStrict.reason });
      const published = proveLocalPublishedStoreClean(paths.publishedFile, date, activeRunId, activePlan, raw.plans);
      if (!published.ok) return bind({ ok: true, status: 'unknown', reason: 'local-recovery-not-proven:' + published.reason });
      const recheck = proveLocalPreparationNoConsumption(raw, attemptsStrict.attempts, date, { runId: activeRunId, planNumber: activePlan });
      if (!recheck.ok) return bind({ ok: true, status: 'unknown', reason: 'local-recovery-not-proven:' + recheck.reason });
      const hashNow = currentPreOpenSourceHash(paths.stateFile, paths.attemptsFile, extraFiles);
      if (typeof hashNow !== 'string') return bind({ ok: true, status: 'unknown', reason: 'local-recovery-source-hash-unavailable' });
      if (hashNow !== hashBefore) return bind({ ok: true, status: 'unknown', reason: 'local-recovery-source-drift' });
      return bind({
        ok: true, status: 'preparationClosed', alreadyClosed: true,
        planNumber: activePlan, runId: activeRunId, closedAt: fact.closedAt || null,
        reason: String(fact.reason || ''), preparationClosure: fact, zeroConsumptionProof: fact.zeroConsumptionProof,
        sourceHash: hashNow, sourceStateFile: paths.stateFile, sourceAttemptsFile: paths.attemptsFile,
      });
    }
    if (o.existingClosureOnly === true) {
      return bind({ ok: false, status: 'refused', reason: 'local-recovery-existing-closure-required' });
    }
    if (a.status !== 'preparing') {
      return bind({ ok: true, status: 'unknown', reason: 'local-recovery-not-preparing-phase:' + String(a.status || '') });
    }
    // 手动发布事实也是消费面：缺数组（错型）一律不可知，绝不当成"没有手动发布"。
    if (!Array.isArray(raw.manualUiPublicationFacts)) return bind({ ok: false, status: 'refused', reason: 'local-recovery-manual-facts-unreadable' });
    // The generic recovery route needs the original attempts record. First-run
    // recovery with an absent file uses the separate proof of no publication.
    // B：三张表必须原始存在且为对象；缺表/错型 = 不可知，绝不把 guard loader 的默认补表当零。
    const attemptsStrict = readStrictLocalAttemptsStore(paths.attemptsFile);
    if (!attemptsStrict.ok) return bind({ ok: false, status: 'refused', reason: attemptsStrict.reason });
    const chk = provePreparationZeroConsumption(raw, attemptsStrict.attempts, date);
    if (!chk.ok) return bind({ ok: true, status: 'unknown', reason: 'local-recovery-not-proven:' + chk.reason });
    if (o.planNumber != null && String(o.planNumber) !== String(chk.planNumber)) {
      return bind({ ok: true, status: 'unknown', reason: 'local-recovery-plan-number-mismatch' });
    }
    // C：独立发布事实面必须单独证明零（同日同份/同 run/无法归因的当日记录一律拒绝）。
    const published = proveLocalPublishedStoreClean(paths.publishedFile, date, chk.runId, chk.planNumber, raw.plans);
    if (!published.ok) return bind({ ok: true, status: 'unknown', reason: 'local-recovery-not-proven:' + published.reason });
    const surface = proveLocalPreparationNoConsumption(raw, attemptsStrict.attempts, date, { runId: chk.runId, planNumber: chk.planNumber });
    if (!surface.ok) return bind({ ok: true, status: 'unknown', reason: 'local-recovery-not-proven:' + surface.reason });
    const priorSourceHash = currentPreOpenSourceHash(paths.stateFile, paths.attemptsFile, extraFiles);
    if (typeof priorSourceHash !== 'string') return bind({ ok: true, status: 'unknown', reason: 'local-recovery-source-hash-unavailable' });
    // 写前 CAS：真正落盘之前再核验一次全部证明面与字节（state/attempts/published/identity），
    // 任何漂移 → 零 state 改写（不是先写再回读）。
    const preWriteCheck = () => {
      const freshHash = currentPreOpenSourceHash(paths.stateFile, paths.attemptsFile, extraFiles);
      if (typeof freshHash !== 'string' || freshHash !== priorSourceHash) {
        return { ok: false, reason: 'local-recovery-source-drift-before-close' };
      }
      const freshAttempts = readStrictLocalAttemptsStore(paths.attemptsFile);
      if (!freshAttempts.ok) return { ok: false, reason: freshAttempts.reason };
      let freshRaw = null;
      try { freshRaw = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')); } catch (_) { freshRaw = null; }
      if (!freshRaw || typeof freshRaw !== 'object' || Array.isArray(freshRaw)) {
        return { ok: false, reason: 'local-recovery-state-unreadable-before-close' };
      }
      const freshPublished = proveLocalPublishedStoreClean(paths.publishedFile, date, chk.runId, chk.planNumber, freshRaw.plans);
      if (!freshPublished.ok) return { ok: false, reason: 'local-recovery-not-proven:' + freshPublished.reason };
      const freshSurface = proveLocalPreparationNoConsumption(freshRaw, freshAttempts.attempts, date, { runId: chk.runId, planNumber: chk.planNumber });
      if (!freshSurface.ok) return { ok: false, reason: 'local-recovery-not-proven:' + freshSurface.reason };
      return { ok: true };
    };
    const closure = applyProvenPreparationClose(paths.stateFile, paths.attemptsFile, date, {
      source: 'local-preparation-recovery',
      reason: String(a.reason || 'preparing-stall-observed-by-local-recovery'),
      shop, accountId,
    }, { nowMs, attemptsLoader: readStrictLocalAttemptsStore, preWriteCheck });
    if (closure.closed !== true) return bind({ ok: true, status: 'unknown', reason: String(closure.reason || 'local-recovery-close-refused') });
    const fact = closure.fact;
    const sourceHash = currentPreOpenSourceHash(paths.stateFile, paths.attemptsFile, extraFiles);
    let after = null;
    try { after = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')); } catch (_) { after = null; }
    const durableFact = !!(after && Array.isArray(after.preparationClosureFacts)
      && after.preparationClosureFacts.some(f => f && String(f.runId) === String(fact.runId)
        && String(f.businessDate) === date && strictZeroConsumptionProof(f.zeroConsumptionProof)));
    if (!after || !after.active || after.active.status !== 'preparation-stopped'
      || String(after.active.runId || '') !== String(fact.runId)
      || String(after.active.businessDate || '') !== date || !durableFact) {
      return bind({ ok: true, status: 'unknown', reason: 'local-recovery-post-close-readback-failed' });
    }
    if (typeof sourceHash !== 'string') return bind({ ok: true, status: 'unknown', reason: 'local-recovery-source-hash-unavailable' });
    return bind({
      ok: true, status: 'preparationClosed',
      planNumber: Number(fact.planNumber), runId: String(fact.runId), closedAt: fact.closedAt || null,
      reason: String(fact.reason || ''), preparationClosure: fact, zeroConsumptionProof: fact.zeroConsumptionProof,
      sourceHash, priorSourceHash, sourceStateFile: paths.stateFile, sourceAttemptsFile: paths.attemptsFile,
    });
  } finally {
    try { releaseLock(); } catch (_) { /* 释放失败交由既有陈旧锁回收 */ }
  }
}

// ── S126: durable pre-initial policy-cancel close for the FUTURE writer ───────
// The drift-before-initial branch used to overwrite ready-awaiting-confirmation with a runId-less
// preparation-stopped and return blocked, which the scheduler stored as unknown forever. This
// close reads the ORIGINAL state (frozen still present), proves from independent stores that the
// prepared plan was never consumed (no initial/final/reopen/manual record for this run/CID/
// same-day plan; no plan record; no confirmationConsumptions), and only THEN flips active to
// preparation-stopped. The frozen confirmationId/nonce are retained as an audit disposition
// (clicked:false, consumed:false) — they are never replayed and no consumption is fabricated.
function provePreInitialPolicyCancelReadyZeroConsumption(stateRaw, attempts, businessDate, closure) {
  const c = closure || {};
  const a = (stateRaw && stateRaw.active) || null;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, reason: 'not-ready-phase' };
  if (a.status !== 'ready-awaiting-confirmation') return { ok: false, reason: 'not-ready-phase' };
  if (stateRaw.unknown || stateRaw.pending) return { ok: false, reason: 'day-state-unresolved-flag-present' };
  if (String(stateRaw.businessDate || '') !== String(businessDate)) return { ok: false, reason: 'state-business-date-mismatch' };
  if (a.businessDate != null && String(a.businessDate) !== String(businessDate)) return { ok: false, reason: 'active-business-date-mismatch' };
  const planNumber = Number(a.planNumber);
  if (!Number.isInteger(planNumber) || planNumber < 1) return { ok: false, reason: 'active-plan-number-invalid' };
  const f = a.frozen;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return { ok: false, reason: 'frozen-missing' };
  // The ready active record carries the run identity inside frozen (production shape), so the
  // original runId is taken from frozen when the outer active has none. It is never invented.
  const runId = String(a.runId || f.runId || '');
  const origin = SCHEDULED_RUN_ORIGIN_RE.exec(runId);
  if (!origin || origin[1] !== String(businessDate)) return { ok: false, reason: 'run-origin-not-scheduled' };
  if (String(f.businessDate || '') !== String(businessDate)) return { ok: false, reason: 'frozen-business-date-mismatch' };
  if (Number(f.planNumber) !== planNumber) return { ok: false, reason: 'frozen-plan-number-mismatch' };
  if (String(f.runId || '') !== runId) return { ok: false, reason: 'frozen-run-id-mismatch' };
  if (typeof f.confirmationId !== 'string' || f.confirmationId.trim() === '') return { ok: false, reason: 'frozen-confirmation-id-missing' };
  if (typeof f.nonce !== 'string' || f.nonce.trim() === '') return { ok: false, reason: 'frozen-nonce-missing' };
  if (!/^[a-f0-9]{64}$/i.test(String(f.manifestHash || ''))) return { ok: false, reason: 'frozen-manifest-missing' };
  let manifestOk = false;
  try { manifestOk = String(wf.manifestHash(f)).toLowerCase() === String(f.manifestHash).toLowerCase(); }
  catch (_) { manifestOk = false; }
  if (!manifestOk) return { ok: false, reason: 'frozen-manifest-conflict' };
  if (!/^\d{12,20}$/.test(String(f.accountId || ''))) return { ok: false, reason: 'frozen-account-invalid' };
  if (c.accountId != null && String(c.accountId) !== '' && String(f.accountId) !== String(c.accountId)) {
    return { ok: false, reason: 'frozen-account-mismatch' };
  }
  if (!Array.isArray(stateRaw.plans)) return { ok: false, reason: 'plans-list-unreadable' };
  if (stateRaw.plans.some(p => p && Number(p.planNumber) === planNumber)) return { ok: false, reason: 'plan-number-already-in-plans' };
  if (!Array.isArray(stateRaw.confirmationConsumptions)) return { ok: false, reason: 'confirmation-consumptions-unreadable' };
  if (stateRaw.confirmationConsumptions.some(r => r && (String(r.runId || '') === runId
    || String(r.confirmationId || '') === String(f.confirmationId)
    || (String(r.businessDate || '') === String(businessDate) && Number(r.planNumber) === planNumber)))) {
    return { ok: false, reason: 'confirmation-consumption-recorded' };
  }
  if (!attempts || typeof attempts !== 'object' || Array.isArray(attempts)) return { ok: false, reason: 'attempts-store-unreadable' };
  for (const mapName of ['consumed', 'finalConsumed', 'reopenConsumed']) {
    const m = attempts[mapName];
    if (m === undefined) continue;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return { ok: false, reason: 'attempts-store-unreadable' };
    for (const [key, rec] of Object.entries(m)) {
      if (!rec) continue;
      if (key === String(f.confirmationId)) return { ok: false, reason: mapName + '-consumption-for-confirmation' };
      if (String(rec.runId || '') === runId) return { ok: false, reason: mapName + '-consumption-for-run' };
      if (String(rec.confirmationId || '') === String(f.confirmationId)) return { ok: false, reason: mapName + '-consumption-for-confirmation' };
      if (String(rec.businessDate || '') === String(businessDate) && Number(rec.planNumber) === planNumber) {
        return { ok: false, reason: mapName + '-consumption-for-same-day-plan' };
      }
    }
  }
  if (listManualUnresolved(attempts).length > 0) return { ok: false, reason: 'manual-unresolved-present' };
  return {
    ok: true, planNumber, runId,
    proof: { initialConsumptions: 0, finalConsumptions: 0, reopenConsumptions: 0, manualUnresolved: 0, plansContainsNumber: false, confirmationConsumptionsRecorded: false },
  };
}
function preInitialPolicyCancelBindingMismatch(raw, chk, expected, businessDate) {
  const f = raw && raw.active && raw.active.frozen;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return 'frozen-missing';
  if (expected.businessDate != null && String(expected.businessDate) !== String(businessDate)) return 'expected-business-date';
  if (expected.planNumber != null && Number(expected.planNumber) !== chk.planNumber) return 'expected-plan-number';
  if (expected.runId != null && String(expected.runId) !== chk.runId) return 'expected-run-id';
  if (expected.confirmationId != null && String(expected.confirmationId) !== String(f.confirmationId)) return 'expected-confirmation-id';
  if (expected.manifestHash != null && String(expected.manifestHash).toLowerCase() !== String(f.manifestHash).toLowerCase()) return 'expected-manifest';
  if (expected.accountId != null && String(expected.accountId) !== '' && String(expected.accountId) !== String(f.accountId)) return 'expected-account';
  if (expected.planName != null && String(expected.planName) !== String(f.planName || '')) return 'expected-plan-name';
  if (expected.nonce != null && String(expected.nonce) !== String(f.nonce || '')) return 'expected-nonce';
  if (expected.planNumber != null && Number(f.planNumber) !== Number(expected.planNumber)) return 'expected-frozen-plan-number';
  if (expected.runId != null && String(f.runId || '') !== String(expected.runId)) return 'expected-frozen-run-id';
  return '';
}

function applyProvenPreInitialPolicyCancelClose(stateFile, attemptsFile, businessDate, closure, opts) {
  const o = opts || {};
  const strictZeroProof = o.strictZeroProof === true;
  const now = typeof o.nowMs === 'function' ? o.nowMs() : Date.now();
  let raw;
  try { raw = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch (error) { return { closed: false, reason: 'policy-cancel-close-state-unreadable:' + scheduledErrorText(error) }; }
  let attempts;
  if (!fs.existsSync(attemptsFile)) return { closed: false, reason: 'policy-cancel-close-attempts-file-missing' };
  try { attempts = JSON.parse(fs.readFileSync(attemptsFile, 'utf8')); }
  catch (error) { return { closed: false, reason: 'policy-cancel-close-attempts-unreadable:' + scheduledErrorText(error) }; }
  const chk = provePreInitialPolicyCancelReadyZeroConsumption(raw, attempts, businessDate, closure);
  if (!chk.ok) return { closed: false, reason: 'policy-cancel-close-recheck-failed:' + chk.reason };
  const f = raw.active.frozen;
  const expected = o.expected || null;
  if (expected) {
    const mismatch = preInitialPolicyCancelBindingMismatch(raw, chk, expected, businessDate);
    if (mismatch) return { closed: false, reason: 'policy-cancel-close-binding-mismatch:' + mismatch };
  }
  // The final durable proof honors the caller's proof mode: scheduled pre-consume closure
  // passes strictZeroProof, while historical paths keep the non-strict contract.
  if (strictZeroProof && !preConsumeRefusalIsZeroConsumption('pre-consume-refused', attemptsFile, String(f.confirmationId), {
    preConsume: true, consumptionTouched: false, clickAttempted: false,
    businessDate: String(businessDate), planNumber: chk.planNumber, runId: chk.runId,
  }, { strict: strictZeroProof })) {
    return { closed: false, reason: 'policy-cancel-close-consumption-not-zero' };
  }
  const c = closure || {};
  const fastReason = String(c.reason || 'scheduled-policy-drift-before-initial');
  const fact = {
    status: 'preparationClosed', phase: 'preparing',
    reason: fastReason,
    source: String(c.source || 'scheduled-policy-cancel-before-initial'),
    runId: chk.runId, planNumber: chk.planNumber, businessDate: String(businessDate),
    shop: String(c.shop || ''), accountId: String(c.accountId == null ? '' : c.accountId),
    zeroConsumptionProof: chk.proof, closedAt: new Date(now).toISOString(),
    policyCancel: {
      kind: 'pre-initial-policy-cancel', reason: fastReason,
      originalActiveStatus: 'ready-awaiting-confirmation',
      frozenDisposition: {
        planNumber: chk.planNumber, businessDate: String(businessDate),
        confirmationId: String(f.confirmationId), nonce: String(f.nonce), manifestHash: String(f.manifestHash),
        clicked: false, consumed: false,
      },
    },
  };
  raw.preparationClosureFacts = Array.isArray(raw.preparationClosureFacts) ? raw.preparationClosureFacts.slice(-9) : [];
  if (!raw.preparationClosureFacts.some(x => x && String(x.runId) === fact.runId && String(x.businessDate) === fact.businessDate)) {
    raw.preparationClosureFacts.push(fact);
  }
  raw.active = {
    status: 'preparation-stopped', planNumber: chk.planNumber, runId: chk.runId, businessDate: String(businessDate),
    originalPhase: 'ready-awaiting-confirmation', reason: fact.reason, source: fact.source, closedAt: fact.closedAt,
    canceledBeforeInitial: true, frozenDisposition: fact.policyCancel.frozenDisposition,
  };
  atomicWrite(stateFile, raw);
  return { closed: true, fact };
}
function pageText(el) { return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(); }
function categoryIsActive(snap, category) {
  const norm=x=>String(x||'').replace(/\s/g,'').replace(/流量扶持/g,'');
  return (snap&&snap.activeTabs||[]).some(t=>norm(t)===category||category==='搜索趋势'&&norm(t)==='搜索趋势推荐');
}
// 千川选品和绑号抽屉的上限仍是 30，与单份计划的选品目标分开校验。
function pickerBatchStateMatches(snap, baseSelectedCount, batchSelectedCount) {
  const capacity=wf.BUSINESS.productsPerPlan-baseSelectedCount;
  return !!snap&&snap.ok===true&&Number.isInteger(baseSelectedCount)&&baseSelectedCount>=0
    &&capacity>=1&&capacity<=wf.BUSINESS.productsPerPlan
    &&Number.isInteger(batchSelectedCount)&&batchSelectedCount>=0&&batchSelectedCount<=capacity
    &&snap.remainingCapacity===capacity&&snap.selectedCount===batchSelectedCount;
}

// ── mixed-mode product catalog: native-scroll categories (cursor API, mode 3)
// versus the numeric-pager category 全部. The three native categories have no
// numeric currentPage, so the numeric guard must not be applied to them; their
// pagination is proven only through the page's OWN list-products exchanges that
// this transport passively observes (never a fetch we issue). ──
const CATALOG_ORIGIN = 'https://qianchuan.jinritemai.com';
const CATALOG_PATH = '/ad/api/creation/v1/product/list-products';
const CATALOG_ACCOUNT_KEY = 'aavid';
const CATALOG_TAB_KEY = 'tab';
const CATALOG_KEYWORD_KEY = 'keyword';
const CATALOG_CURSOR_KEY = 'cursor';
const CATALOG_INITIAL_CURSOR = '0';
const CATALOG_NATIVE_MODE = 3;
const CATEGORY_TAB = Object.freeze({ '店铺新品': '2', '破圈尖货': '15', '搜索趋势': '14', '全部': '1' });
const NATIVE_SCROLL_CATEGORIES = Object.freeze(['店铺新品', '破圈尖货', '搜索趋势']);
const NATIVE_SCROLL_TABS = Object.freeze(NATIVE_SCROLL_CATEGORIES.map(c => CATEGORY_TAB[c]));
const NATIVE_SCROLL_ROOT_SELECTOR = '.product-list';
const NATIVE_SCROLL_MAX_ADVANCES = 40;
const NATIVE_SCROLL_TIMEOUT_MS = 15000;

// Single source of truth for the per-category native-scroll cursor decision (S44). The three
// cases are DISTINCT and must never be conflated:
//   'switch' — entering a fresh category: cursor is reset to page 1 with NO stale nativeEof /
//              nativeAdvances carried over from a previous category.
//   'eof'    — the transport PROVED hasMore=false and every accumulated id landed in the DOM:
//              the ONLY honest exhaustion. Marks nativeEof:true for that category.
//   'budget' — the bounded advance budget was exhausted WITHOUT an EOF proof: this is NOT an
//              honest exhaust and must NEVER be persisted as nativeEof (it would make a later
//              resume believe the category ended). nativeEof is explicitly cleared.
function nativeAdvanceCursor(prev, cat, kind, nativeAdvances) {
  const seen = Array.isArray(prev && prev.seenProductIds) ? prev.seenProductIds.slice() : [];
  if (kind === 'eof') {
    return { category: cat, page: 1, seenProductIds: seen, nativeEof: true, nativeAdvances: Number.isInteger(nativeAdvances) ? nativeAdvances : 0 };
  }
  // 'switch' and 'budget' both hold an honest non-EOF cursor: nativeEof is cleared, never stale.
  return { category: cat, page: 1, seenProductIds: seen, nativeEof: false, nativeAdvances: Number.isInteger(nativeAdvances) ? nativeAdvances : 0 };
}
// S21 hard bound for the auto-pull off-page deselect walk-back: the All numeric pager
// never shows more than a few dozen pages live; a proven position farther back than this
// is treated as drift/unknown and stops honestly instead of walking.
const AUTO_PULL_OFFPAGE_MAX_PAGE_STEPS = 60;
// Bounded read-only SPA-hydration waits. After managerPage.goto(...,'domcontentloaded')
// the account reader returns null/unknown identity until the SPA hydrates, so we poll
// (never a fixed sleep, never a fake success) up to these production bounds before we
// touch any tab. A timeout stays a refusal with ZERO tab click / ZERO final consumption.
const MANAGEMENT_HYDRATE_TIMEOUT_MS = 30000;
const MANAGEMENT_TAB_SETTLE_TIMEOUT_MS = 15000;
// Bounded read-only wait for the row on the ORIGINAL page that already redirected to the
// real post-publish success management view (R40). This is a short, dedicated bound so a
// creation page that has NOT yet redirected (or is still settling) fails fast and cleanly
// falls back to the strict cold-goto path. A timeout stays a refusal, never a success.
const SUCCESS_MANAGEMENT_READ_TIMEOUT_MS = 20000;
const MANAGEMENT_ROUTE_RE = /^https:\/\/qianchuan\.jinritemai\.com\/(?:uni-prom\/overall|overall-prom)(?:[\/?#]|$)/i;

function normalizeCatalogCategory(label) {
  const norm = String(label == null ? '' : label).replace(/\s/g, '').replace(/流量扶持/g, '');
  return norm === '搜索趋势推荐' ? '搜索趋势' : norm;
}
function catalogTabForCategory(category) {
  return Object.prototype.hasOwnProperty.call(CATEGORY_TAB, category) ? CATEGORY_TAB[category] : null;
}
function isNativeScrollCategory(category) {
  return NATIVE_SCROLL_CATEGORIES.indexOf(category) !== -1;
}
// A reopened native picker may still show enough unused cards to fill a
// batch. Don't commit those cards only to reject the unchanged cursor later.
function needsNativeRepairAdvance(before, current, advanced) {
  return !!before && isNativeScrollCategory(current.category)
    && before.category === current.category && !advanced
    && current.seenProductIds.length <= before.seenProductIds.length;
}
function isNativeScrollTab(tab) {
  return NATIVE_SCROLL_TABS.indexOf(String(tab)) !== -1;
}
function unionCatalogIds(batches) {
  const out = [];
  const seen = new Set();
  for (const b of batches || []) for (const id of b.ids || []) if (!seen.has(id)) { seen.add(id); out.push(id); }
  return out;
}

// Pure, desensitized validation of one observed list-products REQUEST url. Only
// the exact endpoint, a unique exact account, a unique tab, an empty keyword and
// a unique cursor are accepted. The raw url (which may carry tokens) is never
// returned or logged; only the tab and cursor strings are surfaced.
function parseCatalogRequestUrl(rawUrl, expectedAccount) {
  let url;
  try { url = new URL(String(rawUrl)); } catch (_) { return { ok: false, reason: 'catalog-request-url-unparseable' }; }
  if (url.origin !== CATALOG_ORIGIN || url.pathname !== CATALOG_PATH) return { ok: false, reason: 'catalog-endpoint-mismatch' };
  const aavid = url.searchParams.getAll(CATALOG_ACCOUNT_KEY);
  if (aavid.length !== 1 || aavid[0] !== String(expectedAccount)) return { ok: false, reason: 'catalog-account-mismatch' };
  const tab = url.searchParams.getAll(CATALOG_TAB_KEY);
  if (tab.length !== 1) return { ok: false, reason: 'catalog-tab-not-unique' };
  const keyword = url.searchParams.getAll(CATALOG_KEYWORD_KEY);
  if (keyword.length > 1 || (keyword.length === 1 && keyword[0] !== '')) return { ok: false, reason: 'catalog-keyword-not-empty' };
  const cursor = url.searchParams.getAll(CATALOG_CURSOR_KEY);
  if (cursor.length !== 1) return { ok: false, reason: 'catalog-cursor-not-unique' };
  return { ok: true, tab: tab[0], cursor: cursor[0] };
}

// Pure validation of one observed list-products RESPONSE body for a NATIVE
// category. The numeric category 全部 has no native hasMore/mode field and must
// never be put through this rule. Duplicate or malformed IDs fail closed.
function parseCatalogResponseBody(json) {
  if (!json || typeof json !== 'object') return { ok: false, reason: 'catalog-response-body-invalid' };
  if (json.status_code !== 0) return { ok: false, reason: 'catalog-response-status-code-not-zero' };
  const data = json.data;
  if (!data || typeof data !== 'object') return { ok: false, reason: 'catalog-response-data-missing' };
  const rows = data.productListInfos;
  if (!Array.isArray(rows)) return { ok: false, reason: 'catalog-response-rows-not-array' };
  const ids = [];
  for (const row of rows) {
    const info = row && row.productInfo;
    const sid = String(info && info.id != null ? info.id : '');
    if (!/^\d{15,20}$/.test(sid)) return { ok: false, reason: 'catalog-response-id-invalid' };
    ids.push(sid);
  }
  if (new Set(ids).size !== ids.length) return { ok: false, reason: 'catalog-response-duplicate-id' };
  const pagination = data.pagination;
  if (!pagination || typeof pagination !== 'object') return { ok: false, reason: 'catalog-response-pagination-missing' };
  if (pagination.mode !== CATALOG_NATIVE_MODE) return { ok: false, reason: 'catalog-response-mode-not-native' };
  if (typeof pagination.hasMore !== 'boolean') return { ok: false, reason: 'catalog-response-hasmore-not-boolean' };
  if (typeof pagination.cursor !== 'string') return { ok: false, reason: 'catalog-response-cursor-not-string' };
  return { ok: true, ids, hasMore: pagination.hasMore, mode: pagination.mode, cursor: pagination.cursor };
}

// Every function passed to page.evaluate is self-contained because Playwright
// serializes it. The creation DOM selectors come from the frozen page evidence;
// every action re-derives the exact visible row/control and reads back state.
function openPickerInPage() {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  // Exact creation-route whitelist (R50): the platform canonically redirects the legacy
  // creationUrl to EITHER /uni-creation/overall-product-multi OR /create-ad/overall-product
  // for the SAME verified account (read-only Root snapshot reference-live-route.json). Only
  // these two exact paths with an optional trailing slash pass; any other /create-ad/* or
  // /uni-creation/* prefix, suffix or lookalike is refused exactly as before.
  if(location.origin!=='https://qianchuan.jinritemai.com'||!/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(location.pathname))throw new Error('not-authorized-creation-page');
  // '添加商品' is the empty-page native button; '继续添加商品' appears once products are already added.
  const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible).filter(e => ['添加商品','继续添加商品'].includes((e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim()));
  if (buttons.length !== 1) throw new Error('product-picker-entry-not-unique');
  const entry = buttons[0];
  if (entry.disabled === true || entry.getAttribute('aria-disabled') === 'true') throw new Error('product-picker-entry-disabled');
  entry.click();
  return true;
}

async function ensureCommissionInPage() {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const inTransient = e => {
    let p = e;
    for (let i = 0; p && i < 16; i++, p = p.parentElement) {
      const cls = String(p.className || '');
      if (/(ovui-modal|oc-modal|ovui-drawer|oc-drawer|shepherd|guide-modal|popup-mask)/i.test(cls)) return true;
      if (p.getAttribute && (p.getAttribute('role') === 'dialog' || p.getAttribute('aria-modal') === 'true')) return true;
    }
    return false;
  };
  const target = () => {
    const cards = [...document.querySelectorAll('[class*="cardWrapper-"]')].filter(card =>
      visible(card) && !inTransient(card)
      && (card.innerText || card.textContent || '').replace(/\s+/g, '').startsWith('含达人佣金出价'));
    if (cards.length > 1) throw new Error('commission-checkbox-not-unique');
    if (cards.length === 1) return [...cards[0].querySelectorAll('input[type="checkbox"]')].filter(visible);
    return [...document.querySelectorAll('input[type="checkbox"]')].filter(visible).filter(input => {
      if (inTransient(input)) return false;
      let p = input.parentElement;
      for (let i = 0; p && i < 8; i++, p = p.parentElement) {
        const owned = [...p.querySelectorAll('input[type="checkbox"]')].filter(visible);
        if (owned.length === 1 && owned[0] === input && /含达人佣金/.test((p.innerText || p.textContent || '').replace(/\s+/g, ' '))) return true;
      }
      return false;
    });
  };
  const disabled = input => {
    let p=input;
    for(let i=0;p&&i<9;i++,p=p.parentElement) {
      if(p.disabled===true||p.getAttribute('aria-disabled')==='true'||/(^|\s)(is-disabled|disabled)(\s|$)/i.test(String(p.className||'')))return true;
    }
    return false;
  };
  let actionTaken=false;
  for(let attempt=0;attempt<20;attempt++) {
    const boxes=target();
    if(boxes.length>1)throw new Error('commission-checkbox-not-unique');
    if(boxes.length===0) {
      await new Promise(resolve=>setTimeout(resolve,50));
      continue;
    }
    const input=boxes[0];
    if(typeof input.checked!=='boolean')throw new Error('commission-checkbox-state-unknown');
    if(disabled(input))throw new Error('commission-checkbox-disabled');
    if(actionTaken) {
      if(input.checked===true)return {checked:true};
      await new Promise(resolve=>setTimeout(resolve,50));continue;
    }
    const labels=[...document.querySelectorAll('label')].filter(visible).filter(l=>l.contains(input));
    if(labels.length!==1)throw new Error('commission-native-label-not-unique');
    if(disabled(labels[0]))throw new Error('commission-native-label-disabled');
    if(input.checked===true)return {checked:true};
    labels[0].click();
    actionTaken=true;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  if (!actionTaken) throw new Error('commission-checkbox-not-unique');
  throw new Error('commission-check-not-confirmed');
}

async function ensureDirectPayOffInPage() {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const target = () => [...document.querySelectorAll('input[type="checkbox"]')].filter(visible).filter(input => {
    let p = input.parentElement;
    for (let i = 0; p && i < 8; i++, p = p.parentElement) {
      const owned = [...p.querySelectorAll('input[type="checkbox"]')].filter(visible);
      if (owned.length === 1 && owned[0] === input && /货款直投/.test((p.innerText || p.textContent || '').replace(/\s+/g, ' '))) return true;
    }
    return false;
  });
  const disabled = input => {
    let p=input;
    for(let i=0;p&&i<9;i++,p=p.parentElement) {
      if(p.disabled===true||p.getAttribute('aria-disabled')==='true'||/(^|\s)(is-disabled|disabled)(\s|$)/i.test(String(p.className||'')))return true;
    }
    return false;
  };
  let actionTaken=false;
  for(let attempt=0;attempt<20;attempt++) {
    const boxes=target();
    if(boxes.length>1)throw new Error('direct-pay-checkbox-not-unique');
    if(boxes.length===0) {
      if(actionTaken){await new Promise(resolve=>setTimeout(resolve,50));continue;}
      throw new Error('direct-pay-checkbox-not-unique');
    }
    const input=boxes[0];
    if(typeof input.checked!=='boolean')throw new Error('direct-pay-checkbox-state-unknown');
    if(disabled(input))throw new Error('direct-pay-checkbox-disabled');
    if(actionTaken) {
      if(input.checked===false)return {checked:false};
      await new Promise(resolve=>setTimeout(resolve,50));continue;
    }
    const labels=[...document.querySelectorAll('label')].filter(visible).filter(l=>l.contains(input));
    if(labels.length!==1)throw new Error('direct-pay-native-label-not-unique');
    if(disabled(labels[0]))throw new Error('direct-pay-native-label-disabled');
    if(input.checked===false)return {checked:false};
    labels[0].click();
    actionTaken=true;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw new Error('direct-pay-uncheck-not-confirmed');
}

function drawerSnapshotInPage(request) {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const selector = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
  const TAB_SEL = '[class*="product-drawer-header-tab-item"],[class*="ovui-tabs__tab"]';
  const scopeTabs = scope => { const els = [...scope.querySelectorAll(TAB_SEL)].filter(visible); const leaf = e => { const desc = els.filter(x => x !== e && e.contains(x)); if (!desc.length) return txt(e); const deepest = desc.filter(d => !desc.some(o => o !== d && d.contains(o))); return txt(deepest[0]); }; return { owners: els.filter(e => !els.some(o => o !== e && o.contains(e))), leaf }; };
  const candidates = [...document.querySelectorAll(selector)].filter(visible).filter(el => {
    const all = txt(el);
    if (/为商品添加抖音号/.test(all)) return false;
    const { owners, leaf } = scopeTabs(el);
    const tabs = owners.map(leaf).map(s => s.replace(/\s+/g, '').replace(/流量扶持/g, ''));
    const has = x => tabs.includes(x) || (x === '搜索趋势' && tabs.includes('搜索趋势推荐'));
    return has('全部') && has('店铺新品') && has('破圈尖货') && has('搜索趋势') && /已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(all) && [...el.querySelectorAll('button,[role="button"]')].some(b => visible(b) && txt(b) === '下一步');
  });
  const roots = candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)));
  if (roots.length !== 1) return { ok: false, reason: 'product-drawer-not-unique', count: roots.length };
  const root = roots[0];
  const cards = [...root.querySelectorAll('.card-container')].filter(visible).map(card => {
    const text = txt(card);
    const m = text.match(/ID\s*[:：]\s*(\d{15,20})/);
    const checks = [...card.querySelectorAll('input[type="checkbox"]')];
    // An unrelated disabled button (e.g. preview) does not disable selection.
    const disabled = checks.length !== 1 || !!card.querySelector('.card-product-item--disabled')
      || !!checks[0].closest('.card-product-item--disabled,[aria-disabled="true"],[disabled]')
      || [...checks[0].labels || []].some(l => l.matches('[aria-disabled="true"],[disabled]'));
    return { id: m ? m[1] : null, text: text.slice(0, 1200), disabled, checkboxCount: checks.length, checked: checks.length === 1 ? checks[0].checked === true : null };
  });
  const footer = root.innerText.match(/已选\s*(\d+)\s*\/\s*(\d{1,2})/);
  if (request?.emptyPickerCancelTarget === true) {
    const cancel = [...root.querySelectorAll('button,[role="button"]')].filter(b => visible(b) && txt(b) === '取消');
    return footer && Number(footer[1]) === 0 && Number(footer[2]) === request.capacity
      && cancel.length === 1 && !cancel[0].disabled && cancel[0].getAttribute('aria-disabled') !== 'true'
      ? cancel[0] : null;
  }
  const { owners, leaf } = scopeTabs(root);
  const active = owners.filter(el => /active|selected|current/i.test(String(el.className || '')) || el.getAttribute('aria-selected') === 'true').map(leaf);
  const pager = [...root.querySelectorAll('[class*="pagination"],[class*="Pagination"],[class*="page-item"],[class*="pager"],[class*="Pager"],[class*="pages"]')].filter(visible);
  // 2026-11-22：数字翻页后列表中部常出现 ovui-spin，旧卡仍在 DOM → listPageComplete 为真
  // 但 cardIds 未变。把 spinner 暴露给落地证明，spinner 未消不得算翻页完成。
  const spinnerCount = [...root.querySelectorAll('.ovui-spin__block,[class*="ovui-spin"],[class*="Spin"]')].filter(visible).length;
  return { ok: true, cards, selectedCount: footer ? Number(footer[1]) : null, remainingCapacity: footer ? Number(footer[2]) : null, activeTabs: active, rootText: txt(root).slice(0, 1000), pagerCount: pager.length, spinnerCount };
}

// R28: the real "全部" (All) numeric picker pager observed live in
// r27-numeric-pager-dom-readonly.json is
// .pagination-wrapper > .ovui-pagination > ul.ovui-page-turner, whose next control is a
// bare <li class="ovui-page-turner__item"> wrapping a
// <div class="ovui-page-turner__next-icon"><svg/></div> with NO text, NO role and NO title
// (its sibling prev-icon li carries ovui-page-turner__item--disabled on page 1; the next
// li does not). The frozen generic pageObserve only walks
// button/a/li/input/span/[role="button"] leaves and derives a "next" kind ONLY from the
// leaf's OWN class token, so this svg-only li never classifies as a next control —
// resolvePageTarget therefore correctly refuses with "No observed next control". This is a
// genuine All-closure gap, NOT a native-scroll issue: the three native scroll categories
// keep their unchanged original logic (this callback is never routed for them).
// This is a strict, self-contained, single-purpose fallback used ONLY for this exact
// observed All numeric shape. mode 'read' performs zero clicks. mode 'next' re-reads
// EVERYTHING fresh inside the same synchronous evaluate (no host round-trip can slip between
// the check and the click) and clicks the unique next LI exactly once, ONLY when every strict
// proof below affirmatively matches. S21 adds mode 'prev' as the exact backward mirror of
// 'next' (same scope proofs, same explicit-only disabled rule, one click on the unique
// prev-icon LI); 'read' and 'next' semantics are byte-for-byte unchanged and 'prev' is used
// ONLY by the bounded auto-pull off-page deselect walk-back, never for catalog advancement. Any unknown / ambiguous / mismatching shape returns
// ok:false with zero clicks; the caller must then STOP, never catch-and-continue past an
// unproven state. A missing or duplicate next control, an account/category/page/footer/
// checked-set/overlay drift, or a "disabled" signal that is not exactly one explicit
// ovui-page-turner__item--disabled token on this exact next li (e.g. an aria-disabled
// disagreeing with the class token) is NEVER treated as either a proven boundary or a
// safe-to-click state — it is always a zero-action stop. Only an explicit, proven disabled
// token on the unique next li of this exact verified drawer/page/footer IS the real boundary.
// The visible maximum page number (e.g. "60") is auxiliary readback evidence ONLY — it is
// never used to infer total page count or to prove a boundary on its own.
function numericPickerPagingInPage(payload) {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const clsOf = e => String(e.className || '');
  const DIALOG_SEL = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';

  const mode = payload && payload.mode;
  if (mode !== 'read' && mode !== 'next' && mode !== 'prev') return { ok: false, reason: 'numeric-pager-mode-unknown', clicked: false };
  if (location.origin !== 'https://qianchuan.jinritemai.com' || !/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(location.pathname)) {
    return { ok: false, reason: 'numeric-pager-creation-page-not-authorized', clicked: false };
  }
  // aavid must be a single exact value on the live URL, never inferred from cached host state
  const aavid = new URLSearchParams(location.search).getAll('aavid');
  if (aavid.length !== 1) return { ok: false, reason: 'numeric-pager-aavid-not-unique', clicked: false };

  // account identity comes ONLY from the same navigator-header scope pageObserve already
  // trusts (exact .qc-page-navigator-container, fallback [class*="navigator"]); a drawer's own
  // text can never pose as the account
  const navExact = [...new Set([...document.querySelectorAll('.qc-page-navigator-container')])].filter(visible).filter(el => !el.closest(DIALOG_SEL));
  const navCands = navExact.length ? navExact : [...new Set([...document.querySelectorAll('[class*="navigator"]')])].filter(visible).filter(el => !el.closest(DIALOG_SEL));
  const accountIdSet = new Set();
  for (const el of navCands) {
    const ids = (txt(el).match(/ID\s*[:：]\s*\d{8,20}/g) || []).map(s => s.replace(/ID\s*[:：]\s*/, ''));
    for (const id of ids) accountIdSet.add(id);
  }
  const accountId = accountIdSet.size === 1 ? [...accountIdSet][0] : 'unknown';
  if (accountId === 'unknown') return { ok: false, reason: 'numeric-pager-account-unknown', clicked: false };

  // unique product drawer root — the same tab/footer signature drawerSnapshotInPage requires
  const TAB_SEL = '[class*="product-drawer-header-tab-item"],[class*="ovui-tabs__tab"]';
  const scopeTabs = scope => { const els = [...scope.querySelectorAll(TAB_SEL)].filter(visible); const leaf = e => { const desc = els.filter(x => x !== e && e.contains(x)); if (!desc.length) return txt(e); const deepest = desc.filter(d => !desc.some(o => o !== d && d.contains(o))); return txt(deepest[0]); }; return { owners: els.filter(e => !els.some(o => o !== e && o.contains(e))), leaf }; };
  const candidates = [...document.querySelectorAll(DIALOG_SEL)].filter(visible).filter(el => {
    const all = txt(el);
    if (/为商品添加抖音号/.test(all)) return false;
    const { owners, leaf } = scopeTabs(el);
    const tabs = owners.map(leaf).map(s => s.replace(/\s+/g, '').replace(/流量扶持/g, ''));
    const has = x => tabs.includes(x) || (x === '搜索趋势' && tabs.includes('搜索趋势推荐'));
    return has('全部') && has('店铺新品') && has('破圈尖货') && has('搜索趋势') && /已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(all) && [...el.querySelectorAll('button,[role="button"]')].some(b => visible(b) && txt(b) === '下一步');
  });
  const roots = candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)));
  if (roots.length !== 1) return { ok: false, reason: 'numeric-pager-drawer-not-unique', clicked: false };
  const root = roots[0];

  // any visible SEPARATE modal/dialog disjoint from this unique drawer root is a blocking
  // overlay. 2026-11-22 实机：DIALOG_SEL 的 [class*="drawer"] 会命中商品抽屉内部大量节点
  // （product-drawer-header-tab-item / ovui-drawer__header 等）；它们已被 contains 排除，但
  // 页面上其它仅因 class 含 drawer 字样、或透明全屏 wrap 的节点若被误判成“另一浮层”，会
  // 把可翻页状态打成 blocking-overlay。因此 otherOverlays 只认真正的独立 modal/dialog：
  // role=dialog / aria-modal=true / class 含 modal|dialog|popup（不含单纯 drawer chrome）。
  // 2026-11-22 续（live6）：商品抽屉已翻到第 2 页且 catalog 200，但左侧「商品选择视角升级」
  // 蓝卡常带 role=dialog，被当成 blocking-overlay，落地证明永远过不了。这类 ovui-popup /
  // guideAnchor / tour chrome 由 overlaySweep 单独清掉，不挡住数字翻页器的范围证明。
  const isGuideChrome = (el) => {
    for (let n = el, i = 0; n && i < 10; n = n.parentElement, i++) {
      if (/ovui-popup|guideAnchor|GuideAnchor|c-lib-guide|firefly-popper|shepherd|tour[-_]/i.test(clsOf(n))) return true;
    }
    return false;
  };
  const otherOverlays = [...document.querySelectorAll(DIALOG_SEL)].filter(visible).filter(el => {
    if (el === root || root.contains(el) || el.contains(root)) return false;
    const cls = clsOf(el);
    if (/product-drawer-header|ovui-drawer__header|oc-drawer-header|drawer__body|drawer__footer/i.test(cls)) return false;
    if (isGuideChrome(el)) return false;
    const role = el.getAttribute('role') || '';
    const ariaModal = el.getAttribute('aria-modal') === 'true';
    if (role === 'dialog' || ariaModal) return true;
    if (/modal|Modal|dialog|Dialog|popup|Popup/i.test(cls)) return true;
    return false;
  });
  if (otherOverlays.length > 0) {
    return {
      ok: false, reason: 'numeric-pager-blocking-overlay-present', clicked: false,
      overlayClasses: otherOverlays.slice(0, 4).map(el => clsOf(el).slice(0, 80)),
    };
  }

  // "全部" must be the single active tab in this exact drawer
  const { owners, leaf } = scopeTabs(root);
  const active = owners.filter(el => /active|selected|current/i.test(clsOf(el)) || el.getAttribute('aria-selected') === 'true').map(leaf).map(s => s.replace(/\s+/g, ''));
  if (active.length !== 1 || active[0] !== '全部') return { ok: false, reason: 'numeric-pager-category-not-active', clicked: false };

  // the exact ovui pager region proven live this round, scoped strictly to this drawer
  const wrapper = [...root.querySelectorAll('.pagination-wrapper')].filter(visible);
  if (wrapper.length !== 1) return { ok: false, reason: 'numeric-pager-wrapper-not-unique', clicked: false };
  const ovui = [...wrapper[0].querySelectorAll('.ovui-pagination')].filter(visible);
  if (ovui.length !== 1) return { ok: false, reason: 'numeric-pager-ovui-pagination-not-unique', clicked: false };
  const turner = [...ovui[0].querySelectorAll('ul.ovui-page-turner')].filter(visible);
  if (turner.length !== 1) return { ok: false, reason: 'numeric-pager-turner-not-unique', clicked: false };
  const lis = [...turner[0].children].filter(el => el.tagName === 'LI' && /(^|\s)ovui-page-turner__item(\s|$)/.test(clsOf(el)));

  const disabledToken = el => /(^|\s)ovui-page-turner__item--disabled(\s|$)/.test(clsOf(el));

  // exactly one active (current) page li, and its own text must be a plain integer
  const activeLis = lis.filter(el => /(^|\s)ovui-page-turner__item--active(\s|$)/.test(clsOf(el)));
  if (activeLis.length !== 1) return { ok: false, reason: 'numeric-pager-current-page-not-unique', clicked: false };
  const activeText = txt(activeLis[0]);
  if (!/^\d{1,4}$/.test(activeText)) return { ok: false, reason: 'numeric-pager-current-page-not-a-number', clicked: false };
  const currentPage = Number(activeText);

  // exactly one next-icon, and it must belong to one of this turner's own li items
  const nextIconDivs = [...turner[0].querySelectorAll('.ovui-page-turner__next-icon')].filter(visible);
  if (nextIconDivs.length === 0) return { ok: false, reason: 'numeric-pager-no-next-control', clicked: false };
  if (nextIconDivs.length !== 1) return { ok: false, reason: 'numeric-pager-next-control-not-unique', clicked: false };
  const nextLi = nextIconDivs[0].closest('li.ovui-page-turner__item');
  if (!nextLi || lis.indexOf(nextLi) < 0) return { ok: false, reason: 'numeric-pager-next-control-not-a-known-item', clicked: false };

  // prev-icon is informational for 'read'/'next' (frozen common.prevDisabled readback
  // below); ONLY mode 'prev' may ever click it, under its own strict proof block.
  const prevIconDivs = [...turner[0].querySelectorAll('.ovui-page-turner__prev-icon')].filter(visible);
  const prevLi = prevIconDivs.length === 1 ? prevIconDivs[0].closest('li.ovui-page-turner__item') : null;

  // "disabled" is accepted ONLY from exactly one explicit ovui-page-turner__item--disabled
  // class token on the next li itself; an aria-disabled that disagrees with the class token
  // is 'unknown' (a hard stop), never silently read as enabled or as a proven boundary
  const nextDisabledClass = disabledToken(nextLi);
  const nextAriaDisabled = nextLi.getAttribute('aria-disabled') === 'true';
  let nextDisabled;
  if (nextAriaDisabled && !nextDisabledClass) nextDisabled = 'unknown';
  else if (nextDisabledClass) nextDisabled = true;
  else nextDisabled = false;

  // auxiliary readback: the total record text and the largest visible number leaf. NEVER used
  // to derive a total page count or to declare a boundary — only the explicit disabled token can.
  const regionText = txt(wrapper[0]);
  const recordMatch = regionText.match(/共\s*(\d+)\s*条记录/);
  const maxVisiblePageNumber = lis.filter(el => /^\d{1,4}$/.test(txt(el))).map(el => Number(txt(el))).reduce((m, n) => Math.max(m, n), 0) || null;

  // footer + checked cards use the exact same reading rules as drawerSnapshotInPage
  const footer = txt(root).match(/已选\s*(\d+)\s*\/\s*(\d{1,2})/);
  const footerSelectedCount = footer ? Number(footer[1]) : null;
  const footerRemainingCapacity = footer ? Number(footer[2]) : null;
  const cards = [...root.querySelectorAll('.card-container')].filter(visible).map(card => {
    const t = txt(card);
    const m = t.match(/ID\s*[:：]\s*(\d{15,20})/);
    const checks = [...card.querySelectorAll('input[type="checkbox"]')];
    return { id: m ? m[1] : null, checked: checks.length === 1 ? checks[0].checked === true : null };
  });
  const checkedIds = cards.filter(c => c.checked === true && c.id).map(c => String(c.id));

  const selectedIds = Array.isArray(payload.selectedIds) ? payload.selectedIds.map(String) : null;
  if (String(accountId) !== String(payload.accountId)) return { ok: false, reason: 'numeric-pager-account-mismatch', clicked: false };
  if (payload.expectedCurrentPage != null && currentPage !== Number(payload.expectedCurrentPage)) {
    return { ok: false, reason: 'numeric-pager-current-page-mismatch', clicked: false, currentPage };
  }
  if (payload.expectedSelectedCount != null && footerSelectedCount !== Number(payload.expectedSelectedCount)) {
    return { ok: false, reason: 'numeric-pager-footer-selected-count-mismatch', clicked: false, currentPage, footerSelectedCount };
  }
  if (payload.expectedCapacity != null && footerRemainingCapacity !== Number(payload.expectedCapacity)) {
    return { ok: false, reason: 'numeric-pager-footer-capacity-mismatch', clicked: false, currentPage, footerRemainingCapacity };
  }
  if (selectedIds && checkedIds.some(id => !selectedIds.includes(id))) {
    return { ok: false, reason: 'numeric-pager-checked-drift', clicked: false, currentPage, checkedIds };
  }

  const common = { currentPage, nextDisabled: nextDisabled === true, footerSelectedCount, footerRemainingCapacity, checkedIds, accountId, recordCount: recordMatch ? Number(recordMatch[1]) : null, maxVisiblePageNumber, prevDisabled: prevLi ? disabledToken(prevLi) : null };

  if (mode === 'read') return { ok: true, mode: 'read', clicked: false, ...common };

  if (mode === 'prev') {
    // S21 narrow backward step, exact mirror of the frozen 'next' contract: the unique
    // visible prev-icon must belong to one of this turner's own known li items, and
    // "disabled" is accepted ONLY from exactly one explicit ovui-page-turner__item--disabled
    // class token on that li (an aria-disabled disagreeing with the class token is
    // 'unknown' = hard stop, never a boundary and never clickable). Every scope proof above
    // (origin/path/aavid, unique account, unique drawer, no blocking overlay, 全部 active,
    // unique pager chain, unique numeric current page, footer/capacity, checked subset) has
    // already been re-read fresh inside THIS same synchronous evaluate before the click.
    if (prevIconDivs.length === 0) return { ok: false, reason: 'numeric-pager-no-prev-control', clicked: false };
    if (prevIconDivs.length !== 1) return { ok: false, reason: 'numeric-pager-prev-control-not-unique', clicked: false };
    const prevStepLi = prevIconDivs[0].closest('li.ovui-page-turner__item');
    if (!prevStepLi || lis.indexOf(prevStepLi) < 0) return { ok: false, reason: 'numeric-pager-prev-control-not-a-known-item', clicked: false };
    const prevDisabledClass = disabledToken(prevStepLi);
    const prevAriaDisabled = prevStepLi.getAttribute('aria-disabled') === 'true';
    let prevStepDisabled;
    if (prevAriaDisabled && !prevDisabledClass) prevStepDisabled = 'unknown';
    else if (prevDisabledClass) prevStepDisabled = true;
    else prevStepDisabled = false;
    if (prevStepDisabled === 'unknown') return { ok: false, reason: 'numeric-pager-prev-disabled-state-unknown', clicked: false, currentPage };
    if (prevStepDisabled === true) return { ok: true, mode: 'prev', boundary: true, clicked: false, ...common };
    prevStepLi.click();
    return { ok: true, mode: 'prev', clicked: true, ...common };
  }

  if (nextDisabled === 'unknown') return { ok: false, reason: 'numeric-pager-next-disabled-state-unknown', clicked: false, currentPage };
  if (nextDisabled === true) return { ok: true, mode: 'next', boundary: true, clicked: false, ...common };

  nextLi.click();
  return { ok: true, mode: 'next', clicked: true, ...common };
}

// Reads the single native scroll root (.product-list) of the unique product
// drawer. The scroll root is NOT disabled-tab evidence; it only reports the
// native scroll geometry and the accumulated visible card count. Self-contained
// for page.evaluate.
// 2026-11-22：全页 `.product-list` 会命中抽屉外残留 → native-scroll-root-not-unique；
// 与 drawerSnapshotInPage 同一抽屉签名后，再在抽屉内取唯一 .product-list。
function nativeScrollStateInPage() {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const DIALOG_SEL = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
  const TAB_SEL = '[class*="product-drawer-header-tab-item"],[class*="ovui-tabs__tab"]';
  const scopeTabs = scope => { const els = [...scope.querySelectorAll(TAB_SEL)].filter(visible); const leaf = e => { const desc = els.filter(x => x !== e && e.contains(x)); if (!desc.length) return txt(e); const deepest = desc.filter(d => !desc.some(o => o !== d && d.contains(o))); return txt(deepest[0]); }; return { owners: els.filter(e => !els.some(o => o !== e && o.contains(e))), leaf }; };
  const candidates = [...document.querySelectorAll(DIALOG_SEL)].filter(visible).filter(el => {
    const all = txt(el);
    if (/为商品添加抖音号/.test(all)) return false;
    const { owners, leaf } = scopeTabs(el);
    const tabs = owners.map(leaf).map(s => s.replace(/\s+/g, '').replace(/流量扶持/g, ''));
    const has = x => tabs.includes(x) || (x === '搜索趋势' && tabs.includes('搜索趋势推荐'));
    return has('全部') && has('店铺新品') && has('破圈尖货') && has('搜索趋势') && /已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(all) && [...el.querySelectorAll('button,[role="button"]')].some(b => visible(b) && txt(b) === '下一步');
  });
  const drawerRoots = candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)));
  const pickUniqueList = (scopeEl) => {
    const all = [...(scopeEl || document).querySelectorAll('.product-list')].filter(visible);
    const leaf = all.filter(el => !all.some(o => o !== el && o.contains(el)));
    if (leaf.length === 1) return leaf[0];
    if (leaf.length > 1) {
      const scored = leaf.map(el => {
        const n = [...el.querySelectorAll('.card-container')].filter(visible).length;
        const r = el.getBoundingClientRect();
        return { el, n, area: Math.round((r.width || 0) * (r.height || 0)), scrollHeight: el.scrollHeight || 0 };
      });
      scored.sort((a, b) => (b.n - a.n) || (b.area - a.area) || (b.scrollHeight - a.scrollHeight));
      // 多个可见列表时取卡片数/面积最大者（实机偶发双 .product-list）
      if (scored[0].area > 0) return scored[0].el;
    }
    return null;
  };
  let root = drawerRoots.length === 1 ? pickUniqueList(drawerRoots[0]) : null;
  if (!root) root = pickUniqueList(document);
  if (!root) return { ok: false, reason: 'native-scroll-root-not-unique', count: 0, drawerCount: drawerRoots.length };
  return { ok: true, scrollTop: root.scrollTop || 0, scrollHeight: root.scrollHeight || 0, clientHeight: root.clientHeight || 0, cardCount: [...root.querySelectorAll('.card-container')].filter(visible).length };
}

// Performs exactly one native scroll step toward the bottom of the unique
// .product-list root. It never clicks a business control, never fabricates a
// numeric page, and reports the geometry before/after so the caller can require
// a fresh matching response plus at least one new DOM id before advancing.
// NARROW LAYOUT EXCEPTION (r19/r20/r21 field evidence): when the root is ALREADY at
// the loading edge and its unique direct-last EMPTY native loading sentinel (DIV,
// zero children AND empty textContent, visible via vShow, height 0, marker top exceeds the
// root bottom by 0<gap<1px) is clipped at the crop boundary, the component's own
// IntersectionObserver (root null, threshold 0.8) never reaches ratio>=0.8, so it never
// emits the fetch and progress stalls with hasMore still true. In exactly that verified
// shape we apply a tiny, bounded temporary height/min-height of 5px and then re-scroll to
// the NEW loading edge (the nudge extends scrollHeight; without the second scroll the
// marker stays outside the viewport and the real observer never fires). 5px guarantees
// ratio > 0.8 for every admitted 0<gap<1 after integer scroll-height rounding; the fixed
// 2px r20 value could not (e.g. 0.4375px gap => ratio 0.78125). The CALLER must restore
// it in a finally. Any other structure (no such marker / hidden / non-empty text or
// children / not at the edge / not clipped by <1px) keeps the original pure-scroll
// behavior with zero style change.
function nativeScrollStepInPage() {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const NUDGE_PX = '5px';
  // 2026-11-22：必须限制在唯一商品抽屉内，避免全页多个 .product-list 误伤。
  const DIALOG_SEL = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
  const TAB_SEL = '[class*="product-drawer-header-tab-item"],[class*="ovui-tabs__tab"]';
  const scopeTabs = scope => { const els = [...scope.querySelectorAll(TAB_SEL)].filter(visible); const leaf = e => { const desc = els.filter(x => x !== e && e.contains(x)); if (!desc.length) return txt(e); const deepest = desc.filter(d => !desc.some(o => o !== d && d.contains(o))); return txt(deepest[0]); }; return { owners: els.filter(e => !els.some(o => o !== e && o.contains(e))), leaf }; };
  const candidates = [...document.querySelectorAll(DIALOG_SEL)].filter(visible).filter(el => {
    const all = txt(el);
    if (/为商品添加抖音号/.test(all)) return false;
    const { owners, leaf } = scopeTabs(el);
    const tabs = owners.map(leaf).map(s => s.replace(/\s+/g, '').replace(/流量扶持/g, ''));
    const has = x => tabs.includes(x) || (x === '搜索趋势' && tabs.includes('搜索趋势推荐'));
    return has('全部') && has('店铺新品') && has('破圈尖货') && has('搜索趋势') && /已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(all) && [...el.querySelectorAll('button,[role="button"]')].some(b => visible(b) && txt(b) === '下一步');
  });
  const drawerRoots = candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)));
  const pickUniqueList = (scopeEl) => {
    const all = [...(scopeEl || document).querySelectorAll('.product-list')].filter(visible);
    const leaf = all.filter(el => !all.some(o => o !== el && o.contains(el)));
    if (leaf.length === 1) return leaf[0];
    if (leaf.length > 1) {
      const scored = leaf.map(el => {
        const n = [...el.querySelectorAll('.card-container')].filter(visible).length;
        const r = el.getBoundingClientRect();
        return { el, n, area: Math.round((r.width || 0) * (r.height || 0)), scrollHeight: el.scrollHeight || 0 };
      });
      scored.sort((a, b) => (b.n - a.n) || (b.area - a.area) || (b.scrollHeight - a.scrollHeight));
      if (scored[0].area > 0) return scored[0].el;
    }
    return null;
  };
  let root = drawerRoots.length === 1 ? pickUniqueList(drawerRoots[0]) : null;
  if (!root) root = pickUniqueList(document);
  if (!root) throw new Error('native-scroll-root-not-unique');
  const before = { scrollTop: root.scrollTop || 0, scrollHeight: root.scrollHeight || 0, clientHeight: root.clientHeight || 0, cardCount: [...root.querySelectorAll('.card-container')].filter(visible).length };
  // The native loading edge is the deepest offset the root can reach in one
  // action: scrollHeight minus clientHeight. A single clientHeight step stalls
  // short of it whenever the remaining distance exceeds one viewport (e.g.
  // top560/height2460/client670 stops at 1230 instead of 1790), so the next
  // batch never triggers. Advance directly to the loading edge in ONE assignment;
  // this is still a native scroll only — no business click, no numeric page, no
  // network — and the caller still requires a fresh response plus new DOM ids.
  const loadingEdge = Math.max(0, before.scrollHeight - before.clientHeight);
  if (loadingEdge > before.scrollTop) root.scrollTop = loadingEdge;
  let marker = { nudged: false };
  try {
    const atEdge = (root.scrollTop || 0) >= loadingEdge;
    const childEls = [...(root.children || [])];
    const lastEl = childEls.length ? childEls[childEls.length - 1] : null;
    if (atEdge && lastEl && String(lastEl.tagName).toUpperCase() === 'DIV' && (lastEl.children || []).length === 0 && !String(lastEl.textContent || '').trim()) {
      const disp = getComputedStyle(lastEl).display;
      const rootRect = root.getBoundingClientRect();
      const rootBottom = (rootRect.top || 0) + (rootRect.height || 0);
      const mRect = lastEl.getBoundingClientRect();
      const mHeight = mRect.height || 0;
      const gap = (mRect.top || 0) - rootBottom;
      if (disp !== 'none' && mHeight === 0 && gap > 0 && gap < 1) {
        marker = {
          nudged: true,
          previous: {
            height: lastEl.style.getPropertyValue('height'),
            heightPriority: lastEl.style.getPropertyPriority('height'),
            minHeight: lastEl.style.getPropertyValue('min-height'),
            minHeightPriority: lastEl.style.getPropertyPriority('min-height'),
          },
        };
        lastEl.style.setProperty('height', NUDGE_PX, '');
        lastEl.style.setProperty('min-height', NUDGE_PX, '');
        // The nudge extends the scroll content, so the loading edge moved DOWN: re-scroll
        // to the NEW scrollHeight-clientHeight, otherwise the marker stays outside the
        // cropped viewport and the real IntersectionObserver never fires.
        const nudgedEdge = Math.max(0, (root.scrollHeight || 0) - (root.clientHeight || 0));
        if (nudgedEdge > (root.scrollTop || 0)) root.scrollTop = nudgedEdge;
      }
    }
  } catch (_) { /* unknown marker shape: never manipulate, keep the pure scroll */ }
  const finalEdge = marker.nudged ? Math.max(0, (root.scrollHeight || 0) - (root.clientHeight || 0)) : loadingEdge;
  return { ok: true, before, after: { scrollTop: root.scrollTop || 0, loadingEdge: finalEdge }, marker };
}

// Restore a marker nudged by nativeScrollStepInPage. The ONLY accepted target is the
// root's unique direct-last empty sentinel (DIV, zero children, empty textContent) whose
// inline height AND min-height equal the exact NUDGE value this round applied. It never
// pops an arbitrary same-style node from elsewhere in the root. When the target matches,
// ONLY height/min-height and their priorities revert to the caller-supplied previous
// values (removing the property when it was previously absent); the whole style attribute
// is never rewritten, so a later Vue vShow display:none / hasMore=false and every other
// inline property are preserved. If the token is not present (never nudged / shape
// changed) it does nothing and reports restored:false.
function restoreNativeMarkerNudgeInPage(previous) {
  const NUDGE_PX = '5px';
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const DIALOG_SEL = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
  const TAB_SEL = '[class*="product-drawer-header-tab-item"],[class*="ovui-tabs__tab"]';
  const scopeTabs = scope => { const els = [...scope.querySelectorAll(TAB_SEL)].filter(visible); const leaf = e => { const desc = els.filter(x => x !== e && e.contains(x)); if (!desc.length) return txt(e); const deepest = desc.filter(d => !desc.some(o => o !== d && d.contains(o))); return txt(deepest[0]); }; return { owners: els.filter(e => !els.some(o => o !== e && o.contains(e))), leaf }; };
  const candidates = [...document.querySelectorAll(DIALOG_SEL)].filter(visible).filter(el => {
    const all = txt(el);
    if (/为商品添加抖音号/.test(all)) return false;
    const { owners, leaf } = scopeTabs(el);
    const tabs = owners.map(leaf).map(s => s.replace(/\s+/g, '').replace(/流量扶持/g, ''));
    const has = x => tabs.includes(x) || (x === '搜索趋势' && tabs.includes('搜索趋势推荐'));
    return has('全部') && has('店铺新品') && has('破圈尖货') && has('搜索趋势') && /已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(all) && [...el.querySelectorAll('button,[role="button"]')].some(b => visible(b) && txt(b) === '下一步');
  });
  const drawerRoots = candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)));
  const pickUniqueList = (scopeEl) => {
    const all = [...(scopeEl || document).querySelectorAll('.product-list')].filter(visible);
    const leaf = all.filter(el => !all.some(o => o !== el && o.contains(el)));
    if (leaf.length === 1) return leaf[0];
    if (leaf.length > 1) {
      const scored = leaf.map(el => {
        const n = [...el.querySelectorAll('.card-container')].filter(visible).length;
        const r = el.getBoundingClientRect();
        return { el, n, area: Math.round((r.width || 0) * (r.height || 0)), scrollHeight: el.scrollHeight || 0 };
      });
      scored.sort((a, b) => (b.n - a.n) || (b.area - a.area) || (b.scrollHeight - a.scrollHeight));
      if (scored[0].area > 0) return scored[0].el;
    }
    return null;
  };
  let root = drawerRoots.length === 1 ? pickUniqueList(drawerRoots[0]) : null;
  if (!root) root = pickUniqueList(document);
  if (!root) return { restored: false, reason: 'native-scroll-root-not-unique' };
  const childEls = [...(root.children || [])];
  const marker = childEls.length ? childEls[childEls.length - 1] : null;
  const isNudgedSentinel = !!marker && String(marker.tagName).toUpperCase() === 'DIV'
    && (marker.children || []).length === 0 && !String(marker.textContent || '').trim()
    && marker.style.getPropertyValue('height') === NUDGE_PX && marker.style.getPropertyValue('min-height') === NUDGE_PX;
  if (!isNudgedSentinel) return { restored: false, reason: 'native-marker-token-absent' };
  const prev = previous || {};
  const apply = (prop, value, priority) => { if (!value) marker.style.removeProperty(prop); else marker.style.setProperty(prop, value, priority || ''); };
  apply('height', prev.height, prev.heightPriority);
  apply('min-height', prev.minHeight, prev.minHeightPriority);
  return { restored: true };
}

function clickDrawerTabInPage(name) {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const norm = x => String(x).replace(/\s+/g, '').replace(/流量扶持/g, '');
  const TAB_SEL = '[class*="product-drawer-header-tab-item"],[class*="ovui-tabs__tab"]';
  const leafLabel = (e, els) => { const desc = els.filter(x => x !== e && e.contains(x)); if (!desc.length) return txt(e); const deepest = desc.filter(d => !desc.some(o => o !== d && d.contains(o))); return txt(deepest[0]); };
  const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible);
  const roots = dialogs.filter(el => {
    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ');
    const els = [...el.querySelectorAll(TAB_SEL)].filter(visible);
    const owners = els.filter(e => !els.some(o => o !== e && o.contains(e)));
    const labels = owners.map(e => norm(leafLabel(e, els)));
    const has = x => labels.includes(x) || (x === '搜索趋势' && labels.includes('搜索趋势推荐'));
    return !/为商品添加抖音号/.test(t) && has('全部') && has('店铺新品') && has('破圈尖货') && has('搜索趋势') && /已选\s*\d+\s*\/\s*\d+/.test(t);
  }).filter(el => !dialogs.some(other => other !== el && other.contains(el)));
  if (roots.length !== 1) throw new Error('product-drawer-not-unique');
  const drawer = roots[0];
  const tabAll = [...drawer.querySelectorAll(TAB_SEL)];
  const target = norm(name);
  const candidates = tabAll.filter(e => norm(leafLabel(e, tabAll)) === target || (target === '搜索趋势' && norm(leafLabel(e, tabAll)) === '搜索趋势推荐'));
  const owners = candidates.filter(e => !candidates.some(o => o !== e && o.contains(e)));
  if (owners.length !== 1) throw new Error('category-tab-not-unique:' + name);
  const owner = owners[0];
  if (!visible(owner)) throw new Error('category-tab-not-visible:' + name);
  const tokens = c => String(c == null ? '' : c).split(/\s+/);
  const ownerTokens = tokens(owner.className);
  if (ownerTokens.includes('ovui-tabs__tab-btn') && !ownerTokens.includes('ovui-tabs__tab')) {
    for (let p = owner.parentElement; p && p !== drawer; p = p.parentElement) if (tokens(p.className).includes('ovui-tabs__tab')) throw new Error('category-tab-owner-unknown:' + name);
  }
  const DISABLED_EXACT_TOKENS = ['ovui-tabs__tab--disabled', 'is-disabled', 'disabled'];
  for (let p = owner; p; p = p.parentElement) {
    // Real disabled evidence only: native disabled, inherited aria-disabled, or an
    // exact disabled token. Scroll-edge classes such as
    // ovui-tabs__nav-list-scroll-container--disabled-left must not match here.
    if (p.disabled === true || p.getAttribute('aria-disabled') === 'true' || tokens(p.className).some(t => DISABLED_EXACT_TOKENS.indexOf(t) !== -1)) throw new Error('category-tab-disabled:' + name);
    if (p === drawer) break;
  }
  const before = owner.getAttribute('aria-selected') === 'true' || /active|selected|current/i.test(String(owner.className || ''));
  if (!before) owner.click();
  return { clicked: !before, alreadyActive: before };
}

function selectNativeCardInPage(productId) {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible);
  const roots = dialogs.filter(el => /全部/.test(txt(el)) && /已选\s*\d+\s*\/\s*\d+/.test(txt(el)) && !/为商品添加抖音号/.test(txt(el))).filter(el => !dialogs.some(o => o !== el && o.contains(el)));
  if (roots.length !== 1) throw new Error('product-drawer-not-unique');
  const cards = [...roots[0].querySelectorAll('.card-container')].filter(visible).filter(c => {
    const m = txt(c).match(/ID\s*[:：]\s*(\d{15,20})/);
    return m && m[1] === String(productId);
  });
  if (cards.length !== 1) throw new Error('product-card-not-unique:' + productId);
  const card = cards[0];
  if (card.querySelector('.card-product-item--disabled')) throw new Error('product-card-disabled:' + productId);
  const inputs = [...card.querySelectorAll('input[type="checkbox"]')];
  if (inputs.length !== 1 || inputs[0].disabled) throw new Error('native-product-checkbox-not-unique:' + productId);
  const input = inputs[0];
  if (input.closest('.card-product-item--disabled,[aria-disabled="true"],[disabled]')
    || [...input.labels || []].some(l => l.matches('[aria-disabled="true"],[disabled]'))) throw new Error('product-card-disabled:' + productId);
  if (input.checked === true) return { id: String(productId), clicked: false, checkedNow: true, alreadyChecked: true };
  const labels = [...card.querySelectorAll('label')].filter(visible).filter(l => l.contains(input));
  if (labels.length === 1) labels[0].click(); else input.click();
  // The click is a single native label/input action only. A controlled checkbox
  // updates asynchronously and the input node may be re-rendered, so this evaluate
  // MUST NOT read the cached input.checked to decide success (that threw the old
  // product-checkbox-readback-failed before the UI landed). The caller performs a
  // bounded FRESH re-read on the latest node and footer count to confirm.
  return { id: String(productId), clicked: true, checkedNow: input.checked === true, pending: input.checked !== true };
}

function deselectNativeCardInPage(productId) {
  const visible = e => { const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const roots=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(el=>/全部/.test(txt(el))&&/已选\s*\d+\s*\/\s*\d+/.test(txt(el))&&!/为商品添加抖音号/.test(txt(el)));
  const drawers=roots.filter(el=>!roots.some(o=>o!==el&&o.contains(el)));
  if(drawers.length!==1)throw new Error('product-drawer-not-unique');
  const cards=[...drawers[0].querySelectorAll('.card-container')].filter(visible).filter(c=>{const m=txt(c).match(/ID\s*[:：]\s*(\d{15,20})/);return m&&m[1]===String(productId);});
  if(cards.length!==1)throw new Error('product-card-not-unique:'+productId);
  const checks=[...cards[0].querySelectorAll('input[type="checkbox"]')];
  if(checks.length!==1||checks[0].disabled)throw new Error('native-product-checkbox-not-unique:'+productId);
  if(!checks[0].checked) return {id:String(productId),clicked:false,checkedNow:false,alreadyUnchecked:true};
  const labels=[...cards[0].querySelectorAll('label')].filter(visible).filter(l=>l.contains(checks[0]));if(labels.length===1)labels[0].click();else checks[0].click();
  // Single native toggle only; the caller confirms the unchecked landing with a
  // bounded fresh re-read. Never reverse-toggle here, never trust the cached value.
  return {id:String(productId),clicked:true,checkedNow:checks[0].checked===true,pending:checks[0].checked===true};
}

// Self-contained draft-removal identity gate, inlined into each page.evaluate callback
// (a serialized callback can never reference a module helper). The real creation-page
// header .qc-page-navigator-container may be ABSENT, so fall back to the narrowest live
// account navigator (.qc-navigator-account) with a single proven id; URL/route alone is
// never treated as account confirmation.
function removeNativeCardInPage(input) {
  // Self-contained: `input` is either the legacy bare product id string (old
  // tests / calls) or {productId, accountId} from the generic per-shop driver.
  const productId = (input && typeof input === 'object') ? String(input.productId) : String(input);
  if (location.origin !== 'https://qianchuan.jinritemai.com' || !/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(location.pathname)) throw new Error('draft-remove-not-authorized-creation-route');
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const ACCOUNT=(input && typeof input === 'object' && input.accountId) ? String(input.accountId) : '1710242295996424';
  {
    const aavids=new URLSearchParams(String((typeof location!=='undefined'&&location.search)||'')).getAll('aavid');
    if(aavids.length!==1||aavids[0]!==ACCOUNT) throw new Error('draft-remove-account-identity-unknown');
    const idsOf=els=>new Set(els.flatMap(n=>[...txt(n).matchAll(/ID\s*[:：]\s*(\d{8,20})/g)].map(m=>m[1])));
    const legacy=[...document.querySelectorAll('.qc-page-navigator-container')].filter(visible);
    // The narrow .qc-navigator-account fallback is used ONLY when the legacy container is
    // entirely ABSENT. A present-but-conflicting / multiple legacy header must never be
    // overridden by a matching narrow nav (that would let a wrong account pass).
    if(legacy.length===0){
      const navs=[...document.querySelectorAll('.qc-navigator-account')].filter(visible);
      const ids=idsOf(navs);
      if(navs.length!==1||ids.size!==1||[...ids][0]!==ACCOUNT) throw new Error('draft-remove-account-identity-unknown');
    } else {
      const ids=idsOf(legacy);
      if(legacy.length!==1||ids.size!==1||[...ids][0]!==ACCOUNT) throw new Error('draft-remove-account-identity-unknown');
    }
  }
  const roots = [...document.querySelectorAll('table,[role="table"],[role="grid"],[class*="table"],[class*="Table"]')].filter(visible).filter(el => {
    const t = txt(el); return ['商品信息', '投放抖音号', '素材', '操作'].every(h => t.includes(h));
  });
  const scored = roots.map(el => ({ el, rows: [...el.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(r => /ID\s*[:：]\s*\d{15,20}/.test(txt(r))).length }));
  const max = Math.max(0, ...scored.map(x => x.rows));
  const best = scored.filter(x => x.rows === max).filter(x => !scored.some(y => y !== x && y.rows === max && x.el.contains(y.el)));
  if (best.length !== 1) throw new Error('creation-table-not-unique');
  const rows = [...best[0].el.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(r => {
    const ids = [...txt(r).matchAll(/ID\s*[:：]\s*(\d{15,20})/g)].map(m => m[1]); return ids.length === 1 && ids[0] === String(productId);
  });
  if (rows.length !== 1) throw new Error('creation-row-not-unique:' + productId);
  const buttons = [...rows[0].querySelectorAll('button,[role="button"],a')].filter(visible).filter(b => txt(b) === '删除');
  if (buttons.length !== 1) throw new Error('draft-remove-control-not-unique:' + productId);
  buttons[0].click();
  // Contract frozen by plan-workflow.test.cjs: exactly {clicked, productId}. A non-throwing return
  // IS the narrow in-row deletion proof -- it was reached only after re-verifying the authorized
  // creation route, the exact account identity, a UNIQUE table, the UNIQUE target draft row for
  // THIS productId, and a UNIQUE 删除 control that was then clicked once. repairDraft turns that
  // proven success into the removeProof it forwards to confirmDraftRemovalInPage.
  return { clicked: true, productId: String(productId) };
}

function confirmDraftRemovalInPage(input) {
  const productId = (input && typeof input === 'object') ? String(input.productId) : String(input);
  if (location.origin !== 'https://qianchuan.jinritemai.com' || !/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(location.pathname)) throw new Error('draft-remove-confirm-not-authorized-creation-route');
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const ACCOUNT=(input && typeof input === 'object' && input.accountId) ? String(input.accountId) : '1710242295996424';
  {
    const aavids=new URLSearchParams(String((typeof location!=='undefined'&&location.search)||'')).getAll('aavid');
    if(aavids.length!==1||aavids[0]!==ACCOUNT) throw new Error('draft-remove-confirm-account-identity-unknown');
    const idsOf=els=>new Set(els.flatMap(n=>[...txt(n).matchAll(/ID\s*[:：]\s*(\d{8,20})/g)].map(m=>m[1])));
    const legacy=[...document.querySelectorAll('.qc-page-navigator-container')].filter(visible);
    if(legacy.length===0){
      const navs=[...document.querySelectorAll('.qc-navigator-account')].filter(visible);
      const ids=idsOf(navs);
      if(navs.length!==1||ids.size!==1||[...ids][0]!==ACCOUNT) throw new Error('draft-remove-confirm-account-identity-unknown');
    } else {
      const ids=idsOf(legacy);
      if(legacy.length!==1||ids.size!==1||[...ids][0]!==ACCOUNT) throw new Error('draft-remove-confirm-account-identity-unknown');
    }
  }
  // A draft row 删除 removes the row IMMEDIATELY with no confirmation on the real page. We
  // never demand the removed row still exist. Only a deletion-confirm dialog naming the exact
  // product is clicked (once). A real draft removal success requires the target row to be
  // genuinely ABSENT AND no OTHER modal open: any present-but-unrecognised modal is an
  // unknown-dialog stop with ZERO confirm (never reported as noDialog success).
  const sel='[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"],[class*="popconfirm"],[class*="Popconfirm"],[class*="pop-confirm"]';
  const clsOfGuide=e=>String((e.className&&e.className.baseVal!==undefined)?e.className.baseVal:(e.className||''));
  // 2026-11-22：Shepherd / guide chrome 常带 role=dialog，不能当成业务删除确认弹窗。
  const isGuideChrome=el=>{
    for(let n=el,i=0;n&&i<10;n=n.parentElement,i++){
      if(/guideAnchor|GuideAnchor|c-lib-guide|firefly-popper|shepherd|tour[-_]/i.test(clsOfGuide(n))) return true;
    }
    return false;
  };
  // 2026-11-22：不能用泛 [class*=popover]——页面常驻几十个 ocean-vmok-plugin-oc-popover
  // 空壳，会把删除确认打成 draft-remove-unknown-modal{modalCount:29}。只收「确定+取消」的气泡。
  const clsOfEarly=el=>String((el.getAttribute&&el.getAttribute('class'))||el.className||'');
  const confirmPops=[...document.querySelectorAll('[class*="popover"],[class*="Popover"]')].filter(visible).filter(el=>{
    if(/ocean-vmok-plugin|vmok-plugin|shepherd|guideAnchor/i.test(clsOfEarly(el))) return false;
    const btns=[...el.querySelectorAll('button,[role="button"]')].filter(visible);
    const ok=btns.some(b=>['确定','确认','删除'].includes(txt(b)));
    const cancel=btns.some(b=>['取消','再想想'].includes(txt(b)));
    return ok&&cancel;
  });
  // 同一弹窗可能同时匹配语义模态和带确认按钮的 popover，只计一个实际 DOM 节点。
  const allVisible=[...new Set([...document.querySelectorAll(sel),...confirmPops])].filter(visible).filter(el=>{
    if(isGuideChrome(el)) return false;
    // Aurora 把模态遮罩挂在弹窗外。只有无文本、无控件的原生遮罩才可排除。
    const decorativeMask=/(^|\s)aurora-qc-modal-mask(\s|$)/.test(clsOfEarly(el))
      && el.getAttribute('role')!=='dialog' && el.getAttribute('aria-modal')!=='true'
      && txt(el)==='' && el.querySelectorAll('button,[role="button"],a,input,select,textarea,[tabindex]').length===0;
    return !decorativeMask;
  });
  const rootsOf=arr=>arr.filter(el=>!arr.some(o=>o!==el&&o.contains(el)));
  const rowExists=id=>[...document.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).some(r=>{const rid=[...txt(r).matchAll(/ID\s*[:：]\s*(\d{15,20})/g)].map(m=>m[1]);return rid.length===1&&rid[0]===String(id);});
  // 有界脱敏现场诊断（随原 Error 文本携带）：只读描述可见模态根的 tag/class/role、短文本、
  // 可见按钮，以及目标草稿行是否仍在。无 Cookie/HTML 全页/网络/存储；≥8 位数字掩码；
  // 顶层根至多 3 个、按钮至多 3 个、总长 ≤400 字符。识别 token 与零点击/停止语义不变。
  const scrub=t=>String(t==null?'':t).replace(/\s+/g,' ').replace(/\d{8,}/g,'***').trim().slice(0,80);
  const sceneOf=(els,id)=>{
    const scene={ modalCount:els.length, modals:rootsOf(els).slice(0,3).map(el=>({
      tag:String(el.tagName||'').toLowerCase().slice(0,16),
      cls:scrub((el.getAttribute&&el.getAttribute('class'))||'').slice(0,64),
      role:scrub((el.getAttribute&&el.getAttribute('role'))||'').slice(0,16),
      text:scrub(txt(el)),
      buttons:[...(el.querySelectorAll?el.querySelectorAll('button,[role="button"],a'):[])].filter(visible).slice(0,3).map(b=>scrub(txt(b)).slice(0,24))
    })), targetRowPresent:rowExists(id) };
    let s; try { s=JSON.stringify(scene); } catch(_) { s='{"modalCount":'+els.length+'}'; }
    return String(s||'').slice(0,400);
  };
  const del=allVisible.filter(d=>txt(d).includes(String(productId))&&/删除|移除/.test(txt(d)));
  const delRoots=rootsOf(del);
  if(delRoots.length===1){
    const buttons=[...delRoots[0].querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>['确定','删除','移除','确认'].includes(txt(b)));
    if(buttons.length!==1) throw new Error('draft-remove-confirm-not-unique');
    buttons[0].click();
    return { confirmed: true };
  }
  if(delRoots.length>1) throw new Error('draft-remove-dialog-not-unique');
  // Known creation-page draft-removal confirm that does NOT restate the product id
  // (real 瑾漂亮 platform): root div.ovui-modal__wrap.oc-modal-wrap, title "确定要删除商品吗？",
  // body "删除商品时，已添加的抖音号、素材将同步被清空", buttons 取消 / 确认. Because the id-bearing
  // `del` path above cannot match it, it is recognized by exact title+body and clicked ONLY when:
  //   (a) exactly one such known root exists AND it is the SOLE visible modal root (no other/多根),
  //   (b) the caller supplied a fresh narrow in-row deletion proof from removeNativeCardInPage tying
  //       it to THIS product/account on the authorized creation route (route re-verified live above),
  //   (c) a SINGLE enabled 确认 control exists (取消 ignored; disabled/多确认 refuse).
  // Anything else = zero-confirm refuse. A stray manager-page ad-delete has neither the creation
  // route (guarded above) nor the proof, so it can never be blind-confirmed on title alone.
  const KNOWN_DRAFT_TITLE='确定要删除商品吗？';
  const KNOWN_DRAFT_BODY='删除商品时，已添加的抖音号、素材将同步被清空';
  const clsOf=el=>String((el.getAttribute&&el.getAttribute('class'))||el.className||'');
  const isDisabled=el=>el.disabled===true||(el.getAttribute&&el.getAttribute('aria-disabled')==='true')||/disabled/i.test(clsOf(el));
  const allRoots=rootsOf(allVisible);
  const knownRoots=allRoots.filter(el=>{const t=txt(el);return t.includes(KNOWN_DRAFT_TITLE)&&t.includes(KNOWN_DRAFT_BODY);});
  if(knownRoots.length>0){
    if(knownRoots.length!==1||allRoots.length!==1) throw new Error('draft-remove-known-modal-not-unique '+sceneOf(allVisible,productId));
    const proof=(input&&typeof input==='object')?input.removeProof:null;
    const proofOk=!!proof&&typeof proof==='object'&&proof.rowProof===true
      &&String(proof.productId)===String(productId)&&String(proof.accountId)===String(ACCOUNT)
      &&(proof.route==='uni-creation/overall-product-multi'||proof.route==='create-ad/overall-product');
    if(!proofOk) throw new Error('draft-remove-known-modal-unproven');
    const confirms=[...knownRoots[0].querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>txt(b)==='确认'&&!isDisabled(b));
    if(confirms.length!==1) throw new Error('draft-remove-confirm-not-unique');
    confirms[0].click();
    return { confirmed: true, known: true };
  }
  // 2026-11-22：行内「删除」后常见 ovui/antd Popconfirm（不在 dialog 选择器里）。
  // 仅在携带 removeProof 时，点唯一「确定/确认」；取消旁必须有取消类按钮防误点。
  const proof=(input&&typeof input==='object')?input.removeProof:null;
  const proofOk=!!proof&&typeof proof==='object'&&proof.rowProof===true
    &&String(proof.productId)===String(productId)&&String(proof.accountId)===String(ACCOUNT)
    &&(proof.route==='uni-creation/overall-product-multi'||proof.route==='create-ad/overall-product');
  if(proofOk){
    const popRoots=allRoots.filter(el=>{
      const t=txt(el); const cls=clsOf(el);
      if(!/popconfirm|Popconfirm|popover|Popover|pop-confirm/i.test(cls) && !/确定删除|确认删除|删除该商品|是否删除/.test(t)) return false;
      const btns=[...el.querySelectorAll('button,[role="button"]')].filter(visible);
      const ok=btns.filter(b=>['确定','确认','删除'].includes(txt(b))&&!isDisabled(b));
      const cancel=btns.filter(b=>['取消','再想想'].includes(txt(b)));
      return ok.length===1&&cancel.length>=1;
    });
    if(popRoots.length===1){
      const okBtn=[...popRoots[0].querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>['确定','确认','删除'].includes(txt(b))&&!isDisabled(b));
      if(okBtn.length===1){ okBtn[0].click(); return { confirmed: true, popconfirm: true }; }
    }
  }
  if(allVisible.length>0) throw new Error('draft-remove-unknown-modal ' + sceneOf(allVisible, productId));
  const rowStill=rowExists(productId);
  if(rowStill) throw new Error('draft-remove-row-still-present ' + sceneOf(allVisible, productId));
  return { noDialog: true };
}

function bindingDrawerSnapshotInPage() {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  // A real ovui checkbox may be blocked by an ancestor label carrying the
  // ovui-checkbox--disabled class even when the cached input.disabled is false,
  // so disabled evidence is read from the label/ancestor chain, never the input.
  const disabledEl = el => {
    for (let n = el; n; n = n.parentElement) {
      const cn = typeof n.className === 'string' ? n.className : ((n.getAttribute && n.getAttribute('class')) || '');
      if (/\bovui-checkbox--disabled\b/.test(String(cn))) return true;
      if (n.getAttribute && n.getAttribute('aria-disabled') === 'true') return true;
      if (n.disabled === true) return true;
    }
    return false;
  };
  const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(e => /为商品添加抖音号/.test(txt(e)));
  const roots = dialogs.filter(el => !dialogs.some(o => o !== el && o.contains(el)));
  if (roots.length !== 1) return { ok: false, reason: 'account-drawer-not-unique', count: roots.length };
  const root = roots[0];
    const rows = [...root.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(row => !row.closest('thead') && !row.querySelector('th')).map(row => {
    const text = txt(row);
    // Hover tooltips may live in title / aria-label instead of row text (the real
    // disabled checkbox copy appears on hover). Capture them additively so explicit
    // duplicate evidence is readable WITHOUT treating a gray checkbox as proof.
    const hover = [...row.querySelectorAll('[title],[aria-label]')]
      .map(e => e.getAttribute('title') || e.getAttribute('aria-label') || '').filter(Boolean).join(' ');
    const accountIds = [...text.matchAll(/ID\s*[:：]?\s*([A-Za-z0-9_-]{8,32})/g)].map(m => m[1]);
    const checks = [...row.querySelectorAll('input[type="checkbox"]')].filter(visible);
    const label = checks.length === 1 ? checks[0].closest('label') : null;
    return { text: (text + (hover ? ' ' + hover : '')).slice(0,300), ids: accountIds, checked: checks.length === 1 ? checks[0].checked === true : null, labelDisabled: label ? disabledEl(label) : null };
  }).filter(r => r.ids.length > 0);
  const headers = [...root.querySelectorAll('thead label.ovui-checkbox,th label.ovui-checkbox,[class*="table-header"] label.ovui-checkbox')].filter(visible);
  const footer = txt(root).match(/当前商品已选\s*[：:]?\s*(\d+)\s*\/\s*(\d+)/);
  // The batch action is a real BUTTON, not a checkbox: clicking it opens a separate
  // confirm modal. Report it as a button so the driver never fakes a checkbox path.
  const batchBtns = [...root.querySelectorAll('button,[role="button"]')].filter(visible).filter(b => txt(b) === '将所选抖音号批量添加至所有商品');
  const batchEnabled = batchBtns.length === 1 ? (batchBtns[0].disabled !== true && batchBtns[0].getAttribute('aria-disabled') !== 'true') : null;
  const buttons = [...root.querySelectorAll('button')].filter(visible).filter(b => txt(b) === '确定');
  // The drawer's left product list is a set of .panel nodes, each carrying the product id in its
  // id attribute; exactly one carries the "active" class and its accounts are what the row table
  // above reflects. Report the ordered panel ids and the unique active id so the driver can prove
  // WHICH product is the batch anchor (never assume the first). className string token match only
  // (no classList), so the read stays valid in the offline DOM harness too.
  const panelEls = [...root.querySelectorAll('.panel')].filter(visible);
  const panelId = el => String((el.getAttribute && el.getAttribute('id')) || '');
  const panelProductIds = panelEls.map(panelId).filter(id => /^\d{15,20}$/.test(id));
  const activeProductIds = panelEls
    .filter(el => String(el.className || '').split(/\s+/).includes('active'))
    .map(panelId).filter(id => /^\d{15,20}$/.test(id));
  // A switched product panel keeps the PREVIOUS panel's cached rows / disabled checkboxes
  // on screen while its own request is still in flight; the ovui spinner is the only
  // positive "still loading" signal. It is reported here (never inferred) so the caller
  // can refuse to judge availability until it is gone AND two consecutive reads agree.
  const spinnerCount = [...root.querySelectorAll('.ovui-spin__block')].filter(visible).length;
  const rowSignature = rows.map(r => [r.text, r.checked === true ? 1 : r.checked === false ? 0 : 'u', r.labelDisabled === true ? 1 : 0].join('|')).join('~');
  return { ok: true, rows, headerSelectAllCount: headers.length, headerLabelDisabled: headers.length === 1 ? disabledEl(headers[0]) : null, selectedCount: footer ? Number(footer[1]) : null, totalCount: footer ? Number(footer[2]) : null, batchButtonCount: batchBtns.length, batchEnabled, confirmButtonCount: buttons.length, panelProductIds, activeProductIds, spinnerCount, rowSignature };
}

// Hover-bound duplicate evidence for ONE account row of the CURRENTLY ACTIVE product panel.
// The real duplicate copy "商品与该抖音号已存在商品投放计划" is NOT in the row text / title /
// aria-label: the platform renders it in a floating tooltip that only appears after the
// disabled ovui checkbox label is hovered. This callback therefore never greps the body:
// it (1) re-proves the unique 为商品添加抖音号 drawer, (2) requires the target .panel to exist
// exactly once AND to be the SINGLE active panel, (3) locates the ONE account row that owns
// the exact account id and must not belong to another panel, (4) for 'hover' dispatches the
// mouse events a human hover sends on that row's unique disabled label, and (5) for 'read'
// returns only tooltip/popover nodes that are attributable to THIS label (inside the row, or
// aria-describedby-linked to it, or anchored next to it) and never one living in another
// product panel / another account row. 'leave' sends the matching leave events so the caller
// can prove the tooltip did not stay behind. A gray/disabled checkbox alone is never copy.
function bindingRowTooltipInPage(payload) {
  const mode = String((payload && payload.mode) || 'snapshot');
  const productId = String((payload && payload.productId) || '');
  const accountId = String((payload && payload.accountId) || '');
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const sel = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
  const all = [...document.querySelectorAll(sel)].filter(visible);
  const roots = all.filter(el => !all.some(o => o !== el && o.contains(el))).filter(e => /为商品添加抖音号/.test(txt(e)));
  if (roots.length !== 1) throw new Error('tooltip-drawer-not-unique');
  const root = roots[0];
  if (!/^\d{15,20}$/.test(productId)) throw new Error('tooltip-product-id-invalid');
  if (!/^[0-9A-Za-z_-]{4,32}$/.test(accountId)) throw new Error('tooltip-account-id-invalid');
  const panelId = el => String((el.getAttribute && el.getAttribute('id')) || '');
  const panels = [...root.querySelectorAll('.panel')].filter(visible);
  if (panels.filter(el => panelId(el) === productId).length !== 1) throw new Error('tooltip-panel-not-unique');
  const active = panels.filter(el => String(el.className || '').split(/\s+/).includes('active')).map(panelId).filter(Boolean);
  if (active.length !== 1 || active[0] !== productId) throw new Error('tooltip-active-panel-mismatch');
  const rows = [...root.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(r => !r.closest('thead') && !r.querySelector('th'));
  const quoted = accountId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idRe = new RegExp('(^|[^0-9A-Za-z_-])' + quoted + '([^0-9A-Za-z_-]|$)');
  const matched = rows.filter(r => idRe.test(txt(r)));
  if (matched.length !== 1) throw new Error('tooltip-account-row-not-unique');
  const row = matched[0];
  const rowPanel = row.closest ? row.closest('.panel') : null;
  if (rowPanel && panelId(rowPanel) !== productId) throw new Error('tooltip-account-row-foreign-panel');
  const boxes = [...row.querySelectorAll('input[type="checkbox"]')].filter(visible);
  if (boxes.length !== 1) throw new Error('tooltip-checkbox-not-unique');
  const label = boxes[0].closest('label');
  if (!label) throw new Error('tooltip-label-missing');
  const classOf = el => String((typeof el.className === 'string' ? el.className : (el.getAttribute && el.getAttribute('class'))) || '');
  const disabled = /\bovui-checkbox--disabled\b/.test(classOf(label)) || (label.getAttribute && label.getAttribute('aria-disabled') === 'true') || label.disabled === true;
  const tipSel = '[role="tooltip"],[class*="tooltip"],[class*="Tooltip"],[class*="popover"],[class*="Popover"]';
  const near = el => {
    const a = el.getBoundingClientRect(); const b = label.getBoundingClientRect();
    if (!a.width || !a.height) return false;
    // A floating tooltip is anchored to the hovered label: one row-height above/below it.
    const vGap = Math.min(Math.abs(a.top - b.bottom), Math.abs(b.top - a.bottom), Math.abs(a.top - b.top));
    return vGap <= 96;
  };
  const described = el => {
    const refs = String((label.getAttribute && label.getAttribute('aria-describedby')) || '').split(/\s+/).filter(Boolean);
    if (!refs.length) return false;
    return refs.includes(String((el.getAttribute && el.getAttribute('id')) || ''));
  };
  const tips = () => [...document.querySelectorAll(tipSel)].filter(visible).filter(el => {
    if (el === label || label.contains(el)) return false;
    if (row.contains(el) || el.contains(label)) return true;
    const p = el.closest ? el.closest('.panel') : null;
    if (p && panelId(p) !== productId) return false;
    const other = el.closest ? el.closest('tr,[role="row"],.ovui-table__row') : null;
    if (other && other !== row) return false;
    return described(el) || near(el);
  });
  if (mode === 'snapshot') return { ok: true, productId, accountId, disabled, tooltipCount: tips().length };
  if (mode === 'hover' || mode === 'leave') {
    const fire = type => {
      let ev = null;
      try { ev = new MouseEvent(type, { bubbles: true, cancelable: true }); }
      catch (_) { try { ev = new Event(type, { bubbles: true }); } catch (__) { ev = null; } }
      if (!ev || typeof label.dispatchEvent !== 'function') return;
      try { label.dispatchEvent(ev); } catch (_) { /* a failed synthetic hover is never proof */ }
    };
    if (mode === 'hover') {
      const before = tips().length;
      fire('pointerover'); fire('mouseover'); fire('mouseenter'); fire('mousemove');
      return { hovered: true, productId, accountId, before };
    }
    fire('mouseout'); fire('mouseleave'); fire('pointerout');
    return { left: true, productId, accountId };
  }
  if (mode === 'read') {
    const t = tips();
    return { ok: true, present: t.length === 1, count: t.length, texts: t.map(txt).filter(Boolean).slice(0, 2), productId, accountId };
  }
  throw new Error('tooltip-mode-unknown');
}

// True only when the freshest binding snapshot shows a valid unique 1..2 (R32 min-1)
// target set: each row carries a single unique id that is one of expectedIds when
// expectedIds is a non-empty set (legacy / already-resolved shop) and otherwise is
// any unique row (a generic shop DISCOVERING its real bindable accounts), every row
// reads a DEFINITE checkbox state (checked===true or checked===false; an unknown
// checkbox — zero or multiple visible inputs — reads checked=null and is a hard
// reject), at least one row is actually checked, and the footer 已选 equals the
// checked-row count of 30. R33 (live one-of-two, fixtures/live-one-of-two-binding-r33.json):
// the operator permits binding >=1 of the displayed targets, so a settled drawer may
// legitimately show a checked subset (1 or 2) whose remaining target row is DEFINITELY
// unchecked and still ENABLED (available but intentionally not bound). The footer-match
// gate below is what ties 已选 to the real checked count, so this is NOT read as an
// unsettled partial and a fake selected2/footer2 can never pass. This is the identity
// gate re-applied at every bounded wait and the final judgment, so a row id that changes
// while the header/batch checkbox is landing cannot submit.
// Pure readiness gate for a product panel inside the account drawer: the spinner must be
// gone, the panel set must be EXACTLY the batch's 30 ids, the unique active must be the
// expected product, and rows+footer must read a definite settled selection. A previous
// panel's cached rows, an empty load, or a not-yet-loaded disabled row therefore fails
// here and can never be misreported as "already planned / duplicated".
function bindingPanelSettled(snap, expectedIds, activeId) {
  if (!snap || snap.ok !== true) return false;
  if (snap.spinnerCount !== 0) return false;
  const ids = (expectedIds || []).map(String);
  const pidList = Array.isArray(snap.panelProductIds) ? snap.panelProductIds.map(String) : [];
  const uniq = [...new Set(pidList)];
  if (pidList.length !== ids.length || uniq.length !== ids.length || !ids.every(id => uniq.includes(id))) return false;
  if (!Array.isArray(snap.activeProductIds) || snap.activeProductIds.length !== 1) return false;
  if (activeId != null && String(snap.activeProductIds[0]) !== String(activeId)) return false;
  if (!Array.isArray(snap.rows) || snap.rows.length < 1 || snap.rows.length > 2) return false;
  if (snap.rows.some(r => !Array.isArray(r.ids) || r.ids.length !== 1)) return false;
  if (new Set(snap.rows.flatMap(r => r.ids).map(String)).size !== snap.rows.length) return false;
  if (snap.rows.some(r => r.checked !== true && r.checked !== false)) return false;
  const checked = snap.rows.filter(r => r.checked === true).length;
  return snap.selectedCount === checked && snap.totalCount === 30;
}

function bindingAccountsSnapshotSettled(snap, expectedIds, productsPerPlan) {
  const cap = Number.isInteger(productsPerPlan) ? productsPerPlan : 30;
  if (!snap || snap.ok !== true) return false;
  if (!Array.isArray(snap.rows) || snap.rows.length < 1 || snap.rows.length > 2) return false;
  if (snap.rows.some(r => !Array.isArray(r.ids) || r.ids.length !== 1)) return false;
  const ids = snap.rows.map(r => String(r.ids[0]));
  if (new Set(ids).size !== ids.length) return false;
  // Discovery mode: a generic shop that started with NO configured targets adopts
  // the drawer's OWN unique 1..2 checked rows as the frozen set, so an empty/absent
  // expectedIds means "any unique checked row is acceptable", never the legacy pair.
  // A non-empty expectedIds stays a strict membership gate (legacy + already-resolved
  // shops), so a foreign/duplicate row can never be accepted.
  const exp = (expectedIds || []).map(String);
  if (exp.length && !ids.every(id => exp.includes(id))) return false;
  const checked = snap.rows.filter(r => r.checked === true).length;
  if (checked < 1) return false;
  if (snap.rows.some(r => r.checked !== true && r.checked !== false)) return false;
  if (snap.selectedCount !== checked || snap.totalCount !== cap) return false;
  return true;
}

function selectAllAccountsInPage(payload) {
  // Optional payload {targets:[...]} carries the per-shop approved target ids;
  // legacy no-arg calls keep the frozen default two. A generic shop that has not
  // resolved its targets yet passes {targets:null, discovery:true}: the header
  // select-all then selects the shop's OWN available rows (unique 1..2, at least one
  // enabled/checkable) with NO fixed membership restriction — the caller freezes the
  // exact rows this single action checked and never clicks 联盟自动投.
  const DISCOVERY = !!(payload && payload.discovery === true);
  const TARGET = (payload && Array.isArray(payload.targets) && payload.targets.length) ? payload.targets.map(String) : ['79863866', '9zmao_fushi'];
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const disabledEl = el => { for (let n = el; n; n = n.parentElement) { const cn = typeof n.className === 'string' ? n.className : ((n.getAttribute && n.getAttribute('class')) || ''); if (/\bovui-checkbox--disabled\b/.test(String(cn))) return true; if (n.getAttribute && n.getAttribute('aria-disabled') === 'true') return true; if (n.disabled === true) return true; } return false; };
  const roots = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(e => /为商品添加抖音号/.test((e.innerText || e.textContent || '').replace(/\s+/g,' ')));
  const dialogs = roots.filter(el => !roots.some(o => o !== el && o.contains(el)));
  if (dialogs.length !== 1) throw new Error('account-drawer-not-unique');
  const labels = [...dialogs[0].querySelectorAll('thead label.ovui-checkbox,th label.ovui-checkbox,[class*="table-header"] label.ovui-checkbox')].filter(visible);
  if (labels.length !== 1) throw new Error('native-account-header-label-not-unique');
  const input = labels[0].querySelector('input[type="checkbox"]');
  if (!input) throw new Error('native-account-header-input-missing');
  // The header label may be blocked by an ovui-checkbox--disabled ancestor even when the
  // cached input.disabled reads false; that is a hard stop with ZERO clicks, never a
  // per-account fallback.
  for (let n = labels[0]; n; n = n.parentElement) {
    const cn = typeof n.className === 'string' ? n.className : ((n.getAttribute && n.getAttribute('class')) || '');
    if (/\bovui-checkbox--disabled\b/.test(String(cn))) throw new Error('native-account-header-label-disabled');
    if (n.getAttribute && n.getAttribute('aria-disabled') === 'true') throw new Error('native-account-header-label-disabled');
  }
  const state = [...dialogs[0].querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(row => !row.closest('thead') && !row.querySelector('th')).map(row => {
    const t = (row.innerText || row.textContent || '').replace(/\s+/g,' ');
    const ids = [...t.matchAll(/ID\s*[:：]?\s*([A-Za-z0-9_-]{8,32})/g)].map(m=>m[1]);
    const c = [...row.querySelectorAll('input[type="checkbox"]')].filter(visible);
    return { ids, checked: c.length===1 && c[0].checked===true, labelDisabled: c.length===1 ? disabledEl(c[0]) : false };
  }).filter(x=>x.ids.length>0);
  const allIds=state.flatMap(x=>x.ids);
  // Identity scope stays strict (R32): rows may only carry approved target ids — a
  // 1-or-2 unique subset — so one unavailable target still allows selecting the
  // remaining available one in a single header action.
  if (state.length < 1 || state.length > 2 || state.some(x=>x.ids.length!==1) || new Set(allIds).size !== state.length || (!DISCOVERY && !allIds.every(id=>TARGET.includes(id)))) throw new Error('account-drawer-does-not-show-exact-target-rows');
  if (state.every(x=>x.checked===true||x.labelDisabled===true) && state.some(x=>x.checked===true)) {
    if (state.every(x=>x.checked) && input.checked !== true) throw new Error('header-select-all-state-conflicts-with-account-rows');
    return { alreadyChecked: true };
  }
  if (state.some(x=>x.checked) || input.checked === true) throw new Error('partial-account-selection-state-unknown');
  // A real ovui checkbox may be blocked by a LABEL ovui-checkbox--disabled ancestor even
  // while the INPUT.disabled reads false and the header itself is enabled. A header click
  // only toggles the ENABLED rows, so with at least one enabled unchecked row it selects
  // the remaining available targets in ONE action (R32 min-1). When EVERY unchecked row is
  // disabled there is nothing to select: hard stop with ZERO header clicks; the driver
  // reuses a proven bound anchor instead.
  if (state.every(x=>x.labelDisabled===true)) throw new Error('native-account-rows-label-disabled');
  {
    labels[0].click();
  }
  return { clicked: true };
}

// Drawer identity gate used (inlined per callback) by every batch/commit evaluate: a
// page.evaluate callback is serialized alone and can never reference a module helper, so
// this logic is embedded directly in each self-contained callback below.
//
// Click the batch BUTTON once. Real drawer uses a button (将所选抖音号批量添加至所有商品),
// NOT a checkbox: clicking it opens a separate confirm modal. Identity is re-verified on
// the freshest node before the click; any drift/unknown/disabled button => zero click.
function applyBatchAccountsInPage(payload) {
  const TARGET=(payload&&Array.isArray(payload.targets)&&payload.targets.length)?payload.targets.map(String):['79863866','9zmao_fushi'];
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const isDisabled = el => { for (let n=el;n;n=n.parentElement){ const cn=typeof n.className==='string'?n.className:((n.getAttribute&&n.getAttribute('class'))||''); if(/\bovui-checkbox--disabled\b/.test(String(cn)))return true; if(n.getAttribute&&n.getAttribute('aria-disabled')==='true')return true; if(n.disabled===true)return true; } return false; };
  const drawerSettled = drawer => {
    const rows=[...drawer.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(row=>!row.closest('thead')&&!row.querySelector('th')).map(row=>{
      const t=txt(row);
      const ids=[...t.matchAll(/ID\s*[:：]?\s*([A-Za-z0-9_-]{8,32})/g)].map(m=>m[1]);
      const checks=[...row.querySelectorAll('input[type="checkbox"]')].filter(visible);
      return {ids,checked:checks.length===1&&checks[0].checked===true,labelDisabled:checks.length===1?isDisabled(checks[0]):null};
    }).filter(r=>r.ids.length>0);
    const footer=txt(drawer).match(/当前商品已选\s*[：:]?\s*(\d+)\s*\/\s*(\d+)/);
    const allIds=rows.flatMap(r=>r.ids);
    const checkedN=rows.filter(r=>r.checked===true).length;
    return rows.length>=1&&rows.length<=2&&rows.every(r=>r.ids.length===1&&(r.checked===true||r.labelDisabled!==null))&&checkedN>=1&&new Set(allIds).size===rows.length&&allIds.every(id=>TARGET.includes(id))&&!!footer&&Number(footer[1])===checkedN&&Number(footer[2])===30;
  };
  const roots=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(e=>/为商品添加抖音号/.test(txt(e)));
  const dialogs=roots.filter(el=>!roots.some(o=>o!==el&&o.contains(el)));
  if(dialogs.length!==1) throw new Error('account-drawer-not-unique');
  const drawer=dialogs[0];
  if(!drawerSettled(drawer)) throw new Error('batch-apply-accounts-not-settled');
  const btns=[...drawer.querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>txt(b)==='将所选抖音号批量添加至所有商品');
  if(btns.length!==1) throw new Error('batch-apply-button-not-unique');
  if(btns[0].disabled===true||btns[0].getAttribute('aria-disabled')==='true'||btns[0].closest('[aria-disabled="true"],[disabled]')) throw new Error('batch-apply-button-disabled');
  btns[0].click();
  return {clicked:true};
}

// Combined read of the SEPARATE batch confirm modal plus the drawer identity behind it.
// Used as the bounded fresh-read gate before the modal 确定. Self-contained.
function batchAddAllModalSnapshotInPage(payload) {
  const TARGET=(payload&&Array.isArray(payload.targets)&&payload.targets.length)?payload.targets.map(String):['79863866','9zmao_fushi'];
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const sel='[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"],[class*="drawer"],[class*="Drawer"]';
  const all=[...document.querySelectorAll(sel)].filter(visible);
  const mRoots=all.filter(e=>/确定要添加至所有商品/.test(txt(e)));
  const modals=mRoots.filter(el=>!mRoots.some(o=>o!==el&&o.contains(el)));
  const dRoots=all.filter(e=>/为商品添加抖音号/.test(txt(e)));
  const drawers=dRoots.filter(el=>!dRoots.some(o=>o!==el&&o.contains(el)));
  let productCount=null,accountCount=null,drawerSettled=false;
  if(modals.length===1){const t=txt(modals[0]);const p=t.match(/将在\s*(\d+)\s*个商品/);const a=t.match(/添加\s*(\d+)\s*个抖音号/);productCount=p?Number(p[1]):null;accountCount=a?Number(a[1]):null;}
  if(drawers.length===1){
    const isDisabled = el => { for (let n=el;n;n=n.parentElement){ const cn=typeof n.className==='string'?n.className:((n.getAttribute&&n.getAttribute('class'))||''); if(/\bovui-checkbox--disabled\b/.test(String(cn)))return true; if(n.getAttribute&&n.getAttribute('aria-disabled')==='true')return true; if(n.disabled===true)return true; } return false; };
    const d=drawers[0];
    const rows=[...d.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(row=>!row.closest('thead')&&!row.querySelector('th')).map(row=>{const tt=txt(row);const ids=[...tt.matchAll(/ID\s*[:：]?\s*([A-Za-z0-9_-]{8,32})/g)].map(m=>m[1]);const checks=[...row.querySelectorAll('input[type="checkbox"]')].filter(visible);return {ids,checked:checks.length===1&&checks[0].checked===true,labelDisabled:checks.length===1?isDisabled(checks[0]):null};}).filter(r=>r.ids.length>0);
    const footer=txt(d).match(/当前商品已选\s*[：:]?\s*(\d+)\s*\/\s*(\d+)/);
    const allIds=rows.flatMap(r=>r.ids);
    const checkedN=rows.filter(r=>r.checked===true).length;
    drawerSettled=rows.length>=1&&rows.length<=2&&rows.every(r=>r.ids.length===1&&(r.checked===true||r.labelDisabled!==null))&&checkedN>=1&&new Set(allIds).size===rows.length&&allIds.every(id=>TARGET.includes(id))&&!!footer&&Number(footer[1])===checkedN&&Number(footer[2])===30;
  }
  return {ok:true, modalCount:modals.length, productCount, accountCount, drawerSettled};
}

// Click the batch confirm modal's 确定 exactly once, only after re-verifying the modal's
// declared product count (30 minus the anchor), its two-account text, AND the freshest
// drawer identity. Any drift / unknown modal => zero modal submit (not an ad publication).
function confirmBatchAddAllModalInPage(input) {
  // `input` is either the legacy bare expectedProducts number or {expectedProducts, targets}.
  const inputObj = input && typeof input === 'object' && !Array.isArray(input);
  const expectedProducts = inputObj ? input.expectedProducts : input;
  const TARGET = (inputObj && Array.isArray(input.targets) && input.targets.length) ? input.targets.map(String) : ['79863866', '9zmao_fushi'];
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const sel='[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"],[class*="drawer"],[class*="Drawer"]';
  const all=[...document.querySelectorAll(sel)].filter(visible);
  const mRoots=all.filter(e=>/确定要添加至所有商品/.test(txt(e)));
  const modals=mRoots.filter(el=>!mRoots.some(o=>o!==el&&o.contains(el)));
  if(modals.length!==1) throw new Error('batch-add-modal-not-unique');
  const modal=modals[0];
  const t=txt(modal);
  const p=t.match(/将在\s*(\d+)\s*个商品/); const a=t.match(/添加\s*(\d+)\s*个抖音号/);
  const productCount=p?Number(p[1]):null; const accountCount=a?Number(a[1]):null;
  if(!Number.isInteger(expectedProducts)||productCount!==expectedProducts) throw new Error('batch-add-modal-product-count-mismatch');
  // R32: the modal may declare 1 or 2 target accounts (min-1); 0/3+/unknown is a drift.
  if(!(accountCount===1||accountCount===2)) throw new Error('batch-add-modal-account-count-mismatch');
  const dRoots=all.filter(e=>/为商品添加抖音号/.test(txt(e)));
  const drawers=dRoots.filter(el=>!dRoots.some(o=>o!==el&&o.contains(el)));
  if(drawers.length!==1) throw new Error('account-drawer-not-unique');
  {
    const isDisabled = el => { for (let n=el;n;n=n.parentElement){ const cn=typeof n.className==='string'?n.className:((n.getAttribute&&n.getAttribute('class'))||''); if(/\bovui-checkbox--disabled\b/.test(String(cn)))return true; if(n.getAttribute&&n.getAttribute('aria-disabled')==='true')return true; if(n.disabled===true)return true; } return false; };
    const d=drawers[0];
    const rows=[...d.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(row=>!row.closest('thead')&&!row.querySelector('th')).map(row=>{const tt=txt(row);const ids=[...tt.matchAll(/ID\s*[:：]?\s*([A-Za-z0-9_-]{8,32})/g)].map(m=>m[1]);const checks=[...row.querySelectorAll('input[type="checkbox"]')].filter(visible);return {ids,checked:checks.length===1&&checks[0].checked===true,labelDisabled:checks.length===1?isDisabled(checks[0]):null};}).filter(r=>r.ids.length>0);
    const footer=txt(d).match(/当前商品已选\s*[：:]?\s*(\d+)\s*\/\s*(\d+)/);
    const allIds=rows.flatMap(r=>r.ids);
    const checkedN=rows.filter(r=>r.checked===true).length;
    const settled=rows.length>=1&&rows.length<=2&&rows.every(r=>r.ids.length===1&&(r.checked===true||r.labelDisabled!==null))&&checkedN>=1&&new Set(allIds).size===rows.length&&allIds.every(id=>TARGET.includes(id))&&!!footer&&Number(footer[1])===checkedN&&Number(footer[2])===30;
    if(!settled) throw new Error('batch-add-modal-accounts-not-settled');
    if(accountCount!==checkedN) throw new Error('batch-add-modal-account-count-mismatch');
  }
  const buttons=[...modal.querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>txt(b)==='确定');
  if(buttons.length!==1) throw new Error('batch-add-modal-confirm-not-unique');
  if(buttons[0].disabled===true||buttons[0].getAttribute('aria-disabled')==='true') throw new Error('batch-add-modal-confirm-disabled');
  buttons[0].click();
  return {clicked:true,productCount};
}

// Read-only snapshot of the asynchronous batch RESULT modal (以下商品部分抖音号添加失败).
// No click is performed here. A real result modal carries exactly one 我知道了 affordance
// and one row per batch-processed product (every product except the drawer anchor). It is
// SETTLED only when it is present, recognised by its known title, and its rows cover exactly
// (authorizedIds-1) UNIQUE authorized product ids, each carrying one definite 成功/失败 with no
// duplicate, outside-id or unreadable outcome. Absence is pending (not success); a present but
// unrecognised modal is unknown. Both must NOT be treated as a completed batch.
function batchResultSnapshotInPage(authorizedIds) {
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const inputObj=authorizedIds&&typeof authorizedIds==='object'&&!Array.isArray(authorizedIds);
  const idList=(inputObj?authorizedIds.productIds:authorizedIds)||[];
  const anchorId=inputObj&&authorizedIds.anchorProductId!=null?String(authorizedIds.anchorProductId):null;
  const allowed=new Set(idList.map(String));
  const expected=idList.length-1;
  const all=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]')].filter(visible);
  const ackRoots=all.filter(e=>[...e.querySelectorAll('button,[role="button"]')].filter(visible).some(b=>txt(b)==='我知道了'));
  const modals=ackRoots.filter(el=>!ackRoots.some(o=>o!==el&&o.contains(el)));
  if(modals.length===0) return {present:false, known:false, settled:false, rowCount:0, uniqueCount:0, outside:0, duplicate:false, ambiguous:0, failedIds:[], successCount:0};
  if(modals.length!==1) return {present:true, known:false, settled:false, reason:'batch-result-modal-not-unique', rowCount:0, uniqueCount:0, outside:0, duplicate:false, ambiguous:0, failedIds:[], successCount:0};
  const modal=modals[0];
  if(!/以下商品部分抖音号添加失败|部分抖音号添加失败|以下商品抖音号添加失败/.test(txt(modal))) return {present:true, known:false, settled:false, reason:'batch-result-modal-unknown', rowCount:0, uniqueCount:0, outside:0, duplicate:false, ambiguous:0, failedIds:[], successCount:0};
  const rows=[...modal.querySelectorAll('tr,[role="row"],[class*="row"]')].filter(visible);
  const parsed=[]; let ambiguous=0;
  for(const row of rows){
    const t=txt(row);
    const rid=[...t.matchAll(/ID\s*[:：]?\s*(\d{15,20})/g)].map(m=>m[1]);
    if(rid.length!==1){ if(/添加成功|添加失败/.test(t)) ambiguous++; continue; }
    const ok=/添加成功/.test(t)&&!/添加失败/.test(t);
    const fail=/添加失败/.test(t)&&!/添加成功/.test(t);
    if(!ok&&!fail){ ambiguous++; continue; }
    parsed.push({id:rid[0], outcome:fail?'fail':'ok'});
  }
  const idsArr=parsed.map(p=>p.id);
  const unique=[...new Set(idsArr)];
  const duplicate=unique.length!==idsArr.length;
  const outside=unique.filter(id=>!allowed.has(id)).length;
  const failedIds=unique.filter(id=>parsed.some(p=>p.id===id&&p.outcome==='fail'));
  const successCount=unique.filter(id=>parsed.some(p=>p.id===id&&p.outcome==='ok')).length;
  // When the current active anchor is known, the batch result must exclude EXACTLY that anchor
  // (the drawer already bound it) and contain every OTHER authorized id. A result that drops some
  // different id yet still lists the anchor must NOT pass, so an anchor-position change (2nd/last)
  // cannot be mistaken for a valid batch.
  let anchorMismatch=false;
  if(anchorId!=null){
    const missing=[...allowed].filter(id=>!unique.includes(id));
    anchorMismatch=unique.includes(anchorId)||missing.length!==1||missing[0]!==anchorId||!allowed.has(anchorId);
  }
  const settled=ambiguous===0&&outside===0&&!duplicate&&unique.length===expected&&!anchorMismatch;
  return {present:true, known:true, settled, rowCount:rows.length, uniqueCount:unique.length, outside, duplicate, ambiguous, anchorMismatch, failedIds, successCount};
}

// Acknowledge the asynchronous batch RESULT modal. Called ONLY after a bounded fresh read has
// positively settled the same result (batchResultSnapshotInPage.settled). Re-verifies the
// recognised, complete result on the freshest node before clicking the single 我知道了 once.
// Absence is NOT a normal close here (the caller must have waited): it throws. Unknown /
// incomplete / duplicate / outside / unreadable results throw with ZERO acknowledge.
function acknowledgeBatchResultInPage(authorizedIds) {
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const inputObj=authorizedIds&&typeof authorizedIds==='object'&&!Array.isArray(authorizedIds);
  const authorizedList=(inputObj?authorizedIds.productIds:authorizedIds)||[];
  const TARGET=(inputObj&&Array.isArray(authorizedIds.targets)&&authorizedIds.targets.length)?authorizedIds.targets.map(String):['79863866','9zmao_fushi'];
  const anchorId=inputObj&&authorizedIds.anchorProductId!=null?String(authorizedIds.anchorProductId):null;
  const allowed=new Set(authorizedList.map(String));
  const expected=authorizedList.length-1;
  const all=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]')].filter(visible);
  const ackRoots=all.filter(e=>[...e.querySelectorAll('button,[role="button"]')].filter(visible).some(b=>txt(b)==='我知道了'));
  const modals=ackRoots.filter(el=>!ackRoots.some(o=>o!==el&&o.contains(el)));
  if(modals.length===0) throw new Error('batch-result-modal-absent');
  if(modals.length!==1) throw new Error('batch-result-modal-not-unique');
  const modal=modals[0];
  if(!/以下商品部分抖音号添加失败|部分抖音号添加失败|以下商品抖音号添加失败/.test(txt(modal))) throw new Error('batch-result-modal-unknown');
  const rows=[...modal.querySelectorAll('tr,[role="row"],[class*="row"]')].filter(visible);
  const parsed=[]; let ambiguous=0;
  for(const row of rows){
    const t=txt(row);
    const rid=[...t.matchAll(/ID\s*[:：]?\s*(\d{15,20})/g)].map(m=>m[1]);
    if(rid.length!==1){ if(/添加成功|添加失败/.test(t)) ambiguous++; continue; }
    const ok=/添加成功/.test(t)&&!/添加失败/.test(t);
    const fail=/添加失败/.test(t)&&!/添加成功/.test(t);
    if(!ok&&!fail){ ambiguous++; continue; }
    parsed.push({id:rid[0], outcome:fail?'fail':'ok'});
  }
  const idsArr=parsed.map(p=>p.id);
  const unique=[...new Set(idsArr)];
  if(ambiguous!==0||unique.length!==idsArr.length||unique.some(id=>!allowed.has(id))||unique.length!==expected) throw new Error('batch-result-incomplete-or-unreadable');
  // At the ACK instant, with the current active anchor known, the result must exclude EXACTLY
  // that anchor and contain every other authorized id — the same anchor identity the snapshot
  // gate proved, re-checked on the freshest node before the single 我知道了 click.
  if(anchorId!=null){
    const missing=[...allowed].filter(id=>!unique.includes(id));
    if(unique.includes(anchorId)||missing.length!==1||missing[0]!==anchorId||!allowed.has(anchorId)) throw new Error('batch-result-anchor-identity-mismatch');
  }
  // Fresh identity re-check on the LIVE node at the ack instant: the account drawer must still
  // show a settled subset of 1-2 approved target accounts checked (R33 min-1; an unchecked row
  // may be a definite ENABLED row intentionally left unbound) with footer 已选 = checked count
  // of 30. This is self-contained (no module helpers, not count-only). If the account IDs have
  // drifted, throw with ZERO ack.
  {
    const isDisabled = el => { for (let n=el;n;n=n.parentElement){ const cn=typeof n.className==='string'?n.className:((n.getAttribute&&n.getAttribute('class'))||''); if(/\bovui-checkbox--disabled\b/.test(String(cn)))return true; if(n.getAttribute&&n.getAttribute('aria-disabled')==='true')return true; if(n.disabled===true)return true; } return false; };
    const selD='[class*="drawer"],[class*="Drawer"],[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]';
    const allD=[...document.querySelectorAll(selD)].filter(visible);
    const dRoots=allD.filter(e=>/为商品添加抖音号/.test(txt(e)));
    const drawers=dRoots.filter(el=>!dRoots.some(o=>o!==el&&o.contains(el)));
    if(drawers.length!==1) throw new Error('batch-result-ack-account-drawer-not-unique');
    const d=drawers[0];
    const drows=[...d.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(row=>!row.closest('thead')&&!row.querySelector('th')).map(row=>{const tt=txt(row);const ids=[...tt.matchAll(/ID\s*[:：]?\s*([A-Za-z0-9_-]{8,32})/g)].map(m=>m[1]);const checks=[...row.querySelectorAll('input[type="checkbox"]')].filter(visible);return {ids,checked:checks.length===1&&checks[0].checked===true,labelDisabled:checks.length===1?isDisabled(checks[0]):null};}).filter(r=>r.ids.length>0);
    const dfooter=txt(d).match(/当前商品已选\s*[：:]?\s*(\d+)\s*\/\s*(\d+)/);
    const dAllIds=drows.flatMap(r=>r.ids);
    const dCheckedN=drows.filter(r=>r.checked===true).length;
    const dSettled=drows.length>=1&&drows.length<=2&&drows.every(r=>r.ids.length===1&&(r.checked===true||r.labelDisabled!==null))&&dCheckedN>=1&&new Set(dAllIds).size===drows.length&&dAllIds.every(id=>TARGET.includes(id))&&!!dfooter&&Number(dfooter[1])===dCheckedN&&Number(dfooter[2])===30;
    if(!dSettled) throw new Error('batch-result-ack-account-identity-drift');
    // With a strict object input the CURRENT active panel product must still be the exact anchor
    // the driver captured, and the drawer's .panel set must still equal the batch's productIds. The
    // result-set exclusion alone is not proof the ACTIVE product is unchanged, so re-read the live
    // panels at the ACK instant: a foreign/duplicate/missing/multiple/no active, or any panel-set
    // drift => ZERO acknowledge. Array (legacy) callers carry no anchor and skip this active check.
    if(anchorId!=null){
      const panelEls=[...d.querySelectorAll('.panel')].filter(visible);
      const pidOf=el=>String((el.getAttribute&&el.getAttribute('id'))||'');
      const panelIds=panelEls.map(pidOf).filter(id=>/^\d{15,20}$/.test(id));
      const puniq=[...new Set(panelIds)];
      const activeIds=panelEls.filter(el=>String(el.className||'').split(/\s+/).includes('active')).map(pidOf).filter(id=>/^\d{15,20}$/.test(id));
      const panelSetOk=panelIds.length===authorizedList.length&&puniq.length===authorizedList.length&&authorizedList.every(id=>puniq.includes(String(id)));
      const activeOk=activeIds.length===1&&String(activeIds[0])===anchorId;
      if(!panelSetOk) throw new Error('batch-result-ack-anchor-panel-set-drift');
      if(!activeOk) throw new Error('batch-result-ack-active-anchor-drift');
    }
  }
  const buttons=[...modal.querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>txt(b)==='我知道了');
  if(buttons.length!==1) throw new Error('batch-result-acknowledge-not-unique');
  if(buttons[0].disabled===true||buttons[0].getAttribute('aria-disabled')==='true') throw new Error('batch-result-acknowledge-disabled');
  buttons[0].click();
  return {present:true, acked:true, failedIds:unique.filter(id=>parsed.some(p=>p.id===id&&p.outcome==='fail')), successCount:unique.filter(id=>parsed.some(p=>p.id===id&&p.outcome==='ok')).length};
}

// Close the KNOWN partial-failure notice (以下商品部分抖音号添加失败) with its own top-right ×.
// Unlike acknowledgeBatchResultInPage this does NOT require the notice to enumerate every batch
// product: a partial notice may list only some of the failures, and the operator has explicitly
// authorised closing it that way. Closing is NEVER a success claim — the caller must still prove
// each product read-only afterwards. Fail-closed with ZERO clicks unless: exactly one innermost
// visible root carries the known title; the 为商品添加抖音号 drawer is uniquely present and there is
// no other/unknown modal; every listed row is a definite 添加成功/添加失败 for an authorized id that
// is not the current anchor, with no duplicate or unreadable row; and that notice root exposes
// exactly one visible, enabled close control (preferring the top-right one when geometry exists).
// R16 (real UIA): the close affordance is NOT a button — it is a div/span carrying the exact
// class ovui-modal__close-icon inside the modal wrap, and the innermost known-title root may be
// only the modal body while the × is a SIBLING inside ovui-modal__wrap oc-modal-wrap. So the
// close is resolved inside the WHOLE known-title modal container (noticeOuter, the outermost
// known ancestor matching a modal/dialog/popup class), never a generic arbitrary ×. A real
// partial notice may render its product ids TRUNCATED (e.g. 3753795932…): such rows stay
// readable-outcome-only, are never mapped into failedIds, and closing never requires a complete
// enumerated result — the caller re-proves every panel read-only afterwards. Every specific
// close refusal carries a bounded, digit-masked diagnostic instead of being erased to generic.
function closeKnownPartialResultInPage(authorizedIds) {
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const rectOf = e => { try { return e.getBoundingClientRect()||null; } catch(_) { return null; } };
  const KNOWN=/以下商品部分抖音号添加失败|部分抖音号添加失败|以下商品抖音号添加失败/;
  const clsOf=el=>String((el.getAttribute&&el.getAttribute('class'))||(typeof el.className==='string'?el.className:''));
  // 2026-11-22：Shepherd / guide chrome 带 role=dialog，会把「未知弹窗」/抽屉唯一性打挂。
  // 注意：部分失败通知本身可能挂在 ovui-popup 上——绝不能把 ovui-popup 当引导过滤掉，
  // 否则快照看得到通知、close 侧 KNOWN 列表为空 → known-partial-result-notice-absent。
  const isGuideChrome=el=>{
    if(KNOWN.test(txt(el))) return false;
    for(let n=el,i=0;n&&i<10;n=n.parentElement,i++){
      if(/guideAnchor|GuideAnchor|c-lib-guide|firefly-popper|shepherd|tour[-_]/i.test(clsOf(n))) return true;
    }
    return false;
  };
  const inputObj=authorizedIds&&typeof authorizedIds==='object'&&!Array.isArray(authorizedIds);
  const idList=(inputObj?authorizedIds.productIds:authorizedIds)||[];
  const anchorId=inputObj&&authorizedIds.anchorProductId!=null?String(authorizedIds.anchorProductId):null;
  const allowed=new Set(idList.map(String));
  const all=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(e=>!isGuideChrome(e));
  const known=all.filter(e=>KNOWN.test(txt(e)));
  if(known.length===0) throw new Error('known-partial-result-notice-absent');
  const noticeRoots=known.filter(el=>!known.some(o=>o!==el&&o.contains(el)));
  if(noticeRoots.length!==1) throw new Error('known-partial-result-notice-not-unique');
  const notice=noticeRoots[0];
  // The known-title modal CONTAINER: outermost KNOWN ancestor that still matches a modal/dialog/
  // popup class (ovui-modal__wrap oc-modal-wrap). The top-right × is a SIBLING of the modal body
  // inside that wrap, so the close is searched in noticeOuter, never in the bare body.
  const noticeChain=known.filter(el=>el===notice||el.contains(notice));
  const modalChain=noticeChain.filter(el=>el===notice||/modal|dialog|popup/i.test(clsOf(el)));
  const noticeOuter=modalChain.find(el=>!modalChain.some(o=>o!==el&&o.contains(el)))||notice;
  const outer=all.filter(el=>!all.some(o=>o!==el&&o.contains(el)));
  const drawerRoots=outer.filter(e=>/为商品添加抖音号/.test(txt(e)));
  if(drawerRoots.length!==1) throw new Error('known-partial-result-account-drawer-not-unique');
  const drawer=drawerRoots[0];
  const others=outer.filter(e=>e!==drawer&&!drawer.contains(e));
  if(others.some(e=>e!==noticeOuter)) throw new Error('known-partial-result-unknown-modal');
  // Live drawer identity re-check BEFORE any click: the drawer must still expose exactly this
  // batch's unique 30-product panel set with ONE active panel equal to the captured anchor. A close
  // on a drifted panel set / ambiguous active could dismiss a notice belonging to another scope, so
  // any drift throws with ZERO clicks.
  if(anchorId!=null&&idList.length){
    const panelEls=[...drawer.querySelectorAll('.panel')].filter(visible);
    const pidOf=el=>String((el.getAttribute&&el.getAttribute('id'))||'');
    const pids=panelEls.map(pidOf).filter(id=>/^\d{15,20}$/.test(id));
    const uniq=[...new Set(pids)];
    if(pids.length!==idList.length||uniq.length!==idList.length||!idList.every(id=>uniq.includes(String(id)))) throw new Error('known-partial-result-panel-set-drift');
    const active=panelEls.filter(el=>String(el.className||'').split(/\s+/).includes('active')).map(pidOf);
    if(active.length!==1||String(active[0])!==anchorId) throw new Error('known-partial-result-active-anchor-drift');
  }
  const rows=[...noticeOuter.querySelectorAll('tr,[role="row"],[class*="row"]')].filter(visible);
  const TRUNC=/ID\s*[:：]?\s*\d{4,}\s*(?:…|\.\.\.)/;
  // 本批冻结的目标账号数只有对象形态才已知（数组 legacy 调用没有）：混合行的成功+失败必须恰好等于它。
  const accountCount=inputObj&&Array.isArray(authorizedIds.targets)?authorizedIds.targets.length:null;
  const accountKnown=accountCount===1||accountCount===2;
  const parsed=[]; let ambiguous=0, truncated=0;
  for(const row of rows){
    const t=txt(row);
    const rid=[...t.matchAll(/ID\s*[:：]?\s*(\d{15,20})/g)].map(m=>m[1]);
    const hasOk=/添加成功/.test(t), hasFail=/添加失败/.test(t);
    const ok=hasOk&&!hasFail;
    const fail=hasFail&&!hasOk;
    if(rid.length>1){ ambiguous++; continue; }
    if(rid.length===1){
      if(ok||fail){ parsed.push({id:rid[0], outcome:fail?'fail':'ok'}); continue; }
      // 真实混合行（例：1个抖音号添加成功，1个抖音号添加失败）：同一商品对多个授权账号一成一败，
      // 既不是"全失败"也不是矛盾文字。只有账号数已知、两笔计数都读得出、成功≥1 且失败≥1、两者之和
      // 恰等于账号数时才授权关闭；行仍记为 mixed，绝不并进成功宣称，关闭后仍须逐商品只读证明 ≥1。
      // 缺计数、合计与账号数不符或 0 成功，都仍是 ambiguous 负例。
      if(hasOk&&hasFail){
        const mOk=t.match(/(\d{1,3})\s*个抖音号添加成功/), mFail=t.match(/(\d{1,3})\s*个抖音号添加失败/);
        const nOk=mOk?Number(mOk[1]):-1, nFail=mFail?Number(mFail[1]):-1;
        if(accountKnown&&nOk>=1&&nFail>=1&&nOk+nFail===accountCount){ parsed.push({id:rid[0], outcome:'mixed'}); continue; }
      }
      ambiguous++; continue;
    }
    // 真实通知的展示 ID 常见截断（3753795932…）：只要求该行结果可判，绝不把截断 id 猜成授权商品，
    // 也绝不因截断而拒绝关闭；同行结果矛盾（含截断混合）仍是 ambiguous 负例。
    if(TRUNC.test(t)){
      if(!ok&&!fail){ ambiguous++; continue; }
      truncated++;
      continue;
    }
    if(hasOk||hasFail) ambiguous++;
  }
  if(parsed.length+truncated===0) throw new Error('known-partial-result-no-readable-outcome');
  if(ambiguous!==0) throw new Error('known-partial-result-unreadable-row');
  const idsArr=parsed.map(p=>p.id);
  const unique=[...new Set(idsArr)];
  if(unique.length!==idsArr.length) throw new Error('known-partial-result-duplicate-id');
  if(unique.some(id=>!allowed.has(id))) throw new Error('known-partial-result-outside-id');
  if(anchorId!=null&&unique.includes(anchorId)) throw new Error('known-partial-result-anchor-drift');
  const scrub=t=>String(t==null?'':t).replace(/\s+/g,' ').replace(/\d{8,}/g,'***').trim().slice(0,60);
  const isCloseText=el=>/^(×|✕|✖|X|x|关闭)$/.test(txt(el));
  const isCloseAria=el=>/关闭|close/i.test(String((el.getAttribute&&el.getAttribute('aria-label'))||'')+' '+String((el.getAttribute&&el.getAttribute('title'))||''));
  const isCloseClass=el=>/(^|[^a-z0-9])close([^a-z0-9]|$)/i.test(clsOf(el));
  const isClose=el=>isCloseText(el)||isCloseAria(el)||isCloseClass(el);
  // 有界脱敏现场诊断（随原始 close 错误文本携带，绝不抹成 generic）：只读描述已知通知容器与其
  // close 候选的 tag/class/短文本；≥8 位数字掩码、总长 ≤400；无 HTML/Cookie/存储/网络。
  const diagOf=()=>{
    const cands=[...noticeOuter.querySelectorAll('button,[role="button"],a,div,span,i,svg')].filter(visible).filter(isClose).slice(0,3).map(el=>({ tag:String(el.tagName||'').toLowerCase().slice(0,12), cls:scrub(clsOf(el)).slice(0,48), text:scrub(txt(el)).slice(0,24) }));
    const scene={ tag:String(noticeOuter.tagName||'').toLowerCase().slice(0,12), cls:scrub(clsOf(noticeOuter)).slice(0,64), role:scrub((noticeOuter.getAttribute&&noticeOuter.getAttribute('role'))||'').slice(0,16), titlePresent:KNOWN.test(txt(noticeOuter)), modalCount:outer.length, truncatedRows:truncated, closeCandidates:cands };
    let s; try { s=JSON.stringify(scene); } catch(_) { s='{"modalCount":'+outer.length+'}'; }
    return String(s||'').slice(0,400);
  };
  // close 只在**唯一已知标题容器** noticeOuter 内解析（覆盖 × 为 modalwrap 兄弟的形状），绝不通用任意 ×：
  // 先收拢嵌套候选，再优先唯一精确 class（ovui-modal__close-icon），最后才按右上几何定夺。div/span 图标
  // 与旧的 button/[role=button]/a 同等对待。
  let closes=[...noticeOuter.querySelectorAll('button,[role="button"],a,div,span,i,svg')].filter(visible).filter(isClose);
  closes=closes.filter(el=>!closes.some(o=>o!==el&&o.contains(el)));
  if(closes.length===0) throw new Error('known-partial-result-close-not-found '+diagOf());
  if(closes.length>1){
    const exact=closes.filter(el=>/ovui-modal__close-icon/.test(clsOf(el)));
    if(exact.length===1) closes=exact;
  }
  if(closes.length>1){
    // 优先右上角 close：只有几何信息可读且右上候选恰好唯一时才允许，否则视为歧义零点击。
    const nr=rectOf(noticeOuter);
    if(!nr||!Number.isFinite(nr.left)||!Number.isFinite(nr.top)||!Number.isFinite(nr.width)) throw new Error('known-partial-result-close-not-unique '+diagOf());
    const halfLeft=nr.left+nr.width/2, halfTop=nr.top+nr.height/2;
    closes=closes.filter(el=>{ const r=rectOf(el); return !!r&&Number.isFinite(r.left)&&Number.isFinite(r.top)&&(r.left+r.width/2)>=halfLeft&&(r.top+r.height/2)<=halfTop; });
    if(closes.length!==1) throw new Error('known-partial-result-close-not-unique '+diagOf());
  }
  const closeBtn=closes[0];
  if(closeBtn.disabled===true||closeBtn.getAttribute('aria-disabled')==='true'||/(^|[^a-z0-9])disabled([^a-z0-9]|$)/i.test(clsOf(closeBtn))) throw new Error('known-partial-result-close-disabled '+diagOf());
  closeBtn.click();
  return {present:true, closed:true, listedCount:unique.length, listedFailedIds:unique.filter(id=>parsed.some(p=>p.id===id&&p.outcome==='fail')), listedSuccessCount:unique.filter(id=>parsed.some(p=>p.id===id&&p.outcome==='ok')).length, listedTruncatedCount:truncated, anchorProductId:anchorId};
}

// After the result is acknowledged, the drawer's 确定 commits the DRAFT (never an ad
// publication). In some draft modes this raises a partial warning
// 部分商品未选择抖音号，确定提交吗？. That warning may only be accepted when the preceding
// batch result proved exact failed ids (knownFailures true); otherwise stop with zero
// clicks. No warning at all (drawer closed directly) is a normal outcome.
function acceptPartialDraftWarningInPage(knownFailures) {
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const all=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]')].filter(visible);
  const wRoots=all.filter(e=>/部分商品未选择抖音号，确定提交吗/.test(txt(e)));
  const modals=wRoots.filter(el=>!wRoots.some(o=>o!==el&&o.contains(el)));
  if(modals.length===0) return {present:false};
  if(modals.length!==1) throw new Error('partial-draft-warning-not-unique');
  if(knownFailures!==true) throw new Error('partial-draft-warning-without-known-failures');
  const buttons=[...modals[0].querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>txt(b)==='确定');
  if(buttons.length!==1) throw new Error('partial-draft-warning-confirm-not-unique');
  buttons[0].click();
  return {present:true, accepted:true};
}

// Commit the binding drawer draft with its 确定, re-verifying the freshest settled
// known subset of approved target accounts (R33 min-1: at least one checked; an unchecked
// row may be an enabled target left intentionally unbound, but an unknown-checkbox row —
// labelDisabled null — is a hard reject) + footer 已选 = checked count of 30 on the live node (identity
// gate, self-contained). The batch is a button (handled earlier), so no batch checkbox
// is required here.
function confirmBatchAccountsApplyInPage(payload) {
  const TARGET=(payload&&Array.isArray(payload.targets)&&payload.targets.length)?payload.targets.map(String):['79863866','9zmao_fushi'];
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const isDisabled = el => { for (let n=el;n;n=n.parentElement){ const cn=typeof n.className==='string'?n.className:((n.getAttribute&&n.getAttribute('class'))||''); if(/\bovui-checkbox--disabled\b/.test(String(cn)))return true; if(n.getAttribute&&n.getAttribute('aria-disabled')==='true')return true; if(n.disabled===true)return true; } return false; };
  const roots=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(e=>/为商品添加抖音号/.test(txt(e)));
  const dialogs=roots.filter(el=>!roots.some(o=>o!==el&&o.contains(el)));
  if(dialogs.length!==1) throw new Error('account-drawer-not-unique');
  const drawer=dialogs[0];
  const rows=[...drawer.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(row=>!row.closest('thead')&&!row.querySelector('th')).map(row=>{
    const t=txt(row);
    const ids=[...t.matchAll(/ID\s*[:：]?\s*([A-Za-z0-9_-]{8,32})/g)].map(m=>m[1]);
    const checks=[...row.querySelectorAll('input[type="checkbox"]')].filter(visible);
    return {ids,checked:checks.length===1&&checks[0].checked===true,labelDisabled:checks.length===1?isDisabled(checks[0]):null};
  }).filter(r=>r.ids.length>0);
  if(rows.length<1||rows.length>2) throw new Error('account-rows-not-one-or-two-targets-before-submit');
  if(rows.some(r=>r.ids.length!==1)) throw new Error('account-row-id-not-unique-before-submit');
  const allIds=rows.flatMap(r=>r.ids);
  if(new Set(allIds).size!==rows.length||!allIds.every(id=>TARGET.includes(id))) throw new Error('account-id-drift-before-submit');
  const checkedN=rows.filter(r=>r.checked===true).length;
  // R33: an unchecked row only has to read a DEFINITE single-checkbox state (labelDisabled
  // null means zero or multiple visible inputs — an unreadable/unknown checkbox that must
  // never submit). An ENABLED row left deliberately unchecked is the approved min-1 subset
  // (binding >=1 of the displayed targets) and stays acceptable here.
  if(checkedN<1||rows.some(r=>r.checked!==true&&r.labelDisabled===null)) throw new Error('account-rows-not-checked-before-submit');
  const footer=txt(drawer).match(/当前商品已选\s*[：:]?\s*(\d+)\s*\/\s*(\d+)/);
  if(!footer||Number(footer[1])!==checkedN||Number(footer[2])!==30) throw new Error('account-footer-not-checked-count-of-30-before-submit');
  const buttons=[...drawer.querySelectorAll('button')].filter(visible).filter(b=>txt(b)==='确定');
  if(buttons.length!==1) throw new Error('account-drawer-confirm-not-unique');
  buttons[0].click();
  return {clicked:true};
}

// Uniquely open a product row's account-management button (管理抖音号 / 管理手动添加抖音号
// / 手动添加抖音号) from the creation main table. Returns {ok:false} (never throws) when
// the row or button is not uniquely present, so the driver can stop honestly.
function openAnchorManagementInPage(productId) {
  const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
  const txt=e=>(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const rr=[...document.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(vis).filter(r=>[...txt(r).matchAll(/ID\s*[:：]\s*(\d{15,20})/g)].some(m=>m[1]===String(productId)));
  if(rr.length!==1)return {ok:false};
  const labels=new Set(['手动添加抖音号','管理手动添加抖音号','管理抖音号']);
  const bs=[...rr[0].querySelectorAll('button,[role="button"]')].filter(vis).filter(b=>labels.has(txt(b)));
  if(bs.length!==1)return {ok:false};
  bs[0].click();return {ok:true};
}

// Cancel an auto-opened, still-unsaved account drawer (Picker 下一步 opens it even on
// supplements). Only acts when there is exactly one 为商品添加抖音号 drawer with a unique
// enabled 取消 button; never clicks behind overlays and never commits a draft.
function cancelAutoOpenedDrawerInPage() {
  const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
  const txt=e=>(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const roots=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(vis).filter(e=>/为商品添加抖音号/.test(txt(e)));
  const dialogs=roots.filter(el=>!roots.some(o=>o!==el&&o.contains(el)));
  if(dialogs.length!==1) return {cancelled:false};
  const buttons=[...dialogs[0].querySelectorAll('button,[role="button"]')].filter(vis).filter(b=>txt(b)==='取消');
  if(buttons.length!==1||buttons[0].disabled===true||buttons[0].getAttribute('aria-disabled')==='true') return {cancelled:false};
  buttons[0].click();
  return {cancelled:true};
}

// Known cancel-confirm of the account drawer: after 取消 the platform can show
// "确定要取消选择抖音号吗？ 不选择抖音号商品将无法正常进行投放，确定取消吗 再想想 确定".
// Recognition is copy-bound and scoped to the unique visible drawer confirm root; the
// 确定 must be the ONLY visible ENABLED button in that root. It never forces, never edits
// disabled props and never clicks behind the overlay. Returning present/known lets the
// driver decide; the POSITIVE close proof is a separate fresh read after the click.
function accountDrawerCancelConfirmInPage(payload) {
  const accountId = String((payload && payload.accountId) || '');
  const mode = (payload && payload.mode) || 'snapshot';
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const aavid = new URLSearchParams(String(location.search || '')).getAll('aavid');
  const originOk = location.origin === 'https://qianchuan.jinritemai.com';
  const pathOk = /^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(location.pathname);
  if (!originOk || !pathOk || aavid.length !== 1 || aavid[0] !== accountId) {
    throw new Error('cancel-confirm-page-not-authorized[origin=' + String(location.origin) + ',pathOk=' + pathOk + ',aavidCount=' + aavid.length + ',aavidMatch=' + (aavid.length === 1 && aavid[0] === accountId) + ']');
  }
  const sel = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]';
  const all = [...document.querySelectorAll(sel)].filter(visible);
  const roots = all.filter(el => !all.some(o => o !== el && o.contains(el)));
  const drawerRoots = roots.filter(e => /为商品添加抖音号/.test(txt(e)));
  const confirmRoots = roots.filter(e => /确定要取消选择抖音号/.test(txt(e)) || /再想想/.test(txt(e)) && /取消选择抖音号/.test(txt(e)));
  if (mode === 'snapshot') {
    const known = confirmRoots.length === 1 && /确定要取消选择抖音号/.test(txt(confirmRoots[0])) && /再想想/.test(txt(confirmRoots[0])) && /确定取消吗/.test(txt(confirmRoots[0]));
    return { present: confirmRoots.length > 0, known: known === true, count: confirmRoots.length, drawerPresent: drawerRoots.length === 1 };
  }
  if (confirmRoots.length !== 1) throw new Error('cancel-confirm-not-unique');
  const root = confirmRoots[0];
  const body = txt(root);
  if (!/确定要取消选择抖音号/.test(body) || !/再想想/.test(body) || !/确定取消吗/.test(body)) throw new Error('cancel-confirm-copy-drift');
  const buttons = [...root.querySelectorAll('button,[role="button"]')].filter(visible).filter(b => txt(b) === '确定');
  if (buttons.length !== 1) throw new Error('cancel-confirm-button-not-unique');
  const button = buttons[0];
  if (button.disabled === true || button.getAttribute('aria-disabled') === 'true' || button.closest('[aria-disabled="true"],[disabled]')) throw new Error('cancel-confirm-button-not-enabled');
  button.click();
  return { clicked: true, via: 'known-cancel-confirm' };
}

// Known management-page obstructions (NOT business controls): the balance notice's
// 我知道了 and the marketing popup's aria-label/title 关闭. Scope is the exact
// management route + exact account, and the main business actions (投放乘方 / 开启货款
// 直投 / 发布计划 / 下一步) are hard-forbidden as click targets. Any visible dialog that
// exposes a close/知道了 control but does not match the known copy is UNKNOWN and stops
// with zero clicks; a benign container without such controls is ignored.
function managementObstructionActionInPage(payload) {
  const accountId = String((payload && payload.accountId) || '');
  const mode = (payload && payload.mode) || 'snapshot';
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const aavid = new URLSearchParams(String(location.search || '')).getAll('aavid');
  const originOk = location.origin === 'https://qianchuan.jinritemai.com';
  const pathOk = /^\/(uni-prom\/overall|overall-prom)(\/|$)/.test(location.pathname);
  if (!originOk || !pathOk || aavid.length !== 1 || aavid[0] !== accountId) {
    throw new Error('management-obstruction-page-not-authorized[origin=' + String(location.origin) + ',pathOk=' + pathOk + ',aavidCount=' + aavid.length + ',aavidMatch=' + (aavid.length === 1 && aavid[0] === accountId) + ']');
  }
  const FORBIDDEN = ['投放乘方', '开启货款直投', '发布计划', '下一步'];
  const sel = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"],[class*="popup"],[class*="Popup"]';
  const all = [...document.querySelectorAll(sel)].filter(visible);
  const roots = all.filter(el => !all.some(o => o !== el && o.contains(el)));
  const found = [];
  const unknown = [];
  for (const root of roots) {
    const body = txt(root);
    const closeNodes = [...root.querySelectorAll('[aria-label],[title],button,[role="button"]')].filter(visible)
      .filter(el => /^(关闭|close)$/i.test(String(el.getAttribute('aria-label') || el.getAttribute('title') || '')));
    const ackButtons = [...root.querySelectorAll('button,[role="button"]')].filter(visible).filter(b => txt(b) === '我知道了');
    const hasMain = FORBIDDEN.some(m => body.includes(m));
    if (/余额|账户余额/.test(body) && ackButtons.length === 1 && !hasMain && closeNodes.length === 0) {
      found.push({ kind: 'balance', content: body.slice(0, 120), control: ackButtons[0], label: '我知道了' });
      continue;
    }
    if (/营销|广告/.test(body) && closeNodes.length === 1 && !hasMain && ackButtons.length === 0) {
      found.push({ kind: 'marketing', content: body.slice(0, 120), control: closeNodes[0], label: '关闭' });
      continue;
    }
    if (closeNodes.length > 0 || ackButtons.length > 0) unknown.push(body.slice(0, 120));
    else if (hasMain) continue; // business surface, not an obstruction
  }
  if (unknown.length) {
    if (mode === 'step') throw new Error('management-obstruction-unknown');
    return { present: true, unknown: 'management-obstruction-unknown', known: 0, roots: [] };
  }
  if (mode === 'snapshot') return { present: found.length > 0, unknown: null, known: found.length, kinds: found.map(f => f.kind) };
  if (found.length !== 1) throw new Error(found.length === 0 ? 'management-obstruction-absent' : 'management-obstruction-not-unique');
  const target = found[0];
  target.control.click();
  return { clicked: true, kind: target.kind, label: target.label };
}

// Normal-draft navigation ONLY: switch the account drawer's active product by clicking the
// single .panel whose id equals productId. It never touches a checkbox/input, never edits
// disabled/props, and never fires a business API — it is the same click a human makes to move
// to another product inside the drawer. Returns {clicked,id}; throws (zero click) unless the
// drawer is unique and exactly one visible panel matches the id.
function selectBindingDrawerPanelInPage(productId) {
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const roots=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(e=>/为商品添加抖音号/.test(txt(e)));
  const dialogs=roots.filter(el=>!roots.some(o=>o!==el&&o.contains(el)));
  if(dialogs.length!==1) throw new Error('account-drawer-not-unique');
  const target=String(productId);
  if(!/^\d{15,20}$/.test(target)) throw new Error('anchor-panel-id-invalid');
  const panels=[...dialogs[0].querySelectorAll('.panel')].filter(visible).filter(el=>String((el.getAttribute&&el.getAttribute('id'))||'')===target);
  if(panels.length!==1) throw new Error('anchor-panel-not-unique');
  panels[0].click();
  return {clicked:true,id:target};
}

// Read-only overlay census for the all-success (no result modal) branch. The account drawer
// (为商品添加抖音号) is EXPECTED to stay open while we navigate its .panel list; anything else
// on top — a still-present result popup, a lingering batch confirm modal, an unknown dialog, a
// partial warning — is a BLOCKING overlay that forbids navigation (we never click behind one).
// Modals nested inside the drawer count as part of the drawer, not as a separate overlay.
function bindingOverlaySnapshotInPage() {
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const txt = e => (e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const clsOf = e => String((e.className && e.className.baseVal !== undefined) ? e.className.baseVal : (e.className || ''));
  const sel='[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
  const all=[...document.querySelectorAll(sel)].filter(visible);
  const outer=all.filter(el=>!all.some(o=>o!==el&&o.contains(el)));
  const drawerRoots=outer.filter(e=>/为商品添加抖音号/.test(txt(e)));
  // 2026-11-22：关账号抽屉后证明「无阻挡浮层」时，左侧蓝卡 guide / ovui-popup 常带
  // role=dialog，被误判成 blockingOverlay → repair 停在
  // account-drawer-not-proven-closed-before-draft-removal。引导由 sweepOverlays 清；
  // 此处只认真正的业务 modal（非 guide chrome、非单纯 drawer chrome）。
  const isGuideChrome = (el) => {
    for (let n = el, i = 0; n && i < 10; n = n.parentElement, i++) {
      // 2026-11-22 实机：Shepherd 引导（shepherd-element / shepherd-modal-overlay-container）
      // 带 role=dialog，关账号抽屉后挡住 closed 证明。
      if (/ovui-popup|guideAnchor|GuideAnchor|c-lib-guide|firefly-popper|shepherd|tour[-_]/i.test(clsOf(n))) return true;
    }
    return false;
  };
  const blockingOverlayPresent = outer.some((e) => {
    if (/为商品添加抖音号/.test(txt(e))) return false;
    if (isGuideChrome(e)) return false;
    const cls = clsOf(e);
    if (/product-drawer-header|ovui-drawer__header|oc-drawer-header|drawer__body|drawer__footer/i.test(cls)) return false;
    // 商品选择抽屉若仍开着，才算真阻挡（整批轮转前应已关掉）
    if (/已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(txt(e)) && /全部/.test(txt(e)) && /下一步/.test(txt(e))) return true;
    const role = e.getAttribute('role') || '';
    const ariaModal = e.getAttribute('aria-modal') === 'true';
    if (role === 'dialog' || ariaModal) return true;
    if (/modal|Modal|dialog|Dialog|popup|Popup/i.test(cls) && !/ovui-drawer/i.test(cls)) return true;
    return false;
  });
  return { accountDrawerCount: drawerRoots.length, blockingOverlayPresent };
}

function classifyAndCancelAutoPullInPage() {
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const dialogs=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]')].filter(visible);
  const exact=dialogs.filter(d=>(d.innerText||d.textContent||'').includes('已存在自动拉取投放计划，添加后将会关闭自动拉取抖音号功能'));
  if(exact.length===0) return { kind:'none', productIds:[] };
  const roots=exact.filter(el=>!exact.some(o=>o!==el&&o.contains(el)));
  if(roots.length!==1) return { kind:'unknown', reason:'auto-pull-dialog-not-unique', productIds:[] };
  const text=(roots[0].innerText||roots[0].textContent||'').replace(/\s+/g,' ').trim();
  return { kind:'observed', text };
}

function cancelObservedAutoPullInPage(expectedText) {
  const visible = e => { const r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'; };
  const norm=s=>String(s||'').replace(/\s+/g,' ').trim();
  const dialogs=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(d=>norm(d.innerText||d.textContent||'')===norm(expectedText));
  const roots=dialogs.filter(el=>!dialogs.some(o=>o!==el&&o.contains(el)));
  if(roots.length!==1)throw new Error('auto-pull-dialog-drift-or-not-unique');
  const buttons=[...roots[0].querySelectorAll('button,[role="button"]')].filter(visible).filter(b=>norm(b.innerText||b.textContent||'')==='取消');
  if(buttons.length!==1||buttons[0].disabled||buttons[0].getAttribute('aria-disabled')==='true')throw new Error('auto-pull-cancel-not-unique');
  buttons[0].click();
  return {cancelled:true};
}

function readMainTableInPage() {
  const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
  const txt=e=>(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const req=['商品信息','投放抖音号','素材','操作'];
  const dialogs='[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
  const tables=[...document.querySelectorAll('table,[role="table"],[role="grid"],[class*="table"],[class*="Table"]')].filter(visible).filter(e=>!e.closest(dialogs)&&req.every(h=>txt(e).includes(h)));
  const scored=tables.map(el=>({el,rows:[...el.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).filter(r=>/ID\s*[:：]\s*\d{15,20}/.test(txt(r))).length}));
  const max=Math.max(0,...scored.map(x=>x.rows));
  const roots=scored.filter(x=>x.rows===max).filter(x=>!scored.some(y=>y!==x&&y.rows===max&&x.el.contains(y.el)));
  // 2026-11-22：整批轮转删光 30 个草稿后，可能是「表头在、行=0」，也可能是空态连
  // 表头都不渲染。创建路由上若页面已无任何商品 ID 行，视为合法空草稿。
  if(roots.length!==1){
    const onCreation=/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(String(location.pathname||''));
    const anyProductRow=[...document.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible)
      .filter(r=>!r.closest(dialogs)&&/ID\s*[:：]\s*\d{15,20}/.test(txt(r)));
    if(onCreation&&anyProductRow.length===0)return {ok:true,rows:[],emptyDraft:true};
    return {ok:false,reason:'creation-table-not-unique-or-empty',rootCount:roots.length,rowCount:max};
  }
  if(max===0)return {ok:true,rows:[],emptyDraft:true};
  // Native single-manual layout (the real Minmin 30 rows): NO "N个抖音号" counter at all.
  // Positive proof = exactly one VISIBLE manual .aweme-entry outside the auto-pull subtree
  // carrying the 管理(手动添加)抖音号 control AND a visible .item-info-wrapper whose text is a
  // non-empty name + a non-empty explicit ID. A lone manage button, a lone name/ID, hidden or
  // duplicate entries, an empty name/ID or an unknown layout never count as 1; an explicit
  // "N个抖音号" counter always outranks this inference (contradiction keeps the counter).
  const singleManualCell=cellEl=>{
    const auto=[...cellEl.querySelectorAll('.auto-pull-aweme-wrapper')];
    const entries=[...cellEl.querySelectorAll('.aweme-entry')].filter(e=>visible(e)&&!auto.some(a=>a.contains(e)));
    if(entries.length>1)return false;
    const entry=entries[0];
    if(entry&&/管理(?:手动添加)?抖音号/.test(txt(entry))){
      const infos=[...entry.querySelectorAll('.item-info-wrapper')].filter(visible);
      if(infos.length===1&&/^\S.*?\s*ID\s*[:：]\s*\S.*$/.test(txt(infos[0])))return true;
    }
    // In the one-account layout the manage control can be a sibling of the
    // account entry. The exact visible name, account ID and control must form a
    // single record inside the unique account column.
    const text=txt(cellEl.closest('td,[role="cell"]')||cellEl);
    const linked=[...text.matchAll(/(?:^|\s)\S+\s+ID\s*[:：]\s*([A-Za-z0-9_-]{4,32})\s+管理(?:手动添加)?抖音号(?=\s|$)/g)];
    return linked.length===1&&!/^\d{15,20}$/.test(linked[0][1]);
  };
  const directCells=row=>[...row.children].filter(visible);
  const headerRows=[...roots[0].el.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible)
    .map(row=>directCells(row).map(txt)).filter(columns=>req.every(label=>columns.includes(label)));
  const header=headerRows.length===1 ? headerRows[0] : null;
  const column=header?.indexOf('投放抖音号') ?? -1;
  const rows=[];
  for(const row of [...roots[0].el.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible)){
    const text=txt(row); const ids=[...text.matchAll(/ID\s*[:：]\s*(\d{15,20})/g)].map(m=>m[1]);
    if(ids.length!==1)continue;
    // Manual-account evidence is read ONLY from the unique aweme cell (.aweme-wrapper).
    // A bound count may still fall back to the row when no single wrapper exists, but an
    // empty (0) claim is never inferred from unrelated product-notice text: without a
    // unique .aweme-wrapper showing only the exact 添加抖音号 button the count stays null.
    const aweme=[...row.querySelectorAll('.aweme-wrapper')].filter(visible);
    const cells=directCells(row);
    const exactColumn=column>=0&&cells.length===header.length ? cells[column] : null;
    const auroraCells=cells.filter(node=>{
      if(node.tagName!=='TD' && !node.classList.contains('aurora-qc-table-cell'))return false;
      const account=txt(node).match(/^\S.*?\s+ID\s*[:：]\s*([A-Za-z0-9_-]{4,32})\s+管理(?:手动添加)?抖音号(?:\s+(?:预估)?自动拉取\s*\d+\s*个)?$/);
      return !!account&&!/^\d{15,20}$/.test(account[1]);
    });
    const accountCell=aweme.length===1 ? aweme[0] : aweme.length===0
      ? exactColumn||(auroraCells.length===1?auroraCells[0]:null) : null;
    const cell=accountCell ? txt(accountCell) : null;
    const scope=cell===null?text:cell;
    const count=scope.match(/(\d+)\s*个抖音号\s*管理(?:手动添加)?抖音号/);
    const singleManual=!count&&accountCell!==null&&singleManualCell(accountCell);
    // 2026-11-22：与 parseMainTableRow 对齐——Mac 乘方创建页常见「自动拉取 N 个」（无「预估」前缀）。
    // 只认「预估…」会把「手动添加抖音号 自动拉取 0 个」读成 manualAccounts=null → 整批轮转永不触发。
    const explicitAuto=!singleManual&&/(?:预估)?自动拉取\s*\d+\s*个/.test(scope)&&!count;
    const unboundNotice=(text.includes('请为该商品选择要投放的抖音号，或开启联盟合作达人自动投')
      || text.includes('请为该商品选择要投放的抖音号，或开启“不选抖音号仅投商城”“联盟合作达人自动投”'))
      &&cells.filter(node=>txt(node)==='添加抖音号').length===1;
    const emptyAwemeCell=!count&&!singleManual&&!explicitAuto&&(unboundNotice
      ||(cell!==null&&!/管理(?:手动添加)?抖音号/.test(cell)&&/(^|\s)添加(?:手动添加)?抖音号(\s|$)/.test(cell)));
    rows.push({productId:ids[0],text,manualAccounts:count?Number(count[1]):singleManual?1:(explicitAuto||emptyAwemeCell)?0:null,manualEvidence:!!count||singleManual||emptyAwemeCell,manualCountKnown:!!count||singleManual||explicitAuto||emptyAwemeCell,autoPullOnly:explicitAuto,reviewFailed:text.includes('当前商品广告审核不通过'),migrationWarning:text.includes('该商品已创建「全店托管」计划'),precheckRisk:text.includes('根据系统前置检测，当前商品可能审核不通过')});
  }
  return {ok:true,rows};
}

function creationPlanNameInPage(name) {
  const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
  const inputs=[...document.querySelectorAll('input,textarea')].filter(visible).filter(i=>/计划名称/.test(i.getAttribute('placeholder')||''));
  if(inputs.length!==1)throw new Error('plan-name-input-not-unique');
  const input=inputs[0];
  const setter=Object.getOwnPropertyDescriptor(input.tagName==='INPUT'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype,'value').set;
  setter.call(input,name);input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));input.blur();
  if(input.value!==name)throw new Error('plan-name-readback-mismatch');
  return {planName:input.value};
}

function readManagementRowsInPage(planName) {
  const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
  const txt=e=>(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  // (1) accountId comes ONLY from a visible account-bar root. The real header has
  //     no .qc-page-navigator-container; the account sits in nested .navigator /
  //     .qc-ui-navigator / .ocean-vmok-plugin-navigator / .qc-navigator-account
  //     bars that all repeat the SAME id. Merge nested duplicates to the outermost
  //     visible root, collect every ID shown there, and require exactly one UNIQUE
  //     value. Two different ids, a hidden pseudo-bar, or an id that only appears in
  //     a product row / the URL is a refusal (null) -- never a success.
  const navCandidates=[...new Set([...document.querySelectorAll('.qc-page-navigator-container, .qc-navigator-account, [class*="navigator"]')])].filter(visible);
  const navRoots=navCandidates.filter(el=>!navCandidates.some(o=>o!==el&&o.contains(el)));
  const acctIds=new Set();
  for(const root of navRoots) for(const m of txt(root).matchAll(/ID\s*[:：]\s*(\d{8,20})/g)) acctIds.add(m[1]);
  const accountId=acctIds.size===1?[...acctIds][0]:null;
  const scan=planName?.scan === true;
  const expectedName=String(scan ? planName.name : planName);
  // (2) The plan name is a dedicated semantic node, NOT the whole cell text: the
  //     real name td concatenates the id / product-count / labels AROUND the name,
  //     so td full text never equals the plan name. Match the semantic
  //     .aurora-qc-promotion-product-adinfo-name-text node whose own text is EXACTLY
  //     the plan name (never .includes, so a longer name that merely shares a prefix
  //     cannot match). A nested outer name-row / typography span carries the same
  //     single name inside ONE td -- still one row, never two plans. Keep the legacy
  //     shape where the whole cell text is the pure name. The summary row is ignored.
  const nameSel='[class*="aurora-qc-promotion-product-adinfo-name-text"]';
  const visibleRows=[...document.querySelectorAll('tr[data-row-key]')].filter(visible)
    .filter(row=>String(row.getAttribute('data-row-key')||'')!=='__qc_table_summary_row__');
  const rows=visibleRows.map(row=>{
      const cells=[...row.querySelectorAll('td,[role="cell"]')].filter(visible);
      let nameEl=null;
      for(const cell of cells){
        const hit=[...cell.querySelectorAll(nameSel)].filter(e=>visible(e)&&txt(e)===expectedName);
        if(hit.length){nameEl=hit[hit.length-1];break;}
        if(!scan && txt(cell)===expectedName){nameEl=cell;break;}
      }
      if (scan) {
        const names = new Set(cells.flatMap(cell => [...cell.querySelectorAll(nameSel)].filter(visible).map(txt)));
        if (names.size !== 1 || ![...names][0]) throw new Error('scan-name-unreadable');
      }
      return {row,nameEl};
    }).filter(x=>x.nameEl);
  // Same DOM turn as the exact-name read. Never export control values or free text.
  function controls() {
    const out = {};
    try {
      const all = sel => [...document.querySelectorAll(sel)].filter(visible);
      const one = list => list.length === 1 ? list[0] : null;
      const active = all('[role="tab"][aria-selected="true"], .ovui-tabs__tab--active, .aurora-qc-radio-button-label')
        .filter(el => {
          const wrap = el.closest('.aurora-qc-radio-button-wrapper');
          return (!wrap && !el.matches('.aurora-qc-radio-button-label')) || wrap?.querySelector('input[type="radio"]')?.checked || /-checked\b/.test(wrap?.className);
        }).map(el => txt(el).match(/^(商品自选|全店托管)/)?.[1]).filter(Boolean);
      out.activeTab = one([...new Set(active)]);
      const inputs = all('input');
      const label = el => [el.placeholder, el.getAttribute('aria-label')].join(' ');
      const date = el => el?.value?.trim().match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/)
        ?.slice(1).map(x => x.padStart(2, '0')).join('-');
      const range = one(all('.aurora-qc-picker-range, .ant-picker-range, [class*="range-picker"]'));
      const pair = range ? [...range.querySelectorAll('input')].filter(visible) : [];
      out.start = date(pair.length === 2 ? pair[0] : one(inputs.filter(el => /开始日期|起始日期|开始时间/.test(label(el)))));
      out.end = date(pair.length === 2 ? pair[1] : one(inputs.filter(el => /结束日期|截止日期|结束时间/.test(label(el)))));
      const search = one(inputs.filter(el => /计划名称|计划ID|搜索计划|搜索商品|商品名称|商品ID/i.test(label(el))));
      if (typeof search?.value === 'string') out.searchActive = !!search.value.trim();
      const status = one(all('[aria-label="计划状态"], [aria-label="投放状态"], [data-field="status"], .aurora-qc-select, .ant-select')
        .filter(el => /状态/.test(el.getAttribute('aria-label') || '') || el.getAttribute('data-field') === 'status'
          || /^(计划|投放)?状态/.test(txt(el.parentElement))));
      if (status) {
        const selected = status.querySelector('.aurora-qc-select-selection-item, .ant-select-selection-item, [aria-selected="true"]');
        const value = (selected ? txt(selected) : status.value || txt(status)).replace(/^(计划|投放)?状态[：: ]*/, '');
        if (/^全部(状态)?$/.test(value)) out.statusActive = false;
        else if ((selected && value) || /^(投放中|已暂停|已结束|审核中|未投放)$/.test(value)) out.statusActive = true;
      }
      const filters = one(all('[aria-label="筛选条件"], [data-testid="applied-filters"]'));
      if (filters?.querySelector('.aurora-qc-tag, .ant-tag, [data-filter-active="true"]')) out.filterTagsPresent = true;
      else if (filters?.getAttribute('data-count') === '0') out.filterTagsPresent = false;
    } catch (_) { /* missing observations stay unknown */ }
    return out;
  }
  return {accountId, ...(scan ? { controls: controls(), ids: visibleRows.map(r => r.getAttribute('data-row-key')) } : {}), rowCount:rows.length, rows:rows.map(({row,nameEl})=>{
    const text=txt(row); const key=row.getAttribute('data-row-key');
    const id=/^\d{12,20}$/.test(String(key||''))?String(key):null;
    // (3) Product count is a BARE number next to the 商品 label inside the name cell
    //     ("30 商品"); there is no 共 / 商品数 / 已选商品 prefix, so the old prefixed
    //     regex returned null. Read it from the name cell so the plan id / ROI /
    //     day-budget digits living in OTHER cells can never be mistaken for the
    //     count. The 抖音号 count comes from the same cell. The legacy prefixed
    //     forms and the older full-row fallback stay for back-compat.
    const nameCell=(nameEl.closest&&nameEl.closest('td,[role="cell"]'))||nameEl;
    const cellText=txt(nameCell);
    const productCount=(cellText.match(/(\d{1,4})\s*商品/)||[])[1]
      ||(text.match(/(?:共|商品数量|商品数|已选商品)\s*[:：]?\s*(\d{1,2})\s*(?:个)?商品/)||[])[1]
      ||(text.match(/商品\s*[:：]\s*(\d{1,2})\s*个/)||[])[1];
    const accountCount=(cellText.match(/(\d{1,3})\s*(?:个)?\s*抖音号/)||[])[1]
      ||(text.match(/(\d+)\s*(?:个)?\s*抖音号/)||[])[1];
    const roi=(text.match(/(?:综合营销ROI目标|ROI)\s*[:：]?\s*(\d+(?:\.\d+)?)/i)||[])[1]||(text.match(/目标\s*(\d+(?:\.\d+)?)/)||[])[1];
    const budget=(text.match(/(?:每日预算|日预算)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*元/)||[])[1];
    const status=(text.match(/投放中|已暂停|已终止|已结束|审核中|已下线|未投放|投放完成|预算不足|已拒绝|暂停中|已删除|创建失败|发布失败/)||[])[0]||null;
    const commissionIncluded=/不含达人佣金出价|未含达人佣金出价/.test(text)?false:/含达人佣金出价/.test(text)?true:null;
    return {planId:id,planName:txt(nameEl),text,productCount:productCount==null?null:Number(productCount),accountCount:accountCount==null?null:Number(accountCount),roi:roi==null?null:Number(roi),dailyBudget:budget==null?null:Number(budget),commissionIncluded,status};
  })};
}

// R38 read-only FULL-modal landscape probe for the controlled one-shot reopen. It uses
// the SAME dialog selector the guard's native publishApply refuses on, so "no blocking
// modal" here means exactly "publishApply will not see a visible dialog". A bare
// visible:false / an unreadable DOM is reported as ok:false (ambiguous) and is NEVER
// treated as "no modal"; only a clean, queryable DOM with ZERO visible dialog roots
// yields noBlockingModal:true. It also reports finalPresent so the caller can refuse if
// the known final dialog is actually still up (that is the normal final path, not a
// reopen). Read-only: it never clicks, dismisses, or mutates anything.
function dialogLandscapeSnapshotInPage() {
  try {
    const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
    const txt=e=>(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
    const dialogSel='[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
    const all=[...document.querySelectorAll(dialogSel)].filter(visible);
    // merge nested same-dialog nodes down to their outermost roots
    const roots=all.filter(el=>!all.some(o=>o!==el&&o.contains(el)));
    const texts=roots.map(el=>txt(el).slice(0,200));
    const finalPresent=texts.some(t=>/为保证乘方投放的唯一性/.test(t));
    return {ok:true, visibleDialogRoots:roots.length, noBlockingModal:roots.length===0, finalPresent, dialogTexts:texts};
  } catch (e) { return {ok:false, noBlockingModal:false, reason:'modal-landscape-read-failed'}; }
}

// The known final mutual-exclusion modal is nested. TWO shapes are known: the old
// OVUI tree (ovui-modal__wrap > ovui-modal > modal__header/modal__body/footer) and the
// R68-observed Aurora tree (.aurora-qc-modal-wrap > .aurora-qc-modal[role=dialog] >
// .aurora-qc-modal-container > .aurora-qc-modal-header / .aurora-qc-modal-body /
// .aurora-qc-modal-footer). Every one of those nodes carries the keyword or lives
// inside a node that does, so a naive class-substring match counted the SAME dialog
// multiple times and returned 'final-dialog-not-unique'. Merge nested duplicates by
// keeping only the OUTERMOST candidate (drop any candidate another candidate
// contains); two truly independent identical modals are two roots and are refused.
// The business body is assembled from EXACTLY ONE visible known header + ONE visible
// known body INSIDE that unique root (a nested title/body copy collapses into its
// outermost section, so its text can never duplicate); missing, duplicated or foreign
// sections refuse. There is NO full-root innerText fallback, footer button labels
// never participate in the equality, and unknown copy is never accepted generically.
function finalDialogSnapshotInPage() {
  const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
  const txt=e=>(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const KEY='为保证乘方投放的唯一性';
  const ds=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]')].filter(visible);
  const matching=ds.filter(d=>txt(d).includes(KEY));
  const roots=matching.filter(m=>!matching.some(o=>o!==m&&o.contains(m)));
  if(roots.length!==1)return {visible:matching.length>0,text:'',confirmTarget:null,reason:'final-dialog-not-unique'};
  const d=roots[0];
  const section=sels=>{const ns=[];for(const s of sels)for(const el of [...d.querySelectorAll(s)])if(visible(el)&&!ns.includes(el))ns.push(el);return ns.filter(el=>!ns.some(o=>o!==el&&o.contains(el)));};
  const headers=section(['[class*="modal__header"]','.aurora-qc-modal-header']);
  const bodies=section(['[class*="modal__body"]','.aurora-qc-modal-body']);
  if(headers.length!==1||bodies.length!==1)return {visible:true,text:'',confirmTarget:null,reason:'final-dialog-sections-not-unique'};
  const text=[txt(headers[0]),txt(bodies[0])].filter(t=>t).join(' ');
  const nodes=[...d.querySelectorAll('button,span,a,[role="button"]')].filter(visible).filter(e=>txt(e)==='确认发布');
  const buttons=[...new Set(nodes.map(e=>e.tagName==='BUTTON'?e:e.closest('button')).filter(Boolean))];
  if(buttons.length!==1)return {visible:true,text,confirmTarget:null,reason:'final-button-not-unique'};
  const first=nodes[0];
  return {visible:true,text,confirmTarget:{tag:first.tagName,closestButton:first.tagName==='BUTTON'?true:!!first.closest('button')}};
}

// Fresh re-derivation immediately before the single click: re-merge to one modal
// root, re-require EXACTLY ONE visible known header + ONE visible known body inside it
// (old OVUI modal__header/modal__body AND the R68-observed Aurora
// .aurora-qc-modal-header/.aurora-qc-modal-body selectors), re-check the SAME business
// body equals the expected constant (whitespace-only normalization), then resolve
// exactly one enabled semantic BUTTON (a SPAN whose closest button is the control) and
// click it once. Any drift, non-unique modal, missing/duplicated/foreign section, or
// missing/multi/disabled button throws and performs zero clicks. No generalized
// unknown-text acceptance, no full-root innerText fallback.
const { roiPeriodInPage } = require('./roi-period.cjs');
const { suggestedRoiInPage } = require('./suggested-roi.cjs');
function clickFinalConfirmInPage(expectedText) {
  if (typeof expectedText === 'object') {
    const checked = [...document.querySelectorAll('[aria-label="净成交金额口径"] input[type=radio]:checked')];
    const label = checked.length === 1 && checked[0].closest('label.aurora-qc-radio-button-wrapper-checked');
    if (!label || !label.getClientRects().length || !/^24小时净成交金额(?:结算金额提升)?$/.test(label.innerText.replace(/\s+/g,''))) throw new Error('roi-period-24h-final-drift');
    expectedText = expectedText.text;
  }
  const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';};
  const norm=s=>String(s||'').replace(/\s+/g,'');
  const txt=e=>(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();
  const KEY='为保证乘方投放的唯一性';
  const ds=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"]')].filter(visible).filter(d=>txt(d).includes(KEY));
  const roots=ds.filter(m=>!ds.some(o=>o!==m&&o.contains(m)));
  if(roots.length!==1)throw new Error('final-dialog-not-unique');
  const d=roots[0];
  const section=sels=>{const ns=[];for(const s of sels)for(const el of [...d.querySelectorAll(s)])if(visible(el)&&!ns.includes(el))ns.push(el);return ns.filter(el=>!ns.some(o=>o!==el&&o.contains(el)));};
  const headers=section(['[class*="modal__header"]','.aurora-qc-modal-header']);
  const bodies=section(['[class*="modal__body"]','.aurora-qc-modal-body']);
  if(headers.length!==1||bodies.length!==1)throw new Error('final-dialog-sections-not-unique');
  const text=[txt(headers[0]),txt(bodies[0])].filter(t=>t).join(' ');
  if(norm(text)!==norm(expectedText))throw new Error('final-dialog-drift');
  const nodes=[...d.querySelectorAll('button,span,a,[role="button"]')].filter(visible).filter(e=>txt(e)==='确认发布');
  const buttons=[...new Set(nodes.map(e=>e.tagName==='BUTTON'?e:e.closest('button')).filter(Boolean))];
  if(buttons.length!==1||buttons[0].disabled||buttons[0].getAttribute('aria-disabled')==='true'||buttons[0].closest('[aria-disabled="true"],[disabled]'))throw new Error('final-confirm-button-not-uniquely-enabled');
  buttons[0].click();
  return {clicked:true,via:nodes[0].tagName==='BUTTON'?'button':'closest-button'};
}

// ── creation-page guidance: c-lib mask roots + Firefly open-ShadowRoot notices ──
// These live guides are distinct from the product drawer's business 下一步 and
// from the final publish dialog. Only roots inside a visible .c-lib-guide-mask or
// a firefly open ShadowRoot popper may be acted on, with labels bound per root.
const GUIDANCE_ORIGIN = 'https://qianchuan.jinritemai.com';
// A single empty snapshot right after a click can be a transient async gap while
// the next guide root mounts, so an empty read is only trusted as "no guidance"
// after this bounded stable-empty window elapses with no root reappearing.
const GUIDANCE_SETTLE_MS = 600;
const GUIDANCE_SETTLE_POLL_MS = 150;
// R55: bounded passive window for the post-fill plan-settings readback settle (see
// configurePlan). A writeback that lands later than this is a persistent mismatch and
// keeps the honest fail-closed stop with diagnostics.
const SETTINGS_READBACK_SETTLE_MS = 4000;

function isAllowedGuidanceKey(key, accountId) {
  const k = String(key == null ? '' : key);
  if (/^qc_lite_c_guide_/.test(k)) return true;
  if (k === 'compeleted-fireflies' || k === 'user-guide-achieved-tasks') return true;
  return k === 'UNI_PROM_GUIDE_FREQ_OVERALL_' + String(accountId);
}

// Self-contained snapshot/step callback for page.evaluate. One call either reads
// the current guidance roots or executes exactly one bound click after fresh
// re-derivation; anything unexpected stops honestly with zero actions.
function guidanceActionInPage(payload) {
  const accountId = String((payload && payload.accountId) || '');
  const mode = (payload && payload.mode) || 'snapshot';
  const ALLOWED = ['下一步', '我知道了', '知道了', '完成', '跳过'];
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  // Strict parameter semantics: exactly one aavid and it equals the verified
  // account. Substring matching would accept prefix collisions, aavid text
  // inside another parameter, or duplicated conflicting accounts.
  const aavid = new URLSearchParams(String(location.search || '')).getAll('aavid');
  // On refusal the error keeps the stable 'guidance-page-not-authorized' prefix
  // and appends ONLY bounded desensitized diagnostics: the origin host, a
  // route-shape boolean, the aavid parameter count / match flag and the
  // EXPECTED account. The raw URL, other query parameters and cookies are
  // never included, so a production stop can be triaged without leakage.
  const originOk = location.origin === 'https://qianchuan.jinritemai.com';
  const pathOk = /^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(location.pathname);
  const aavidMatch = aavid.length === 1 && aavid[0] === accountId;
  if (!originOk || !pathOk || !aavidMatch) {
    throw new Error('guidance-page-not-authorized[origin=' + String(location.origin) + ',pathOk=' + pathOk + ',aavidCount=' + aavid.length + ',aavidMatch=' + aavidMatch + ',expectedAccount=' + accountId + ']');
  }
  // Precise disabled evidence along the real guidance scope (shadow may cross
  // root/host): native disabled, aria-disabled, or an exact standalone disabled
  // token. Scroll-container boundary classes (--disabled-left/right) are not
  // disabled tokens and never match here.
  const isDisabledEl = el => {
    if (!el) return false;
    if (el.disabled === true) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    const cn = typeof el.className === 'string' ? el.className : ((el.getAttribute && el.getAttribute('class')) || '');
    return String(cn).split(/\s+/).some(t => t === 'disabled' || t === 'is-disabled' || t === 'c-lib-guide-button-disabled' || t === 'firefly-content__button--disabled');
  };
  const disabledWithin = (rootEl, hostEl, button) => {
    for (let el = button; el; el = el.parentElement || el.parentNode) {
      if (isDisabledEl(el)) return true;
      if (el === rootEl) break;
    }
    return hostEl ? isDisabledEl(hostEl) : false;
  };
  const roots = [];
  const buttons = [];
  const scopes = [];
  const unknown = [];
  // 跳过/下一步 may coexist in one real guide. A dismiss/close control has explicit
  // priority (`跳过` → `我知道了` → `知道了` → `完成`); only when no unique dismiss label
  // exists does a single `下一步` win. Two same-priority dismiss labels, or multiple
  // 下一步 buttons, stay ambiguous and are reported unknown (zero click).
  const DISMISS_PRIORITY = ['跳过', '我知道了', '知道了', '完成'];
  const pickGuidanceButton = candidates => {
    const known = candidates.filter(b => ALLOWED.indexOf(txt(b)) !== -1);
    if (known.length === 1) return known[0];
    if (known.length === 0) return null;
    for (const label of DISMISS_PRIORITY) {
      const same = known.filter(b => txt(b) === label);
      if (same.length === 1) return same[0];
      if (same.length > 1) return null;
    }
    return null;
  };
  const masks = [...document.querySelectorAll('[class*="c-lib-guide-mask"]')].filter(visible);
  const maskRoots = masks.filter(el => !masks.some(o => o !== el && o.contains(el)));
  if (maskRoots.length > 1) unknown.push('guidance-root-duplicate');
  for (const mask of maskRoots.length === 1 ? maskRoots : []) {
    const candidates = [...mask.querySelectorAll('[class*="c-lib-guide-button"]')].filter(visible);
    const button = pickGuidanceButton(candidates);
    if (!button) { unknown.push('guidance-unknown-root-shape'); continue; }
    const label = txt(button);
    if (ALLOWED.indexOf(label) === -1) { unknown.push('guidance-unknown-root-shape'); continue; }
    roots.push({ order: roots.length, kind: 'clib', content: txt(mask), label, disabled: disabledWithin(mask, null, button) });
    buttons.push(button);
    scopes.push({ rootEl: mask, hostEl: null });
  }
  // Only a genuine FIREFLY-CONTENT custom element with an open ShadowRoot is
  // guidance scope. An ordinary business widget that merely hosts firefly-shaped
  // classes inside its shadow tree is excluded and never clicked.
  const hosts = [];
  const walkHosts = node => { for (const child of (node.children || [])) { if (child.shadowRoot && String(child.tagName || '').toUpperCase() === 'FIREFLY-CONTENT') hosts.push(child); walkHosts(child); } };
  walkHosts(document.body);
  const fireflyMatches = [];
  for (const host of hosts) {
    let poppers = [];
    try { poppers = [...host.shadowRoot.querySelectorAll('.firefly-popper-content')].filter(visible); } catch (_) { continue; }
    for (const popper of poppers) {
      let candidates = [];
      try { candidates = [...popper.querySelectorAll('.firefly-content__button.firefly-content__next-step-button')].filter(visible); } catch (_) { continue; }
      // A visible genuine popper is always retained for root verification. When
      // it exposes no unique known allowed control (missing button or a changed
      // class), it is reported unknown below rather than silently disappearing
      // from the snapshot and letting the runner conclude "complete".
      fireflyMatches.push({ host, popper, candidates });
    }
  }
  if (fireflyMatches.length > 1) unknown.push('guidance-root-duplicate');
  for (const match of fireflyMatches.length === 1 ? fireflyMatches : []) {
    const button = pickGuidanceButton(match.candidates);
    if (!button) { unknown.push('guidance-unknown-root-shape'); continue; }
    const label = txt(button);
    if (ALLOWED.indexOf(label) === -1) { unknown.push('guidance-unknown-root-shape'); continue; }
    roots.push({ order: roots.length, kind: 'firefly', content: txt(match.popper), label, disabled: disabledWithin(match.popper, match.host, button) });
    buttons.push(button);
    scopes.push({ rootEl: match.popper, hostEl: match.host });
  }
  if (mode === 'snapshot') return { present: roots.length > 0, unknown: unknown.length ? 'guidance-' + (unknown.indexOf('guidance-root-duplicate') !== -1 ? 'root-duplicate' : 'unknown-root-shape') : null, roots };
  if (unknown.length) throw new Error(unknown.indexOf('guidance-root-duplicate') !== -1 ? 'guidance-root-duplicate' : 'guidance-unknown-root-shape');
  const idx = roots.findIndex(r => r.order === payload.order && r.kind === payload.kind && r.content === payload.content && r.label === payload.label);
  if (idx === -1) throw new Error('guidance-root-drift');
  const button = buttons[idx];
  if (!visible(button)) throw new Error('guidance-button-not-visible');
  if (disabledWithin(scopes[idx].rootEl, scopes[idx].hostEl, button)) throw new Error('guidance-button-disabled');
  button.click();
  return { clicked: true, kind: payload.kind, label: payload.label };
}

// Reads only whitelisted guidance localStorage keys for this account. Never
// touches cookies, tokens, auth or session entries.
function guidanceStorageCaptureInPage(accountId) {
  const allowed = key => (/^qc_lite_c_guide_/.test(key) || key === 'compeleted-fireflies' || key === 'user-guide-achieved-tasks' || key === 'UNI_PROM_GUIDE_FREQ_OVERALL_' + String(accountId));
  const values = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || !allowed(key)) continue;
    const value = localStorage.getItem(key);
    if (typeof value === 'string') values.push({ key, value });
  }
  return { values };
}

// Registered via context.addInitScript so it runs before the app scripts of a
// fresh creation document; restores only missing whitelisted guidance flags for
// the exact account and origin, and never overwrites newer live values.
function guidanceRestoreInitScript(payload) {
  try {
    if (location.origin !== payload.origin) return;
    if (!/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(location.pathname)) return;
    const aavid = new URLSearchParams(String(location.search || '')).getAll('aavid');
    if (aavid.length !== 1 || aavid[0] !== String(payload.accountId)) return;
    const allowed = key => (/^qc_lite_c_guide_/.test(key) || key === 'compeleted-fireflies' || key === 'user-guide-achieved-tasks' || key === 'UNI_PROM_GUIDE_FREQ_OVERALL_' + String(payload.accountId));
    for (const item of payload.entries || []) {
      if (!item || typeof item.key !== 'string' || typeof item.value !== 'string') continue;
      if (!allowed(item.key)) continue;
      try { if (localStorage.getItem(item.key) === null) localStorage.setItem(item.key, item.value); } catch (_) {}
    }
  } catch (_) {}
}

function validateGuidanceState(state, accountId, origin) {
  if (!state || state.version !== 1 || String(state.accountId) !== String(accountId) || state.origin !== origin || !Array.isArray(state.values)) return { ok: false, reason: 'guidance-state-schema-invalid' };
  const seen = new Set();
  for (const item of state.values) {
    if (!item || typeof item.key !== 'string' || typeof item.value !== 'string') return { ok: false, reason: 'guidance-state-entry-invalid' };
    if (seen.has(item.key)) return { ok: false, reason: 'guidance-state-duplicate-key' };
    if (!isAllowedGuidanceKey(item.key, accountId)) return { ok: false, reason: 'guidance-state-key-not-allowed' };
    seen.add(item.key);
  }
  return { ok: true, values: state.values.map(item => ({ key: item.key, value: item.value })) };
}

function guidanceFilePath(accountId, baseDir) {
  const dir = baseDir || path.join(process.env.LOCALAPPDATA || '', 'PlanPublisher', 'guidance');
  return path.join(dir, String(accountId) + '.json');
}

// A SINGLE pure seam derives BOTH halves of the guidance scope from the same
// account-scoped runtime paths, so the file the driver SAVES is by construction
// the file the run RESTORES. An isolated (generic) shop shares its own
// `<shop-state>/<slug>__<account>/guidance` dir for both; the legacy default keeps
// its historical LOCALAPPDATA location (no baseDir / no privateDir) unchanged.
function guidanceScopeFor(paths) {
  const isolated = !!(paths && paths.isolated && paths.guidanceDir);
  return isolated
    ? { privateDir: paths.guidanceDir, restoreOptions: { baseDir: paths.guidanceDir } }
    : { privateDir: undefined, restoreOptions: {} };
}

function readPrivateGuidanceState(file, accountId, origin = GUIDANCE_ORIGIN) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return { ok: false, reason: 'private-guidance-file-missing' }; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { return { ok: false, reason: 'private-guidance-file-invalid-json' }; }
  const result = validateGuidanceState(parsed, accountId, origin);
  return result.ok ? { ok: true, values: result.values } : { ok: false, reason: result.reason };
}

// Atomic write with full readback. A missing file is created; an existing file
// with any invalid shape (bad JSON, wrong account, unknown key, duplicate key)
// is preserved untouched and the save is refused honestly.
function persistPrivateGuidanceState(file, accountId, values, origin = GUIDANCE_ORIGIN) {
  const incoming = validateGuidanceState({ version: 1, accountId: String(accountId), origin, values: values || [] }, accountId, origin);
  if (!incoming.ok) return { saved: false, reason: incoming.reason };
  let merged = new Map(incoming.values.map(item => [item.key, item.value]));
  if (fs.existsSync(file)) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return { saved: false, reason: 'private-guidance-file-invalid-json' }; }
    const existing = validateGuidanceState(parsed, accountId, origin);
    if (!existing.ok) return { saved: false, reason: existing.reason };
    const combined = new Map(existing.values.map(item => [item.key, item.value]));
    for (const item of incoming.values) combined.set(item.key, item.value);
    merged = combined;
  }
  const state = { version: 1, accountId: String(accountId), origin, updatedAt: new Date().toISOString(), values: [...merged.entries()].map(([key, value]) => ({ key, value })) };
  atomicWrite(file, state);
  let readback;
  try { readback = validateGuidanceState(JSON.parse(fs.readFileSync(file, 'utf8')), accountId, origin); } catch (_) { return { saved: false, reason: 'guidance-state-readback-unreadable' }; }
  if (!readback.ok) return { saved: false, reason: 'guidance-state-readback-invalid' };
  if (JSON.stringify(readback.values) !== JSON.stringify(state.values)) return { saved: false, reason: 'guidance-state-readback-mismatch' };
  return { saved: true, count: state.values.length };
}

async function installGuidanceRestore(context, accountId, options = {}) {
  const file = guidanceFilePath(accountId, options.baseDir);
  const read = readPrivateGuidanceState(file, accountId);
  if (!read.ok) return { registered: false, count: 0, reason: read.reason };
  // addInitScript returns a Promise; the before-app guarantee only holds once it
  // resolves. A rejection propagates so the caller never falsely reports
  // registered or continues creating as though the flags were restored.
  await context.addInitScript(guidanceRestoreInitScript, { accountId: String(accountId), origin: GUIDANCE_ORIGIN, entries: read.values });
  return { registered: true, count: read.values.length };
}

// Reads guidance snapshots until either a fresh root appears, an unknown
// non-empty result arrives, or an empty result has been stable for the bounded
// window. This prevents a transient async gap between steps from being mistaken
// for "no more guidance" and finishing the sequence early.
async function settleGuidanceSnapshot(page, accountId) {
  let emptySince = null;
  for (;;) {
    const snap = await page.evaluate(guidanceActionInPage, { mode: 'snapshot', accountId });
    if (snap && snap.unknown) return snap;
    if (snap && snap.present && Array.isArray(snap.roots) && snap.roots.length) return snap;
    const now = Date.now();
    if (emptySince === null) emptySince = now;
    if (now - emptySince >= GUIDANCE_SETTLE_MS) return { present: false, unknown: null, roots: [] };
    await sleep(GUIDANCE_SETTLE_POLL_MS);
  }
}

async function runGuidanceOnPage(page, accountId, maxSteps = 8) {
  const handled = [];
  for (;;) {
    const snap = await settleGuidanceSnapshot(page, accountId);
    if (snap.unknown) throw new Error(String(snap.unknown));
    if (!snap.present) return { handled };
    if (handled.length >= maxSteps) throw new Error('guidance-step-limit-exceeded');
    const root = snap.roots.find(r => ['跳过', '我知道了', '知道了', '完成'].includes(r.label)) || snap.roots[0];
    await page.evaluate(guidanceActionInPage, { mode: 'step', accountId, order: root.order, kind: root.kind, content: root.content, label: root.label });
    handled.push({ kind: root.kind, label: root.label });
    await until(
      () => page.evaluate(guidanceActionInPage, { mode: 'snapshot', accountId }),
      s => s.unknown === true || !s.present || !s.roots.some(r => r.kind === root.kind && r.content === root.content),
      8000, 'guidance-advance');
  }
}

// After real guidance clicks land, cookies are written back once and the allowed
// guidance flags persist to the private per-account file with readback. Zero
// guidance means zero clicks, zero cookie writes and zero flag writes.
// S65: the returned phase and any thrown-and-rethrown guidance error carry ONLY the
// whitelisted diagnostic shape (fixed enums, counts, booleans). Raw cookie reason /
// persistFlag reason / arbitrary strings NEVER leave this function.
const GUIDANCE_COOKIE_STATUS_ENUM = new Set(['saved', 'failed', 'skipped', 'not-needed']);
const GUIDANCE_FLAGS_REASON_ENUM = new Set([
  'cookie-not-saved', 'guidance-persist-exception', 'guidance-state-not-saved', 'unknown',
]);
function categorizeCookieReason(reason, conflict) {
  if (conflict === true) return 'conflict';
  const s = String(reason || '').toLowerCase();
  if (!s) return 'unknown';
  if (s.includes('identity-not-confirmed') || s.includes('identity-mismatch') || s.includes('account-identity')) return 'identity-not-confirmed';
  if (s.includes('live-cookie-session-unavailable') || s.includes('no-live-session') || s.includes('session-missing')) return 'no-live-session';
  if (s.includes('validation')) return 'validation';
  if (s.includes('conflict')) return 'conflict';
  if (s.includes('fingerprint') || s.includes('readback-mismatch') || s.includes('write-failure') || s.includes('rename') || s.includes('write-error')) return 'write-failure';
  return 'unknown';
}
function sanitizeGuidanceDiagnostic(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const phase = typeof raw.phase === 'string' && /^[a-z][a-z0-9-]{0,32}$/.test(raw.phase) ? raw.phase : 'guidance';
  const handled = Number.isInteger(raw.handled) && raw.handled >= 0 ? raw.handled : 0;
  const cs = GUIDANCE_COOKIE_STATUS_ENUM.has(String(raw.cookieStatus)) ? String(raw.cookieStatus) : 'failed';
  const conflict = raw.conflict === true;
  const cookieReason = conflict ? 'conflict' : categorizeCookieReason(raw.cookieReason);
  const flagsSaved = raw.flagsSaved === true;
  const fr = raw.flagsReason === null || raw.flagsReason === undefined ? null
    : (GUIDANCE_FLAGS_REASON_ENUM.has(String(raw.flagsReason)) ? String(raw.flagsReason) : 'unknown');
  return { phase, handled, cookieStatus: cs, conflict, cookieReason, flagsSaved, flagsReason: fr };
}
async function runGuidancePhase(page, deps) {
  const { accountId, saveCookies, persistFlags, maxSteps = 8 } = deps;
  let processed;
  try {
    processed = await runGuidanceOnPage(page, accountId, maxSteps);
  } catch (error) {
    // R65 C: preserve EXACT original error.message; attach only the whitelisted diagnostic.
    if (error && typeof error === 'object' && !error.guidanceDiagnostic) {
      error.guidanceDiagnostic = sanitizeGuidanceDiagnostic({
        phase: 'guidance', handled: 0, cookieStatus: 'not-needed',
        conflict: false, cookieReason: 'unknown', flagsSaved: false, flagsReason: null,
      });
    }
    throw error;
  }
  if (!processed.handled.length) return { handled: 0, cookieStatus: 'not-needed', flagsSaved: false, flagsReason: null, conflict: false, cookieReason: 'unknown', diagnostic: sanitizeGuidanceDiagnostic({ phase: 'guidance', handled: 0, cookieStatus: 'not-needed', conflict: false, cookieReason: 'unknown', flagsSaved: false, flagsReason: null }) };
  let cookie;
  try { cookie = await saveCookies(); } catch (error) { cookie = { status: 'failed', reason: String((error && error.message) || error) }; }
  if (!cookie || cookie.status !== 'saved' || cookie.conflict === true) {
    const diag = sanitizeGuidanceDiagnostic({
      phase: 'guidance', handled: processed.handled.length,
      cookieStatus: (cookie && cookie.status) || 'failed',
      conflict: !!(cookie && cookie.conflict === true),
      cookieReason: cookie && cookie.reason,
      flagsSaved: false, flagsReason: 'cookie-not-saved',
    });
    return { handled: processed.handled.length, cookieStatus: diag.cookieStatus, flagsSaved: false, flagsReason: 'cookie-not-saved', conflict: diag.conflict, cookieReason: diag.cookieReason, diagnostic: diag };
  }
  let flags;
  try { flags = await persistFlags(); } catch (_) { flags = { saved: false, reason: 'guidance-persist-exception' }; }
  const rawFlagsReason = flags.saved === true ? null : (flags.reason || 'guidance-state-not-saved');
  const diag = sanitizeGuidanceDiagnostic({
    phase: 'guidance', handled: processed.handled.length, cookieStatus: 'saved',
    conflict: false, cookieReason: 'unknown', flagsSaved: flags.saved === true, flagsReason: rawFlagsReason,
  });
  return { handled: processed.handled.length, cookieStatus: 'saved', flagsSaved: flags.saved === true, flagsReason: diag.flagsReason, conflict: false, cookieReason: 'unknown', flagCount: flags.count || 0, diagnostic: diag };
}

// A guidance overlay can appear LATE, right before a native-scroll advance: the probe
// reads the plain page (no overlay), then the native scroll is about to run when a
// 下一步 / 我知道了 popup lands. Such a recognized overlay must be handled by the
// EXISTING guidance phase (real clicks + cookie writeback + private flag readback) and
// then confirmed GONE before the scroll continues -- never scrolled past. This helper
// is the orchestration seam only: every side effect (click, cookie write, flag write)
// happens inside the injected runGuidancePhase, so the caller passes the REAL phase and
// the helper stays offline-testable with a fake page + fake phase.
//
// Contract (fail-closed, no widening of the click/label/recognition surface):
//   * snapshot unknown                -> stop with the ORIGINAL unknown reason (no phase,
//                                        zero clicks, zero scroll)
//   * snapshot absent (none)          -> return handled:0 with ZERO phase / cookie / flag
//                                        work; the caller may continue
//   * snapshot present (known)        -> run the real phase, then require a FRESH
//                                        snapshot to be affirmatively absent before
//                                        allowing continuation; handled>0 with a cookie
//                                        status other than 'saved' or flagsSaved!==true
//                                        stops, and a still-present / unknown fresh
//                                        snapshot stops. A phase that handled 0 (the
//                                        overlay vanished on its own after the probe)
//                                        continues only when the fresh snapshot is absent.
async function handleLateGuidanceBeforeNativeAdvance(page, accountId, runGuidancePhase) {
  const guide = await page.evaluate(guidanceActionInPage, { mode: 'snapshot', accountId });
  if (guide && guide.unknown) throw new Error(String(guide.unknown));
  if (!guide || guide.present !== true) return { handled: 0 };
  const phase = await runGuidancePhase();
  const handled = phase && Number.isInteger(phase.handled) ? phase.handled : 0;
  if (handled > 0 && (phase.cookieStatus !== 'saved' || phase.flagsSaved !== true)) {
    const error = new Error('native-advance-guide-state-not-persisted');
    error.guidanceDiagnostic = sanitizeGuidanceDiagnostic({
      phase: 'native-advance', handled,
      cookieStatus: phase && phase.cookieStatus,
      conflict: phase && phase.conflict,
      cookieReason: phase && phase.cookieReason,
      flagsSaved: phase && phase.flagsSaved,
      flagsReason: phase && phase.flagsReason,
    });
    throw error;
  }
  const fresh = await page.evaluate(guidanceActionInPage, { mode: 'snapshot', accountId });
  if (fresh && fresh.unknown) throw new Error(String(fresh.unknown));
  if (fresh && fresh.present) throw new Error('native-advance-guide-overlay-present');
  return { handled };
}

// Passive observer of the page's OWN GET list-products exchanges. It issues no
// fetch and changes no browser/CDP/API behavior; it only attaches request and
// response listeners. Validation is strict: exact endpoint, unique exact
// account, unique tab, empty keyword, unique cursor, HTTP 200, status_code 0,
// native mode 3, boolean hasMore, string cursor, 15-20 digit unique IDs, and a
// per-tab cursor chain whose first request cursor is literally '0'. Only
// desensitized pagination metadata and IDs are retained in memory; raw URLs,
// headers, bodies, cookies and opaque cursor values are never logged or written.
// The numeric category 全部 (tab 1) carries no native hasMore/mode field and is
// observed passively to corroborate a numeric landing when adjacent pages return the same IDs.
function createCatalogTransport(getPage, accountId) {
  let attachedPage = null;
  let onRequest = null;
  let onResponse = null;
  let drawerEpoch = 0;
  let seqCounter = 0;
  const requestMeta = new Map();
  const batches = [];
  const anomalies = [];
  const lastCursorByTab = new Map();
  const consumedCursorsByTab = new Map();
  let processing = Promise.resolve();

  // A request may only mutate state while it is still the current binding: it is
  // attached, its epoch still equals drawerEpoch, and requestMeta still maps it to
  // exactly this meta object (beginDrawerEpoch/detach clear that map). This is
  // re-checked after every await so a beginDrawerEpoch or detach that lands while
  // response.json() is pending cannot let an old/late/rejected body write the new
  // epoch's batches, cursor chain or anomalies.
  function isCurrentBinding(request, meta) {
    if (!attachedPage) return false;
    if (meta.epoch !== drawerEpoch) return false;
    return requestMeta.get(request) === meta;
  }

  function detach() {
    if (attachedPage) {
      if (onRequest) { try { attachedPage.removeListener('request', onRequest); } catch (_) {} }
      if (onResponse) { try { attachedPage.removeListener('response', onResponse); } catch (_) {} }
    }
    attachedPage = null; onRequest = null; onResponse = null;
  }
  function attach() {
    const page = getPage();
    if (!page || typeof page.on !== 'function' || typeof page.removeListener !== 'function') return false;
    if (attachedPage === page) return true;
    detach();
    onRequest = request => {
      let method, url;
      try { method = request.method(); url = request.url(); } catch (_) { return; }
      if (method !== 'GET') return;
      let parsed; try { parsed = new URL(url); } catch (_) { return; }
      if (parsed.origin !== CATALOG_ORIGIN || parsed.pathname !== CATALOG_PATH) return;
      const tabAll = parsed.searchParams.getAll(CATALOG_TAB_KEY);
      const cursorAll = parsed.searchParams.getAll(CATALOG_CURSOR_KEY);
      const meta = { seq: seqCounter++, epoch: drawerEpoch, tab: tabAll.length === 1 ? tabAll[0] : null, cursor: cursorAll.length === 1 ? cursorAll[0] : null, url };
      if (meta.tab === CATEGORY_TAB['全部']) {
        const query = parsed.searchParams;
        const accounts = query.getAll(CATALOG_ACCOUNT_KEY);
        const pages = query.getAll('page');
        const keywords = query.getAll(CATALOG_KEYWORD_KEY);
        if (accounts.length === 1 && accounts[0] === String(accountId)
          && pages.length === 1 && /^[1-9]\d{0,3}$/.test(pages[0])
          && (keywords.length === 0 || (keywords.length === 1 && keywords[0] === ''))) {
          meta.numericPage = Number(pages[0]);
        }
      }
      requestMeta.set(request, meta);
    };
    onResponse = response => {
      let request; try { request = response.request(); } catch (_) { return; }
      const meta = requestMeta.get(request);
      if (!meta) return;
      if (meta.tab === CATEGORY_TAB['全部']) {
        try { meta.httpStatus = response.status(); } catch (_) { /* status unavailable */ }
        if (meta.numericPage && meta.httpStatus === 200) {
          recordNumericPage(response, request, meta).catch(() => {});
        }
        return;
      }
      processing = processing.then(() => processResponse(response)).catch(() => {});
    };
    page.on('request', onRequest);
    page.on('response', onResponse);
    attachedPage = page;
    return true;
  }
  function numericResponseCardIds(json, pageNumber) {
    if (json?.status_code !== 0 || json.data?.pagination?.page !== pageNumber) return null;
    const rows = json.data.productListInfos;
    if (!Array.isArray(rows) || !rows.length) return null;
    const ids = rows.map(row => row?.productInfo?.id);
    if (ids.some(id => typeof id !== 'string' || !/^\d{15,20}$/.test(id))
      || new Set(ids).size !== ids.length) return null;
    return ids.sort().join(',');
  }
  async function recordNumericPage(response, request, meta) {
    const cardIds = numericResponseCardIds(await response.json(), meta.numericPage);
    if (isCurrentBinding(request, meta)) meta.numericCardIds = cardIds;
  }
  function numericRequestsSince(firstSeq, pageNumber) {
    return [...requestMeta].filter(([, meta]) => meta.seq >= firstSeq && meta.numericPage === pageNumber);
  }
  // The picker sometimes advances its page label without receiving the catalog response.
  // Replay only the single observed, unanswered GET in the same browser context. The
  // caller must still re-read the exact page and compare the response against the DOM.
  async function rereadUnansweredNumericPage(firstSeq, pageNumber, timeout) {
    const matching = numericRequestsSince(firstSeq, pageNumber);
    if (matching.length !== 1 || typeof attachedPage?.request?.get !== 'function') return;
    const [[request, meta]] = matching;
    if (meta.httpStatus != null || meta.numericRereadStarted) return;
    meta.numericRereadStarted = true;
    let response;
    try {
      response = await attachedPage.request.get(meta.url, { timeout, maxRedirects: 0 });
      if (response.status() !== 200) return;
      const cardIds = numericResponseCardIds(await response.json(), pageNumber);
      if (isCurrentBinding(request, meta)) meta.numericRereadCardIds = cardIds;
    } catch (_) {
      // Keep the original landing refusal if the read-only retry cannot establish proof.
    } finally {
      if (response) await response.dispose().catch(() => {});
    }
  }
  async function processResponse(response) {
    let request; try { request = response.request(); } catch (_) { return; }
    const meta = requestMeta.get(request);
    if (!meta) return;                      // not an observed catalog request, or issued before attach
    if (meta.epoch !== drawerEpoch) return; // late response from a previous drawer epoch
    if (!isNativeScrollTab(meta.tab)) return; // numeric/unknown tab is not governed by native rules
    const reqCheck = parseCatalogRequestUrl(meta.url, accountId);
    if (!reqCheck.ok) { anomalies.push({ reason: reqCheck.reason, tab: meta.tab }); return; }
    if (reqCheck.tab !== meta.tab || reqCheck.cursor !== meta.cursor) { anomalies.push({ reason: 'catalog-request-shape-drift', tab: meta.tab }); return; }
    let status; try { status = response.status(); } catch (_) { status = null; }
    if (status !== 200) { anomalies.push({ reason: 'catalog-http-status-not-200', tab: meta.tab }); return; }
    let json; try { json = await response.json(); } catch (_) {
      if (isCurrentBinding(request, meta)) {
        anomalies.push({ reason: 'catalog-response-json-unparseable', tab: meta.tab });
        // 诊断采样（2026-11-20 Mac 适配）：只记状态/类型/前 300 字符，绝不记 Cookie/令牌
        try {
          let headers = {}; try { headers = response.headers(); } catch (_) {}
          let bodyText = ''; try { bodyText = (await response.text()).slice(0, 300); } catch (_) { bodyText = '(body 不可读)'; }
          const ct = headers['content-type'] || headers['Content-Type'] || '(无)';
          const loc = headers['location'] || headers['Location'] || '';
          fs.writeFileSync(path.join(ROOT, 'catalog-json-anomaly.log'),
            `${new Date().toISOString()} tab=${meta.tab} status=${status} content-type=${ct}${loc ? ' location=' + loc : ''}\n${bodyText}\n\n`,
            { flag: 'a' });
        } catch (_) { /* 诊断采样失败不影响既有 anomaly 语义 */ }
      }
      return;
    }
    // Epoch/detach may have advanced while the body awaited; a stale binding must
    // write nothing to the current epoch.
    if (!isCurrentBinding(request, meta)) return;
    const bodyCheck = parseCatalogResponseBody(json);
    if (!bodyCheck.ok) { anomalies.push({ reason: bodyCheck.reason, tab: meta.tab }); return; }
    const expected = lastCursorByTab.has(meta.tab) ? lastCursorByTab.get(meta.tab) : CATALOG_INITIAL_CURSOR;
    if (meta.cursor !== expected) { anomalies.push({ reason: 'catalog-cursor-chain-broken', tab: meta.tab }); return; }
    const consumed = consumedCursorsByTab.get(meta.tab) || new Set();
    if (consumed.has(meta.cursor)) { anomalies.push({ reason: 'catalog-duplicate-query', tab: meta.tab }); return; }
    consumed.add(meta.cursor);
    consumedCursorsByTab.set(meta.tab, consumed);
    // The opaque response cursor is kept only in memory for chaining; the stored
    // batch carries desensitized pagination metadata and IDs, never a raw url,
    // header, body, cookie or cursor value.
    lastCursorByTab.set(meta.tab, bodyCheck.cursor);
    batches.push({ seq: meta.seq, epoch: drawerEpoch, tab: meta.tab, ids: bodyCheck.ids, hasMore: bodyCheck.hasMore, mode: bodyCheck.mode });
  }
  return {
    attach,
    detach,
    get available() { return !!attachedPage; },
    beginDrawerEpoch() { drawerEpoch++; batches.length = 0; anomalies.length = 0; requestMeta.clear(); lastCursorByTab.clear(); consumedCursorsByTab.clear(); seqCounter = 0; },
    requestSequence() { return seqCounter; },
    numericHttpStatusesSince(firstSeq) {
      if (!attachedPage) return null;
      return [...requestMeta.values()]
        .filter(meta => meta.seq >= firstSeq && meta.tab === CATEGORY_TAB['全部']
          && new URL(meta.url).searchParams.getAll(CATALOG_ACCOUNT_KEY).join(',') === String(accountId))
        .map(meta => meta.httpStatus ?? null);
    },
    numericPageMatches(firstSeq, pageNumber, cardIds) {
      if (!attachedPage || !cardIds) return false;
      const matching = numericRequestsSince(firstSeq, pageNumber);
      if (matching.length !== 1) return false;
      const [[, meta]] = matching;
      // An original response arriving after the reread takes precedence.
      return (meta.httpStatus == null ? meta.numericRereadCardIds : meta.numericCardIds) === cardIds;
    },
    rereadUnansweredNumericPage,
    async flush() { try { await processing; } catch (_) {} },
    anomaly() { return anomalies.length ? anomalies[0].reason : null; },
    batchesForTab(tab) { const t = String(tab); return batches.filter(b => b.epoch === drawerEpoch && b.tab === t); },
    firstBatchForTab(tab) { const list = this.batchesForTab(tab); return list.length ? list[0] : null; },
    lastBatchForTab(tab) { const list = this.batchesForTab(tab); return list.length ? list[list.length - 1] : null; },
  };
}

function createRealDrivers(ctx) {
  const planPager = ctx.createPlanController?.({});
  // Allow the tab to finish mounting before opening its page-size dropdown.
  const selectPlanTab = (page, tab) => planPager?.switchView
    ? planPager.switchView({page, tab})
    : page.evaluate(ctx.clickSubTab(tab));
  const prepareList = async (page, tab) => {
    if (ctx.dismissPlanGuides && await page.evaluate(() => {
      const text = document.body?.innerText || '';
      return text.includes('24小时净成交') && text.includes('跳过') && text.includes('下一步');
    })) {
      await ctx.dismissPlanGuides({page, maxRounds:1});
    }
    return planPager?.preparePlanList({page, tab});
  };
  const advanceList = (page, fn) => planPager ? planPager.clickNextPage({page}) : page.evaluate(fn);
  let page = ctx.page || null;
  // Last positively-read main table inside bindAccountsToAll. A failed bind must never
  // swallow explicit per-product evidence: the wrapper below returns these rows plus the
  // exact failedIds the platform already proved (no extra read, no guessed id).
  let lastBindMainRows = null;
  // Per-product panel evidence seen while binding (spinner state + row/tooltip text).
  // A failed bind returns it so explicit 商品与该抖音号已存在商品投放计划 / 审核不通过 copy is
  // never swallowed; a gray checkbox alone is still NOT duplicate evidence.
  const lastBindPanelEvidence = new Map();
  // Evidence lifecycle: every bindAccountsToAll call is one epoch for one account + one
  // exact 30-id batch. Tooltip/panel evidence recorded in an earlier epoch (a previous
  // batch, a previous authorization, a re-navigation) can never be merged into a later
  // one, so a stale proof cannot outlive the batch that observed it.
  let bindEvidenceEpoch = 0;
  let bindEvidenceScope = null;
  const settledZeroIds = new Set();
  const { managerPage, context, dayState, persist, publishedIds, attemptedSet, hints, accountId, opened, projectRoot, planNumber, runId } = ctx;
  const autoPullExcluded = new Set((dayState.autoPullExcluded || []).map(String));
  // Cooperative exit only during draft work. Never race a submission or
  // force-unlock a writer while the browser is still running.
  const monotonicNow = ctx.monotonicNow || (() => performance.now());
  const preparationDeadline = monotonicNow() + 30 * 60 * 1000;
  const assertPreparationDay = () => {
    if (typeof ctx.assertPreparationDay === 'function' && monotonicNow() >= preparationDeadline)
      throw new Error('scheduled-preparation-time-limit');
    if (typeof ctx.assertPreparationDay === 'function') ctx.assertPreparationDay();
  };
  const retryEligibleIds = Array.isArray(ctx.retryEligibleIds) ? new Set(ctx.retryEligibleIds.map(String)) : null;
  const attemptedInDraft = new Set(retryEligibleIds ? [...attemptedSet].filter(id => !retryEligibleIds.has(id)) : []);
  let reusePriorAttempts = false;
  // Per-shop business facts threaded into every serialized in-page helper. When a
  // caller (the legacy main / old tests) provides nothing, these fall back to the
  // frozen default business so behaviour is unchanged.
  const isLegacy = ctx.legacyBusiness !== false;
  // STARTING target set. Only the legacy default identity may fall back to the frozen
  // two accounts. A non-legacy shop legitimately begins with NO configured targets
  // (e.g. `--shop NAME` alone, or a config shop whose accountId is null): preparation
  // must be allowed to DISCOVER this shop's real bindable accounts from the live native
  // drawer instead of throwing here. Publication stays fail-closed: the frozen plan
  // carries whatever was actually discovered, and a still-unresolved set can never be
  // frozen/authorized/published.
  const configuredTargets = Array.isArray(ctx.boundAccounts) && ctx.boundAccounts.length
    ? ctx.boundAccounts.map(String)
    : (isLegacy ? wf.BUSINESS.boundAccounts.map(String) : null);
  // Mutable: filled in ONCE by bindAccountsToAll from the positively-settled drawer
  // readback, then threaded into every later serialized helper / modal / commit /
  // result gate so the whole run uses one immutable discovered set (never a fixed
  // array, never the legacy pair). Read-only exposed as `resolvedBoundAccounts`.
  let resolvedTargets = configuredTargets;
  const productsPerPlan = Number.isInteger(ctx.productsPerPlan) ? ctx.productsPerPlan : wf.BUSINESS.productsPerPlan;
  // 目标 ROI（客户 2026-10-11）：由当前店铺 trusted business 提供；缺失/非法回落 15。
  // 严格：只接受正有限 number（支持 13.5），绝不 Number() 脏值。
  const business = wf.bizOf(ctx.business);
  const configuredRoi = (function () {
    const r = business && business.roi;
    return (typeof r === 'number' && Number.isFinite(r) && r > 0) ? r : 15;
  })();
  // 日预算（客户 2026-10-11 S4：排程 policy.dailyBudget 可含 450）：同样由本店 trusted
  // business 提供；缺失/非法回落 legacy 300，legacy 原行为逐字节不变。
  const targetBudget = (function () {
    const b = business && business.dailyBudget;
    return (typeof b === 'number' && Number.isFinite(b) && b > 0) ? b : 300;
  })();
  const creationUrl = ctx.creationUrl || CREATION_URL;
  const managementUrl = ctx.managementUrl || MANAGEMENT_URL;
  // While unresolved the payload carries an explicit discovery marker; helpers must
  // never fall back to the legacy default for a generic shop.
  const targetPayload = () => (resolvedTargets ? { targets: resolvedTargets } : { targets: null, discovery: true });
  const transport = createCatalogTransport(() => page, accountId);
  // S21 private per-picker-epoch position ledger: for every product THIS run actually
  // selects, record its trusted provenance BEFORE the select click, proven by the existing
  // fresh strict reads (settleProductPage's account/route/unique-drawer/category/
  // complete-card proofs — for numeric 全部 the observed page number, for a native scroll
  // category the observed category/tab plus its fresh bound catalog chain — plus selectCard's
  // own unique-drawer card-presence/checked-false read). In-memory only, never persisted,
  // never derived from cursor/hints old values. It exists solely so an auto-pull dialog that
  // lists an already selected product from an EARLIER page/category can be walked back to
  // with a positive same-epoch proof; anything without such a proof keeps the original
  // honest auto-pull-product-not-visible stop. S23: a native entry records ONLY
  // {epoch,cat,tab,native:true} — never a numeric page (a native scroll category must never
  // masquerade as one); its retrieval re-observes the category through the existing strict
  // switchCategory/nativeAdvance chain, never through numeric paging.
  let pickerEpoch = 0;
  const selectedPositions = new Map();
  let pickerRunContext = null;
  // Bounded wait for native catalog settling/advancement. Production uses the
  // frozen default; tests may shrink it to keep no-progress stops fast. The
  // bound only limits waiting — it never converts a timeout into EOF.
  const nativeTimeoutMs = Number.isInteger(ctx.nativeScrollTimeoutMs) && ctx.nativeScrollTimeoutMs > 0 ? ctx.nativeScrollTimeoutMs : NATIVE_SCROLL_TIMEOUT_MS;
  // R55 offline seam: bounded window for the passive plan-settings readback settle. The
  // production default is fixed below; only tests may shrink it. No behavior change.
  const settingsReadbackSettleMs = Number.isInteger(ctx.settingsReadbackSettleMs) && ctx.settingsReadbackSettleMs > 0 ? ctx.settingsReadbackSettleMs : SETTINGS_READBACK_SETTLE_MS;
  // Bounded read-only waits for the management SPA. These never convert a timeout
  // into success and never click: they gate the tab click behind a real, hydrated
  // account identity. The identity must report the target accountId (a premature
  // null/unknown after goto fails here), and any tab-mount / route field the reader
  // actually reports must be trustworthy: a reported url must match the qianchuan
  // route, and a reported hasSubTabs/hasChengfangNav must be true (the real
  // readChengfangAccountInPage reports all of these, defaulting false before
  // hydration, so a false/unmounted tab is never guessed true). Fields a minimal
  // legacy reader omits are not demanded. Tests may shrink the bounds; production 15/30s.
  const managementHydrateTimeoutMs = Number.isInteger(ctx.managementHydrateTimeoutMs) && ctx.managementHydrateTimeoutMs > 0 ? ctx.managementHydrateTimeoutMs : MANAGEMENT_HYDRATE_TIMEOUT_MS;
  const managementTabSettleTimeoutMs = Number.isInteger(ctx.managementTabSettleTimeoutMs) && ctx.managementTabSettleTimeoutMs > 0 ? ctx.managementTabSettleTimeoutMs : MANAGEMENT_TAB_SETTLE_TIMEOUT_MS;
  const successManagementReadTimeoutMs = Number.isInteger(ctx.successManagementReadTimeoutMs) && ctx.successManagementReadTimeoutMs > 0 ? ctx.successManagementReadTimeoutMs : SUCCESS_MANAGEMENT_READ_TIMEOUT_MS;
  const managementRowCompleteTimeoutMs = Number.isInteger(ctx.managementRowCompleteTimeoutMs) && ctx.managementRowCompleteTimeoutMs > 0 ? ctx.managementRowCompleteTimeoutMs : 120000;
  // The completeness predicate is SHARED by the fallback cold-goto read and the R40
  // redirected-page direct read: a row is complete only when the name matches uniquely
  // (or >1 rows) with a legal new plan id and every required field actually present.
  function managementRowComplete(expectedAccount) {
    return x => x && (x.rowCount > 1 || (x.rowCount === 1 && String(x.accountId) === String(expectedAccount) && x.rows[0]
      && /^\d{12,20}$/.test(String(x.rows[0].planId || ''))
      && x.rows[0].productCount !== null && x.rows[0].accountCount !== null && x.rows[0].roi !== null
      && x.rows[0].dailyBudget !== null && x.rows[0].commissionIncluded !== null && !!x.rows[0].status));
  }
  function managementIdentityHydrated(identity, expectedId) {
    if (!identity) return false;
    if (String(identity.accountId) !== String(expectedId)) return false;
    if (typeof identity.url === 'string' && identity.url !== '' && !MANAGEMENT_ROUTE_RE.test(identity.url)) return false;
    if (typeof identity.hasSubTabs === 'boolean' && identity.hasSubTabs !== true) return false;
    if (typeof identity.hasChengfangNav === 'boolean' && identity.hasChengfangNav !== true) return false;
    return true;
  }
  async function settleManagementIdentity(expectedId) {
    try {
      const identity = await until(() => managerPage.evaluate(ctx.readAccountInPage), x => managementIdentityHydrated(x, expectedId), managementHydrateTimeoutMs, 'management-identity-hydrate');
      return { ok: true, identity };
    } catch (error) {
      const msg = String((error && error.message) || '');
      return { ok: false, reason: /management-identity-hydrate-timeout/.test(msg) ? 'management-identity-hydrate-timeout' : 'management-identity-hydrate-failed' };
    }
  }
  // Bounded, read-then-one-click dismissal of the KNOWN management obstructions only
  // (balance 我知道了 / marketing aria-label 关闭). The business page never becomes a
  // tutorial button: unknown dialogs and every main action (投放乘方 / 开启货款直投 /
  // 发布计划 / 下一步) stop with zero clicks. Max 3 known overlays, no timers, no retry
  // services. Off unless the production wiring enables it.
  async function dismissKnownManagementObstructions(expectedId) {
    if (ctx.dismissObstructions !== true) return { dismissed: 0, enabled: false };
    const dismissed = [];
    for (let i = 0; i < 3; i++) {
      let snap;
      try { snap = await managerPage.evaluate(managementObstructionActionInPage, { mode: 'snapshot', accountId: String(expectedId) }); }
      catch (error) { return { dismissed: dismissed.length, reason: String((error && error.message) || 'management-obstruction-read-failed') }; }
      if (!snap) return { dismissed: dismissed.length, reason: 'management-obstruction-read-unsupported' };
      if (snap.unknown) return { dismissed: dismissed.length, reason: String(snap.unknown) };
      if (snap.present !== true) return { dismissed: dismissed.length };
      let step;
      try { step = await managerPage.evaluate(managementObstructionActionInPage, { mode: 'step', accountId: String(expectedId) }); }
      catch (error) { return { dismissed: dismissed.length, reason: String((error && error.message) || 'management-obstruction-step-failed') }; }
      if (!step || step.clicked !== true) return { dismissed: dismissed.length, reason: 'management-obstruction-not-dismissed' };
      dismissed.push(step.kind);
    }
    return { dismissed: dismissed.length, reason: 'management-obstruction-bound-exceeded' };
  }
  // ── R36: bounded SPA list-stability settle (read-only, never a fixed sleep) ────
  // A fresh goto / sub-tab switch shows the previous tab's cached total (e.g. 1)
  // and an intermediate total that later grows (e.g. 10 -> 32). The FIRST numeric
  // total is NOT settled data. A snapshot is trusted only when rows + pagination
  // are complete AND two consecutive reads agree exactly (same total / pageSize /
  // activePage / rows length) AND the pagination is arithmetically consistent:
  // hasNext === (activePage < ceil(total/pageSize)). A transient total like 10 with
  // pageSize 10 but hasNext true (4 real pages) fails that invariant and is waited
  // out, never used as the freeze base. A timeout is an honest refusal, never a success.
  function shopSnapshotShape(rows, pagination) {
    if (!pagination || !rows || !Array.isArray(rows.rows)) return null;
    const total = Number(pagination.total), pageSize = Number(pagination.pageSize), activePage = Number(pagination.activePage);
    if (!Number.isInteger(total) || total < 0 || !Number.isInteger(pageSize) || pageSize < 1 || !Number.isInteger(activePage) || activePage < 1) return null;
    if (typeof pagination.hasNext !== 'boolean') return null;
    const expectedPages = Math.ceil(total / pageSize);
    if (pagination.hasNext !== (activePage < expectedPages)) return null;
    return { total, pageSize, activePage, hasNext: pagination.hasNext, rows: rows.rows, emptyState: rows.emptyState === true };
  }
  async function settleShopTabList(readRows, readPagination, expectedActivePage) {
    let prev = null;
    const requirePage = Number.isInteger(expectedActivePage);
    return until(async () => {
      const [rows, pagination] = await Promise.all([managerPage.evaluate(readRows), managerPage.evaluate(readPagination)]);
      const shape = shopSnapshotShape(rows, pagination);
      if (!shape) { prev = null; return null; }
      // R38: when the caller is waiting for a SPECIFIC page (page 1 after goFirst),
      // a consistent-but-OLD page is never "settled" -- the SPA may still be showing
      // the previous page (e.g. page 4) twice in a row. Only the target page counts,
      // and it must still be twice-consecutive-consistent. This never re-clicks first
      // and never sleeps: a page that never arrives is a bounded timeout (the caller
      // refuses), not a false success.
      if (requirePage && shape.activePage !== expectedActivePage) { prev = null; return null; }
      const sig = JSON.stringify([shape.total, shape.pageSize, shape.activePage, shape.hasNext, shape.rows.map(r => r.id), shape.emptyState]);
      if (prev && prev.sig === sig) return { shape, stable: true };
      prev = { sig };
      return null;
    }, x => x !== null && x.stable === true, managementTabSettleTimeoutMs, 'shop-tab-list-settle');
  }
  // A native switch is settled only when the active normalized label matches, the
  // bound first batch (request cursor '0') for this exact tab is captured, and the
  // visible DOM card IDs equal that batch's IDs. A transient empty list before the
  // bound batch arrives is never treated as an empty-category success.
  function nativeSwitchSettled(snap, batch) {
    if (!snap || !snap.ok || !batch) return false;
    const domIds = snap.cards.map(c => String(c.id || '')).filter(Boolean).slice().sort();
    const batchIds = (batch.ids || []).slice().sort();
    if (domIds.length !== batchIds.length) return false;
    for (let i = 0; i < domIds.length; i++) if (domIds[i] !== batchIds[i]) return false;
    return true;
  }
  // A product page is "complete, unique and valid" only when it is non-empty and every
  // visible card carries a distinct 15-20-digit id. A transient empty list or a duplicate /
  // invalid id during a re-render is NOT a stable error, and never a dedup/skip: the caller
  // bounded-waits for the SAME picker / category / page / epoch + a normal footer and no
  // unknown-checked drift to settle to a real complete unique valid list before it selects,
  // pages or submits. Genuine identity drift stops immediately instead of being waited away.
  function listPageComplete(snap) {
    const cards = (snap && Array.isArray(snap.cards)) ? snap.cards : [];
    if (cards.length === 0) return false;
    const ids = cards.map(c => (c && c.id != null ? String(c.id) : ''));
    if (ids.length !== cards.length) return false;
    if (ids.some(id => !/^\d{15,20}$/.test(id))) return false;
    return ids.length === new Set(ids).size;
  }
  // Bounded read-only settle of the current product list right after an open / category
  // switch / page advance. NO business action is performed here — only drawer / observe /
  // transport flush reads. The very first read decides whether the page is already a
  // trustworthy complete unique valid list; a transient blank/duplicate retries within the
  // bound, while any real drift (drawer not unique, tab/category, numeric page, footer/
  // capacity, unknown checked set, account, main-table) throws immediately so the whole
  // workflow stops with zero unproven selection / paging / submit.
  async function settleProductPage({ cat, native, tab, pageNo, selectedIds, baseSelectedCount }) {
    const read = async () => {
      const snap = await page.evaluate(drawerSnapshotInPage);
      if (!snap || snap.ok !== true) throw new Error('current-product-page-drawer-not-unique');
      if (!categoryIsActive(snap, cat)) throw new Error('current-product-page-category-not-active');
      // The visible checked set is checked before the footer count: an unknown card showing
      // as checked is the more specific identity violation and must report as checked-drift
      // even when the same fault also shifts the footer selectedCount (they can co-occur).
      const checkedNow = snap.cards.filter(c => c.checked === true && c.id).map(c => String(c.id));
      if (checkedNow.some(id => !selectedIds.includes(id))) throw new Error('current-product-page-checked-drift');
      if (!pickerBatchStateMatches(snap, baseSelectedCount, selectedIds.length - baseSelectedCount)) throw new Error('current-product-page-footer-capacity-drift');
      if (native) {
        await transport.flush();
        const anomaly = transport.anomaly();
        if (anomaly) throw new Error('native-catalog-anomaly:' + anomaly);
        const lastBatch = transport.lastBatchForTab(tab);
        if (!lastBatch) throw new Error('native-catalog-first-batch-missing');
        // A LEGAL empty native category is bound to this round's hasMore=false + empty response
        // ids + empty DOM. A non-empty bound response (or hasMore still true) whose DOM is empty
        // /duplicate is a transient to settle, never an exhausted / empty-category completion.
        if (lastBatch.hasMore === false && (lastBatch.ids || []).length === 0 && snap.cards.length === 0) return { snap, empty: true, complete: true };
        return { snap, empty: false, complete: listPageComplete(snap) };
      }
      // Numeric categories stay anchored to the REAL observe page identity — never native
      // transport data: the same product modal present plus the exact expected currentPage. When
      // observe also reports the creation identity it must be this account with a unique main
      // table, EXCEPT for the exact "known-first-empty" shape proven live in R27: a genuinely
      // first-ever plan (baseSelectedCount===0) whose creation page has not built its main table
      // yet (mainTableUnique is false ONLY because there are ZERO roots and ZERO rows, never
      // because roots are ambiguous/foreign), on this exact origin/path, with this exact account,
      // with every zero-count field affirmatively present and equal to 0/[] — not merely absent
      // or undefined. Anything else (a missing/unknown field, more than one root, any foreign
      // product row, a base>0 backfill that finds no table, or a wrong account) keeps the
      // original strict rejection. A normal mainTableUnique===true page is untouched.
      const obs = await observe();
      const pg = obs && obs.pagination;
      if (!pg || pg.modalPresent !== true || pg.inProductModal !== true) throw new Error('current-product-page-pagination-observation-incomplete');
      if (pg.currentPage !== pageNo) {
        const direct = Number.isInteger(pg.currentPage) ? null : await page.evaluate(numericPickerPagingInPage,{
          mode:'read',accountId,selectedIds,expectedSelectedCount:snap.selectedCount,expectedCapacity:snap.remainingCapacity,
        }).catch(()=>null);
        if (direct?.ok !== true || direct.currentPage !== pageNo) throw new Error('current-product-page-number-drift');
      }
      if (obs && obs.creation) {
        const c = obs.creation;
        const knownFirstEmptyShape = baseSelectedCount === 0
          && c.mainTableUnique === false
          && Array.isArray(c.mainRootEvidence) && c.mainRootEvidence.length === 0
          && c.productRowCount === 0
          && Array.isArray(c.rows) && c.rows.length === 0
          && Array.isArray(c.productIds) && c.productIds.length === 0
          && c.uniqueProductCount === 0
          && c.originOk === true
          && c.pathOk === true
          && String(c.accountId) === String(accountId);
        if (!knownFirstEmptyShape) {
          if (c.mainTableUnique !== true) throw new Error('current-product-page-main-table-not-unique');
          if (String(c.accountId) !== String(accountId)) throw new Error('current-product-page-account-drift');
        }
      }
      return { snap, empty: false, complete: listPageComplete(snap), pagination: pg };
    };
    let r;
    try { r = await until(read, x => x.complete === true, nativeTimeoutMs, 'current-product-page-settle'); }
    catch (error) {
      // A drift/anomaly thrown by a read surfaces at once (never waited for to disappear).
      // Only a persistent complete-less list (empty / duplicate / invalid ids on an otherwise
      // coherent page) reaches the bound: stop with an explicit reason and zero unproven actions.
      if (/current-product-page-settle-timeout/.test(String(error && error.message || ''))) throw new Error('current-product-page-not-stable-empty-or-duplicate');
      throw error;
    }
    return r;
  }
  async function observe() { return page.evaluate(guard.pageObserve); }
  async function drawer() {
    const snap=await page.evaluate(drawerSnapshotInPage);
    if(!snap.ok)throw new Error(snap.reason);
    return snap;
  }
  async function waitForDrawer() { return until(()=>page.evaluate(drawerSnapshotInPage), x=>x.ok, 15000, 'product-drawer'); }
  async function switchCategory(category, selectedIds = dayState.lastSelected || []) {
    const before=await drawer();
    if (isNativeScrollCategory(category)) {
      const tab=catalogTabForCategory(category);
      if(!tab)throw new Error('native-category-tab-unknown:'+category);
      if(!transport.attach())throw new Error('native-catalog-transport-unavailable');
      const already=categoryIsActive(before,category);
      // An already-active native category must not be re-clicked and must not wait
      // for a new response that will never come; reuse a fresh bound first batch.
      if(!already)await page.evaluate(clickDrawerTabInPage,category);
      const after=await until(async()=>{
        await transport.flush();
        const snap=await page.evaluate(drawerSnapshotInPage);
        return {snap,batch:transport.firstBatchForTab(tab),anomaly:transport.anomaly()};
      },x=>!!x.anomaly||(x.snap.ok&&categoryIsActive(x.snap,category)&&nativeSwitchSettled(x.snap,x.batch)),nativeTimeoutMs,'native-category-switch');
      if(after.anomaly)throw new Error('native-catalog-anomaly:'+after.anomaly);
      if(!after.batch)throw new Error('native-catalog-first-batch-missing');
      const scrollState=await page.evaluate(nativeScrollStateInPage);
      if(!scrollState.ok)throw new Error(scrollState.reason||'native-scroll-root-unknown');
      if(scrollState.scrollTop!==0)throw new Error('native-scroll-root-not-at-top');
      return after.snap;
    }
    const firstRequestSeq=transport.requestSequence();
    const action=await page.evaluate(clickDrawerTabInPage,category);
    const beforeIds=before.cards.map(x=>x.id).filter(Boolean).sort().join(',');
    try {
      const settled=await until(async()=>{
        const snap=await page.evaluate(drawerSnapshotInPage);
        if(!snap.ok||!categoryIsActive(snap,category)||!listPageComplete(snap))return null;
        const pg=(await observe())?.pagination;
        let pageNo=pg?.currentPage;
        if(!Number.isInteger(pageNo)||pageNo<1) {
          const direct=await page.evaluate(numericPickerPagingInPage,{
            mode:'read',accountId,selectedIds,expectedSelectedCount:snap.selectedCount,expectedCapacity:snap.remainingCapacity,
          }).catch(()=>null);
          pageNo=direct?.ok===true ? direct.currentPage : null;
        }
        if(!Number.isInteger(pageNo)||pageNo<1)return null;
        if(action.clicked&&!numericCardsLanded(snap,beforeIds,firstRequestSeq,pageNo))return null;
        return {snap,pageNo};
      },Boolean,10000,'category-tab-page-one-and-cards');
      if(settled.pageNo===1)return settled.snap;
      // Aurora can reopen the All tab on its last remembered page, including
      // the final page. Return to the start through verified single-page steps.
      const baseSelectedCount=30-settled.snap.remainingCapacity;
      if(!pickerBatchStateMatches(settled.snap,baseSelectedCount,selectedIds.length-baseSelectedCount)){
        throw new Error('category-switch-page-state-unknown');
      }
      let current=settled.pageNo;
      while(current>1){
        assertPreparationDay();
        current=await stepAllNumericPrev({selectedIds,baseSelectedCount},current);
      }
      return drawer();
    } catch(error) {
      if(!/category-tab-page-one-and-cards-timeout/.test(String(error?.message)))throw error;
      throw new Error('category-switch-page-state-unknown');
    }
  }
  async function changePage(context) {
    assertPreparationDay();
    const beforeObs=await observe(); const before=await drawer();
    if(beforeObs.pagination.currentPage==null||!beforeObs.pagination.inProductModal||beforeObs.pagination.modalPresent!==true)throw new Error('pagination-observation-incomplete');
    const command={observation:beforeObs.observation,kind:'next'};
    let target;
    try { target=guard.resolvePageTarget(beforeObs,command); }
    catch(error) {
      // Only a live explicit boundary is category exhaustion. Missing/unknown
      // controls and stale observations stop the whole workflow.
      const msg=String(error&&error.message||'');
      if(/Already at next boundary|next control disabled/.test(msg))return {boundary:true,currentPage:beforeObs.pagination.currentPage};
      // R28: the real "全部" (All) numeric pager renders its next step as a bare svg-only
      // li (see numericPickerPagingInPage's header comment) that the frozen generic
      // resolvePageTarget correctly cannot see. This is a genuine All-closure gap, not a
      // native-scroll issue and not a stale/ambiguous observation: fall back ONLY for the
      // exact All numeric category, never for a native-scroll category or an unknown one.
      if(/No observed next control/.test(msg) && context && context.cat==='全部' && context.native===false) {
        // R29: the real All pager's numbered "2" IS a generically observable leaf, so when this
        // fresh observation affirmatively carries exactly one enabled number leaf for the next
        // page, the guard-native leaf click is the correct advance and the svg-only next li never
        // gets clicked. Only a genuinely unobserved next number falls through to R28's svg proof.
        // R30: the real All window can also sit briefly UNRENDERED right after the open / the first
        // cursor-restore click (live proof: ok=true drawer, 0 cards, footer kept, currentPage 1 and
        // only the current number leaf, and the complete unique valid list plus number "2" landing a
        // beat later). Classifying from that stale observation mistook the not-yet-arrived "2" for a
        // permanent absence and sent a still-loading page into the strict svg proof, which timed out
        // while the number would have worked. So FIRST reuse the existing bounded read-only
        // settleProductPage on the current page — transient blank/duplicate/invalid cards wait under
        // its same contract (same bound, no new sleep constant, no extra timeout budget, no repeated
        // click), while account/category/page/footer/capacity/checked/main drift still stops
        // immediately — THEN re-read a FRESH observe + drawer of the SAME currentPage and decide the
        // target only from it: an observed next number takes the R29 leaf once (svg untouched), a
        // number still genuinely absent on a settled page keeps R28's strict svg proof. The generic
        // next path and the three native paths are untouched.
        const readinessPage=beforeObs.pagination.currentPage;
        const readinessSelected=(context.selectedIds||[]).map(String);
        await settleProductPage({cat:context.cat,native:false,pageNo:readinessPage,selectedIds:readinessSelected,baseSelectedCount:context.baseSelectedCount});
        const freshObs=await observe();
        if(!freshObs||!freshObs.pagination||freshObs.pagination.modalPresent!==true||freshObs.pagination.inProductModal!==true||freshObs.pagination.currentPage!==readinessPage)throw new Error('all-pager-readiness-observation-drift');
        const fresh=await drawer();
        const numericLeaf=await changePageViaNumericLeafPager(context, freshObs, fresh);
        if(numericLeaf) return numericLeaf;
        return changePageViaNumericOvuiPager(context, freshObs, fresh);
      }
      throw error;
    }
    await page.evaluate(guard.pageApply,{...target,observation:beforeObs.observation});
    const beforeIds=before.cards.map(c=>c.id).filter(Boolean).sort().join(',');
    const activeBefore=(before.activeTabs||[]).map(x=>String(x).replace(/\s/g,'')).sort().join('|');
    const after=await until(async()=>({obs:await observe(),snap:await page.evaluate(drawerSnapshotInPage)}),x=>x.snap.ok&&x.obs.pagination.currentPage!==beforeObs.pagination.currentPage&&x.snap.cards.map(c=>c.id).filter(Boolean).sort().join(',')!==beforeIds,15000,'page-change');
    const check=guard.evaluatePageConfirmation(beforeObs.pagination,{kind:'next'},after.obs.pagination);
    const activeAfter=(after.snap.activeTabs||[]).map(x=>String(x).replace(/\s/g,'')).sort().join('|');
    if(check.confirmed!==true||after.obs.pagination.currentPage!==beforeObs.pagination.currentPage+1||activeBefore!==activeAfter)throw new Error('page-advance-not-exactly-confirmed');
    return {...after,confirmed:true,observedPage:after.obs.pagination.currentPage};
  }
  // The strict All-numeric-ovui fallback (see numericPickerPagingInPage's header comment).
  // The mode:'next' evaluate re-verifies EVERYTHING (origin/path/aavid, unique account,
  // no blocking overlay, unique drawer, 全部 active, unique pagination-wrapper/
  // ovui-pagination/ul.ovui-page-turner, unique active-current-page li, unique next li,
  // explicit-only disabled token, footer/capacity, checked-drift) synchronously in-page
  // before its one and only click; any unproven shape returns ok:false with zero clicks
  // and must stop the whole workflow immediately (never caught and continued past).
  // After a proven click, a bounded FRESH read-only re-verification (never a re-click)
  // waits for the exact landing state: active page === before+1, a complete non-empty
  // unique valid card set that changed or matches the new page's response, the footer/capacity preserved, the
  // category still active, and no unknown-checked drift. A timeout or any intermediate
  // unproven state is a hard stop — never a false confirmed and never a stale pageNo+1.
  async function changePageViaNumericOvuiPager(context, beforeObs, before) {
    const expectedCurrentPage = beforeObs.pagination.currentPage;
    const beforeIds = before.cards.map(c => c.id).filter(Boolean).sort().join(',');
    const payload = {
      mode: 'next', expectedCurrentPage,
      expectedSelectedCount: before.selectedCount, expectedCapacity: before.remainingCapacity,
      selectedIds: context.selectedIds || [], accountId,
    };
    const firstRequestSeq = transport.requestSequence();
    const next = await page.evaluate(numericPickerPagingInPage, payload);
    if (!next || next.ok !== true) throw new Error('numeric-ovui-page-advance-not-proven:' + (next && next.reason || 'unknown'));
    if (next.boundary === true) return { boundary: true, currentPage: next.currentPage };
    if (next.clicked !== true) throw new Error('numeric-ovui-page-advance-not-clicked');
    const readPayload = { mode: 'read', expectedCurrentPage: null, selectedIds: context.selectedIds || [], accountId };
    const after = await until(async () => ({
      result: await page.evaluate(numericPickerPagingInPage, readPayload),
      snap: await page.evaluate(drawerSnapshotInPage),
    }), x => x.result.ok === true
      && x.result.currentPage === expectedCurrentPage + 1
      && x.snap.ok === true && categoryIsActive(x.snap, '全部') && listPageComplete(x.snap)
      && numericCardsLanded(x.snap, beforeIds, firstRequestSeq, expectedCurrentPage + 1)
      && x.result.footerSelectedCount === before.selectedCount
      && x.result.footerRemainingCapacity === before.remainingCapacity
      && x.result.checkedIds.every(id => (context.selectedIds || []).map(String).includes(id)),
      nativeTimeoutMs, 'numeric-ovui-page-advance');
    return { confirmed: true, observedPage: after.result.currentPage, snap: after.snap };
  }
  function numericCardsLanded(snap, beforeIds, firstRequestSeq, pageNumber) {
    if (Number(snap.spinnerCount || 0) !== 0) return false;
    const cardIds = snap.cards.map(card => card.id).sort().join(',');
    // 页码可先于列表更新。相邻页商品相同时，只接受点击后该页的成功响应与 DOM 一致。
    return cardIds !== beforeIds || transport.numericPageMatches(firstRequestSeq, pageNumber, cardIds);
  }
  // R29 narrow helper: advance the All numeric picker through the FROZEN generic guard by
  // clicking the observed, affirmatively-enabled number leaf of currentPage+1. The leaf must come
  // from the same fresh observation, must be strictly unique and affirmatively enabled (a
  // duplicate, a disabled leaf or any unknown state is a zero-action stop that is never routed
  // around), and never a jump input, an arbitrary page or a hand-made DOM index. Before the
  // single guard click the existing frozen reads re-prove the same scope (unique All drawer,
  // footer delta/capacity, checked subset, main table vs this round's base, account/origin/path,
  // no guide overlay); pageApply performs its own fresh read before that click. After it, a
  // bounded read-only re-verification must land on exactly currentPage+1 with a complete,
  // unique, valid card set supported by changed IDs or the target page's response, preserved footer, no checked drift and the same
  // account/category — a paged:true dispatch alone is never success, and nothing is re-clicked.
  // Returns null ONLY when no next number leaf was observed, keeping R28's svg fallback in force.
  async function changePageViaNumericLeafPager(context, beforeObs, before) {
    const currentPage = beforeObs.pagination.currentPage;
    const nextPage = currentPage + 1;
    const classify = items => {
      const matches = (Array.isArray(items) ? items : [])
        .filter(i => !!i && i.kind === 'number' && i.page === nextPage && Number.isInteger(i.index) && i.index >= 0);
      if (matches.length === 0) return 'absent';
      if (matches.length > 1) return 'duplicate';
      if (matches[0].disabled !== false) return 'disabled-or-unknown';
      return 'ready';
    };
    const initial = classify(beforeObs.pagination.items);
    if (initial === 'absent') return null;
    if (initial === 'duplicate') throw new Error('numeric-leaf-next-page-control-duplicate');
    if (initial === 'disabled-or-unknown') throw new Error('numeric-leaf-next-page-control-disabled-or-unknown');
    const selectedIds = (context.selectedIds || []).map(String);
    await settleProductPage({ cat: context.cat, native: false, pageNo: currentPage, selectedIds, baseSelectedCount: context.baseSelectedCount });
    let scope = await page.evaluate(numericPickerPagingInPage, {
      mode: 'read', expectedCurrentPage: currentPage,
      expectedSelectedCount: before.selectedCount, expectedCapacity: before.remainingCapacity,
      selectedIds, accountId,
    });
    if (!scope || scope.ok !== true) {
      // 2026-11-21（用户指令：浮窗出现立即点掉）：翻页范围证明被阻挡浮窗拦下时，
      // 先清浮窗（跳过/右上角叉）+ 引导相位，重整页面后**重证一次**；仍不成立才
      // 按原 fail-closed 停止（绝不隔浮窗点击翻页控件）。
      if (scope && scope.reason === 'numeric-pager-blocking-overlay-present') {
        // 2026-11-22 浮窗身份诊断：清浮窗后仍阻挡时，dump 可见浮层候选类名+跳过控件到
        // plan-publisher/overlay-diag.log（只读零点击），供人工判断浮窗类型。
        try {
          const diag = await page.evaluate(() => {
            const visible = (el) => { try { const r = el.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; } catch (_) { return false; } };
            const txt = (el) => String(el.textContent || '').replace(/\s+/g, ' ').trim();
            const clsOf = (el) => String((el.className && el.className.baseVal !== undefined) ? el.className.baseVal : (el.className || ''));
            const skipBtns = Array.prototype.slice.call(document.querySelectorAll('button, a, [role="button"], span, div'))
              .filter(el => visible(el) && ['跳过', '跳过引导', '我知道了', '知道了'].includes(String(el.textContent || '').replace(/\s+/g, '')))
              .slice(0, 6)
              .map(el => ({ tag: el.tagName.toLowerCase(), cls: clsOf(el).slice(0, 100), text: txt(el).slice(0, 16) }));
            const DIALOG_SEL = '[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
            const dialogSelHits = Array.prototype.slice.call(document.querySelectorAll(DIALOG_SEL))
              .filter(visible)
              .slice(0, 12)
              .map(el => ({ cls: clsOf(el).slice(0, 110), role: el.getAttribute('role') || '', ariaModal: el.getAttribute('aria-modal') || '', rect: (rr => Math.round(rr.width) + 'x' + Math.round(rr.height) + '@' + Math.round(rr.x) + ',' + Math.round(rr.y))(el.getBoundingClientRect()), text: txt(el).slice(0, 40) }));
            const isGuideChrome = (el) => {
              for (let n = el, i = 0; n && i < 10; n = n.parentElement, i++) {
                if (/ovui-popup|guideAnchor|GuideAnchor|c-lib-guide|firefly-popper|shepherd|tour[-_]/i.test(clsOf(n))) return true;
              }
              return false;
            };
            const filteredOtherOverlays = Array.prototype.slice.call(document.querySelectorAll(DIALOG_SEL))
              .filter(visible)
              .filter(el => {
                const cls = clsOf(el);
                if (/product-drawer-header|ovui-drawer__header|oc-drawer-header|drawer__body|drawer__footer|ovui-drawer/i.test(cls)) return false;
                if (isGuideChrome(el)) return false;
                const role = el.getAttribute('role') || '';
                const ariaModal = el.getAttribute('aria-modal') === 'true';
                return role === 'dialog' || ariaModal || /modal|Modal|dialog|Dialog|popup|Popup/i.test(cls);
              })
              .slice(0, 6)
              .map(el => ({ cls: clsOf(el).slice(0, 110), role: el.getAttribute('role') || '', ariaModal: el.getAttribute('aria-modal') || '', text: txt(el).slice(0, 40) }));
            const overlays = Array.prototype.slice.call(document.querySelectorAll('[class*="guide"], [class*="Guide"], [class*="tour"], [class*="Tour"], [class*="modal"], [class*="Modal"], [class*="popup"], [class*="pop"], [class*="mask"], [class*="Mask"], [class*="dialog"], [class*="Dialog"], [class*="wrap"], [class*="Wrap"], [class*="overlay"], [class*="Overlay"], [class*="banner"], [class*="activity"], [class*="float"], [class*="Float"]'))
              .filter(el => visible(el) && el.getBoundingClientRect().width > 150 && el.getBoundingClientRect().height > 80)
              .slice(0, 10)
              .map(el => ({ cls: clsOf(el).slice(0, 110), rect: (rr => Math.round(rr.width) + 'x' + Math.round(rr.height) + '@' + Math.round(rr.x) + ',' + Math.round(rr.y))(el.getBoundingClientRect()), text: txt(el).slice(0, 40) }));
            return { url: String(location.href).slice(0, 130), skipBtns, dialogSelHits, filteredOtherOverlays, overlays };
          });
          fs.writeFileSync(require('path').join(ROOT, 'overlay-diag.log'),
            new Date().toISOString() + ' [numeric-pager-blocking-overlay]\n' + JSON.stringify(diag, null, 1) + '\n\n', { flag: 'a' });
          console.warn('[plan-publisher] numeric-pager overlay-diag written');
        } catch (_) { /* 诊断失败不影响原 fail-closed */ }
        try { await sweepOverlays(page, 4); } catch (_) {}
        try { await guidancePhase(); } catch (_) {}
        try { await sweepOverlays(page, 2); } catch (_) {}
        await settleProductPage({ cat: context.cat, native: false, pageNo: currentPage, selectedIds, baseSelectedCount: context.baseSelectedCount });
        const scopeRetry = await page.evaluate(numericPickerPagingInPage, {
          mode: 'read', expectedCurrentPage: currentPage,
          expectedSelectedCount: before.selectedCount, expectedCapacity: before.remainingCapacity,
          selectedIds, accountId,
        });
        if (scopeRetry && scopeRetry.ok === true) { scope = scopeRetry; }
      }
    }
    if (!scope || scope.ok !== true) throw new Error('numeric-leaf-scope-not-proven:' + (scope && scope.reason || 'unknown'));
    if (scope.currentPage !== currentPage) throw new Error('numeric-leaf-scope-page-drift');
    if (String(scope.accountId) !== String(accountId)) throw new Error('numeric-leaf-scope-account-drift');
    const guide = await page.evaluate(guidanceActionInPage, { mode: 'snapshot', accountId });
    if (guide && guide.unknown) throw new Error(String(guide.unknown));
    // R55: a KNOWN late guide (close / 下一步 / 我知道了 via the SAME real guidance phase
    // the native-scroll path already uses — real clicks, cookie writeback, private flag
    // readback, fresh absent probe) is handled here instead of the old unconditional stop.
    // The guide callback may itself mutate the DOM or the main selection, so EVERY
    // pre-handling observation (before drawer, scope read, main-table identity) is stale
    // once the phase ran: re-settle the SAME page from scratch (drawer / category / footer /
    // checked subset / main table through the existing settleProductPage) and re-prove the
    // numeric scope (page / account / footer / capacity / checkedIds) from a FRESH drawer
    // before any pager click. Any drift or unproven state keeps the honest zero-click stop —
    // never a stale-observation click, never a fallback to the svg bypass. A phase that
    // handled 0 (overlay vanished on its own) continues only through the same fresh reads.
    let effective = before;
    if (guide && guide.present) {
      await handleLateGuidanceBeforeNativeAdvance(page, accountId, guidancePhase);
      await settleProductPage({ cat: context.cat, native: false, pageNo: currentPage, selectedIds, baseSelectedCount: context.baseSelectedCount });
      const freshBefore = await drawer();
      if (!freshBefore || freshBefore.ok !== true) throw new Error('numeric-leaf-post-guide-drawer-not-unique');
      if (freshBefore.selectedCount !== before.selectedCount || freshBefore.remainingCapacity !== before.remainingCapacity) throw new Error('numeric-leaf-post-guide-footer-drift');
      if ((freshBefore.activeTabs || []).map(x => String(x).replace(/\s/g, '')).sort().join('|') !== (before.activeTabs || []).map(x => String(x).replace(/\s/g, '')).sort().join('|')) throw new Error('numeric-leaf-post-guide-category-drift');
      const rescope = await page.evaluate(numericPickerPagingInPage, {
        mode: 'read', expectedCurrentPage: currentPage,
        expectedSelectedCount: freshBefore.selectedCount, expectedCapacity: freshBefore.remainingCapacity,
        selectedIds, accountId,
      });
      if (!rescope || rescope.ok !== true) throw new Error('numeric-leaf-post-guide-scope-not-proven:' + (rescope && rescope.reason || 'unknown'));
      if (rescope.currentPage !== currentPage) throw new Error('numeric-leaf-post-guide-page-drift');
      if (String(rescope.accountId) !== String(accountId)) throw new Error('numeric-leaf-post-guide-account-drift');
      effective = freshBefore;
    }
    const targetObs = await observe();
    if (!targetObs || !targetObs.pagination || targetObs.pagination.modalPresent !== true
      || targetObs.pagination.inProductModal !== true || targetObs.pagination.currentPage !== currentPage) {
      throw new Error('numeric-leaf-target-observation-not-fresh');
    }
    if (classify(targetObs.pagination.items) !== 'ready') throw new Error('numeric-leaf-target-control-not-uniquely-enabled');
    const target = guard.resolvePageTarget(targetObs, { observation: targetObs.observation, page: nextPage });
    if (!target || target.mode !== 'click' || target.expectKind !== 'number' || target.expectPage !== nextPage) {
      throw new Error('numeric-leaf-target-not-number-click');
    }
    const beforeIds = effective.cards.map(c => c.id).filter(Boolean).sort().join(',');
    const activeBefore = (effective.activeTabs || []).map(x => String(x).replace(/\s/g, '')).sort().join('|');
    const firstRequestSeq = transport.requestSequence();
    await page.evaluate(guard.pageApply, { ...target, observation: targetObs.observation });
    // Landing proof never re-clicks the pager. 2026-11-22 实机：带 Escape 的 sweepOverlays
    // 会把商品抽屉关掉（timeout：catalog 200 + drawer-not-unique，截图回到「添加商品」）。
    // 落地轮询只用 overlaySweepInPage（可点 span/div「跳过」与 popup 叉，无 Escape），
    // 清掉左侧蓝卡引导后再读数字翻页器——绝不用 keyboard Escape。
    const readAdvance = async () => {
      try { await page.evaluate(overlaySweepInPage, { maxClicks: 2 }); } catch (_) { /* offline hosts / sweep failures never invent readiness */ }
      // 2026-11-22：翻页落地时左侧蓝卡「跳过」常挡列表刷新；再点一次精确「跳过」（不点业务下一步）。
      try {
        await page.evaluate(() => {
          const visible = (el) => { try { const r = el.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; } catch (_) { return false; } };
          const txt = (el) => String(el.textContent || '').replace(/\s+/g, '');
          const btns = Array.prototype.slice.call(document.querySelectorAll('button,a,[role="button"],span,div')).filter(visible).filter(el => txt(el) === '跳过');
          const leaf = btns.sort((a, b) => {
            const depth = (el) => { let d = 0; let n = el; while (n && n !== document.body) { d += 1; n = n.parentElement; } return d; };
            return depth(b) - depth(a);
          })[0];
          if (leaf) leaf.click();
        });
      } catch (_) { /* 无跳过按钮时零动作 */ }
      return {
        obs: await observe(),
        result: await page.evaluate(numericPickerPagingInPage, { mode: 'read', expectedCurrentPage: null, selectedIds, accountId }),
        snap: await page.evaluate(drawerSnapshotInPage),
      };
    };
    const landingScopeReady = (x, expectedPage = nextPage) => !!(x && x.obs && x.obs.pagination && x.obs.pagination.currentPage === expectedPage
      && x.result && x.result.ok === true && x.result.currentPage === expectedPage
      && String(x.result.accountId) === String(accountId)
      && x.result.footerSelectedCount === effective.selectedCount
      && x.result.footerRemainingCapacity === effective.remainingCapacity
      && Array.isArray(x.result.checkedIds) && x.result.checkedIds.every(id => selectedIds.includes(id))
      && x.snap && x.snap.ok === true && categoryIsActive(x.snap, '全部') && listPageComplete(x.snap));
    const advanceReady = x => landingScopeReady(x)
      && numericCardsLanded(x.snap, beforeIds, firstRequestSeq, nextPage);
    function confirmLanding(after) {
      const activeAfter = (after.snap.activeTabs || []).map(x => String(x).replace(/\s/g, '')).sort().join('|');
      if (activeBefore !== activeAfter) throw new Error('numeric-leaf-category-drift');
      return { confirmed: true, observedPage: after.obs.pagination.currentPage, snap: after.snap };
    }
    function timeoutArtifactDir() {
      const base = projectRoot || ROOT;
      const dir = path.join(base, 'plan-publisher');
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* directory may already exist */ }
      return dir;
    }
    let after;
    try {
      after = await until(readAdvance, advanceReady, nativeTimeoutMs, 'numeric-leaf-page-advance');
    } catch (error) {
      if (!/numeric-leaf-page-advance-timeout/.test(String(error && error.message || ''))) throw error;
      // The final polling sleep can cross the deadline as the list settles. Check which
      // parts of the original compound predicate still fail, plus the actual landing view.
      // Never retry the click, infer EOF, or include account/product identifiers in the log.
      let last = null;
      try { last = await readAdvance(); } catch (_) { /* sample failure must not suppress logging or screenshot */ }
      if (advanceReady(last)) return confirmLanding(last);
      // The picker can reload its first page after a later-page request fails. A
      // matching fresh page-one response and empty draft permit a new enumeration.
      if (currentPage > 1 && selectedIds.length === 0 && effective.selectedCount === 0
        && landingScopeReady(last, 1) && last.obs.pagination.inProductModal === true
        && last.obs.pagination.modalPresent === true && !last.snap.spinnerCount
        && transport.numericPageMatches(firstRequestSeq, 1, last.snap.cards.map(card => card.id).sort().join(','))) {
        throw new Error('numeric-empty-picker-reset-to-first-page');
      }
      // 2026-11-22：页码已到、仍在转圈或旧卡未换 → 再等一轮（不重点翻页），给列表 HTTP 收尾。
      const pageOk = !!(last && last.obs && last.obs.pagination && last.obs.pagination.currentPage === nextPage
        && last.result && last.result.ok === true && last.result.currentPage === nextPage);
      const stillLoading = !!(last && last.snap && (Number(last.snap.spinnerCount || 0) > 0
        || (listPageComplete(last.snap) && last.snap.cards.map(c => c.id).filter(Boolean).sort().join(',') === beforeIds)));
      if (pageOk && stillLoading) {
        try {
          after = await until(readAdvance, advanceReady, nativeTimeoutMs, 'numeric-leaf-page-advance-settle');
          return confirmLanding(after);
        } catch (_) { /* fall through to original timeout evidence */ }
        try { last = await readAdvance(); } catch (_) {}
        if (advanceReady(last)) return confirmLanding(last);
      }
      if (landingScopeReady(last) && Number(last.snap.spinnerCount || 0) === 0) {
        await transport.rereadUnansweredNumericPage(firstRequestSeq, nextPage, Math.min(nativeTimeoutMs, 5000));
        try { last = await readAdvance(); } catch (_) { /* original timeout stays authoritative */ }
        if (advanceReady(last)) return confirmLanding(last);
      }
      try {
        const obsPage = last && last.obs && last.obs.pagination && last.obs.pagination.currentPage;
        const result = last && last.result || {};
        const snap = last && last.snap || {};
        const idsNow = Array.isArray(snap.cards) ? snap.cards.map(c => c && c.id).filter(Boolean).sort().join(',') : '';
        const checks = {
          observePageAdvanced: obsPage === nextPage,
          numericPagerReadOk: result.ok === true,
          numericPagerPageAdvanced: result.currentPage === nextPage,
          accountUnchanged: String(result.accountId || '') === String(accountId),
          selectedCountPreserved: result.footerSelectedCount === effective.selectedCount,
          remainingCapacityPreserved: result.footerRemainingCapacity === effective.remainingCapacity,
          checkedIdsRemainSubset: Array.isArray(result.checkedIds) && result.checkedIds.every(id => selectedIds.includes(id)),
          drawerSnapshotOk: snap.ok === true,
          allCategoryActive: snap.ok === true && categoryIsActive(snap, '全部'),
          listPageComplete: snap.ok === true && listPageComplete(snap),
          cardIdsChanged: !!idsNow && idsNow !== beforeIds,
          catalogPageMatchesCards: transport.numericPageMatches(firstRequestSeq, nextPage, idsNow),
        };
        let safeUrl = 'unavailable';
        try { safeUrl = String(await page.url()); } catch (_) {}
        const safeUrlPath = (() => { try { const u = new URL(safeUrl); return u.origin + u.pathname; } catch (_) { return 'unavailable'; } })();
        const evidence = {
          at: new Date().toISOString(), reason: 'numeric-leaf-page-advance-timeout',
          sampleReadOk: !!last, catalogHttpStatuses: transport.numericHttpStatusesSince(firstRequestSeq),
          url: safeUrlPath, expectedPage: nextPage, observedPage: Number.isInteger(obsPage) ? obsPage : null,
          numericPagerReason: typeof result.reason === 'string' ? result.reason.slice(0, 80) : null,
          overlayClasses: Array.isArray(result.overlayClasses) ? result.overlayClasses.slice(0, 4) : null,
          drawerReason: typeof snap.reason === 'string' ? snap.reason.slice(0, 80) : null,
          observedCardCount: Array.isArray(snap.cards) ? snap.cards.length : null,
          observedCheckedCount: Array.isArray(result.checkedIds) ? result.checkedIds.length : null,
          checks,
        };
        fs.writeFileSync(path.join(timeoutArtifactDir(), 'numeric-pager-timeout.log'), JSON.stringify(evidence) + '\n', { flag: 'a' });
      } catch (_) { /* diagnostic failure never changes the timeout refusal */ }
      // Keep screenshot capture independent from the post-timeout read and log. This is the
      // only preserved view of the actual landing state; bound it so diagnostics cannot hold
      // the stopped workflow open indefinitely.
      try {
        if (typeof page.screenshot === 'function' && !(typeof page.isClosed === 'function' && page.isClosed())) {
          await page.screenshot({ path: path.join(timeoutArtifactDir(), 'numeric-pager-timeout.png'), fullPage: false, timeout: Math.min(nativeTimeoutMs, 3000) });
        }
      } catch (_) { /* screenshot failure never changes the timeout refusal */ }
      throw error;
    }
    return confirmLanding(after);
  }
  // S21 narrow helper: step the All numeric picker BACKWARD by exactly one page through the
  // frozen strict in-page proof (numericPickerPagingInPage mode 'prev' — unique drawer /
  // account / route / category / page / footer / checked-subset all re-read synchronously
  // before the single prev-icon click; missing / duplicate / disabled-or-unknown control is
  // a zero-click refusal). After the proven click, a bounded FRESH read-only re-verification
  // (never a re-click) waits for the exact landing: observe + pager read both on
  // currentPage-1, a complete unique valid card set that actually changed, footer/capacity
  // preserved, category still 全部, account identical, no unknown-checked drift; then
  // settleProductPage re-proves drawer / category / observed page / footer / checked subset /
  // creation main-table identity on the landed page. A timeout or any drift is a hard stop.
  // Only the numeric category 全部 may ever route here; a native scroll category is never
  // paged numerically.
  async function stepAllNumericPrev(context, curPage) {
    const before = await drawer();
    const selectedIds = (context.selectedIds || []).map(String);
    const firstRequestSeq = transport.requestSequence();
    const res = await page.evaluate(numericPickerPagingInPage, {
      mode: 'prev', expectedCurrentPage: curPage,
      expectedSelectedCount: before.selectedCount, expectedCapacity: before.remainingCapacity,
      selectedIds, accountId,
    });
    if (!res || res.ok !== true) throw new Error('numeric-prev-page-step-not-proven:' + (res && res.reason || 'unknown'));
    if (res.boundary === true) throw new Error('numeric-prev-page-boundary-unexpected');
    if (res.clicked !== true) throw new Error('numeric-prev-page-step-not-clicked');
    const beforeIds = before.cards.map(c => c.id).filter(Boolean).sort().join(',');
    const after = await until(async () => ({
      result: await page.evaluate(numericPickerPagingInPage, { mode: 'read', expectedCurrentPage: null, selectedIds, accountId }),
      snap: await page.evaluate(drawerSnapshotInPage),
      obs: await observe(),
    }), x => x.result.ok === true && x.result.currentPage === curPage - 1
      && x.obs.pagination && x.obs.pagination.modalPresent === true && x.obs.pagination.inProductModal === true && x.obs.pagination.currentPage === curPage - 1
      && String(x.result.accountId) === String(accountId)
      && x.result.footerSelectedCount === before.selectedCount
      && x.result.footerRemainingCapacity === before.remainingCapacity
      && x.result.checkedIds.every(id => selectedIds.includes(String(id)))
      && x.snap.ok === true && categoryIsActive(x.snap, '全部') && listPageComplete(x.snap)
      && numericCardsLanded(x.snap,beforeIds,firstRequestSeq,curPage-1),
      nativeTimeoutMs, 'numeric-prev-page-step');
    await settleProductPage({ cat: '全部', native: false, pageNo: curPage - 1, selectedIds, baseSelectedCount: context.baseSelectedCount });
    return after.result.currentPage;
  }
  // S21: cancel an auto-pull-identified product that is NOT on the current visible page.
  // Invisible ≠ unselected: ONLY when the id is positively proven (a) to belong to this
  // batch's live logical selection and (b) to carry a same-epoch trusted numeric 全部
  // position recorded before its own select click, walk the All numeric pager back with the
  // narrow strict prev step, deselect the UNIQUE card once after verifying it is explicitly
  // checked true, await the real checked=false landing with the footer/capacity closed, sync
  // the logical selection, re-prove full page identity (account / route / unique All drawer /
  // observed page / complete card set / checked subset / footer / main table), then walk
  // forward to the ORIGINAL page through the existing frozen next-only changePage proofs so
  // the caller resumes exactly where it stopped with the original cursor semantics. S23: a
  // trusted same-epoch NATIVE provenance is delegated to deselectAutoPullNativeOffCategory
  // (strict category-switch retrieval, never numeric paging). Anything
  // unproven (no position, stale epoch, not in batch, native provenance missing/foreign,
  // position ahead of current, unbounded distance, control not uniquely enabled, card not
  // unique, checked not explicitly true, any drift, failed landing, failed return) keeps the
  // ORIGINAL honest stop with zero further submission — never a guessed cancel, never a
  // batch wipe, never a picker re-open bypass.
  async function deselectAutoPullProductOffPage(id, pendingCheckedId) {
    const run = pickerRunContext;
    const pos = selectedPositions.get(String(id));
    if (!run || !pos || pos.epoch !== pickerEpoch) throw new Error('auto-pull-product-not-visible:' + id);
    if (!(dayState.lastSelected || []).map(String).includes(String(id))) throw new Error('auto-pull-product-not-visible:' + id);
    const unionSelected = () => {
      const s = (dayState.lastSelected || []).map(String);
      if (pendingCheckedId != null && !s.includes(String(pendingCheckedId))) s.push(String(pendingCheckedId));
      return s;
    };
    const obsNow = await observe();
    if (!obsNow || !obsNow.pagination || obsNow.pagination.modalPresent !== true || obsNow.pagination.inProductModal !== true || !Number.isInteger(obsNow.pagination.currentPage)) {
      throw new Error('auto-pull-offpage-current-observation-incomplete');
    }
    const fromPage = obsNow.pagination.currentPage;
    // S23: an off-category NATIVE provenance is retrieved through the existing strict
    // native chain (switchCategory + fresh bound first batch + nativeAdvance EOF proofs),
    // never through numeric paging; everything else keeps the original honest stop.
    if (pos.native === true) {
      await deselectAutoPullNativeOffCategory(id, pos, run, fromPage, unionSelected);
      return;
    }
    if (pos.cat !== '全部' || !Number.isInteger(pos.page) || pos.page < 1) throw new Error('auto-pull-product-not-visible:' + id);
    if (pos.page > fromPage) throw new Error('auto-pull-offpage-position-ahead-of-current');
    if (fromPage - pos.page > AUTO_PULL_OFFPAGE_MAX_PAGE_STEPS) throw new Error('auto-pull-offpage-distance-unbounded');
    const baseSelectedCount = run.baseSelectedCount;
    let cur = fromPage;
    while (cur > pos.page) {
      cur = await stepAllNumericPrev({ cat: '全部', native: false, selectedIds: unionSelected(), baseSelectedCount }, cur);
    }
    const settled = await settleProductPage({ cat: '全部', native: false, pageNo: pos.page, selectedIds: unionSelected(), baseSelectedCount });
    const matches = settled.snap.cards.filter(c => String(c.id) === String(id));
    if (matches.length !== 1) throw new Error('auto-pull-offpage-card-not-unique-at-proven-page:' + id);
    if (matches[0].checked !== true && matches[0].checked !== false) throw new Error('auto-pull-offpage-checked-state-unknown:' + id);
    if (matches[0].checked !== true) throw new Error('auto-pull-offpage-card-not-checked:' + id);
    const beforeCount = settled.snap.selectedCount;
    const beforeCapacity = settled.snap.remainingCapacity;
    await page.evaluate(deselectNativeCardInPage, id);
    try {
      await until(async () => {
        const s = await page.evaluate(drawerSnapshotInPage);
        if (!s || !s.ok) throw new Error('product-drawer-not-unique');
        const c = s.cards.find(x => String(x.id) === String(id));
        return { done: !!c && c.checked === false && s.selectedCount === beforeCount - 1 && s.remainingCapacity === beforeCapacity };
      }, x => x.done === true, nativeTimeoutMs, 'auto-pull-offpage-deselect-readback');
    } catch (_) { throw new Error('auto-pull-offpage-deselect-unconfirmed:' + id); }
    dayState.lastSelected = (dayState.lastSelected || []).map(String).filter(x => x !== String(id));
    selectedPositions.delete(String(id));
    await settleProductPage({ cat: '全部', native: false, pageNo: pos.page, selectedIds: unionSelected(), baseSelectedCount });
    let ret = cur;
    while (ret < fromPage) {
      const advanced = await changePage({ cat: '全部', native: false, selectedIds: unionSelected(), baseSelectedCount, expectedCapacity: run.expectedCapacity });
      if (advanced && advanced.boundary === true) throw new Error('auto-pull-offpage-return-boundary-unexpected');
      if (!advanced || advanced.confirmed !== true || advanced.observedPage !== ret + 1) throw new Error('auto-pull-offpage-return-unconfirmed');
      ret = advanced.observedPage;
    }
    await settleProductPage({ cat: '全部', native: false, pageNo: fromPage, selectedIds: unionSelected(), baseSelectedCount });
  }
  // S23: cancel an auto-pull-identified product whose trusted same-epoch provenance is a
  // NATIVE scroll category (real stop: candidate selected earlier in 店铺新品, browse then
  // moved to the numeric 全部 where the known cancel dialog named it — invisible there and
  // absent from the current main table). Positive live batch membership + the recorded
  // {epoch,cat,tab,native:true} are the ONLY entry; retrieval then uses the EXISTING strict
  // helpers end to end: a fresh recording epoch for the passive transport (a same-drawer
  // re-entry legitimately re-issues the tab's cursor-'0' first batch; a pre-existing anomaly
  // stops first and the epoch reset never clicks, reopens or clears anything else),
  // switchCategory's bound first-batch + DOM-equality settle, bounded nativeAdvance steps
  // with the fresh chained-response + DOM-growth proofs (a proven EOF before the target is
  // an honest not-found stop, never a guess), then the UNIQUE card with EXPLICIT checked
  // true gets exactly one native deselect, awaited to explicit checked=false with the
  // footer exactly -1 and capacity preserved, logical selection synced, and the page
  // re-proven (chain/DOM/footer/checked/drawer/category). Return to the ORIGINAL numeric
  // 全部 observed page goes through the strict switchCategory (which only accepts an
  // observed page-1 landing) plus the existing next-only proven changePage advances — never
  // a numeric prev, a page jump, an arbitrary DOM index or the previous page count assumed
  // unobserved. Unknown/stale/foreign provenance, transport anomaly, EOF-before-target,
  // checked unknown/false, non-unique card, failed switch/readback/return all keep the
  // honest stop with zero further submission. Only the exact cancelled id leaves the
  // logical selection; every other selected id is preserved for the host's top-up.
  async function deselectAutoPullNativeOffCategory(id, pos, run, fromPage, unionSelected) {
    if (!isNativeScrollCategory(pos.cat) || catalogTabForCategory(pos.cat) !== pos.tab) throw new Error('auto-pull-product-not-visible:' + id);
    const snapNow = await drawer();
    if (!categoryIsActive(snapNow, '全部')) throw new Error('auto-pull-product-not-visible:' + id);
    if (fromPage - 1 > AUTO_PULL_OFFPAGE_MAX_PAGE_STEPS) throw new Error('auto-pull-native-return-distance-unbounded');
    if (!transport.available) throw new Error('auto-pull-native-transport-unavailable');
    const tab = pos.tab;
    const baseSelectedCount = run.baseSelectedCount;
    const preAnomaly = transport.anomaly();
    if (preAnomaly) throw new Error('native-catalog-anomaly:' + preAnomaly);
    transport.beginDrawerEpoch();
    await switchCategory(pos.cat);
    let found = null;
    let advances = 0;
    for (;;) {
      const settled = await settleProductPage({ cat: pos.cat, native: true, tab, pageNo: 1, selectedIds: unionSelected(), baseSelectedCount });
      const matches = settled.snap.cards.filter(c => String(c.id) === String(id));
      if (matches.length > 1) throw new Error('auto-pull-native-card-not-unique:' + id);
      if (matches.length === 1) { found = { card: matches[0], snap: settled.snap }; break; }
      const adv = await nativeAdvance(tab);
      if (adv.eof) throw new Error('auto-pull-native-target-not-found:' + id);
      advances++;
      if (advances > NATIVE_SCROLL_MAX_ADVANCES) throw new Error('native-scroll-advance-limit-exceeded');
    }
    if (found.card.checked !== true && found.card.checked !== false) throw new Error('auto-pull-native-checked-state-unknown:' + id);
    if (found.card.checked !== true) throw new Error('auto-pull-native-card-not-checked:' + id);
    const beforeCount = found.snap.selectedCount;
    const beforeCapacity = found.snap.remainingCapacity;
    await page.evaluate(deselectNativeCardInPage, id);
    try {
      await until(async () => {
        const s = await page.evaluate(drawerSnapshotInPage);
        if (!s || !s.ok) throw new Error('product-drawer-not-unique');
        const c = s.cards.find(x => String(x.id) === String(id));
        return { done: !!c && c.checked === false && s.selectedCount === beforeCount - 1 && s.remainingCapacity === beforeCapacity };
      }, x => x.done === true, nativeTimeoutMs, 'auto-pull-native-deselect-readback');
    } catch (_) { throw new Error('auto-pull-native-deselect-unconfirmed:' + id); }
    dayState.lastSelected = (dayState.lastSelected || []).map(String).filter(x => x !== String(id));
    selectedPositions.delete(String(id));
    await settleProductPage({ cat: pos.cat, native: true, tab, pageNo: 1, selectedIds: unionSelected(), baseSelectedCount });
    await switchCategory('全部', unionSelected());
    let cur = 1;
    while (cur < fromPage) {
      const advanced = await changePage({ cat: '全部', native: false, selectedIds: unionSelected(), baseSelectedCount, expectedCapacity: run.expectedCapacity });
      if (advanced && advanced.boundary === true) throw new Error('auto-pull-native-return-boundary-unexpected');
      if (!advanced || advanced.confirmed !== true || advanced.observedPage !== cur + 1) throw new Error('auto-pull-native-return-unconfirmed');
      cur = advanced.observedPage;
    }
    await settleProductPage({ cat: '全部', native: false, pageNo: fromPage, selectedIds: unionSelected(), baseSelectedCount });
  }
  // Advances one native-scroll category by exactly one scroll of the unique
  // .product-list root. EOF is bound only to this round's successful
  // hasMore=false plus DOM verification of every accumulated id. A missing fresh
  // chained response, or no new id landing in the DOM, is an unknown stop and is
  // never treated as EOF or as a short-time no-progress completion.
  async function nativeAdvance(tab) {
    await transport.flush();
    const anomaly=transport.anomaly();
    if(anomaly)throw new Error('native-catalog-anomaly:'+anomaly);
    const last=transport.lastBatchForTab(tab);
    if(!last)throw new Error('native-catalog-batch-missing');
    if(last.hasMore===false) {
      const accIds=unionCatalogIds(transport.batchesForTab(tab));
      const domIds=(await drawer()).cards.map(c=>String(c.id||'')).filter(Boolean);
      const domSet=new Set(domIds);
      if(!accIds.every(id=>domSet.has(id)))throw new Error('native-eof-dom-mismatch');
      return {eof:true};
    }
    // A late-recognized guidance overlay must be handled by the EXISTING guidance phase
    // (下一步 / 我知道了 + cookie/flag writeback) and confirmed gone BEFORE we read the
    // scroll comparison baseline. That handling can itself trigger async catalog batches,
    // so flush and re-check the transport anomaly afterwards and take the baseline from
    // the RESULTING latest batch: a guide-triggered batch must never be read as this
    // round's scroll progress. An unknown overlay still stops with its original reason
    // and zero clicks; an absent overlay does zero phase/cookie/flag work.
    await handleLateGuidanceBeforeNativeAdvance(page,accountId,guidancePhase);
    await transport.flush();
    const postGuideAnomaly=transport.anomaly();
    if(postGuideAnomaly)throw new Error('native-catalog-anomaly:'+postGuideAnomaly);
    const baselineBatch=transport.lastBatchForTab(tab);
    if(!baselineBatch)throw new Error('native-catalog-batch-missing');
    const prevSeq=baselineBatch.seq;
    const prevDom=new Set((await drawer()).cards.map(c=>String(c.id||'')).filter(Boolean));
    // 2026-11-21 用户指令：任何操作之前都要检查浮窗——滚动翻页前清一次
    await sweepOverlays(page, 2).catch(() => {});
    let step=null;
    try {
      step=await page.evaluate(nativeScrollStepInPage);
    } catch (scrollErr) {
      // 2026-11-22：native-scroll-root-not-unique 时 dump 可见列表候选类名，便于对齐新 DOM。
      try {
        const diag=await page.evaluate(()=>{
          const visible=e=>{try{const r=e.getBoundingClientRect();if(!(r.width>0&&r.height>0))return false;const cs=getComputedStyle(e);return cs.visibility!=='hidden'&&cs.display!=='none';}catch(_){return false;}};
          const clsOf=e=>String((e.className&&e.className.baseVal!==undefined)?e.className.baseVal:(e.className||''));
          const cands=[...document.querySelectorAll('[class*="product-list"],[class*="ProductList"],[class*="productList"],[class*="goods-list"],[class*="card-list"],[class*="scroll"]')]
            .filter(visible)
            .slice(0,20)
            .map(el=>{const r=el.getBoundingClientRect();return {cls:clsOf(el).slice(0,120),w:Math.round(r.width),h:Math.round(r.height),cards:[...el.querySelectorAll('.card-container')].filter(visible).length,scrollH:el.scrollHeight||0,clientH:el.clientHeight||0};});
          const cardHosts=[...document.querySelectorAll('.card-container')].filter(visible).slice(0,3).map(el=>{
            let n=el, chain=[];
            for(let i=0;n&&i<8;i++,n=n.parentElement) chain.push(clsOf(n).slice(0,60));
            return chain;
          });
          const drawerText=[...document.querySelectorAll('[class*="drawer"],[role="dialog"]')].filter(visible).slice(0,4).map(el=>({cls:clsOf(el).slice(0,80),text:String(el.textContent||'').replace(/\s+/g,' ').trim().slice(0,40),w:Math.round(el.getBoundingClientRect().width),h:Math.round(el.getBoundingClientRect().height)}));
          return {url:String(location.href).slice(0,140),cands,cardHosts,drawerText,productListExact:[...document.querySelectorAll('.product-list')].length,productListVisible:[...document.querySelectorAll('.product-list')].filter(visible).length};
        });
        fs.writeFileSync(path.join(ROOT,'native-scroll-diag.log'),new Date().toISOString()+' '+JSON.stringify(diag)+'\n',{flag:'a'});
        console.warn('[plan-publisher] native-scroll-diag written cands='+(diag&&diag.cands&&diag.cands.length));
      } catch(_){ /* diag never changes refusal */ }
      throw scrollErr;
    }
    if(!step||!step.ok)throw new Error('native-scroll-step-failed');
    const markerNudged=!!(step.marker&&step.marker.nudged===true);
    try {
      let next=null,advAnomaly=null;
      try {
        const res=await until(async()=>{await transport.flush();return {batch:transport.lastBatchForTab(tab),anomaly:transport.anomaly()};},x=>!!x.anomaly||(x.batch&&x.batch.seq>prevSeq),nativeTimeoutMs,'native-scroll-batch');
        advAnomaly=res.anomaly||null;next=advAnomaly?null:res.batch;
      } catch(_) { next=null; }
      if(advAnomaly)throw new Error('native-catalog-anomaly:'+advAnomaly);
      if(!next){
        // 2026-11-21 用户指令：无进展先清浮窗再试一次（浮窗可能挡住滚动容器/请求触发）
        await sweepOverlays(page, 2).catch(() => {});
        await transport.flush();
        const retry=await until(async()=>{await transport.flush();return {batch:transport.lastBatchForTab(tab),anomaly:transport.anomaly()};},x=>!!x.anomaly||(x.batch&&x.batch.seq>prevSeq),nativeTimeoutMs,'native-scroll-batch-retry').catch(()=>null);
        const retryAnomaly=retry&&retry.anomaly?retry.anomaly:null;
        if(retryAnomaly)throw new Error('native-catalog-anomaly:'+retryAnomaly);
        next=retry&&retry.batch?retry.batch:null;
        if(!next)throw new Error('native-catalog-no-progress');
      }
      let grew=false;
      try { await until(async()=>{const s=await page.evaluate(drawerSnapshotInPage);return s.ok?s.cards.map(c=>String(c.id||'')).filter(Boolean):[];},ids=>ids.some(id=>!prevDom.has(id)),nativeTimeoutMs,'native-scroll-dom-growth'); grew=true; }
      catch(_) { grew=false; }
      if(!grew){
        // 2026-11-21：DOM 未增长同样先清浮窗再等一次（有新批次但卡片未渲染到位）
        await sweepOverlays(page, 2).catch(() => {});
        try { await until(async()=>{const s=await page.evaluate(drawerSnapshotInPage);return s.ok?s.cards.map(c=>String(c.id||'')).filter(Boolean):[];},ids=>ids.some(id=>!prevDom.has(id)),nativeTimeoutMs,'native-scroll-dom-growth-retry'); grew=true; }
        catch(_) { grew=false; }
      }
      if(!grew)throw new Error('native-catalog-no-progress');
      return {eof:false};
    } finally {
      // Restore ANY temporary marker style we applied, on success / timeout / anomaly
      // alike. Only height/min-height (and their priority) we set are reverted; Vue vShow
      // display and all other inline properties stay untouched. A failed or unconfirmed
      // restore is surfaced, never swallowed: we must not claim the marker was restored.
      if (markerNudged) {
        const restoreResult = await page.evaluate(restoreNativeMarkerNudgeInPage, step.marker.previous);
        if (!restoreResult || restoreResult.restored !== true) {
          throw new Error('native-marker-restore-unconfirmed' + (restoreResult && restoreResult.reason ? ':' + restoreResult.reason : ''));
        }
      }
    }
  }
  async function openPicker() {
    // Register the passive catalog listener BEFORE the drawer opens so the initial
    // native first-batch is captured rather than only the first scroll, then start
    // a fresh drawer epoch so late responses from a previous drawer are rejected.
    if (transport.attach()) transport.beginDrawerEpoch();
    await page.evaluate(openPickerInPage);
    return waitForDrawer();
  }
  // pendingCheckedId (optional): the id whose select click may have TRIGGERED this dialog.
  // It is already checked in the drawer but not yet committed to dayState.lastSelected, so
  // the off-page walk-back's drift proofs must accept it as a known checked id.
  async function cancelAutoPull(pendingCheckedId) {
    const observed=await page.evaluate(classifyAndCancelAutoPullInPage);
    if(observed.kind==='none')return observed;
    if(observed.kind!=='observed')throw new Error(observed.reason||'unknown-dialog-state');
    // 弹窗同时列出商品和千川账户。必须排除本次已核实的账户，不能用默认店。
    if (!/^\d{6,24}$/.test(String(accountId))) throw new Error('auto-pull-account-unverified');
    const classified=wf.classifyAddDialog(observed.text,{accountId});
    if(classified.action!=='cancel')throw new Error(classified.reason||'unknown-add-dialog');
    await page.evaluate(cancelObservedAutoPullInPage,observed.text);
    await until(()=>page.evaluate(classifyAndCancelAutoPullInPage),x=>x.kind==='none',8000,'auto-pull-cancel');
    const cancelledNow=[];
    // 可变的 pending 引用：某目标一旦被正面证明取消（可见或 off-page），它已离开抽屉勾选集，
    // 必须停止把这一确切 ID 再并入后续 off-page walk-back 的 unionSelected（否则会虚增计数漂移）。
    let pendingChecked = pendingCheckedId != null ? String(pendingCheckedId) : null;
    for(const id of classified.productIds) {
        const snap=await drawer(); const card=snap.cards.find(c=>c.id===id);
        if(!card){
          // S21: not visible on the current page is NOT proof of "not selected". Only a
          // positive same-epoch batch membership + trusted numeric position allows the
          // bounded native walk-back deselect; every unproven case still throws the
          // original auto-pull-product-not-visible stop (never swallowed, never guessed
          // from a smaller footer count).
          await deselectAutoPullProductOffPage(id,pendingChecked);
        } else if(card.checked===true) {
          // Single native deselect toggle, then a bounded FRESH re-read on the latest
          // node. Pending is still pending (never re-clicked); only a confirmed
          // unchecked/absent card is accepted, otherwise this is a hard stop.
          const matches=snap.cards.filter(c=>String(c.id)===String(id));
          if(matches.length!==1||matches[0].checked!==true) throw new Error('auto-pull-cancel-target-not-uniquely-checked:'+id);
          if(!Number.isInteger(snap.selectedCount)||!Number.isInteger(snap.remainingCapacity)) throw new Error('auto-pull-cancel-footer-state-unknown:'+id);
          const beforeCount=snap.selectedCount, beforeCapacity=snap.remainingCapacity;
          const activeBefore=(snap.activeTabs||[]).map(t=>String(t));
          await page.evaluate(deselectNativeCardInPage,id);
          try {
            await until(async()=>{
              const s=await page.evaluate(drawerSnapshotInPage);
              if(!s||!s.ok) throw new Error('product-drawer-not-unique');
              const c=s.cards.find(x=>String(x.id)===id);
              const tabs=(s.activeTabs||[]).map(t=>String(t));
              const categoryKept=activeBefore.every(t=>tabs.includes(t));
              // 正面证明：唯一目标明确 checked FALSE、footer 恰好 -1、remainingCapacity 不变、当前类别仍 active。
              return { done: !!c && c.checked===false && s.selectedCount===beforeCount-1 && s.remainingCapacity===beforeCapacity && categoryKept===true };
            },x=>x.done===true,nativeTimeoutMs,'auto-pull-deselect-fresh-readback');
          } catch(_) { throw new Error('auto-pull-product-still-selected:'+id); }
          // S25：本单件可见目标已正面证明取消，进入下一目标前**只**剔除这一确切 ID 的当前逻辑
          // 选中/出处，使后续 off-page walk-back 的 unionSelected 读到"当前已证明集合"。旧代码
          // 整个循环结束后才同步（见下），令 off-page 严格 footer 证明看到 stale 逻辑数（如 22）
          // vs 实际 footer（如 20）而误报 current-product-page-footer-capacity-drift 真停。
          dayState.lastSelected=(dayState.lastSelected||[]).map(String).filter(x=>x!==String(id));
          selectedPositions.delete(String(id));
        } else {
          // 未勾选/未知/歧义的可见目标绝不当作取消：硬停，绝不剔除、绝不计数、绝不提交、绝不假成功。
          throw new Error('auto-pull-cancel-target-state-unconfirmed:'+id);
        }
        if(pendingChecked!=null && pendingChecked===String(id)) pendingChecked=null;
        attemptedSet.add(id);
        autoPullExcluded.add(String(id));
        dayState.autoPullExcluded=[...autoPullExcluded];
        cancelledNow.push(String(id));
        dayState.attempted=[...attemptedSet];dayState.hints=hints;await persist(dayState);
    }
    // The exact cancelled ids leave the real logical selection set (the host re-syncs its
    // selectedIds from dayState.lastSelected right after this returns); every other selected
    // id is preserved so the run can top the batch back up to 30 and submit again.
    const cancelledSet=new Set(cancelledNow);
    if((dayState.lastSelected||[]).some(x=>cancelledSet.has(String(x)))){
      dayState.lastSelected=(dayState.lastSelected||[]).filter(x=>!cancelledSet.has(String(x)));
      for(const cid of cancelledNow)selectedPositions.delete(cid);
    }
    dayState.attempted=[...attemptedSet];dayState.hints=hints;await persist(dayState);
    return {kind:'cancelled',productIds:classified.productIds};
  }
  // position (optional): the caller's SAME-ROUND strict page proof for this candidate
  // ({epoch,cat:'全部',page} from the settled observed numeric page). It is recorded in the
  // private epoch ledger BEFORE the select click — never derived from cursor/hints old
  // values — so a later auto-pull dialog naming this product can be walked back to it.
  async function selectCard(card, selectedList, position) {
    const id=String(card.id||'');
    if(!/^\d{15,20}$/.test(id))return {selected:false,reason:'product-id-unknown'};
    const parsed=wf.parseProductCard(card);
    hints[id]=wf.mergeCardHints(hints, [parsed])[id];
    // allowAttemptedReuse：目录耗尽后的复扫，允许勾选已 attempted 但未发布的商品（不清空 attempted 账本）。
    const retryScanIds=pickerRunContext?.retryScanIds;
    if(parsed.reviewFailed||!parsed.selectable||publishedIds.has(id)||autoPullExcluded.has(id)
      ||(attemptedSet.has(id)&&(!retryScanIds||retryScanIds.has(id))))return {selected:false,reason:parsed.reviewFailed?'review-failed':'not-eligible'};
    // An ID may be retried across scans, once per scan. Auto-pull cancellations must
    // not cause the same row to look like a replacement on every pass of this page.
    attemptedInDraft.add(id);
    attemptedSet.add(id);
    dayState.attempted=[...attemptedSet];dayState.hints=hints;dayState.cursor={...dayState.cursor,seenProductIds:[...new Set([...(dayState.cursor.seenProductIds||[]),id])]};
    await persist(dayState);
    const before=await drawer();
    const existing=before.cards.find(c=>c.id===id);
    if(!existing)throw new Error('candidate-disappeared-before-selection:'+id);
    if(existing.checked===true)return {selected:true,alreadyChecked:true};
    if(existing.checked!==false||existing.checkboxCount!==1)throw new Error('native-checkbox-state-unknown:'+id);
    if(position&&position.epoch===pickerEpoch){
      if(position.native===true&&isNativeScrollCategory(position.cat)&&catalogTabForCategory(position.cat)===position.tab){
        // S23: native provenance = observed category + tab ONLY, never a numeric page.
        selectedPositions.set(id,{epoch:pickerEpoch,cat:position.cat,tab:position.tab,native:true});
      } else if(position.cat==='全部'&&Number.isInteger(position.page)&&position.page>=1){
        selectedPositions.set(id,{epoch:pickerEpoch,cat:'全部',page:position.page});
      }
    }
    await page.evaluate(selectNativeCardInPage,id);
    const auto=await cancelAutoPull(id);
    if(auto.kind==='cancelled'&&auto.productIds.includes(id)) {
      selectedPositions.delete(id);
      const skipped=await drawer();
      if(skipped.cards.find(c=>String(c.id)===id)?.checked===true)throw new Error('auto-pull-product-still-selected:'+id);
      return {selected:false,skippedAutoPull:true};
    }
    // Bounded FRESH re-read on the latest node before treating the selection as
    // real: a controlled checkbox may land after this evaluate, and the original
    // input/card may be re-rendered into a replacement node. drawerSnapshot is
    // re-queried every poll so no stale reference is trusted. No second click is
    // issued while pending. A timeout, a missing target id, a non-unique drawer or a
    // footer count that is not a positive integer is a hard stop, never a success.
    try {
      await until(async()=>{
        const s=await page.evaluate(drawerSnapshotInPage);
        if(!s||!s.ok) return {settled:false};
        const c=s.cards.find(x=>String(x.id)===id);
        return {settled: !!c && c.checked===true && Number.isInteger(s.selectedCount) && s.selectedCount>=1};
      },x=>x.settled===true,nativeTimeoutMs,'native-checkbox-fresh-readback');
    } catch(_) { throw new Error('native-checkbox-readback-failed:'+id); }
    // Ids cancelled by THIS select's auto-pull dialog leave the logical selection even when
    // the stale host list still carries them; every other previously selected id is kept.
    const cancelledNow=new Set(auto&&auto.kind==='cancelled'?(auto.productIds||[]).map(String):[]);
    dayState.lastSelected=[...(selectedList||[]).map(String).filter(x=>!cancelledNow.has(x)),id];dayState.hints=hints;await persist(dayState);
    return {selected:true};
  }
  async function browseProducts(input) {
    try {
      return await browsePicker(input);
    } catch (error) {
      if (error.message !== 'numeric-empty-picker-reset-to-first-page'
        || input.selectedIds?.length || dayState.lastSelected.length) throw error;
      // Restart once. Keep all attempted and published IDs and recheck page one
      // before changing the durable cursor. The first enumeration has detached.
      return browsePicker({ ...input, categories: ['全部'] }, true);
    }
  }
  async function browsePicker(input, verifiedReset = false) {
    assertPreparationDay();
    // Best-effort passive listener registration before any drawer/category/scroll
    // action. Native categories hard-require it inside switchCategory; the numeric
    // category never depends on it, so pages without .on stay fully supported.
    transport.attach();
    try {
    // Repair opens a fresh picker on the same draft. Keep the rescan policy and
    // its tried IDs across those openings so a replacement can come from an
    // older failed run, while an ID already tried in this draft stays excluded.
    if(input.allowAttemptedReuse===true)reusePriorAttempts=true;
    const ordered=input.categories||wf.CATEGORY_TAB_ORDER;
    if(input.resetCursor===true&&!verifiedReset){
      // 复扫：重置分页游标到首类目第 1 页；保留 seenProductIds，绝不清空 attempted。
      dayState.cursor={
        category:ordered[0], page:1, nativeEof:false,
        seenProductIds:[...new Set((dayState.cursor&&dayState.cursor.seenProductIds)||[])],
      };
      dayState.category=ordered[0]; dayState.page=1; await persist(dayState);
    }
    let snap;
    try { snap=await drawer(); } catch (_) { snap=await openPicker(); }
    let selectedIds=(input.selectedIds||[]).map(String);
    const baseSelectedCount=selectedIds.length;
    const expectedCapacity=Number(input.needed==null?productsPerPlan-baseSelectedCount:input.needed);
    if(!Number.isInteger(expectedCapacity)||expectedCapacity<1||expectedCapacity>30||baseSelectedCount+expectedCapacity!==productsPerPlan)throw new Error('picker-remaining-capacity-does-not-match-plan');
    if(expectedCapacity!==productsPerPlan-baseSelectedCount||!pickerBatchStateMatches(snap,baseSelectedCount,0))throw new Error('picker-initial-batch-count-or-capacity-mismatch');
    const visibleChecked=snap.cards.filter(c=>c.checked===true&&c.id).map(c=>String(c.id));
    if(visibleChecked.some(id=>!selectedIds.includes(id)))throw new Error('restored-selection-does-not-match-persisted-state');
    // S21: one browseProducts run is one picker epoch. Position entries only ever live for
    // the epoch that recorded them; a restored base selection legitimately carries NO
    // position (it was not proven in this epoch) and can never be walked back to.
    pickerEpoch+=1;
    selectedPositions.clear();
    pickerRunContext={baseSelectedCount,expectedCapacity,retryScanIds:reusePriorAttempts?attemptedInDraft:null};
    dayState.lastSelected=selectedIds.slice();
    // Reaching the final page is a navigation fact. A forward-only repair
    // can leave eligible cards on previous pages. Remember those for the
    // next fresh draft; never treat a page visit as an attempt on every ID.
    let lastPageReached=false, endPage=null;
    const noteCatalogEnd=pageNumber=>{lastPageReached=true;endPage=pageNumber;};
    const remaining=dayState.catalogRemaining ||= {};
    const untried=id=>!attemptedSet.has(id)&&!publishedIds.has(id)
      &&!autoPullExcluded.has(id)&&!selectedIds.includes(id);
    const unfinishedPages=()=>Object.entries(remaining)
      .filter(([,ids])=>ids.some(untried)).map(([n])=>Number(n));
    const confirmCatalogEnd=()=>{
      if(lastPageReached && ctx.onCatalogEnd && !unfinishedPages().length)ctx.onCatalogEnd(endPage);
    };
    let nativeForwardObserved=false;
    let cat=dayState.cursor&&ordered.includes(dayState.cursor.category)?dayState.cursor.category:ordered[0];
    let categoryIndex=Math.max(0,ordered.indexOf(cat));
    let pageNo=1;
    if(verifiedReset){
      await settleProductPage({cat, native:false, pageNo:1, selectedIds, baseSelectedCount});
      // A replacement batch must get past its previous page. In that case
      // restore the saved cursor through observed steps and keep the forward floor.
      if(!input.requireNextPage){
        dayState.cursor={...dayState.cursor, category:cat, page:1, nativeEof:false};
        dayState.category=cat;
        dayState.page=1;
        await persist(dayState);
      }
    }
    // resetCursor 时强制 switchCategory：抽屉可能仍停在旧页码，仅改 cursor 不会回到第 1 页。
    if((input.resetCursor===true&&!verifiedReset)||!categoryIsActive(snap,cat)){snap=await switchCategory(cat);pageNo=1;}
    if(!isNativeScrollCategory(cat)&&dayState.cursor&&Number.isInteger(dayState.cursor.page)&&dayState.cursor.page>1) {
      // A reopened All picker can retain its last page. Use the observed
      // position only inside the already recorded range; never skip new pages.
      const savedPage=dayState.cursor.page;
      const resumePage=cat==='全部' && !input.requireNextPage && !baseSelectedCount && !input.wholeBatchCursor
        ? Math.min(savedPage,...unfinishedPages()) : savedPage;
      const pagination=(await observe())?.pagination;
      if(pagination?.modalPresent===true && pagination.inProductModal===true
        && Number.isInteger(pagination.currentPage) && pagination.currentPage>1){
        pageNo=pagination.currentPage;
        await settleProductPage({cat,native:false,pageNo,selectedIds,baseSelectedCount});
        while(pageNo>resumePage){
          assertPreparationDay();
          pageNo=await stepAllNumericPrev({selectedIds,baseSelectedCount},pageNo);
        }
      }
      while(pageNo<resumePage){const restored=await changePage({cat,native:isNativeScrollCategory(cat),selectedIds,baseSelectedCount,expectedCapacity});if(!restored.confirmed||restored.observedPage!==pageNo+1)throw new Error('cursor-restore-page-unconfirmed');pageNo=restored.observedPage;}
      if(resumePage<savedPage){
        await settleProductPage({cat,native:false,pageNo:resumePage,selectedIds,baseSelectedCount});
        dayState.cursor={...dayState.cursor,page:resumePage};
        dayState.page=resumePage;
        await persist(dayState);
      }
    }
    // A repair round must really BROWSE FROM THE NEXT PAGE, not just carry a flag: when the
    // caller requires forward progress on the SAME numeric category, the first page this run
    // is allowed to SCAN is cursor.page+1. It is reached with the ordinary observed page
    // step; a pagination boundary simply ends this category (the following category switch
    // is itself the forward proof). The flag is therefore wired into the actual browse, not
    // only into a final post-hoc check.
    const requireForward=input.requireNextPage===true;
    const cursorCategoryAtStart=String((dayState.cursor&&dayState.cursor.category)||'');
    let forwardFloor=(requireForward&&!isNativeScrollCategory(cat)&&dayState.cursor&&Number.isInteger(dayState.cursor.page)&&dayState.cursor.page>=1)?dayState.cursor.page+1:1;
    for(;categoryIndex<ordered.length;categoryIndex++) {
      cat=ordered[categoryIndex];
      const native=isNativeScrollCategory(cat);
      const tab=native?catalogTabForCategory(cat):null;
      if(native&&!tab)throw new Error('native-category-tab-unknown:'+cat);
      let nativeAdvances=0;
      // The next-page floor belongs ONLY to the category the cursor was left on; a
      // different category starts at its own page 1 by definition.
      if(String(cat)!==cursorCategoryAtStart)forwardFloor=1;
      if(categoryIndex!==Math.max(0,ordered.indexOf(dayState.cursor&&dayState.cursor.category))) { snap=await switchCategory(cat);pageNo=1; }
      else {
        if(!categoryIsActive(snap,cat))snap=await switchCategory(cat);
      }
      for(;;) {
        assertPreparationDay();
        // Execute the forward requirement as real browsing: step over the already-exhausted
        // page(s) before scanning. A boundary here is an honest end of this category.
        if(!native&&pageNo<forwardFloor){
          const advanced=await changePage({cat,native,selectedIds,baseSelectedCount,expectedCapacity});
          if(advanced&&advanced.boundary===true){
            if(cat==='全部')noteCatalogEnd(advanced.currentPage ?? pageNo);
            forwardFloor=1;
            break;
          }
          if(!advanced.confirmed||advanced.observedPage!==pageNo+1)throw new Error('repair-forward-page-unconfirmed');
          pageNo=advanced.observedPage;
          continue;
        }
        // Bounded read-only settle first: a transient empty/duplicate DOM right after an open,
        // category switch or page advance must be given a chance to become a real complete unique
        // valid list before we act; genuine identity drift stops immediately. No tab re-click, no
        // picker re-open, no checkbox/batch/header re-do happens here.
        const settledPage=await settleProductPage({cat,native,tab,pageNo,selectedIds,baseSelectedCount});
        snap=settledPage.snap;
        if (cat==='全部' && ctx.onCatalogEnd && !lastPageReached) {
          const pg=settledPage.pagination;
          const knownEnd=pg?.currentPage===pageNo && (pg.pageCount===pageNo || pg.items?.some(item=>item.kind==='next' && item.disabled===true));
          const pager=knownEnd ? null : await page.evaluate(numericPickerPagingInPage,{
            mode:'read',expectedCurrentPage:pageNo,expectedSelectedCount:snap.selectedCount,
            expectedCapacity:snap.remainingCapacity,selectedIds,accountId,
          });
          if (knownEnd || (pager?.ok && pager.nextDisabled===true)) noteCatalogEnd(pageNo);
        }
        if(cat==='全部' && !native){
          // Replace stale candidates with this page's live eligibility.
          remaining[pageNo]=snap.cards.filter(card=>{
            const parsed=wf.parseProductCard(card);
            return parsed.selectable && !parsed.reviewFailed && untried(String(card.id));
          }).map(card=>String(card.id));
        }
        const cardIds=snap.cards.map(c=>c.id).filter(Boolean);
        if(native&&settledPage.empty)break;
        if(native){
          // page:1 is a neutral legacy schema value only; an observed numeric pager
          // is never claimed for a native scroll category.
          dayState.category=cat;dayState.page=1;dayState.cursor={category:cat,page:1,seenProductIds:[...new Set([...(dayState.cursor.seenProductIds||[]),...cardIds])]};await persist(dayState);
        } else {
          // Numeric pagination and native scroll stay separate. A numeric cursor may ONLY
          // move on the platform's own observed page: a real category switch resets to
          // page 1, an unchanged page is an id-only update, and any advance must be exactly
          // previous+1 (advanceCatalogCursor). A skipped/rewound/unknown page throws BEFORE
          // the durable cursor is written, so a later resume can never fabricate a page.
          const seenIds=[...new Set([...(dayState.cursor.seenProductIds||[]),...cardIds])];
          const prevCursor={category:dayState.cursor.category,page:dayState.cursor.page,nativeEof:dayState.cursor.nativeEof};
          const prevPage=Number.isInteger(prevCursor.page)?prevCursor.page:1;
          let nextCursor;
          if(String(prevCursor.category)!==String(cat)){
            const sw=wf.advanceCatalogCursor(prevCursor,{kind:'switch',category:cat});
            if(!sw.ok)throw new Error('catalog-cursor-'+sw.reason);
            nextCursor={...sw.cursor,page:pageNo,seenProductIds:seenIds};
          } else if(pageNo===prevPage){
            nextCursor={...prevCursor,category:cat,page:pageNo,seenProductIds:seenIds,nativeEof:false};
          } else {
            const adv=wf.advanceCatalogCursor(prevCursor,{kind:'numeric',observedPage:pageNo,expectedPage:prevPage});
            if(!adv.ok)throw new Error('catalog-cursor-'+adv.reason);
            nextCursor={...adv.cursor,seenProductIds:seenIds};
          }
          dayState.category=cat;dayState.page=pageNo;dayState.cursor=nextCursor;await persist(dayState);
        }
        const chosen=[];
        // S21/S23 position proof for this exact settled page: settleProductPage above has just
        // re-proven account / creation route / unique drawer / active category / complete unique
        // valid card set — for the numeric 全部 also the observed page number, for a native
        // scroll category also the fresh bound catalog chain for its tab — so every candidate
        // on it may carry its provenance into selectCard for the pre-click ledger entry. A
        // native entry never carries a numeric page (it must never masquerade as one); any
        // other non-numeric category passes no position at all and keeps the honest stop.
        const position=native
          ?(tab?{epoch:pickerEpoch,cat,tab,native:true}:null)
          :(cat==='全部'?{epoch:pickerEpoch,cat,page:pageNo}:null);
        const waitForAdvance = requireForward && needsNativeRepairAdvance(
          input.wholeBatchCursor, dayState.cursor, nativeForwardObserved);
        for(const raw of waitForAdvance ? [] : snap.cards) {
          if(selectedIds.length>=productsPerPlan)break;
          const id=String(raw.id);
          if(selectedIds.includes(id)||publishedIds.has(id)||autoPullExcluded.has(id)
            ||(attemptedSet.has(id)&&(!reusePriorAttempts||attemptedInDraft.has(id))))continue;
          const current=await drawer();
          const selectedNow=current.cards.filter(c=>c.checked===true&&c.id).map(c=>String(c.id));
          if(selectedNow.some(checkedId=>!selectedIds.includes(checkedId)))throw new Error('visible-selection-drift-from-persisted-ids');
          const result=await selectCard(raw,selectedIds,position);
          if(result.selected){
            chosen.push(String(raw.id));
            // Adopt selectCard's committed logical selection (it already excluded any id an
            // auto-pull cancel proved deselected); the alreadyChecked defensive path keeps its
            // old semantics by appending an id that is genuinely checked but not yet listed.
            selectedIds=dayState.lastSelected.slice();
            if(!selectedIds.includes(String(raw.id))){selectedIds.push(String(raw.id));dayState.lastSelected=selectedIds.slice();}
            await persist(dayState);
          }
          if(result.skippedAutoPull){
            selectedIds=dayState.lastSelected.slice();
            await input.onProgress({...dayState,lastSelected:selectedIds,hints,attempted:[...attemptedSet],cursor:dayState.cursor});
            continue;
          }
          selectedIds=dayState.lastSelected.slice();
          await input.onProgress({...dayState,lastSelected:selectedIds,hints,attempted:[...attemptedSet],cursor:dayState.cursor});
        }
        const latest=await drawer();
        if(!pickerBatchStateMatches(latest,baseSelectedCount,selectedIds.length-baseSelectedCount))throw new Error('picker-footer-count-drift');
        if(latest.cards.filter(c=>c.checked===true&&c.id).some(c=>!selectedIds.includes(String(c.id))))throw new Error('picker-visible-selection-drift');
        if(selectedIds.length>=productsPerPlan){
          const submit=await commitPicker({baseSelectedCount,expectedCapacity});
          if(submit&&submit.submitted===true){
            confirmCatalogEnd();
            return {ok:true,selectedIds:selectedIds.slice(0,productsPerPlan),hints,attempted:[...attemptedSet],cursor:dayState.cursor,nativeForwardObserved};
          }
          const cancelled=new Set((submit&&submit.productIds||[]).map(String));
          if(!submit||submit.autoPullCancelled!==true||!cancelled.size||[...cancelled].some(id=>!selectedIds.includes(id)))throw new Error('picker-submit-result-unknown');
          selectedIds=selectedIds.filter(id=>!cancelled.has(id));
          if(selectedIds.length<baseSelectedCount||selectedIds.length>=productsPerPlan)throw new Error('auto-pull-deselection-count-invalid');
          dayState.lastSelected=selectedIds.slice();dayState.attempted=[...attemptedSet];dayState.hints=hints;await persist(dayState);
          await input.onProgress({...dayState,lastSelected:selectedIds,hints,attempted:[...attemptedSet],cursor:dayState.cursor});
          // A submit-time auto-pull cancellation invalidates only its identified
          // candidates. Re-scan this exact live page before advancing: an
          // unattempted usable replacement may already be visible here. Each
          // candidate is marked attempted before selection, so restarting this
          // bounded page loop cannot retry the canceled row indefinitely.
          const afterCancel=await drawer();
          const currentBatchCount=selectedIds.length-baseSelectedCount;
          if(!pickerBatchStateMatches(afterCancel,baseSelectedCount,currentBatchCount))throw new Error('auto-pull-backfill-footer-count-unknown');
          const hasCurrentPageReplacement=afterCancel.cards.some(card=>{
            const id=String(card.id||'');
            const retryScanIds=pickerRunContext?.retryScanIds;
            if(!/^\d{15,20}$/.test(id)||selectedIds.includes(id)||publishedIds.has(id)||autoPullExcluded.has(id))return false;
            if(attemptedSet.has(id)&&(!retryScanIds||retryScanIds.has(id)))return false;
            const parsed=wf.parseProductCard(card);
            return parsed.selectable&&!parsed.reviewFailed;
          });
          if(hasCurrentPageReplacement)continue;
        }
        if(native){
          let adv;
          try {
            adv=await nativeAdvance(tab);
          } catch (error) {
            // 无进展/滚动卡住：只结束本原生类目，转入下一类目或「全部」。
            // 绝不能冒泡成 scheduled-run-exception 把整店选品停死（2026-11-23 publish47）。
            const msg=String((error&&error.message)||error);
            if(/native-catalog-no-progress|native-scroll-step-failed|native-scroll-root/.test(msg)){
              dayState.cursor=nativeAdvanceCursor(dayState.cursor,cat,'budget',nativeAdvances);
              await persist(dayState);
              break;
            }
            throw error;
          }
          if(adv.eof){
            // 真实 EOF：transport 已证明本类目 hasMore=false 且累计 id 全部落到 DOM。诚实耗尽。
            dayState.cursor=nativeAdvanceCursor(dayState.cursor,cat,'eof',nativeAdvances);
            await persist(dayState);
            break;
          }
          nativeAdvances++;
          if(cat===cursorCategoryAtStart)nativeForwardObserved=true;
          // 有界推进预算用尽 ≠ 诚实 EOF：只停止本类目并转入下一个类目（绝不硬抛
          // scheduled-run-exception 把整店卡死，也绝不放宽 nativeAdvance 内部的无进展/transport
          // 异常硬判据、绝不重复发布）。cursor 显式清除可能残留的 nativeEof（预算耗尽不是 EOF），
          // 常量刻意保持 40，不盲目抬高。
          dayState.cursor=nativeAdvanceCursor(dayState.cursor,cat,'budget',nativeAdvances);
          await persist(dayState);
          if(nativeAdvances>=NATIVE_SCROLL_MAX_ADVANCES)break;
          continue;
        }
        const advanced=await changePage({cat,native,selectedIds,baseSelectedCount,expectedCapacity});
        if(advanced&&advanced.boundary===true){
          if(cat==='全部')noteCatalogEnd(advanced.currentPage ?? pageNo);
          break;
        }
        if(!advanced.confirmed||advanced.observedPage!==pageNo+1)throw new Error('page-advance-unconfirmed-before-cursor-write');
        pageNo=advanced.observedPage;
      }
    }
    // Keep the picker epoch alive while confirming a short batch. Auto-pull conflicts
    // may refer to selections on earlier pages and need the original verified positions.
    while(lastPageReached&&selectedIds.length>baseSelectedCount&&selectedIds.length<productsPerPlan){
      const previousCount=selectedIds.length;
      const submitted=await commitPicker({baseSelectedCount,expectedCapacity:previousCount-baseSelectedCount,allowPartial:true});
      if(submitted.submitted===true){
        confirmCatalogEnd();
        return {ok:true,catalogExhaustedPartial:true,lastPageReached:true,selectedIds,hints,attempted:[...attemptedSet],cursor:dayState.cursor,nativeForwardObserved};
      }
      selectedIds=dayState.lastSelected.slice();
      if(!submitted.autoPullCancelled||selectedIds.length<baseSelectedCount||selectedIds.length>=previousCount){
        throw new Error('picker-partial-submit-result-unknown');
      }
      await input.onProgress({...dayState,lastSelected:selectedIds,hints,attempted:[...attemptedSet],cursor:dayState.cursor});
    }
    // 不足 20 且「全部」没到真正最后一页：不能当成目录耗尽。
    if(selectedIds.length<20&&lastPageReached!==true){
      return {ok:false,reason:'below-20-last-page-not-reached',lastPageReached:false,selectedIds,hints,attempted:[...attemptedSet],cursor:dayState.cursor};
    }
    confirmCatalogEnd();
    return {ok:false,reason:'catalog-exhausted-or-safe-pagination-boundary',lastPageReached,selectedIds,hints,attempted:[...attemptedSet],cursor:dayState.cursor};
    } finally { pickerRunContext=null;selectedPositions.clear();transport.detach(); }
  }
  async function commitPicker({baseSelectedCount=0,expectedCapacity=productsPerPlan,allowPartial=false}={}) {
    const snap=await drawer();
    const n=dayState.lastSelected.length;
    const uniq=new Set(dayState.lastSelected.map(String)).size;
    if(allowPartial===true){
      // 目录耗尽：允许少于计划目标；footer 分母仍为 30（remainingCapacity 字段实为上限）。
      if(!Number.isInteger(expectedCapacity)||expectedCapacity<1||baseSelectedCount+expectedCapacity>=productsPerPlan)throw new Error('picker-partial-capacity-invalid');
      if(n!==baseSelectedCount+expectedCapacity||uniq!==n)throw new Error('picker-partial-selection-count-mismatch');
      if(!pickerBatchStateMatches(snap,baseSelectedCount,expectedCapacity))throw new Error('picker-partial-batch-state-mismatch');
    }else if(!pickerBatchStateMatches(snap,baseSelectedCount,expectedCapacity)||baseSelectedCount+expectedCapacity!==productsPerPlan||n!==productsPerPlan||uniq!==productsPerPlan){
      throw new Error('picker-selection-not-exactly-'+productsPerPlan);
    }
    const selected=dayState.lastSelected.map(String);
    const obs=await observe();const next=obs.elements.filter(e=>e.text==='下一步'&&e.tag==='BUTTON');
    if(next.length!==1)throw new Error('product-picker-next-button-not-unique');
    await page.evaluate(guard.actionApply,{observation:obs.observation,index:next[0].index,op:'click',expectedText:'下一步'});
    const result=await until(async()=>({auto:await page.evaluate(classifyAndCancelAutoPullInPage),drawer:await page.evaluate(drawerSnapshotInPage),table:await page.evaluate(readMainTableInPage)}),x=>x.auto.kind!=='none'||(!x.drawer.ok&&x.table.ok),15000,'picker-submit-or-auto-pull');
    if(result.auto.kind==='unknown')throw new Error(result.auto.reason||'auto-pull-dialog-unknown-after-submit');
    if(result.auto.kind==='observed') {
      const auto=await cancelAutoPull();
      if(auto.kind!=='cancelled'||!auto.productIds.length)throw new Error('auto-pull-cancel-not-confirmed-after-submit');
      const toRemove=new Set(auto.productIds.map(String));
      if([...toRemove].some(id=>!selected.includes(id)))throw new Error('auto-pull-id-not-in-submitted-selection');
      const remaining=selected.filter(id=>!toRemove.has(id));
      if(dayState.lastSelected.some(id=>!selected.includes(String(id))))throw new Error('picker-logical-selection-drift');
      dayState.lastSelected=remaining;dayState.attempted=[...attemptedSet];await persist(dayState);
      return {submitted:false,autoPullCancelled:true,productIds:[...toRemove]};
    }
    await guidancePhase();
    return {submitted:true,productIds:selected};
  }
  async function readMainTable() {
    const r=await page.evaluate(readMainTableInPage);if(!r.ok)throw new Error(r.reason);return r.rows;
  }
  // Bounded, PASSIVE stability read of the CURRENT 30 rows. The platform can raise a
  // per-row 广告审核不通过 (or a duplicate marker) seconds after the first ready read;
  // only two CONSECUTIVE identical row signatures held for the stability window count
  // as settled. It performs zero clicks/scrolls/writes and never turns a timeout into
  // "no review failure": an unstable window returns stable:false with the last rows so
  // the caller's existing readiness gate stops honestly.
  async function awaitMainTableStable({capacity}={}) {
    const cap = Number.isInteger(capacity) ? capacity : productsPerPlan;
    const windowMs = Number.isInteger(ctx.reviewStableMs) && ctx.reviewStableMs > 0 ? ctx.reviewStableMs : 2500;
    const sigOf = rows => rows.map(r => [r.productId, r.manualAccounts, r.manualEvidence === true ? 1 : r.manualEvidence === false ? 0 : 'u', r.autoPullOnly === true ? 1 : 0, r.reviewFailed === true ? 1 : 0, r.alreadyPlanned === true ? 1 : 0].join(':')).join('|');
    const deadline = Date.now() + windowMs + 6000;
    let lastRows = [];
    let prevSig = null;
    let reads = 0;
    let sigSince = null;
    while (Date.now() < deadline) {
      let rows;
      try {
        rows = await readMainTable();
      } catch (e) {
        // 2026-11-22：账号抽屉未关时主表可能读成 creation-table-not-unique-or-empty；
        // 稳定读必须返回 ok:false，绝不能把 throw 冒泡成 scheduled-run-exception，
        // 否则整批 unbindable 轮转来不及用 binder 已给出的证据行。
        return {
          ok: false,
          rows: lastRows,
          stableReads: reads,
          stable: false,
          reason: String((e && e.message) || e || 'main-table-read-failed'),
        };
      }
      reads++;
      lastRows = rows;
      const sig = sigOf(rows);
      if (sig !== prevSig) { prevSig = sig; sigSince = Date.now(); }
      if (sig === prevSig && sigSince !== null && Date.now() - sigSince >= windowMs && rows.length === cap) {
        return { ok: true, rows, stableReads: reads, stable: true };
      }
      await sleep(500);
    }
    return { ok: false, rows: lastRows, stableReads: reads, stable: false, reason: 'main-table-not-stable' };
  }
  async function bindAccountsToAllInner({productIds,catalogExhaustedPartial=false}) {
    const ids=(productIds||[]).map(String);
    const partialSize=catalogExhaustedPartial===true&&ids.length>=1&&ids.length<productsPerPlan;
    if((ids.length!==productsPerPlan&&!partialSize)||new Set(ids).size!==ids.length)return {ok:false,reason:partialSize?'product-ids-not-unique':'product-ids-not-exactly-'+productsPerPlan};
    // 2026-11-21 绑定阶段引导浮窗清理：创建页引导（带「跳过/我知道了」）会在绑定抽屉
    // 交互期间弹出/残留，遮住抽屉导致逐商品切换每次都等满 nativeTimeoutMs（30×15s 起）。
    // 绑定开始前先清一次（跳过优先；未持引导则零动作），不改变任何 fail-closed 门。
    try {
      const g = await guidancePhase();
      console.warn('[plan-publisher] bind-guidance handled=' + (g && g.handled === true) + ' flagsSaved=' + (g && g.flagsSaved === true));
    } catch (_) { /* 引导清理失败不阻塞绑定入口（后续 noBlocking 复查仍会 fail-closed） */ }
    try { const sw = await sweepOverlays(page, 3); console.warn('[plan-publisher] bind-start sweep=' + JSON.stringify(sw)); } catch (_) {}
    // Start a NEW evidence epoch for this exact account/batch: any previous panel proof is
    // dropped before a single new read, so nothing from an older batch/authorization leaks.
    bindEvidenceEpoch+=1;
    bindEvidenceScope={epoch:bindEvidenceEpoch,accountId:String(accountId),ids:[...ids]};
    const rows=await readMainTable();
    lastBindMainRows=rows;
    if(rows.length!==ids.length||new Set(rows.map(r=>String(r.productId))).size!==ids.length||rows.some(r=>!ids.includes(String(r.productId))))return {ok:false,reason:'main-table-does-not-match-selected-ids'};
    // R32 min-1: an anchor is any product whose main-table row shows at least 1 manual
    // account bound (1 or 2); the anchor's drawer may confirm 1 or 2 target accounts.
    const anchor=rows.find(r=>Number.isInteger(r.manualAccounts)&&r.manualAccounts>=1);
    // Identity scope: the drawer rows must be a UNIQUE 1-or-2 set. Once this shop's
    // targets are resolved (legacy default, an explicitly configured shop, or an
    // earlier discovery pass) they must be a subset of that frozen set — never a
    // foreign account. While still UNRESOLVED (discovery) any unique 1-or-2 rows are
    // provisionally acceptable; the exact ids are frozen from the settled select-all
    // readback by resolveDiscoveredTargets below and enforced from then on.
    const matchTargets=ids=>{const t=resolvedTargets;return !t||ids.every(id=>t.includes(id));};
    const exactTwo=s=>!!s&&s.ok===true&&Array.isArray(s.rows)&&s.rows.length>=1&&s.rows.length<=2&&s.rows.every(r=>Array.isArray(r.ids)&&r.ids.length===1)&&new Set(s.rows.flatMap(r=>r.ids).map(String)).size===s.rows.length&&matchTargets(s.rows.flatMap(r=>r.ids).map(String));
    // Freeze the shop's OWN bindable accounts ONCE from a positively-settled drawer
    // snapshot: reject an empty drawer (no bindable account) or a malformed id, and
    // adopt the exact unique ids. Idempotent — later rebinding rounds keep the set.
    const resolveDiscoveredTargets=s=>{
      if(resolvedTargets) return {ok:true,boundAccounts:resolvedTargets.slice()};
      const found=[...new Set((((s&&s.rows)||[]).map(r=>(r.ids||[])[0])).filter(Boolean).map(String))];
      if(found.length<1) return {ok:false,reason:'no-bindable-target-accounts-discovered'};
      if(found.length>2) return {ok:false,reason:'too-many-bindable-target-accounts'};
      if(found.some(id=>!/^[0-9A-Za-z_-]{4,32}$/.test(id))) return {ok:false,reason:'discovered-target-id-invalid'};
      resolvedTargets=found;
      return {ok:true,boundAccounts:found.slice()};
    };
    // A real ovui account row may be blocked by its LABEL carrying ovui-checkbox--disabled
    // even while the header itself is enabled and INPUT.disabled reads false. When such an
    // UNSELECTED disabled row is present we reuse the already-bound anchor instead.
    const rowsBlockedUnchecked=s=>!!s&&s.ok===true&&Array.isArray(s.rows)&&s.rows.some(r=>r.checked!==true&&r.labelDisabled===true);
    // Proven batch identity helpers (defined here so reopenBoundAnchor can settle-wait on them):
    // a trustworthy drawer must expose the exact batch panel set for this batch, a SINGLE
    // active product inside it, and a CONSISTENT selection: all-unchecked-0/30, all-checked-k/30
    // (k=1 or 2), or checked-plus-disabled-unchecked at checked-count/30.
    const provePanelSet=s=>{
      if(!s||s.ok!==true) return null;
      if(s.spinnerCount) return null;
      const pidList=Array.isArray(s.panelProductIds)?s.panelProductIds.map(String):[];
      const uniq=[...new Set(pidList)];
      if(pidList.length!==ids.length||uniq.length!==ids.length||!ids.every(id=>uniq.includes(id))) return null;
      if(!Array.isArray(s.activeProductIds)||s.activeProductIds.length!==1) return null;
      const a=String(s.activeProductIds[0]);
      return ids.includes(a)?a:null;
    };
    const panelSetEqualsIds=s=>{
      if(!s||s.ok!==true) return false;
      const pidList=Array.isArray(s.panelProductIds)?s.panelProductIds.map(String):[];
      const uniq=[...new Set(pidList)];
      return pidList.length===ids.length&&uniq.length===ids.length&&ids.every(id=>uniq.includes(id));
    };
    const consistentSelectionState=s=>{
      if(!s||s.ok!==true||s.spinnerCount||!Array.isArray(s.rows)||s.rows.length<1||s.rows.length>2) return false;
      // R33: every displayed row must read a DEFINITE checkbox state (an unknown
      // checkbox — checked neither true nor false — is a hard reject, never treated
      // as unchecked). A settled selection is then any known checked subset 1..2 (the
      // operator permits binding >=1 of the displayed targets, so an ENABLED row left
      // deliberately unchecked is legitimate) as long as the footer 已选 equals the
      // actual checked-row count and the total is 30. 0/30, 1/30 and 2/30 all pass; a
      // fake selected2/footer2, a footer conflict or a mid-toggle unknown never does.
      if(s.rows.some(r=>r.checked!==true&&r.checked!==false)) return false;
      const checkedN=s.rows.filter(r=>r.checked===true).length;
      return s.selectedCount===checkedN&&s.totalCount===30;
    };
    // R63 sanitized footer/row-state diagnostics for the persistent-conflict stops: numeric
    // counts and a phase label only — never row text, account ids, cookie material or URLs.
    // Attached alongside (never replacing) the existing public reason string.
    const footerStateDiag=(s,phase)=>{
      const rows=(s&&Array.isArray(s.rows))?s.rows:null;
      return {
        phase,
        rowCount:rows?rows.length:null,
        knownCheckedCount:rows?rows.filter(r=>r&&r.checked===true).length:null,
        unknownStateCount:rows?rows.filter(r=>!r||(r.checked!==true&&r.checked!==false)).length:null,
        selectedCount:(s&&typeof s.selectedCount==='number')?s.selectedCount:null,
        totalCount:(s&&typeof s.totalCount==='number')?s.totalCount:null,
      };
    };
    // A legitimate reuse target is any product that is itself bound to at least 1 manual
    // account in THIS batch's main table read — not only the first rows.find anchor. This
    // lets a drawer whose active is already a second legitimately-bound product be reused
    // directly.
    const isBoundManual2InBatch=pid=>rows.some(r=>String(r.productId)===String(pid)&&Number.isInteger(r.manualAccounts)&&r.manualAccounts>=1);
    // Record only SETTLED per-product panel evidence (spinner gone). The copy is kept for
    // the failure contract; a spinner/stale panel is never recorded as evidence.
    const notePanelEvidence=s=>{
      if(!s||s.ok!==true)return;
      if(!Array.isArray(s.activeProductIds)||s.activeProductIds.length!==1)return;
      if(s.spinnerCount)return;
      const pid=String(s.activeProductIds[0]);
      const text=(s.rows||[]).map(r=>String(r&&r.text||'')).join(' ').slice(0,400);
      if(text)lastBindPanelEvidence.set(pid,{text,settled:true,epoch:bindEvidenceEpoch,accountId:String(accountId)});
    };
    const tooltipRowSig=s=>JSON.stringify((s&&Array.isArray(s.rows)?s.rows:[]).map(r=>[r&&r.ids,r&&r.checked,r&&r.labelDisabled]));
    // A product is proven DUPLICATE only when EVERY one of its account rows is a disabled
    // label AND that row's own post-hover tooltip carries the exact platform copy. Any
    // enabled row (>=1 usable account) is normal binding, never a duplicate. The identity
    // (unique active panel, exact batch panel set, spinner gone, rows/footer/account ids) is
    // re-proven before AND after each hover, so a stale panel, a residual tooltip, another
    // product's popup or an unknown hover copy can never be recorded as proof.
    async function proveDisabledActivePanelDuplicate(pid){
      // Authorization scope of the hover proof: when the page exposes an absolute URL it
      // must still be THIS account's creation route; a drifted tab can never donate proof.
      try{
        const u=new URL(page.url());
        const aavid=new URLSearchParams(u.search||'').getAll('aavid');
        if(u.origin!=='https://qianchuan.jinritemai.com'||!/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(u.pathname)||aavid.length!==1||aavid[0]!==String(accountId))return {proven:false,reason:'tooltip-page-not-authorized'};
      }catch(_){/* a non-absolute harness URL is not a drift proof */}
      const base=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null);
      if(!base||base.ok!==true||base.spinnerCount!==0||!panelSetEqualsIds(base)||provePanelSet(base)!==String(pid))return {proven:false,reason:'tooltip-panel-identity-unverified'};
      const prow=Array.isArray(base.rows)?base.rows:[];
      if(prow.length<1||prow.length>2)return {proven:false,reason:'tooltip-row-set-unexpected'};
      if(prow.some(r=>!Array.isArray(r.ids)||r.ids.length!==1))return {proven:false,reason:'tooltip-row-account-unknown'};
      if(!prow.every(r=>r.labelDisabled===true))return {proven:false,reason:'tooltip-account-usable'};
      if(base.totalCount!==30||base.selectedCount!==0)return {proven:false,reason:'tooltip-footer-unsettled'};
      const sig0=tooltipRowSig(base),texts=[];
      for(const r of prow){
        const aid=String(r.ids[0]);
        const pre=await page.evaluate(bindingRowTooltipInPage,{mode:'snapshot',productId:String(pid),accountId:aid}).catch(()=>null);
        if(!pre||pre.ok!==true||pre.disabled!==true||pre.tooltipCount!==0)return {proven:false,reason:'tooltip-residual-or-unattributable'};
        const hovered=await page.evaluate(bindingRowTooltipInPage,{mode:'hover',productId:String(pid),accountId:aid}).catch(()=>null);
        if(!hovered||hovered.hovered!==true)return {proven:false,reason:'tooltip-hover-not-confirmed'};
        let read=null;
        try{ read=await until(()=>page.evaluate(bindingRowTooltipInPage,{mode:'read',productId:String(pid),accountId:aid}),x=>!!x&&x.ok===true&&x.present===true&&x.count===1,Math.min(nativeTimeoutMs,3000),'binding-row-tooltip-visible'); }
        catch(_){ read=null; }
        if(!read||read.present!==true||read.count!==1)return {proven:false,reason:'tooltip-not-uniquely-visible'};
        const text=String((read.texts||[]).join(' ')).trim();
        if(!text||!text.includes(wf.ALREADY_PLANNED_MARK))return {proven:false,reason:'tooltip-copy-not-duplicate'};
        const post=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null);
        if(!post||post.ok!==true||post.spinnerCount!==0||!panelSetEqualsIds(post)||provePanelSet(post)!==String(pid)||tooltipRowSig(post)!==sig0||post.selectedCount!==0||post.totalCount!==30)return {proven:false,reason:'tooltip-identity-drift'};
        texts.push(text);
        await page.evaluate(bindingRowTooltipInPage,{mode:'leave',productId:String(pid),accountId:aid}).catch(()=>null);
        const gone=await page.evaluate(bindingRowTooltipInPage,{mode:'snapshot',productId:String(pid),accountId:aid}).catch(()=>null);
        if(!gone||gone.tooltipCount!==0)return {proven:false,reason:'tooltip-residual-after-leave'};
      }
      lastBindPanelEvidence.set(String(pid),{text:texts.join(' ').slice(0,300),settled:true,duplicate:true,accountIds:prow.map(r=>String(r.ids[0])),accountId:String(accountId),epoch:bindEvidenceEpoch});
      return {proven:true,text:texts.join(' ').slice(0,300)};
    }
    async function readDrawer() {
      // R63 bounded PASSIVE settle of the auto-opened drawer (read-only, zero clicks): wait
      // for ok+exactTwo PLUS a consistent selection state before returning a usable snapshot,
      // so a transiently-rendering row/footer no longer becomes a false footer-row-state-conflict
      // at the caller gate. Budget = the configured native timeout (a shorter test override is
      // honored), capped at the pre-existing 10s production window — never a fixed 10s per
      // offline case. The FIRST positively-trusted identity (exact batch panel set, single
      // in-batch active, unique 1..2 row account ids) is FROZEN across the whole poll: unknown
      // or missing rows may still settle, but once a trustworthy identity was observed a later
      // read whose active or account ids switched is never adopted, and the post-timeout
      // fallback read returns null on such drift so the existing caller guards fail closed
      // with their EXACT original reasons.
      const trustedIdentity=s=>!!s&&s.ok===true&&panelSetEqualsIds(s)&&Array.isArray(s.activeProductIds)&&s.activeProductIds.length===1&&ids.some(id=>String(s.activeProductIds[0])===id);
      let frozenActive=null,frozenAccountIds=null;
      const noteIdentity=s=>{
        if(!trustedIdentity(s))return true;
        const a=String(s.activeProductIds[0]);
        if(frozenActive===null)frozenActive=a;else if(frozenActive!==a)return false;
        if(Array.isArray(s.rows)&&s.rows.length>=1&&s.rows.length<=2&&s.rows.every(r=>Array.isArray(r&&r.ids)&&r.ids.length===1)){
          const key=[...new Set(s.rows.map(r=>String(r.ids[0])))].sort().join(',');
          if(key.split(',').length!==s.rows.length)return false;
          if(frozenAccountIds===null)frozenAccountIds=key;else if(frozenAccountIds!==key)return false;
        }
        return true;
      };
      const fresh=()=>page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null);
      // A switched panel keeps the PREVIOUS panel's cached rows/disabled state until its own
      // request lands. Availability may only be judged after the spinner is gone; production
      // additionally requires two CONSECUTIVE identical snapshots (rows checked/disabled state,
      // footer counts, active, spinner) so a stale-cache read can never be taken as settled.
      // The stability gate is opt-in so legacy offline drivers keep their exact cadence.
      const requireStability=ctx.requireDrawerStability===true;
      let prevSig=null;
      const signature=s=>JSON.stringify([s&&s.spinnerCount,s&&s.selectedCount,s&&s.totalCount,s&&s.activeProductIds,(s&&s.rows||[]).map(r=>[r&&r.ids,r&&r.checked,r&&r.labelDisabled]),s&&s.rowSignature]);
      const stable=s=>{ if(!requireStability)return true; const sig=signature(s); const ok=prevSig!==null&&prevSig===sig; prevSig=sig; return ok; };
      const usable=s=>!!s&&s.ok===true&&!s.spinnerCount&&exactTwo(s)&&consistentSelectionState(s);
      try { return await until(fresh,x=>noteIdentity(x)&&usable(x)&&stable(x),Math.min(nativeTimeoutMs,10000),'account-drawer-settled'); }
      catch(_) { const fin=await fresh(); if(!trustedIdentity(fin))return fin; return noteIdentity(fin)?fin:null; }
    }
    async function reopenBoundAnchor() {
      if(!anchor) return null;
      // Cancel the auto-opened unsaved drawer and require POSITIVE closed evidence before
      // opening the anchor management button — never click behind a lingering/unknown overlay.
      await page.evaluate(cancelAutoOpenedDrawerInPage).catch(()=>null);
      // The platform's KNOWN cancel-confirm ("确定要取消选择抖音号吗？ … 再想想 确定") is
      // handled here, after the ordinary 取消: exactly one visible enabled 确定 inside the
      // unique known copy scope, one click, then a separate fresh close proof. An unknown
      // confirm/copy drift aborts with zero further clicks (no force, no disabled edits).
      let cancelConfirmed=false;
      if(ctx.cancelConfirmHandling===true){
        let seen=null;
        try {
          seen=await until(()=>page.evaluate(accountDrawerCancelConfirmInPage,{mode:'snapshot',accountId}),x=>!!x&&x.present===true,1500,'cancel-confirm-settle');
        } catch(_) { seen=null; }
        if(seen&&seen.present===true){
          if(seen.known!==true||seen.count!==1)return null;
          const step=await page.evaluate(accountDrawerCancelConfirmInPage,{mode:'step',accountId}).catch(()=>null);
          if(!step||step.clicked!==true)return null;
          cancelConfirmed=true;
        }
      }
      const closed=async()=>{
        const s=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null);
        if(!s||s.ok!==false||s.count!==0)return false;
        if(ctx.cancelConfirmHandling===true){
          const c=await page.evaluate(accountDrawerCancelConfirmInPage,{mode:'snapshot',accountId}).catch(()=>null);
          if(!c||c.present!==false)return false;
        }
        return true;
      };
      let closedEvid=false;
      try {
        await until(closed,x=>x===true,6000,'auto-drawer-closed');
        closedEvid=true;
      } catch(_) { closedEvid=false; }
      // Timeout / null / unknown / multiple / still-open drawer => zero anchor-open, zero batch.
      if(closedEvid!==true) return null;
      const reopened=await page.evaluate(openAnchorManagementInPage,anchor.productId).catch(()=>null);
      if(!reopened||reopened.ok!==true) return null;
      // Bounded READ-ONLY settle for THIS reopen branch only. The freshly-managed drawer may
      // transiently read not-yet-checked accounts or an active that has not yet fallen back to the
      // requested anchor; wait (no clicks) until it proves the exact batch panel set, the SINGLE active
      // EQUALS the requested anchor, and the 1-or-2 target accounts form a settled known subset
      // (>=1 checked, remaining rows definite unchecked) at footer checked-count/30. Never loop
      // forever or click behind an overlay: on timeout return the last read for the caller guards.
      const settled=s=>!!s&&s.ok===true&&exactTwo(s)&&consistentSelectionState(s)&&Array.isArray(s.rows)&&s.rows.some(r=>r.checked===true)&&s.rows.every(r=>r.checked===true||r.checked===false)&&provePanelSet(s)===String(anchor.productId);
      try { return await until(()=>page.evaluate(bindingDrawerSnapshotInPage),settled,nativeTimeoutMs,'anchor-reopen-settled'); }
      catch(_) { return await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null); }
    }
    // ALL-SUCCESS WITH NO RESULT MODAL: the platform only raises the per-product result popup on a
    // PARTIAL failure. A full-success batch leaves the drawer open with NO popup, so the settled
    // result wait times out. That must NOT be read as success and must NOT bypass any guard: we
    // prove completion by an entirely READ-ONLY UI readback, bounded ordinary .panel navigation
    // across the batch's known unique product ids. Each target must show a settled known subset of the
    // approved target accounts (R33 min-1: >=1 checked, remaining rows definite unchecked — an
    // enabled row left intentionally unbound is legitimate) at footer checked-count/30
    // with the SAME exact batch panel set and a SINGLE active === the target; before
    // every navigation the PREVIOUS active/drawer identity/panel set/accounts/footer are re-read and
    // any blocking overlay census is re-checked. A new/unknown overlay, account drift, unknown row,
    // footer conflict, foreign/duplicate panel, wrong active or a zero-checked selection stops with ZERO
    // acknowledge and ZERO drawer commit — we never click behind an overlay. Only after all products are
    // positively proven do we navigate back to the ORIGINAL captured batchAnchorId, fresh-prove it,
    // and then proceed (still zero ACK) to the normal drawer 确定 + full main-table readback. The
    // empty failedIds is derived from this full batch proof, never from the mere absence of a popup.
    async function proveAllSuccessByPanelNavigation(originalAnchor, mode) {
      const disabledBatch=mode==='disabled';
      const partial=mode==='partial'||disabledBatch;
      const panelIds=[...new Set(ids.map(String))];
      if(panelIds.length!==ids.length) return {ok:false,reason:'batch-result-pending-or-unknown-not-confirmed'};
      const provesTarget=(s,pid)=>!!s&&s.ok===true&&exactTwo(s)&&consistentSelectionState(s)&&s.totalCount===30
        &&Array.isArray(s.rows)&&s.rows.some(r=>r.checked===true)&&s.rows.every(r=>r.checked===true||r.checked===false)&&panelSetEqualsIds(s)&&provePanelSet(s)===String(pid);
      // 严格 partial 口径：一个商品的**明确 0** 只有在同一批商品面板身份、唯一 active=该商品、账号行仍是
      // 本店已发现的 1-2 个目标账号且全部未选、页脚恰为 0/30 时才算成立。缺行/页脚冲突/账号漂移/读不回
      // 一律不算 0（算 unknown，直接停），绝不把"没结果/一直在加载"当成 0。
      const provesZero=(s,pid)=>!!s&&s.ok===true&&exactTwo(s)&&consistentSelectionState(s)&&s.totalCount===30&&s.selectedCount===0
        &&Array.isArray(s.rows)&&s.rows.length>=1&&s.rows.every(r=>r.checked===false)&&panelSetEqualsIds(s)&&provePanelSet(s)===String(pid);
      // 2026-11-22：乘方可选不可绑——部分失败通知关闭后，逐商品回读常见「两行全置灰」。
      // 这不是 unknown，应记入 zeroIds 交给 removal/backfill，否则 batch-result-panel-target-not-verified。
      const provesGrayZero=(s,pid)=>!!s&&s.ok===true&&exactTwo(s)&&panelSetEqualsIds(s)&&provePanelSet(s)===String(pid)
        &&Number(s.selectedCount)===0&&Number(s.totalCount)===30
        &&Array.isArray(s.rows)&&s.rows.length>=1&&s.rows.every(r=>r.checked!==true&&r.labelDisabled===true);
      // 2026-11-22 实机：部分失败后回读某商品可能列出 8 行抖音号（非 exactTwo 的 1-2 目标）。
      // 多行面板仍应核对每行状态。页脚仅在与实际选中数一致时参与证明。
      const provesByFooter=(s,pid)=>!!s&&s.ok===true&&panelSetEqualsIds(s)&&provePanelSet(s)===String(pid)
        &&Number(s.totalCount)===30&&Array.isArray(s.rows)&&s.rows.length>2
        &&s.rows.every(r=>r.checked===true||r.checked===false)
        &&s.rows.filter(r=>r.checked===true).length===s.selectedCount
        &&s.rows.filter(r=>r.checked===true).every(r=>Array.isArray(r.ids)&&r.ids.length===1&&matchTargets(r.ids.map(String)));
      const proves=(s,pid)=>{
        if(disabledBatch) return provesTarget(s,pid)
          || (pid!==originalAnchor && provesZero(s,pid) && s.rows.every(row=>row.labelDisabled===true));
        if(!partial) return provesTarget(s,pid);
        if(provesTarget(s,pid)||provesZero(s,pid)||provesGrayZero(s,pid)) return true;
        return provesByFooter(s,pid);
      };
      const zeroIds=[],boundIds=[];
      const noBlocking=async()=>{ const ov=await page.evaluate(bindingOverlaySnapshotInPage).catch(()=>null); return !!ov&&ov.accountDrawerCount===1&&ov.blockingOverlayPresent===false; };
      // 2026-11-21 阻挡浮窗先清后查：检测到阻挡遮罩时先清一次引导浮窗（跳过优先）再复查；
      // 仍阻挡才 fail-closed 停止（绝不隔遮罩点击任何业务控件）。
      const noBlockingOrClearGuidance=async()=>{
        if(await noBlocking()) return true;
        try { await sweepOverlays(page, 2); } catch (_) {}
        try { await guidancePhase(); } catch (_) {}
        return await noBlocking();
      };
      // The drawer must still be uniquely present and free of any blocking overlay before the very
      // first navigation; if we cannot confirm that, this is still pending/unknown, not success.
      if(!(await noBlockingOrClearGuidance())) return {ok:false,reason:'batch-result-pending-or-unknown-not-confirmed'};
      let prev=null;
      for(const pid of panelIds){
        // Re-check the PREVIOUS verification still holds on a fresh read before moving on, and re-run
        // the blocking-overlay census; a mid-probe popup/drift stops before any further navigation.
        if(prev!==null){
          const re=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null);
          if(!proves(re,prev)) return {ok:false,reason:'batch-result-panel-navigation-prev-drift'};
          if(!(await noBlockingOrClearGuidance())) return {ok:false,reason:'batch-result-panel-navigation-blocking-overlay'};
        }
        let clk=null;
        try { clk=await page.evaluate(selectBindingDrawerPanelInPage,pid); } catch(_) { return {ok:false,reason:'batch-result-panel-navigation-rejected'}; }
        if(!clk||clk.clicked!==true||String(clk.id)!==String(pid)) return {ok:false,reason:'batch-result-panel-navigation-not-confirmed'};
        let fresh=null;
        try { fresh=await until(()=>page.evaluate(bindingDrawerSnapshotInPage), s=>proves(s,pid), nativeTimeoutMs,'batch-result-panel-verified'); }
        catch(_) { fresh=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null); }
        // R128: a target that cannot be positively proven is still the SAME fail-closed stop; only
        // the sanitized numeric footer/row-state of THIS LAST fresh read is attached (never row
        // text, ids, URLs or cookies), so a real run's stop can be told apart from a stale cache.
        if(!proves(fresh,pid)){
          try { console.warn('[plan-publisher] panel-target-not-verified ' + JSON.stringify(footerStateDiag(fresh,'panel-navigation'))); } catch(_){}
          return {ok:false,reason:'batch-result-panel-target-not-verified',diag:footerStateDiag(fresh,'panel-navigation')};
        }
        if(!(await noBlockingOrClearGuidance())) return {ok:false,reason:'batch-result-panel-navigation-blocking-overlay'};
        if(partial){
          const bound=provesTarget(fresh,pid)||(provesByFooter(fresh,pid)&&Number(fresh.selectedCount)>=1);
          (bound?boundIds:zeroIds).push(String(pid));
        }
        prev=pid;
      }
      // All products proven: navigate back to the original batch anchor and fresh-prove it before the commit.
      if(!(await noBlockingOrClearGuidance())) return {ok:false,reason:'batch-result-panel-navigation-blocking-overlay'};
      let back=null;
      try { back=await page.evaluate(selectBindingDrawerPanelInPage,originalAnchor); } catch(_) { return {ok:false,reason:'batch-result-anchor-restore-rejected'}; }
      if(!back||back.clicked!==true||String(back.id)!==String(originalAnchor)) return {ok:false,reason:'batch-result-anchor-restore-not-confirmed'};
      let restored=null;
      try { restored=await until(()=>page.evaluate(bindingDrawerSnapshotInPage), s=>proves(s,originalAnchor), nativeTimeoutMs,'batch-result-anchor-restored'); }
      catch(_) { restored=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null); }
      if(!proves(restored,originalAnchor)) return {ok:false,reason:'batch-result-anchor-restore-not-verified'};
      if(!(await noBlockingOrClearGuidance())) return {ok:false,reason:'batch-result-panel-navigation-blocking-overlay'};
      if(partial&&provesTarget(restored,originalAnchor)&&!boundIds.some(id=>id===String(originalAnchor))) boundIds.push(String(originalAnchor));
      return partial?{ok:true,boundIds,zeroIds}:{ok:true};
    }
    // STEP 1: The picker 下一步 auto-opens the 为商品添加抖音号 drawer. Read the CURRENT
    // drawer FIRST — never force a management-button click while a usable drawer is open,
    // and never click behind an overlay.
    let snap=await readDrawer();
    notePanelEvidence(snap);
    // 2026-11-21 浮窗诊断：抽屉快照不可用（ok:false）时，把当前可见浮层候选
    // （类名片段 + 可见「跳过/我知道了」控件）落到 overlay-diag.log——人工据此
    // 判断是哪类浮窗、为何白名单/引导清理没接住。绝不点任何东西。
    if(!snap||!snap.ok){
      try {
        const diag=await page.evaluate(() => {
          const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none'; };
          const skipBtns = Array.prototype.slice.call(document.querySelectorAll('button, a, [role="button"], span, div'))
            .filter(el => visible(el) && ['跳过', '跳过引导', '我知道了', '知道了'].includes(String(el.textContent || '').replace(/\s+/g, '')))
            .slice(0, 6)
            .map(el => ({ tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0, 90), text: String(el.textContent || '').replace(/\s+/g, ' ').slice(0, 20) }));
          const overlays = Array.prototype.slice.call(document.querySelectorAll('[class*="guide"], [class*="Guide"], [class*="tour"], [class*="Tour"], [class*="modal"], [class*="Modal"], [class*="popup"], [class*="Popup"], [class*="mask"], [class*="Mask"], [class*="drawer"], [class*="Drawer"], [class*="dialog"], [class*="Dialog"]'))
            .filter(el => visible(el) && el.getBoundingClientRect().width > 200 && el.getBoundingClientRect().height > 150)
            .slice(0, 8)
            .map(el => ({ cls: String(el.className || '').slice(0, 110), rect: (r => r.width + 'x' + r.height + '@' + Math.round(r.x) + ',' + Math.round(r.y))(el.getBoundingClientRect()) }));
          return { url: String(location.href).slice(0, 120), skipBtns, overlays };
        });
        fs.writeFileSync(path.join(ROOT, 'overlay-diag.log'),
          new Date().toISOString() + ' snapNotOk=' + JSON.stringify(String(snap && snap.reason || '')).slice(0, 120) + '\n' + JSON.stringify(diag, null, 1) + '\n\n', { flag: 'a' });
        console.warn('[plan-publisher] overlay-diag written (snap not ok)');
      } catch (_) { /* 诊断失败不改变流程 */ }
    }
    // STEP 2 (supplement): with no usable auto drawer but a proven manual2 anchor, cancel the
    // auto-opened unsaved drawer, then uniquely open the anchor's management button.
    let reopenedInStep2=false;
    if(!snap||!snap.ok||!exactTwo(snap)){
      if(anchor){
        snap=await reopenBoundAnchor();
        reopenedInStep2=true;
        if((!snap||!snap.ok||!exactTwo(snap))&&anchor) return {ok:false,reason:'anchor-account-management-button-not-unique'};
      }
    }
    // 2026-11-22：抽屉在但初始 active 不是 exactTwo（0 行 / 8 行等）时，旧逻辑直接
    // account-drawer-does-not-show-exact-two 停死，永远进不了穷举换锚。无主表锚点时放行到
    // 下方 panel walk；有锚点仍要求 reopen 后 exactTwo。
    if(!snap||!snap.ok)return {ok:false,reason:'account-drawer-does-not-show-exact-two-target-accounts'};
    if(anchor&&!exactTwo(snap))return {ok:false,reason:'account-drawer-does-not-show-exact-two-target-accounts'};
    if(exactTwo(snap)&&(snap.totalCount!==30||![0,1,2].includes(snap.selectedCount)))return {ok:false,reason:'account-drawer-selected-count-not-0-1-or-2-of-30'};
    // A LABEL-disabled header, or an unselected LABEL-disabled account row, forbids the
    // header select-all. Reuse the already-bound anchor once (its reopened drawer shows a
    // settled known subset with >=1 checked at footer checked-count/30) instead of clicking;
    // never assume a disabled-row click.
    const blockedHeaderOrRows=s=>s.ok===true&&Array.isArray(s.rows)&&s.rows.some(r=>r.checked!==true&&(s.headerLabelDisabled===true||r.labelDisabled===true));
    // The batch anchor is the product whose drawer is ACTIVE (its accounts get bound by the draft
    // 确定; the batch adds to the other products). It may be the first, the second, or the last product —
    // so it must come from the freshly-read active panel id, never from ids[0]. Before ANY
    // navigation / header / batch the drawer must expose a trustworthy batch panel list whose
    // set is exactly this batch, with a SINGLE active product that belongs to it (provePanelSet is
    // defined above reopenBoundAnchor). The real batch target is ALWAYS the strict object form.
    // 非 exactTwo 初始面板：页脚/行一致门可能不适用，只要 panel 身份可读就进穷举。
    if(exactTwo(snap)&&!consistentSelectionState(snap))return {ok:false,reason:'account-drawer-footer-row-state-conflict',diag:footerStateDiag(snap,'initial-auto-drawer')};
    let batchAnchorId=provePanelSet(snap);
    if(!batchAnchorId)return {ok:false,reason:'account-drawer-panel-identity-unverified'};
    let state=Array.isArray(snap.rows)?snap.rows.map(r=>r.checked):[];
    // settled-checked (R33): at least one row actually checked and every row reads a
    // definite state (checked, or unchecked whether LABEL-disabled or an enabled target
    // left intentionally unbound — the approved min-1 subset)
    const settledChecked=s=>Array.isArray(s.rows)&&s.rows.length>=1&&s.rows.some(r=>r.checked===true)&&s.rows.every(r=>r.checked===true||r.checked===false);
    let fullyChecked=settledChecked(snap);
    if(fullyChecked){
      // The auto/current drawer already shows its 1-or-2 available target accounts CHECKED
      // at footer checked-count/30 on its ACTIVE
      // product. Reuse that product directly as the batch anchor with ZERO cancel/reopen/header —
      // but ONLY when the active product is itself a legitimately-bound manual2 inside this batch.
      // It need NOT be the first rows.find manual2; a second (or last) bound product's active is a
      // valid batch scope, so do not require every initial active to equal the first anchor.
      if(!isBoundManual2InBatch(batchAnchorId))return {ok:false,reason:'account-drawer-active-anchor-not-bound-manual2'};
    } else if(anchor&&!reopenedInStep2&&(blockedHeaderOrRows(snap)||(String(batchAnchorId)!==String(anchor.productId)&&!isBoundManual2InBatch(batchAnchorId)))){
      // A known manual2 anchor exists and the current 0/30 drawer must NOT be header-clicked here:
      // either its header/rows are LABEL-disabled, OR its ACTIVE product is a different, not-yet-
      // bound product (e.g. a freshly backfilled supplement whose own accounts are unbound). Reuse
      // the already-bound anchor regardless: cancel → positive-closed → uniquely open the anchor's
      // management → settle (read-only) to the proven drawer whose unique active EQUALS that
      // requested management product and whose 1-or-2 target rows are a settled known subset
      // (>=1 checked, remaining rows definite unchecked) at footer checked-count/30. ZERO extra
      // header click. Only THIS reopen-management path
      // requires active === the requested management product. (When the current active is itself the
      // anchor or another bound manual2 and is unblocked, fall through and header it directly.)
      snap=await reopenBoundAnchor();
      if(!snap||!snap.ok||!exactTwo(snap))return {ok:false,reason:rowsBlockedUnchecked(snap)?'native-account-rows-label-disabled':'native-account-header-select-all-disabled'};
      if(!consistentSelectionState(snap))return {ok:false,reason:'account-drawer-footer-row-state-conflict',diag:footerStateDiag(snap,'reopened-anchor')};
      const reopenedAnchor=provePanelSet(snap);
      if(!reopenedAnchor)return {ok:false,reason:'anchor-account-panel-identity-unverified'};
      if(String(reopenedAnchor)!==String(anchor.productId))return {ok:false,reason:'anchor-active-management-product-mismatch'};
      state=snap.rows.map(r=>r.checked);
      fullyChecked=settledChecked(snap);
      if(!fullyChecked&&(snap.headerLabelDisabled===true||rowsBlockedUnchecked(snap)))return {ok:false,reason:'native-account-header-select-all-disabled'};
      batchAnchorId=reopenedAnchor;
    } else if(!anchor&&(blockedHeaderOrRows(snap)||!exactTwo(snap))){
      // NO bound anchor exists and the current active is unusable (header/rows disabled, OR not
      // exactTwo — e.g. 0/8 rows): bounded .panel navigation across the proven known ids looks
      // for an active product whose 1-or-2 target rows are ALL-UNCHECKED (0/30) with at least one
      // ENABLED row (a LABEL-disabled row is an unavailable target: the single header select-all
      // then selects the remaining available ones in ONE action), then a single header select-all.
      // Each candidate re-proves consistency / panel set / active and stops with ZERO further action
      // on any drift/duplicate/foreign/partial/footer anomaly; a fully-disabled candidate is skipped
      // without ever clicking a disabled checkbox; if none is usable we stop bounded.
      const usableFor=(s,pid)=>s&&s.ok===true&&Array.isArray(s.activeProductIds)&&s.activeProductIds.length===1&&String(s.activeProductIds[0])===pid&&exactTwo(s)&&s.headerLabelDisabled===false&&Array.isArray(s.rows)&&s.rows.length>=1&&s.rows.length<=2&&s.rows.every(r=>r.ids.length===1&&r.checked===false)&&s.rows.some(r=>r.labelDisabled===false)&&s.selectedCount===0&&s.totalCount===30;
      let found=false;
      // The initial panel is not re-clicked, but it still has to be judged: a fully
      // disabled panel there can be a real duplicate product (its copy only exists in
      // the hover tooltip), and only a per-account hover proof may record it.
      const provenDuplicates=new Map();
      // 2026-11-22 用户纠正：乘方 bug——曾发布商品可选进草稿但账号全置灰无法绑定。
      // 穷举本批面板后仍无可用账号 → 整批换下一批（不必等 hover「已存在计划」文案；
      // 也绝不是「联盟合伙人自动投」默认归因）。
      const unbindableExhausted=new Set();
      // Start with the actual active product. It can be in the middle of the
      // selection. Once navigation starts, every remaining product needs a click.
      const walkIds=[batchAnchorId, ...ids.filter(id=>id!==batchAnchorId)];
      for(const pid of walkIds){
        assertPreparationDay();
        if(pid!==String(batchAnchorId)){
          let clk=null;
          try { clk=await page.evaluate(selectBindingDrawerPanelInPage,pid); } catch(_) { return {ok:false,reason:'account-anchor-panel-navigation-rejected'}; }
          if(!clk||clk.clicked!==true||String(clk.id)!==pid) return {ok:false,reason:'account-anchor-panel-navigation-not-confirmed'};
          // 2026-11-21 用户指令：切换商品后立即清浮窗（UNI_PROM 蓝色引导卡带「跳过」在此阶段出现）
          try { await sweepOverlays(page, 1); } catch (_) {}
        }
        // 2026-11-21 锚点诊断：逐候选记录抽屉行数/勾选/禁用形态（本地 stdout），人工据此判断
        // 是"店铺无手动抖音号"（业务前提缺失）还是浮窗/页面形态问题。
        try {
          const snapDiag = await page.evaluate(bindingDrawerSnapshotInPage).catch(() => null);
          console.warn('[plan-publisher] anchor-candidate ' + String(pid) + ' ' + JSON.stringify({
            ok: snapDiag && snapDiag.ok === true,
            rows: snapDiag && Array.isArray(snapDiag.rows) ? snapDiag.rows.length : null,
            checked: snapDiag && Array.isArray(snapDiag.rows) ? snapDiag.rows.filter(r => r.checked === true).length : null,
            labelDisabled: snapDiag && Array.isArray(snapDiag.rows) ? snapDiag.rows.filter(r => r.labelDisabled === true).length : null,
            selectedCount: snapDiag && snapDiag.selectedCount != null ? snapDiag.selectedCount : null,
            headerLabelDisabled: snapDiag && snapDiag.headerLabelDisabled === true,
          }));
        } catch (_) { /* 诊断失败不影响锚点流程 */ }
        let fresh=null;
        {
          // 2026-11-22 提速（用户反馈：单个不可绑商品判定过久）：置灰面板永远不满足 usableFor，
          // 旧逻辑等满 nativeTimeoutMs。改为「确定性不可用 + 两次采样一致」立即判死换下一个，
          // 真正加载中的面板仍按原超时等待（fail-closed 语义不变）。
          const deadSig=x=>JSON.stringify({rows:(x.rows||[]).map(r=>[String(r.ids),r.labelDisabled,r.checked]),sel:x.selectedCount,tot:x.totalCount,hdr:x.headerLabelDisabled,spin:x.spinnerCount});
          const definitelyDead=x=>!!x&&x.ok===true&&!x.spinnerCount&&provePanelSet(x)===String(pid)
            &&consistentSelectionState(x)
            &&(x.headerLabelDisabled===true||(Array.isArray(x.rows)&&x.rows.length>=1&&x.rows.length<=2&&x.rows.every(r=>r.labelDisabled===true)));
          const deadline=Date.now()+nativeTimeoutMs;
          let prevDead=null;
          while(Date.now()<deadline&&(!fresh||!usableFor(fresh,pid))){
            const s=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null);
            if(usableFor(s,pid)){ fresh=s; break; }
            if(definitelyDead(s)){
              if(prevDead&&deadSig(prevDead)===deadSig(s)){ fresh=s; break; } // 稳定置灰：判死
              prevDead=s;
            } else prevDead=null;
            await sleep(POLL_MS);
          }
          if(!fresh) fresh=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null);
        }
        notePanelEvidence(fresh);
        if(!fresh||fresh.ok!==true) return {ok:false,reason:'account-anchor-panel-readback-unknown'};
        // S26/S27：既有 consistentSelectionState(3338-3341) 与 3554 把页脚 selectedCount 视为当前唯一
        // active 商品"已勾选账号行数"的回读（全选→selectedCount=行数、全未选→0）；本页脚正则只捕获
        // `当前商品已选：(0)/(\d+)` 两个数字，不臆造其"30"的业务含义。当某候选商品在上方既有有界等待后
        // 仍稳定回读到 rows 为空、页脚 0/30，且本批 30 面板集合逐字不变、唯一 active===该候选时：这只是
        // "全未选→selectedCount 0"口径在零账号行下的自然一致情形（0 行=0 勾选），既不是页脚/行状态冲突，
        // 也绝不等于该商品已绑定成功。快照生产者未提供"暂无可选抖音号"空态文本字段，故不引入任何未证实的
        // 文本证明；保留上面 until 有界等待（行随后出现即按可用候选处理），仅对确经有界等待仍稳定为空的
        // 候选如实 continue 换下一个已知候选。绝不把空行计入绑定/成功/消费；整批皆空则循环穷尽 → 原
        // account-anchor-no-usable-product 诚实停止（零假成功）。
        const noEligibleForProduct=fresh.ok===true&&Array.isArray(fresh.rows)&&fresh.rows.length===0&&Number(fresh.selectedCount)===0&&Number(fresh.totalCount)===30&&panelSetEqualsIds(fresh)&&provePanelSet(fresh)===String(pid);
        if(noEligibleForProduct){ unbindableExhausted.add(String(pid)); continue; }
        // Distinguish a broken batch panel SET from a broken ACTIVE product so the stop reason is
        // meaningful: first prove the panel set still equals this batch, then prove the single
        // active still equals the candidate we navigated to.
        if(!panelSetEqualsIds(fresh)) return {ok:false,reason:'account-anchor-panel-set-drift'};
        const fAnchor=provePanelSet(fresh);
        if(!fAnchor||String(fAnchor)!==pid) return {ok:false,reason:'account-anchor-active-drift'};
        // 2026-11-22：非 exactTwo / 页脚短暂不一致不能当锚点，但穷举中必须 continue，
        // 否则最后一个候选的 footer 抖动会整批 account-drawer-footer-row-state-conflict 停死，
        // 永远到不了 batchUnbindableExhausted 换批。
        if(!exactTwo(fresh)||!consistentSelectionState(fresh)){
          try { console.warn('[plan-publisher] anchor-skip-unusable ' + String(pid) + ' ' + JSON.stringify(footerStateDiag(fresh,'walk-unusable'))); } catch(_){}
          continue;
        }
        const checkedCount=fresh.rows.filter(r=>r.checked===true).length;
        if(checkedCount>0&&!settledChecked(fresh)) return {ok:false,reason:'account-anchor-partial-selection'};
        if(fresh.headerLabelDisabled===true||fresh.rows.every(r=>r.labelDisabled===true)){
          // Prefer hover「已存在计划」proof when present. Only count as unbindableExhausted when
          // EVERY account row is label-disabled (乘方可选不可绑). Header-disabled alone with an
          // enabled row is NOT whole-product unbindable — do not mark it for batch rotate.
          const fullyGray=Array.isArray(fresh.rows)&&fresh.rows.length>=1&&fresh.rows.every(r=>r.labelDisabled===true);
          if(fullyGray) unbindableExhausted.add(String(pid));
          const dup=await proveDisabledActivePanelDuplicate(pid);
          if(dup.proven===true) provenDuplicates.set(pid,dup.text);
          continue; // nothing selectable via header path => next known candidate
        }
        snap=fresh; state=fresh.rows.map(r=>r.checked); fullyChecked=settledChecked(fresh); batchAnchorId=pid; found=true; break;
      }
      if(!found){
        // Whole-batch duplicate: every product in the batch had EVERY account row
        // individually hover-proven with the exact platform copy.
        const allDuplicated=ids.every(id=>provenDuplicates.has(String(id)));
        if(allDuplicated){
          const evidenceRows=ids.map(id=>{
            const baseRow=(rows||[]).find(r=>String(r.productId)===String(id));
            const proof=provenDuplicates.get(String(id))||'';
            const text=(String((baseRow&&baseRow.text)||'')+' '+proof).replace(/\s+/g,' ').trim().slice(0,600);
            return {...(baseRow||{productId:String(id)}),text,alreadyPlanned:true,duplicateEvidence:'hover-tooltip'};
          });
          lastBindMainRows=evidenceRows;
          return {ok:false,reason:'account-anchor-no-usable-product',rows:evidenceRows,failedIds:ids.slice(),duplicateProven:true};
        }
        // 乘方可选不可绑：穷举本批每个面板均为置灰/无可用账号 → 整批换下一批。
        const allUnbindable=ids.every(id=>unbindableExhausted.has(String(id))||provenDuplicates.has(String(id)));
        if(allUnbindable){
          const evidenceRows=ids.map(id=>{
            const baseRow=(rows||[]).find(r=>String(r.productId)===String(id));
            const proof=provenDuplicates.get(String(id));
            if(proof){
              const text=(String((baseRow&&baseRow.text)||'')+' '+proof).replace(/\s+/g,' ').trim().slice(0,600);
              return {...(baseRow||{productId:String(id)}),text,alreadyPlanned:true,duplicateEvidence:'hover-tooltip'};
            }
            return {
              ...(baseRow||{productId:String(id)}),
              unbindableExhausted:true,
              autoPullOnly:true,
              manualAccounts:0,
              manualEvidence:false,
              manualCountKnown:true,
              duplicateEvidence:'panel-unbindable-exhausted',
            };
          });
          lastBindMainRows=evidenceRows;
          return {
            ok:false,reason:'account-anchor-no-usable-product',rows:evidenceRows,failedIds:ids.slice(),
            batchUnbindableExhausted:true,duplicateProven:false,
          };
        }
        return {ok:false,reason:'account-anchor-no-usable-product'};
      }
    }
    // (no anchor + a usable unblocked 0/30, or an already-reopened STEP2 anchor still reading 0/30
    //  and unblocked) falls through to the single header select-all below.
    if(anchor&&String(batchAnchorId)!==String(anchor.productId)&&!isBoundManual2InBatch(batchAnchorId))return {ok:false,reason:'anchor-active-management-product-mismatch'};
    const fullyUnchecked=state.every(x=>x===false);
    const checkedNow=snap.rows.filter(r=>r.checked===true).length;
    if(snap.selectedCount===0&&!fullyUnchecked||snap.selectedCount>0&&(!fullyChecked||snap.selectedCount!==checkedNow))return {ok:false,reason:'account-drawer-footer-row-state-conflict',diag:footerStateDiag(snap,'pre-header')};
    if(!fullyChecked){
      await page.evaluate(selectAllAccountsInPage, targetPayload());
      let after;
      try {
        after=await until(()=>page.evaluate(bindingDrawerSnapshotInPage),
          s=>bindingAccountsSnapshotSettled(s,resolvedTargets,30),
          nativeTimeoutMs,'native-header-select-all');
      } catch(_) { after=await page.evaluate(bindingDrawerSnapshotInPage); }
      if(!bindingAccountsSnapshotSettled(after,resolvedTargets,30))return {ok:false,reason:'native-header-select-all-not-confirmed'};
      // Before the batch is applied, confirm the SAME captured active product / same batch panel set
      // is still current: the header fresh-wait must not have let the drawer switch out from under
      // the anchor, or the batch would run on the wrong scope.
      if(!consistentSelectionState(after)||provePanelSet(after)!==batchAnchorId)return {ok:false,reason:'native-header-active-product-drift'};
      // Freeze THIS shop's real bindable accounts from the settled select-all readback
      // (no-op once already resolved). Everything downstream (batch modal, result,
      // drawer commit, returned accountIds) uses exactly this frozen set.
      const rz=resolveDiscoveredTargets(after);
      if(!rz.ok)return {ok:false,reason:rz.reason};
    } else {
      // The drawer already showed this product's accounts CHECKED (e.g. a prior same-day
      // plan). Freeze the shop's real bindable accounts from that settled readback so the
      // returned set / later gates use the discovered ids rather than the unresolved null.
      const rz=resolveDiscoveredTargets(snap);
      if(!rz.ok)return {ok:false,reason:rz.reason};
    }
    const confirmDrawerAndReadBack=async (failedIds,knownFailures,batchApplied=ids.length>1)=>{
      // STEP 5: commit the drawer DRAFT with 确定 (identity re-verified in the callback), then
      // accept a partial-submit warning ONLY when the recorded outcome proved exact failed ids
      // (settled result modal, or an explicit 0 read from every panel in the partial-close path).
      await page.evaluate(confirmBatchAccountsApplyInPage, targetPayload());
      try { await page.evaluate(acceptPartialDraftWarningInPage,knownFailures); } catch(_) { return {ok:false,reason:'partial-draft-warning-not-acceptable'}; }
      // The fresh main table is the source of truth (R32 min-1): a row showing a definite
      // >=1 manual count is KEPT even if the batch result listed it as failed ("1个抖音号
      // 添加失败" can still mean the other account landed). A row in the proven failed set
      // may read 0 (both targets missed => removal/backfill handles it); a NON-failed row
      // must show a definite integer >=1 — 0/unknown/null never passes here, so an unknown
      // outcome is never widened into success.
      const failedIdSet=new Set(failedIds);
      let final;
      try {
        final=await until(readMainTable,rs=>rs.length===ids.length&&new Set(rs.map(r=>String(r.productId))).size===ids.length&&ids.every(id=>rs.some(r=>String(r.productId)===id))&&rs.every(r=>(Number.isInteger(r.manualAccounts)&&r.manualAccounts>=1)||failedIdSet.has(String(r.productId))),15000,'manual-account-bind-readback');
      } catch(_) { return {ok:false,reason:'manual-account-bind-readback-does-not-match-recorded-outcome'}; }
      lastBindMainRows=final;
      await guidancePhase();
      const rowsWithEvidence=final.map(row=>settledZeroIds.has(String(row.productId))
        && !(Number.isInteger(row.manualAccounts)&&row.manualAccounts>=1)
        ? {...row,panelZeroConfirmed:true} : row);
      return {ok:true,accountIds:resolvedTargets.slice(),productCount:final.length,rows:rowsWithEvidence,partial:knownFailures,batchApplied,failedIds};
    };
    if(ids.length===1){
      const overlay=await page.evaluate(bindingOverlaySnapshotInPage);
      const fresh=await page.evaluate(bindingDrawerSnapshotInPage);
      if(!overlay||overlay.accountDrawerCount!==1||overlay.blockingOverlayPresent!==false
        ||!bindingPanelSettled(fresh,ids,batchAnchorId)||!exactTwo(fresh)||fresh.selectedCount<1){
        return {ok:false,reason:'single-product-account-binding-not-verified'};
      }
      return confirmDrawerAndReadBack([],false);
    }
    // STEP 3: batch is a BUTTON that opens a SEPARATE confirm modal (将在 N 个商品上批量添加
    // 2个抖音号). Click the button once, then a bounded FRESH wait that the modal is present
    // with the expected product/account counts while the drawer identity stays settled, then
    // click the MODAL 确定 once. Account drift / unknown modal => zero modal submit.
    try {
      await page.evaluate(applyBatchAccountsInPage, targetPayload());
    } catch (error) {
      if (!/\bbatch-apply-button-disabled\b/.test(error.message)) throw error;
      // No batch action took place. Keep individually confirmed bindings and
      // send only products with entirely disabled, unchecked accounts to repair.
      const probe=await proveAllSuccessByPanelNavigation(batchAnchorId,'disabled');
      if(!probe.ok) return probe;
      for(const id of probe.zeroIds) settledZeroIds.add(id);
      return confirmDrawerAndReadBack(probe.zeroIds,probe.zeroIds.length>0,false);
    }
    const expectedProducts=ids.length-1;
    let modal;
    try {
      modal=await until(()=>page.evaluate(batchAddAllModalSnapshotInPage, targetPayload()),
        s=>s&&s.modalCount===1&&s.productCount===expectedProducts&&(s.accountCount===1||s.accountCount===2)&&s.drawerSettled===true,
        nativeTimeoutMs,'native-batch-apply-modal');
    } catch(_) { modal=null; }
    if(!modal||modal.modalCount!==1||modal.productCount!==expectedProducts||(modal.accountCount!==1&&modal.accountCount!==2)||modal.drawerSettled!==true)return {ok:false,reason:'native-batch-apply-modal-not-confirmed'};
    await page.evaluate(confirmBatchAddAllModalInPage,{expectedProducts,targets:resolvedTargets});
    // STEP 4: the real per-product RESULT modal is ASYNC. Bounded-wait on a READ-ONLY snapshot
    // until a POSITIVELY settled, complete result (recognised title, exactly the expected
    // unique authorized ids, each one definite 成功/失败, no duplicate/outside/unreadable row).
    // A not-yet-present modal is PENDING, not success; absence after the timeout or an unknown
    // result stops with ZERO acknowledge and ZERO drawer commit. No click is ever inside until.
    // The batch result is gated on the CURRENT active anchor (never ids[0]): when the anchor is
    // known the strict object form requires the result to exclude exactly that anchor and cover
    // every other authorized id. A legacy array form is only used if no anchor could be proven.
    // The batch result is gated on the CURRENT active anchor (never ids[0]). batchAnchorId is
    // always a proven non-null active id here, so the production driver uses the strict object
    // form unconditionally: the result must exclude exactly that anchor and cover every other
    // authorized id, and the ACK callback additionally re-proves that anchor is still the drawer's
    // active product. The legacy array form exists only for the public callback's standalone tests.
    const batchTarget={productIds:ids,anchorProductId:batchAnchorId,targets:resolvedTargets};
    let failedIds,knownFailures;
    let settled=null;
    try { settled=await until(()=>page.evaluate(batchResultSnapshotInPage,batchTarget), s=>s&&s.settled===true, nativeTimeoutMs,'batch-result-settle'); }
    catch(_) { settled=null; }
    if(settled&&settled.settled===true){
      // The per-product RESULT modal really appeared and positively settled: the ONLY original
      // strict path — acknowledge the exact failed ids, then the drawer 确定 + partial warning.
      let result;
      try { result=await page.evaluate(acknowledgeBatchResultInPage,batchTarget); } catch(_) { return {ok:false,reason:'batch-result-not-acknowledged'}; }
      failedIds=((result&&Array.isArray(result.failedIds))?result.failedIds:[]).map(String);
      knownFailures=failedIds.length>0;
    } else {
      const rs=await page.evaluate(batchResultSnapshotInPage,batchTarget).catch(()=>null);
      if(rs&&rs.present===true&&rs.known===true&&rs.settled===false){
        // 已知部分失败提示但**没有**按旧口径列满全部 29 份结果（部分提示可能只列一部分失败，不等于全批
        // 失败，也不等于全批成功）：走本轮新增的 partial-close 通道——只用该已知标题根内的唯一右上角
        // close 关闭它（未知弹窗/多根/多 close/身份漂移在回调里零点击抛回），关闭本身绝不当成功。
        // 关闭后必须复用同一把只读 panel 逐商品导航，逐个确定当前授权的唯一商品的已选账号：
        // >=1 保留、明确 0 记入 failedIds 交给既有 removal/backfill、任何缺失/unknown 立刻停下且
        // 零抽屉提交。全部读完才允许进入既有 确定 + 部分提交警告。
        let closed=null, closeErr=null;
        try { closed=await page.evaluate(closeKnownPartialResultInPage,batchTarget); } catch(e) { closeErr=e; }
        // 2026-11-22：快照刚读到 known 通知，close 时已消失（平台自消 / 竞态）→ 视为已关闭，
        // 继续 panel 逐商品探测；通知仍在则保留原 fail-closed。
        if((!closed||closed.closed!==true) && closeErr && /known-partial-result-notice-absent/.test(String(closeErr.message||''))){
          await sleep(400);
          const rsGone=await page.evaluate(batchResultSnapshotInPage,batchTarget).catch(()=>null);
          if(!rsGone||rsGone.present!==true){
            closed={present:false,closed:true,listedCount:0,listedFailedIds:[],listedSuccessCount:0,listedTruncatedCount:0,anchorProductId:batchAnchorId,alreadyGone:true};
            closeErr=null;
            try { console.warn('[plan-publisher] partial-result-notice already gone after absent race'); } catch(_){}
          } else {
            try { closed=await page.evaluate(closeKnownPartialResultInPage,batchTarget); closeErr=null; } catch(e2) { closeErr=e2; closed=null; }
          }
        }
        if(!closed||closed.closed!==true){
          // 保留 specific close error 的有界脱敏诊断（绝不 catch 全抹成 generic）：只做掩码+截断，不再吞掉
          // 具体拒绝原因；零点击/零提交语义不变。
          const closeError=closeErr?String(closeErr.message||'').replace(/\s+/g,' ').replace(/\d{8,}/g,'***').trim().slice(0,200):null;
          try { console.warn('[plan-publisher] partial-result-close-failed ' + (closeError || 'no-detail')); } catch (_) {}
          return {ok:false,reason:'known-partial-result-notice-not-closeable',...(closeError?{closeError}:{})};
        }
        let gone=false;
        try { await until(()=>page.evaluate(bindingOverlaySnapshotInPage),o=>!!o&&o.accountDrawerCount===1&&o.blockingOverlayPresent===false,nativeTimeoutMs,'known-partial-notice-closed'); gone=true; }
        catch(_) { gone=false; }
        if(gone!==true) return {ok:false,reason:'known-partial-result-notice-still-blocking'};
        const probe=await proveAllSuccessByPanelNavigation(batchAnchorId,'partial');
        if(probe.ok!==true) return probe;
        failedIds=(probe.zeroIds||[]).map(String);
        for(const id of failedIds) settledZeroIds.add(id);
        knownFailures=failedIds.length>0;
      } else {
        // The settled wait timed out. A present-but-unsettled modal is PENDING/UNKNOWN and must STOP,
        // never be probed around. Only a genuinely ABSENT result popup AND no other blocking overlay
        // AND a uniquely-present drawer is the platform's all-success-with-no-modal case; even then we
        // do not treat "no popup" as success — we prove it with a bounded read-only .panel readback of
        // all product ids (zero ACK). If that proof cannot be completed we stop with zero drawer commit.
        const ov=await page.evaluate(bindingOverlaySnapshotInPage).catch(()=>null);
        if(!rs||rs.present===true) return {ok:false,reason:'batch-result-pending-or-unknown-not-confirmed'};
        if(!ov||ov.accountDrawerCount!==1||ov.blockingOverlayPresent===true) return {ok:false,reason:'batch-result-pending-or-unknown-not-confirmed'};
        // 2026-11-22：无结果弹窗≠整批成功。乘方可选不可绑时 select-all 后常无弹窗，
        // 部分商品仍是 0/30。用 partial 探测把明确 0 记入 failedIds 交给换批，
        // 避免 batch-result-panel-target-not-verified 卡死。
        const probe=await proveAllSuccessByPanelNavigation(batchAnchorId,'partial');
        if(probe.ok!==true) return probe;
        failedIds=(probe.zeroIds||[]).map(String);
        for(const id of failedIds) settledZeroIds.add(id);
        knownFailures=failedIds.length>0;
        // 整批探测后 bound 为空 → 等同穷举不可绑，交给换批，勿对空草稿点确定。
        if((probe.boundIds||[]).length===0&&failedIds.length===ids.length){
          const evidenceRows=ids.map(id=>{
            const baseRow=(rows||[]).find(r=>String(r.productId)===String(id));
            return {
              ...(baseRow||{productId:String(id)}),
              unbindableExhausted:true,autoPullOnly:true,manualAccounts:0,
              manualEvidence:false,manualCountKnown:true,
              duplicateEvidence:'panel-unbindable-exhausted',
            };
          });
          lastBindMainRows=evidenceRows;
          return {
            ok:false,reason:'account-anchor-no-usable-product',rows:evidenceRows,failedIds:ids.slice(),
            batchUnbindableExhausted:true,duplicateProven:false,
          };
        }
      }
    }
    return confirmDrawerAndReadBack(failedIds,knownFailures);
  }
  // Real bind driver contract: a failure is never returned as a bare "no usable anchor".
  // The rows actually read for this batch are returned together with the exact ids whose
  // CURRENT row carries explicit evidence (already planned / review failed / a definite
  // zero manual count), so preparePlan can decide a whole-batch repair from real evidence
  // instead of trusting a mock. An unknown/gray row is never added to failedIds.
  async function bindAccountsToAll(input) {
    assertPreparationDay();
    bindEvidenceScope = null;
    settledZeroIds.clear();
    lastBindMainRows = null;
    lastBindPanelEvidence.clear();
    const res = await bindAccountsToAllInner(input);
    if (res?.batchUnbindableExhausted === true && Array.isArray(res.rows)) {
      for (const row of res.rows) {
        if (row.unbindableExhausted === true) settledZeroIds.add(String(row.productId));
      }
    }
    try {
      console.warn('[plan-publisher] bind-result ok=' + !!(res && res.ok === true)
        + ' reason=' + String((res && res.reason) || (res && res.ok === true ? 'ok' : 'unknown'))
        + ' failed=' + (res && Array.isArray(res.failedIds) ? res.failedIds.length : 0)
        + ' exhausted=' + !!(res && res.batchUnbindableExhausted === true)
        + ' round=' + String((input && input.repairRound) || 0));
    } catch (_) {}
    if (res && res.ok === true) return res;
    const baseRows = Array.isArray(res && res.rows) && res.rows.length ? res.rows : (lastBindMainRows || []);
    // Merge SETTLED panel evidence for the exact product. The mark must appear verbatim;
    // labelDisabled/spinner alone never becomes alreadyPlanned.
    const rows = (baseRows || []).map(r => {
      const ev = r && r.productId ? lastBindPanelEvidence.get(String(r.productId)) : null;
      // Only THIS batch's epoch/account evidence may be merged: a proof recorded for an
      // earlier batch or a different authorization can never make a row removable.
      if (!ev || ev.settled !== true || ev.epoch !== bindEvidenceEpoch || ev.accountId !== String(accountId)) return r;
      const text = String(r.text || '') + ' ' + ev.text;
      return {
        ...r,
        text,
        alreadyPlanned: r.alreadyPlanned === true || text.includes(wf.ALREADY_PLANNED_MARK),
        reviewFailed: r.reviewFailed === true || text.includes(wf.REVIEW_FAILED_MARK),
        autoPullOnly: r.autoPullOnly === true,
      };
    });
    const failedIds = [...new Set((rows || []).filter(r => r && r.productId
      && (r.alreadyPlanned === true || r.reviewFailed === true || r.autoPullOnly === true
        || (r.manualEvidence === true && Number.isInteger(r.manualAccounts) && r.manualAccounts < 1)))
      .map(r => String(r.productId)))];
    const readiness = rows && rows.length ? wf.evaluateReadiness(rows, productsPerPlan) : null;
    return {
      ...(res || {}),
      ok: false,
      reason: (res && res.reason) || 'native-binding-not-confirmed',
      rows: rows || [],
      failedIds,
      bindingEvidence: {
        proven: !!(readiness && readiness.uniqueCount === productsPerPlan
          && readiness.unknownManualIds.length === 0 && failedIds.length === productsPerPlan
          && rows.every(r => r.alreadyPlanned === true || r.reviewFailed === true || r.autoPullOnly === true)),
        rowCount: rows ? rows.length : 0,
        removable: failedIds.length,
        unknown: readiness ? readiness.unknownManualIds.length : null,
      },
    };
  }
  // Before ANY draft product may be removed, the REAL account drawer that the failed batch
  // left open has to be closed with POSITIVE proof. The drawer sits above the creation table,
  // so removing "behind" it is exactly the incident's wrong-order failure. This reuses the
  // SAME close contract as reopenBoundAnchor: one ordinary 取消, then the KNOWN copy-bound
  // cancel-confirm (exactly one visible enabled 确定 inside the unique exact-copy root), then
  // a fresh read proving BOTH the drawer and the confirm layer are gone and no other blocking
  // overlay is left. Anything unknown / not unique / not enabled returns {ok:false} and the
  // caller performs zero removals. When the page exposes no drawer at all, the same fresh
  // reads still have to prove "0 drawer + 0 overlay" before proceeding.
  async function closeAccountDrawerBeforeDraftRemoval() {
    // Production scheduled runs set BOTH flags; legacy/unit fakes may set only one (or none).
    // The legacy "no census => pre-R125 path" allowance exists ONLY for those fakes. When the
    // production drawer contract is present, an unreadable census / unknown authorization URL
    // is NOT a fake: it must fail closed with zero removals (Root S126 case 3).
    const productionDrawerContract=ctx.cancelConfirmHandling===true&&ctx.requireDrawerStability===true;
    const authorized=()=>{
      let u=null;
      try{ u=new URL(page.url()); }catch(_){ return null; }
      const aavid=new URLSearchParams(u.search||'').getAll('aavid');
      return u.origin==='https://qianchuan.jinritemai.com'
        &&/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(u.pathname)
        &&aavid.length===1&&aavid[0]===String(accountId);
    };
    const auth=authorized();
    if(auth!==true&&(auth===false||productionDrawerContract))return {ok:false,supported:true,reason:'draft-removal-page-not-authorized'};
    let snap=null,supported=true;
    try{ snap=await page.evaluate(bindingDrawerSnapshotInPage); }catch(_){ supported=false; }
    // A harness/page that cannot even expose the drawer census keeps the pre-R125 path
    // (no unconditional unknown evaluate is forced onto legacy fakes). Real pages always
    // expose it, and any real read failure below fails closed.
    if(supported!==true){
      if(productionDrawerContract)return {ok:false,supported:true,reason:'account-drawer-census-unreadable-before-draft-removal'};
      return {ok:true,supported:false};
    }
    if(snap&&snap.ok===false&&Number(snap.count)>0)return {ok:false,supported:true,reason:'account-drawer-not-unique-before-draft-removal'};
    const drawerOpen=!!(snap&&(snap.ok===true||Number(snap.count)>0));
    if(drawerOpen){
      const cancelled=await page.evaluate(cancelAutoOpenedDrawerInPage).catch(()=>null);
      if(!cancelled||cancelled.cancelled!==true){
        // No unique enabled 取消 => cannot close => no removal at all.
        return {ok:false,supported:true,reason:'account-drawer-not-cancellable-before-draft-removal'};
      }
      if(ctx.cancelConfirmHandling===true){
        let seen=null;
        try{ seen=await until(()=>page.evaluate(accountDrawerCancelConfirmInPage,{mode:'snapshot',accountId}),x=>!!x&&x.present===true,1500,'draft-removal-cancel-confirm-settle'); }
        catch(_){ seen=null; }
        if(seen&&seen.present===true){
          if(seen.known!==true||seen.count!==1)return {ok:false,supported:true,reason:'draft-removal-cancel-confirm-unknown'};
          const step=await page.evaluate(accountDrawerCancelConfirmInPage,{mode:'step',accountId}).catch(()=>null);
          if(!step||step.clicked!==true)return {ok:false,supported:true,reason:'draft-removal-cancel-confirm-not-clicked'};
        }
      }
    }
    // 点完取消后清一次引导（跳过/叉），避免 guide role=dialog 挡住 closed 证明。
    try { await sweepOverlays(page, 2); } catch (_) {}
    const closed=async()=>{
      try { await page.evaluate(overlaySweepInPage, { maxClicks: 1 }); } catch (_) {}
      const s=await page.evaluate(bindingDrawerSnapshotInPage).catch(()=>null);
      if(!s||s.ok!==false||Number(s.count)!==0)return {ok:false,gate:'drawer-still-open',snapOk:s&&s.ok,count:s&&s.count};
      if(ctx.cancelConfirmHandling===true){
        const c=await page.evaluate(accountDrawerCancelConfirmInPage,{mode:'snapshot',accountId}).catch(()=>null);
        if(!c||c.present!==false)return {ok:false,gate:'cancel-confirm-still-present',present:c&&c.present};
      }
      const ov=await page.evaluate(bindingOverlaySnapshotInPage).catch(()=>null);
      if(!ov||ov.accountDrawerCount!==0||ov.blockingOverlayPresent!==false){
        return {ok:false,gate:'blocking-overlay',accountDrawerCount:ov&&ov.accountDrawerCount,blocking:ov&&ov.blockingOverlayPresent};
      }
      const a=authorized();
      const authOk=productionDrawerContract?a===true:a!==false;
      return authOk?{ok:true}:{ok:false,gate:'page-not-authorized'};
    };
    try{
      await until(closed,x=>x&&x.ok===true,8000,'draft-removal-drawer-closed');
    } catch(_){
      let last=null;
      try { last=await closed(); } catch (__) { last=null; }
      try {
        const diag=await page.evaluate(()=>{
          const visible=e=>{try{const r=e.getBoundingClientRect();if(!(r.width>0&&r.height>0))return false;const cs=getComputedStyle(e);return cs.visibility!=='hidden'&&cs.display!=='none';}catch(_){return false;}};
          const txt=e=>String(e.textContent||'').replace(/\s+/g,' ').trim();
          const clsOf=e=>String((e.className&&e.className.baseVal!==undefined)?e.className.baseVal:(e.className||''));
          const sel='[role="dialog"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]';
          return Array.prototype.slice.call(document.querySelectorAll(sel)).filter(visible).slice(0,12).map(el=>({
            cls:clsOf(el).slice(0,100), role:el.getAttribute('role')||'', ariaModal:el.getAttribute('aria-modal')||'',
            text:txt(el).slice(0,60),
          }));
        });
        fs.writeFileSync(path.join(ROOT,'drawer-close-diag.log'),
          new Date().toISOString()+' '+JSON.stringify({last,diag},null,1)+'\n',{flag:'a'});
        console.warn('[plan-publisher] drawer-close-diag written gate='+(last&&last.gate));
      } catch (__){ /* diag failure never changes refusal */ }
      return {ok:false,supported:true,reason:'account-drawer-not-proven-closed-before-draft-removal'+(last&&last.gate?(':'+last.gate):'')};
    }
    return {ok:true,supported:true,drawerWasOpen:drawerOpen,closed:true};
  }
  async function repairDraft({removeIds,backfillCount,onProgress,failedIds,bindingRows,repairMode,requireNextPage,provenDuplicateIds}) {
    // Proven bind failures and the ACTUAL main rows are provenance only: every removal
    // below still requires explicit current-row evidence, so an unknown binding result
    // (unauthorized account / unknown load / gray checkbox) can never delete a product.
    if(repairMode==='whole-batch-removal'&&(!Array.isArray(removeIds)||removeIds.length<1||removeIds.length>productsPerPlan))return {ok:false,reason:'whole-batch-removal-size-mismatch'};
    if(repairMode==='partial-removal'&&(!Array.isArray(removeIds)||removeIds.length<1||removeIds.length>=productsPerPlan))return {ok:false,reason:'partial-removal-size-mismatch'};
    // 2026-11-22 用户：可选目录耗尽时不要重开选品；只删不可绑，用剩余已绑直接发布。
    if(repairMode==='remove-only-publish'){
      if(!Array.isArray(removeIds)||removeIds.length<1||removeIds.length>=productsPerPlan)return {ok:false,reason:'remove-only-publish-size-mismatch'};
    }
    const cursorBefore=dayState.cursor?{...dayState.cursor,seenProductIds:[...(dayState.cursor.seenProductIds||[])]}:null;
    // A hover-tooltip duplicate proof belongs to THIS batch's exact product/account set; it
    // is only accepted for an id that is still present in the fresh main table below.
    const provenDuplicates=new Set((Array.isArray(provenDuplicateIds)?provenDuplicateIds:[]).map(String));
    // Ordering is part of the safety contract: close the real drawer (positive proof) BEFORE
    // reading the main table for removal evidence and before the first product removal.
    // 2026-11-22：原先先 readMainTable 再关抽屉——绑号抽屉仍开时主表常读空/不唯一，
    // 整批不可绑轮转直接 scheduled-run-exception。
    if(removeIds.length){
      const gate=await closeAccountDrawerBeforeDraftRemoval();
      if(gate.ok!==true)return {ok:false,reason:gate.reason||'account-drawer-not-proven-closed-before-draft-removal'};
    }
    let before;
    try { before=await readMainTable(); }
    catch(e){ return {ok:false,reason:'repair-main-table-unreadable:'+String((e&&e.message)||e)}; }
    const beforeIds=new Set(before.map(row=>String(row.productId)));
    const proofMatchesDraft=bindEvidenceScope?.accountId===String(accountId)
      && bindEvidenceScope.epoch===bindEvidenceEpoch
      && bindEvidenceScope.ids.length===before.length && beforeIds.size===before.length
      && bindEvidenceScope.ids.every(id=>beforeIds.has(id));
    for(const id of removeIds) {
      assertPreparationDay();
      const row=before.find(r=>r.productId===String(id));
      if(!row)return {ok:false,reason:'removal-lacks-explicit-current-row-evidence:'+id};
      const rowProven=row.autoPullOnly===true
        ||(row.manualEvidence===true&&Number.isInteger(row.manualAccounts)&&row.manualAccounts<1)
        ||row.reviewFailed===true
        ||row.alreadyPlanned===true
        ||provenDuplicates.has(String(id))
        ||(proofMatchesDraft&&settledZeroIds.has(String(id))
          &&!(Number.isInteger(row.manualAccounts)&&row.manualAccounts>=1));
      if(!rowProven)return {ok:false,reason:'removal-lacks-explicit-current-row-evidence:'+id};
      let removed;
      try { removed=await page.evaluate(removeNativeCardInPage,{productId:String(id),accountId}); }
      catch(e){ return {ok:false,reason:'repair-draft-remove-click-failed:'+String((e&&e.message)||e).slice(0,160)}; }
      await sleep(350);
      // 草稿删除后的引导浮窗只走**既有严格 guidance 身份/允许按钮**通道（未知一律不操作）；
      // 处理完后 confirm 仍按原规则：无对话框=即时移除，识别到的删除对话框=一次确认，
      // 已知无 ID 平台确认（"确定要删除商品吗？"）仅当携带 remove 已证明的行内删除证明时才点一次，
      // 其它任何仍在的模态=零点击 fail-closed（附带有限脱敏诊断，便于下一轮取证）。
      // remove 不抛即证明：已在授权创建路由、精确账户、唯一目标草稿行内点了一次唯一"删除"。
      // 该狭义证明只在本 repairDraft 链构造并透传，绝不新增全局权限 API / 通用 nonce。
      // R50：证明里的 route 取自点击后当前页面 URL 的**精确白名单路由**（两个平台规范创建
      // 路由之一，去斜杠）；URL 缺失/漂移/非白名单 → removeProof 为 null，confirm 拒绝。
      let liveRoute=null;
      try{
        const u=new URL(page.url());
        if(u.origin==='https://qianchuan.jinritemai.com'
          &&/^\/(uni-creation\/overall-product-multi|create-ad\/overall-product)\/?$/.test(u.pathname))
          liveRoute=u.pathname.replace(/^\//,'').replace(/\/+$/,'');
      }catch(_){/* keep null: unproven route never becomes a proof */}
      const removeProof=(removed&&removed.clicked===true&&String(removed.productId)===String(id)&&liveRoute)
        ?{rowProof:true,productId:String(id),accountId:String(accountId),route:liveRoute}:null;
      try { await guidancePhase(); } catch (_) { /* guidance 未知/失败：不改动作，交由 confirm 严格停止 */ }
      // 2026-11-22：必须先 confirm 删除框，再 sweepOverlays。否则 Escape/点叉会把
      // 「确定要删除商品吗？」直接关掉，行还在 → draft-remove-row-still-present。
      // 删除失败不得再冒泡成 scheduled-run-exception，统一收成 repair ok:false。
      {
        const deadline = Date.now() + 10000;
        let lastErr = null;
        let confirmed = false;
        while (Date.now() < deadline) {
          try {
            await page.evaluate(confirmDraftRemovalInPage, { productId: String(id), accountId, removeProof });
            confirmed = true;
            break;
          } catch (e) {
            lastErr = e;
            const msg = String((e && e.message) || e);
            if (/draft-remove-row-still-present/.test(msg)) {
              await sleep(400);
              continue;
            }
            return { ok: false, reason: 'repair-draft-remove-confirm-failed:' + msg.slice(0, 180) };
          }
        }
        if (!confirmed) {
          return { ok: false, reason: 'repair-draft-remove-confirm-failed:' + String((lastErr && lastErr.message) || lastErr || 'timeout').slice(0, 180) };
        }
      }
      await sweepOverlays(page, 2).catch(() => {});
      // 2026-11-22：删除确认后不要用会 throw 的 readMainTable 做 until——抽屉/浮层
      // 残留时 creation-table-not-unique-or-empty 会冒泡成 scheduled-run-exception，
      // 打断整批轮转。改为页内只查该 productId 行是否还在。
      try {
        await until(async () => page.evaluate((pid) => {
          const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
          const txt = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
          const still = [...document.querySelectorAll('tr,[role="row"],.ovui-table__row')].filter(visible).some(r => {
            const ids = [...txt(r).matchAll(/ID\s*[:：]\s*(\d{15,20})/g)].map(m => m[1]);
            return ids.length === 1 && ids[0] === String(pid);
          });
          return { gone: !still };
        }, String(id)), x => x && x.gone === true, 10000, 'draft-row-removal');
      } catch (e) {
        return { ok: false, reason: 'repair-draft-row-still-present:' + String(id) };
      }
      attemptedSet.add(String(id));
    }
    let afterRows;
    try { afterRows = await readMainTable(); }
    catch (e) {
      // 整批删光后偶发仍读不到表头：若本轮确实删了满容量，按空草稿继续选品。
      if (repairMode === 'whole-batch-removal' && removeIds.length === productsPerPlan
        && /creation-table-not-unique-or-empty/.test(String((e && e.message) || e))) {
        afterRows = [];
      } else {
        return { ok: false, reason: 'repair-after-removal-table-unreadable:' + String((e && e.message) || e) };
      }
    }
    if (repairMode === 'whole-batch-removal' && removeIds.length === productsPerPlan && afterRows.length !== 0) {
      return { ok: false, reason: 'whole-batch-removal-rows-remain:' + afterRows.length };
    }
    dayState.lastSelected=afterRows.map(r=>String(r.productId));dayState.attempted=[...attemptedSet];await persist(dayState);
    // 目录耗尽：只删不补，剩余已绑行直接交给后续配置/发布（容量可为 1..29）。
    if(repairMode==='remove-only-publish'){
      const kept=afterRows.map(r=>String(r.productId));
      if(kept.length<1||kept.length>=productsPerPlan)return {ok:false,reason:'remove-only-publish-remaining-count-invalid:'+kept.length};
      if(removeIds.some(id=>kept.includes(String(id))))return {ok:false,reason:'remove-only-publish-removed-id-still-present'};
      dayState.lastSelected=kept;dayState.hints=hints;await persist(dayState);
      return {ok:true,mainRows:afterRows,selectedCount:kept.length,progress:true,mode:'remove-only-publish',catalogExhaustedPartial:true,bindFailedIds:(failedIds||[]).map(String),backfillCount:0};
    }
    const snap=await openPicker();
    const selected=dayState.lastSelected.map(String);
    if(selected.length!==productsPerPlan-removeIds.length||snap.selectedCount!==0||snap.remainingCapacity!==30-selected.length)throw new Error('post-removal-picker-selected-count-mismatch');
    const browseArgs={wholeBatchCursor:repairMode==='whole-batch-removal'?cursorBefore:null,selectedIds:selected,needed:productsPerPlan-selected.length,hints,publishedSet:new Set(publishedIds),attemptedSet,cursor:dayState.cursor,categories:wf.CATEGORY_TAB_ORDER,onProgress,requireNextPage:requireNextPage===true};
    let result;
    try {
      result=await browseProducts(browseArgs);
    } catch(error) {
      const current=dayState.lastSelected.map(String);
      if(error?.message!=='native-catalog-anomaly:catalog-cursor-chain-broken'
        ||current.length!==selected.length||!selected.every(id=>current.includes(id)))throw error;
      dayState.catalogFallbackToAll=true;
      await persist(dayState);
      result=await browseProducts({...browseArgs,categories:['全部'],resetCursor:true,allowAttemptedReuse:true,requireNextPage:false});
    }
    if(!result.ok){
      // 坏行已删；browse 失败（含目录耗尽）时关掉选品抽屉，把剩余主表行带回，供上层按 N 发布。
      if(result.lastPageReached===true && selected.length>0 && result.selectedIds.length===selected.length){
        const handle=await page.evaluateHandle(drawerSnapshotInPage,{emptyPickerCancelTarget:true,capacity:30-selected.length});
        try {
          const cancel=handle.asElement();
          if(!cancel)throw new Error('empty-backfill-picker-cancel-not-unique');
          await cancel.click({timeout:5000});
        } finally { await handle.dispose(); }
        await until(()=>page.evaluate(drawerSnapshotInPage),s=>s.ok===false && s.count===0,5000,'empty-backfill-picker-close');
        const rows=await readMainTable();
        const keptIds=new Set(rows.map(row=>String(row.productId)));
        if(rows.length!==selected.length || !selected.every(id=>keptIds.has(id)))throw new Error('empty-backfill-picker-main-rows-changed');
      } else {
        try { await page.keyboard.press('Escape'); } catch (_) {}
      }
      await sweepOverlays(page, 2).catch(() => {});
      let keptRows = afterRows;
      try { keptRows = await readMainTable(); } catch (_) { keptRows = afterRows; }
      dayState.lastSelected = (keptRows || []).map(r => String(r.productId));
      dayState.attempted = [...attemptedSet];
      await persist(dayState);
      return {
        ok: false,
        reason: result.reason,
        lastPageReached: result.lastPageReached === true,
        mainRows: keptRows,
        selectedCount: (keptRows || []).length,
        progress: (keptRows || []).length > 0 || result.selectedIds.length > selected.length,
      };
    }
    const newIds=result.selectedIds;
    // requireNextPage is really executed, never a pass-through flag: a repair round may not
    // reload the exact exhausted batch. The durable shop cursor may never rewind, and a
    // WHOLE-BATCH round must additionally prove forward progress (numeric page advanced,
    // category switched, or the native seen-set grew). The removed ids can never come back
    // in the same round; attempted ids are persisted as a per-day set, never a re-pick.
    if(requireNextPage===true){
      const afterCursor=dayState.cursor||{};
      const beforePage=Number.isInteger(cursorBefore&&cursorBefore.page)?cursorBefore.page:1;
      const afterPage=Number.isInteger(afterCursor.page)?afterCursor.page:1;
      const catChanged=!!cursorBefore&&String(afterCursor.category)!==String(cursorBefore.category);
      const seenGrew=!!cursorBefore&&(afterCursor.seenProductIds||[]).length>(cursorBefore.seenProductIds||[]).length;
      const removed=new Set(removeIds.map(String));
      if(newIds.some(id=>removed.has(String(id))))return {ok:false,reason:'repair-reused-removed-ids'};
      // A page number only means "rewound" INSIDE the same category. A legitimate category
      // switch back to page 1 (from 全部 page 26 to 店铺新品 page 1) is forward browsing, not
      // a rewind, and must not be rejected; the durable-cursor gate above already proved the
      // switch itself was legal.
      if(!catChanged&&afterPage<beforePage)return {ok:false,reason:'repair-cursor-rewound'};
      if(repairMode==='whole-batch-removal'&&!catChanged&&!seenGrew&&afterPage<=beforePage
        &&!(isNativeScrollCategory(afterCursor.category)&&result.nativeForwardObserved===true))return {ok:false,reason:'repair-next-page-not-proven'};
    }
    dayState.lastSelected=newIds;dayState.hints=hints;dayState.attempted=[...attemptedSet];await persist(dayState);
    const rows=await readMainTable();
    const expectedCount=result.catalogExhaustedPartial===true&&result.lastPageReached===true ? newIds.length : productsPerPlan;
    if(rows.length!==expectedCount||new Set(rows.map(r=>String(r.productId))).size!==expectedCount||rows.some(r=>!newIds.includes(String(r.productId)))||newIds.some(id=>!rows.some(r=>String(r.productId)===id)))return {ok:false,reason:'repair-final-rows-do-not-match-final-picker'};
    dayState.lastSelected=newIds;dayState.hints=hints;await persist(dayState);
    return {ok:true,mainRows:rows,selectedCount:newIds.length,progress:true,mode:repairMode||null,
      catalogExhaustedPartial:result.catalogExhaustedPartial===true,lastPageReached:result.lastPageReached===true,bindFailedIds:(failedIds||[]).map(String),backfillCount:Number.isInteger(backfillCount)?backfillCount:null};
  }
  async function configurePlan({businessDate}) {
    let targetRoi = configuredRoi;
    assertPreparationDay();
    const initial=await observe();if(!initial.creation||initial.creation.accountId!==accountId||!initial.creation.mainTableUnique)return {ok:false,reason:'creation-settings-observation-incomplete'};
    await guidancePhase();
    await sweepOverlays(page, 2).catch(() => {});
    const obs=await observe();if(!obs.creation||obs.creation.accountId!==accountId||!obs.creation.mainTableUnique)return {ok:false,reason:'creation-settings-observation-incomplete'};
    if(obs.creation.commissionChecked!==true) await page.evaluate(ensureCommissionInPage);
    if(obs.creation.optionalDirectPayChecked!==false) await page.evaluate(ensureDirectPayOffInPage);
    // Switching commission mode can remount the settings form asynchronously.
    // Keep this draft while the fields settle; every candidate read must still
    // belong to the same account and verified commission/direct-pay mode.
    const settingsFields=(observation,kind)=>observation.elements.filter(e=>e.fillField?.recognized && e.fillField.kind===kind);
    const readSettings=async()=>{
      const observation=await observe();
      const creation=observation.creation;
      if(!creation || creation.accountId!==accountId || creation.mainTableUnique!==true
        || creation.commissionChecked!==true || creation.optionalDirectPayChecked!==false){
        throw new Error('commission-or-direct-pay-state-unknown');
      }
      return observation;
    };
    let toggles;
    try {
      toggles=await until(readSettings,o=>settingsFields(o,'roi').length===1 && settingsFields(o,'budget').length===1,
        settingsReadbackSettleMs,'plan-settings-fields');
    } catch(error) {
      if(error.message==='commission-or-direct-pay-state-unknown')return {ok:false,reason:error.message};
      if(error.message==='plan-settings-fields-timeout')return {ok:false,reason:'roi-budget-fields-not-unique'};
      throw error;
    }
    const period = await page.evaluate(roiPeriodInPage, { select:true, observation:toggles.observation, index:settingsFields(toggles,'roi')[0].index });
    if (period !== '24h' && period !== 'clicked') return {ok:false,reason:'roi-period-24h-'+period};
    if (period === 'clicked') {
      try {
        await until(()=>page.evaluate(roiPeriodInPage), value=>value==='24h',settingsReadbackSettleMs,'roi-period-24h');
        toggles=await until(readSettings,o=>settingsFields(o,'roi').length===1 && settingsFields(o,'budget').length===1,settingsReadbackSettleMs,'plan-settings-fields');
      } catch(error) { return {ok:false,reason:error.message}; }
    }
    if (ctx.useSuggestedRoi) {
      // Read after final selection and period switch. Two matching fresh
      // observations prevent a transient price from the prior form being used.
      let previous = null;
      try {
        const bid = await until(async () => {
          const settings = await readSettings();
          const fields = settingsFields(settings,'roi');
          if (fields.length !== 1 || await page.evaluate(roiPeriodInPage) !== '24h') return null;
          const price = await page.evaluate(suggestedRoiInPage, {
            observation: settings.observation, index: fields[0].index,
          });
          return Number.isFinite(price) && price > 0 ? {price,settings} : null;
        }, current => {
          const stable = current && previous === current.price;
          previous = current?.price;
          return stable;
        }, ctx.suggestionTimeoutMs || 15000, 'platform-suggested-roi');
        targetRoi = bid.price;
        toggles = bid.settings;
      } catch(error) {
        return {ok:false,reason:error.message === 'platform-suggested-roi-timeout'
          ? 'platform-suggested-roi-unavailable' : error.message};
      }
    }
    const roi=settingsFields(toggles,'roi');
    if(!guard.samePositiveDecimalValue(roi[0].value,targetRoi))await page.evaluate(guard.actionApply,{observation:toggles.observation,index:roi[0].index,op:'fill',value:String(targetRoi),kind:'roi'});
    const fresh=await readSettings();const budgetNow=settingsFields(fresh,'budget');
    if(budgetNow.length!==1) return {ok:false,reason:'budget-field-drift'};
    if(!guard.samePositiveDecimalValue(budgetNow[0].value,targetBudget))await page.evaluate(guard.actionApply,{observation:fresh.observation,index:budgetNow[0].index,op:'fill',value:String(targetBudget),kind:'budget'});
    const planName=shanghaiPlanName(businessDate,planNumber);
    await page.evaluate(creationPlanNameInPage,planName);
    // R55: the ROI / budget / name writebacks can land asynchronously, so a single
    // immediate read may still show the pre-write state. Bounded PASSIVE fresh same-account
    // reads (existing until; no new fill, no retry click, no value normalization, STRICT
    // targets untouched) wait for the exact settings to appear; only a persistent mismatch
    // keeps the honest stop — now with desensitized expected/observed settings fields
    // instead of raw DOM / Cookie / publish success. Offline tests may shrink the window
    // through ctx.settingsReadbackSettleMs.
    const settingsMatch=v=>v&&v.creation&&v.creation.accountId===accountId&&v.creation.mainTableUnique===true&&guard.samePositiveDecimalValue(v.creation.roi,targetRoi)&&guard.samePositiveDecimalValue(v.creation.budget,targetBudget)&&v.creation.commissionChecked===true&&v.creation.optionalDirectPayChecked===false&&v.creation.planName===planName;
    let verified=null;
    try { verified=await until(observe,settingsMatch,settingsReadbackSettleMs,'plan-settings-readback-settle'); }
    catch(_) {
      let finalRead=null;
      try { finalRead=await observe(); } catch(_) { finalRead=null; }
      const creation=finalRead&&finalRead.creation;
      return {ok:false,reason:'plan-settings-readback-mismatch',
        expected:{roi:String(targetRoi),budget:String(targetBudget),commissionChecked:true,optionalDirectPayChecked:false,planName},
        observed:creation?{roi:creation.roi===undefined?null:String(creation.roi),budget:creation.budget===undefined?null:String(creation.budget),commissionChecked:creation.commissionChecked===true,optionalDirectPayChecked:creation.optionalDirectPayChecked===true,planName:creation.planName===undefined?null:String(creation.planName)}:null};
    }
    // S56: a final FRESH identity read must block at readiness — settings alone (same ROI/budget/
    // name) never authorize a plan whose creation surface drifted to a foreign account or lost
    // main-table uniqueness after the settings settled.
    const readiness=await observe();
    if(!readiness||!readiness.creation||readiness.creation.accountId!==accountId||readiness.creation.mainTableUnique!==true)return {ok:false,reason:'creation-settings-identity-drift-at-readiness'};
    // Post-configuration guidance (including a config-stage 下一步) must be
    // handled and read back before this plan can reach ready-awaiting-confirmation.
    await guidancePhase();
    if ((await observe()).creation?.visibleDialogCount > 0) {
      await sweepOverlays(page, 2);
      try {
        await until(observe, o=>settingsMatch(o) && o.creation.visibleDialogCount===0,
          settingsReadbackSettleMs,'creation-dialog-clear');
      } catch(error) {
        if(error.message!=='creation-dialog-clear-timeout')throw error;
        return {ok:false,reason:'creation-dialog-still-visible'};
      }
    }
    if (await page.evaluate(roiPeriodInPage) !== '24h') return {ok:false,reason:'roi-period-24h-drift'};
    return {ok:true,planName,...(ctx.useSuggestedRoi ? {suggestedRoi:targetRoi} : {})};
  }
  async function readFinalDialog() { return page.evaluate(finalDialogSnapshotInPage); }
  // ── R39 controlled-reopen driver methods (read the CREATION page, not managerPage) ──
  // resumeKnownFinalOnly's reopen branch needs THREE real callables on the driver; in R38
  // they were referenced but never provided (typeof undefined), so the real recovery entry
  // could not run. These are thin pass-throughs to the SAME in-page guards the normal flow
  // already uses -- no business callback is re-implemented here and no click/await logic is
  // copied into the root.
  // (1) read-only full modal landscape over the shared dialog selector; zero side effects.
  async function readModalLandscape() { return page.evaluate(dialogLandscapeSnapshotInPage); }
  // (2) the single native "发布计划" click via the existing pure guard.publishApply: it
  // re-derives origin/path/account/30-unique/manual/ROI15/budget300/commission/name/directPay
  // from the CURRENT DOM and refuses (throws) on any drift or any visible dialog. The caller
  // passes the already-fresh observation token; we never fabricate it and never bare-click.
  // The real publishApply shape ({clicked:true,published:'unverified'}) is returned verbatim.
  async function clickNativePublishPlan(cmd) { return page.evaluate(guard.publishApply, {...cmd,require24h:true}); }
  // (3) bounded post-click read of BOTH the known final dialog and the full modal landscape.
  // A known unique final resolves immediately with its own snapshot; ANY other visible blocking
  // modal resolves immediately as an unknown-visible dialog so the resume helper refuses rather
  // than waiting it out as "no modal". A frame with no dialog is never enough proof: the only
  // way to report noDialog is to exhaust the bounded window and then see a fresh strict
  // landscape of zero roots. Identity/origin uncertainty (a failed landscape read) is never
  // turned into noDialog. No auto-click, no reopen here; a bounded timeout is evidence-gathering,
  // NOT a publish failure. ctx.awaitFinalDialogTimeoutMs lets offline tests shrink the window.
  async function awaitFinalDialog() {
    const timeoutMs = Number.isInteger(ctx.awaitFinalDialogTimeoutMs) ? ctx.awaitFinalDialogTimeoutMs : 15000;
    let found = null;
    try {
      found = await until(async () => {
        const land = await page.evaluate(dialogLandscapeSnapshotInPage);
        const dlg = await page.evaluate(finalDialogSnapshotInPage);
        if (dlg && dlg.visible === true && !dlg.reason
          && wf.matchFinalExclusionDialog(dlg.text).known && wf.resolveFinalPublishButton(dlg.confirmTarget).ok) return { kind: 'known', dlg };
        if (land && land.ok === true && land.noBlockingModal === false) return { kind: 'unknown', text: (dlg && dlg.text) || (land.dialogTexts || []).join(' ') || 'unknown-blocking-modal' };
        return null;
      }, x => x !== null, timeoutMs, 'await-final-dialog');
    } catch (error) { found = null; }
    if (found && found.kind === 'known') return found.dlg;
    if (found && found.kind === 'unknown') return { visible: true, text: found.text, confirmTarget: null };
    let fresh = null;
    try { fresh = await page.evaluate(dialogLandscapeSnapshotInPage); } catch (_) { fresh = null; }
    if (fresh && fresh.ok === true && fresh.noBlockingModal === true && fresh.finalPresent !== true) return { visible: false, noDialog: true, landscape: fresh };
    return { visible: false, noDialog: false, reason: (fresh && fresh.ok === false) ? 'await-final-dialog-landscape-unproven' : 'await-final-dialog-window-expired' };
  }
  // R40 Objective A: after a real publish the platform auto-redirects the ORIGINAL
  // creation `page` to the same-account management route (the view that actually lists
  // the new plan). Prefer reading THAT live page directly — zero cold-goto, zero tab
  // switch — and only fall back to the strict cold-goto path when the original page is
  // still on creation or otherwise not a credible management view. We never fabricate a
  // filter URL/query, and never treat a sourceFrom=createSuccess string as row proof:
  // success requires the ACTUAL unique exact-name row + complete fields read from the DOM.
  // Only record non-sensitive diagnostics. Do not log DOM text, URLs or cookies.
  async function traceReadError(target, phase, error) {
    if (!ctx.onReadError) return;
    try {
      const message = String(error?.message || '');
      const cause = /waitForFunction.*Timeout|每页条数下拉|100 条选项/.test(message) ? 'page-size-menu'
        : /分页/.test(message) ? 'pagination'
        : /context was destroyed|closed|navigation/i.test(message) ? 'navigation'
        : /Timeout|timeout/.test(message) ? 'timeout' : 'other';
      const info = await target.evaluate(() => {
        const visible = el => el.getClientRects().length > 0;
        const text = document.body?.innerText || '';
        return {
          dialogs: [...document.querySelectorAll('[role=dialog],.aurora-qc-modal,.aurora-qc-drawer,.aurora-qc-popover')].filter(visible).length,
          rateNotice: /访问频繁|操作频繁|过于频繁|请求过多/.test(text),
          challenge: /人机验证|安全验证|滑块验证/.test(text),
          rows: document.querySelectorAll('tr[data-row-key]').length,
          pageSize: Number(document.querySelector('.aurora-qc-pagination-options .aurora-qc-select-content-value')?.innerText?.match(/\d+/)?.[0]) || null,
        };
      }).catch(()=>({}));
      ctx.onReadError({phase, cause, ...info, ...error?.paginationMetrics});
      return info;
    } catch (_) {}
  }
  async function readRowOnRedirectedManagementPage(planName, expectedAccount) {
    if (!page || typeof ctx.readAccountInPage !== 'function') return null;
    let identity;
    try { identity = await page.evaluate(ctx.readAccountInPage); } catch (_) { return null; }
    if (!identity || String(identity.accountId) !== String(expectedAccount)) return null;
    if (typeof identity.url === 'string' && identity.url !== '' && !MANAGEMENT_ROUTE_RE.test(identity.url)) return null;
    let result;
    try {
      if (planPager) {
        if (!managementIdentityHydrated(identity, expectedAccount)) return null;
        const selected = await selectPlanTab(page,'商品自选');
        if (!selected?.clicked) return null;
        const first = await prepareList(page, '商品自选');
        if (first?.hasNext) return null; // Full scan on the verified management page.
      }
      result = await until(() => page.evaluate(readManagementRowsInPage, planName), managementRowComplete(expectedAccount), successManagementReadTimeoutMs, 'success-management-row');
    } catch (error) {
      const msg = String((error && error.message) || '');
      await traceReadError(page,'redirect',error);
      if (/success-management-row-timeout/.test(msg)) return { found: false, reason: 'management-row-or-required-fields-timeout' };
      return { found: false, reason: 'management-row-read-failed' };
    }
    if (String(result.accountId) !== String(expectedAccount)) return { found: false, reason: 'management-account-identity-drift' };
    if (result.rowCount !== 1) return { found: true, uniqueRow: false, accountId: expectedAccount, reason: 'management-plan-name-not-unique' };
    return { found: true, uniqueRow: true, accountId: expectedAccount, ...result.rows[0] };
  }
  // Old initial-only confirmations can move off page one. Never accept a partial scan.
  // Diagnostics have no return channel into the scan. Only project whitelisted primitives.
  function priorTrace(planName, clicked, identity, sink) {
    if (typeof sink !== 'function') return () => {};
    try {
      const u = 'unknown';
      const hash = value => crypto.createHash('sha256').update(value).digest('hex');
      const record = { scanId: crypto.randomUUID(), at: new Date().toISOString(), frozenNameSha256: hash(planName),
        settledIdentityMatch: identity?.accountId ? String(identity.accountId) === String(accountId) : u,
        settledRouteMatch: identity?.url ? MANAGEMENT_ROUTE_RE.test(String(identity.url)) : u,
        branch: ['aurora-radio', 'aurora-tab'].includes(clicked.target) ? clicked.target
          : typeof clicked.cls === 'string' ? 'class-fallback' : u, pages: [] };
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : u;
      const bool = b => typeof b === 'boolean' ? b : u;
      const date = d => typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d)
        && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d) ? d : u;
      const digest = ids => Array.isArray(ids) && ids.every(id => typeof id === 'string' && /^\d{12,20}$/.test(id))
        ? hash(JSON.stringify([...new Set(ids)].sort())) : u;
      const summary = shape => ({ activePage: count(shape?.activePage), pageSize: count(shape?.pageSize),
        total: count(shape?.total), rowCount: count(shape?.rows?.length),
        idsSha256: digest(shape?.rows?.map(r => String(r.id))) });
      let page, before;
      return (event, data, pagination) => {
        try {
          if (event === 'finish') return void sink(record);
          if (event === 'page') {
            before = data.rows.map(r => String(r.id));
            page = { ...summary(data), after: summary(), identityMatch: u, routeMatch: u,
              afterIdentityMatch: u, afterRouteMatch: u, snapshotIdentityMatch: u, snapshotIdsSha256: u,
              snapshotIdsMatch: u, afterIdsMatch: u, readableNames: u, exactHits: u, activeTab: u,
              start: u, end: u, covers20261210: u, statusActive: u, searchActive: u, filterTagsPresent: u };
            record.pages.push(page);
          } else if (event === 'identity' || event === 'afterIdentity') {
            const after = event === 'afterIdentity';
            page[after ? 'afterIdentityMatch' : 'identityMatch'] = data?.accountId ? String(data.accountId) === String(accountId) : u;
            page[after ? 'afterRouteMatch' : 'routeMatch'] = data?.url ? MANAGEMENT_ROUTE_RE.test(String(data.url)) : u;
          } else if (event === 'snapshot') {
            // A successful scan snapshot has already required one readable name per visible row.
            const c = data.controls || {}, start = date(c.start), end = date(c.end);
            Object.assign(page, { snapshotIdentityMatch: data.accountId ? data.accountId === accountId : u,
              snapshotIdsSha256: digest(data.ids), readableNames: count(data.ids?.length), exactHits: count(data.rowCount),
              activeTab: ['商品自选', '全店托管'].includes(c.activeTab) ? c.activeTab : u, start, end,
              covers20261210: start !== u && end !== u && start <= end ? start <= '2026-12-10' && end >= '2026-12-10' : u,
              statusActive: bool(c.statusActive), searchActive: bool(c.searchActive), filterTagsPresent: bool(c.filterTagsPresent) });
            if (Array.isArray(data.ids)) page.snapshotIdsMatch = JSON.stringify(before) === JSON.stringify(data.ids);
          } else if (event === 'after') {
            const rows = Array.isArray(data?.rows) ? data.rows : undefined;
            page.after = summary({ activePage: pagination?.activePage, pageSize: pagination?.pageSize,
              total: pagination?.total, rows });
            if (rows) page.afterIdsMatch = JSON.stringify(before) === JSON.stringify(rows.map(r => String(r.id)));
          }
        } catch (_) { /* observation and sink failures are non-fatal */ }
      };
    } catch (_) { return () => {}; }
  }
  async function readPriorPages(planName, trace) {
    const fail = reason => ({ found: false, reason });
    const { readShopRowsInPage: rows, readShopPaginationInPage: pagination } = ctx;
    const identityOk = async (event) => {
      const live = await managerPage.evaluate(ctx.readAccountInPage);
      trace(event, live);
      return managementIdentityHydrated(live, accountId) && MANAGEMENT_ROUTE_RE.test(String(live.url));
    };
    try {
      let { shape } = await settleShopTabList(rows, pagination);
      const initial = shape;
      trace('page', shape);
      const { total, pageSize } = shape;
      const pages = Math.ceil(total / pageSize);
      if (pages <= 1 && shape.activePage === 1) return null; // keep the normal single-page wait and reload
      if (shape.activePage > pages || pages > 20) return fail('prior-page-limit');
      if (shape.activePage !== 1) {
        if (!await identityOk('identity')) return fail('prior-identity');
        if ((await managerPage.evaluate(ctx.goFirstShopPageInPage))?.clicked !== true) return fail('prior-navigation');
        shape = (await settleShopTabList(rows, pagination, 1)).shape;
      }
      const seen = new Set();
      let hit = null;
      for (let n = 1; n <= pages; n++) {
        if (n > 1 || shape !== initial) trace('page', shape);
        if (!await identityOk('identity')) return fail('prior-identity');
        const ids = shape.rows.map(row => String(row.id));
        if (shape.total !== total || shape.pageSize !== pageSize || shape.activePage !== n
          || ids.length !== Math.min(pageSize, total - (n - 1) * pageSize)) return fail('prior-pagination');
        for (const id of ids) {
          if (!/^\d{12,20}$/.test(id) || seen.has(id)) return fail('prior-id-drift');
          seen.add(id);
        }
        let snap = await managerPage.evaluate(readManagementRowsInPage, { scan: true, name: planName });
        // Counts populate asynchronously after row names. Stay on the same page and
        // verify the exact row before moving on. A reload can restart that fetch.
        const initialRow = snap.rows?.[0];
        if (snap.accountId === accountId && snap.rowCount === 1 && initialRow?.planName === planName &&
            ids.includes(initialRow.planId) && (initialRow.productCount === null || initialRow.accountCount === null)) {
          for (let poll = 0; poll < 16; poll++) {
            await managerPage.waitForTimeout(500);
            const fresh = await managerPage.evaluate(readManagementRowsInPage, { scan: true, name: planName });
            if (fresh.accountId !== accountId || fresh.rowCount !== 1 || fresh.rows?.length !== 1 ||
                fresh.rows[0].planId !== initialRow.planId || fresh.rows[0].planName !== planName ||
                JSON.stringify(fresh.ids) !== JSON.stringify(ids)) return fail('prior-pagination');
            snap = fresh;
            if (managementRowComplete(accountId)(snap)) break;
          }
        }
        trace('snapshot', snap);
        const afterRows = await managerPage.evaluate(rows);
        const afterPagination = await managerPage.evaluate(pagination);
        const after = shopSnapshotShape(afterRows, afterPagination);
        trace('after', afterRows, afterPagination);
        if (!await identityOk('afterIdentity') || snap.accountId !== accountId) return fail('prior-identity');
        if (after?.activePage !== n || after.total !== total || after.pageSize !== pageSize
          || JSON.stringify(after.rows.map(r => String(r.id))) !== JSON.stringify(ids)
          || JSON.stringify(snap.ids) !== JSON.stringify(ids) || snap.rowCount !== snap.rows.length)
          return fail('prior-pagination');
        if (snap.rowCount > 1 || (snap.rowCount && hit)) return fail('prior-duplicate');
        if (snap.rowCount === 1) {
          if (!managementRowComplete(accountId)(snap) || !ids.includes(snap.rows[0].planId)
            || snap.rows[0].planName !== planName) return fail('prior-incomplete');
          hit = snap.rows[0];
          receiptPageNumber=n;
        }
        if (n < pages) {
          if ((await advanceList(managerPage,ctx.goNextShopPageInPage))?.clicked !== true) return fail('prior-navigation');
          shape = (await settleShopTabList(rows, pagination, n + 1)).shape;
        }
      }
      return hit && seen.size === total ? { ...hit, found: true, uniqueRow: true, accountId } : fail('prior-no-row');
    } catch (error) {
      const info=await traceReadError(managerPage,'pagination',error);
      return {...fail('prior-scan-unreadable'),paginationPending:!!error?.paginationMetrics,stop:info?.challenge || info?.rateNotice};
    } finally { trace('finish'); }
  }
  let receiptPage, receiptPageNumber;
  async function pauseReceipt(receipt) {
    const target=receiptPage;
    const verify=async()=>{
      await receipt.allowed();
      const identity=await target.evaluate(ctx.readAccountInPage);
      if(!managementIdentityHydrated(identity,accountId) || !MANAGEMENT_ROUTE_RE.test(String(identity.url)) ||
          receipt.accountId!==accountId) throw new Error('pause-identity-drift');
    };
    await verify();
    // A complete multi-page read ends on the last page, not necessarily the hit.
    if (receiptPageNumber && receiptPageNumber !== (await target.evaluate(ctx.readShopPaginationInPage)).activePage) {
      await target.evaluate(ctx.goFirstShopPageInPage);
      await settleShopTabList(ctx.readShopRowsInPage,ctx.readShopPaginationInPage,1);
      for(let n=2;n<=receiptPageNumber;n++){
        await verify();
        if(!(await advanceList(target,ctx.goNextShopPageInPage))?.clicked) throw new Error('pause-page-missing');
        await settleShopTabList(ctx.readShopRowsInPage,ctx.readShopPaginationInPage,n);
      }
    }
    return require('./single-plan-pause.cjs').pauseReceipt({...receipt,page:target,allowed:verify,
      controller:ctx.createPlanController({}),readRows:readManagementRowsInPage});
  }
  async function readManagementRow({planName,accountId:expectedAccountId,scanPrior,onPriorScan}) {
    receiptPage=managerPage;
    receiptPageNumber=null;
    const acc = String(expectedAccountId || accountId);
    if (acc !== String(accountId)) return { found: false, reason: 'management-account-identity-unknown' };
    const direct = await readRowOnRedirectedManagementPage(planName, acc);
    // R41: a direct-page read that TIMED OUT or ERRORED (found:false with one of the
    // two honest "couldn't read" reasons) must NOT permanently skip the strict cold-goto
    // fallback — the redirected page may simply never render the row list even though the
    // management view itself works. Identity drift / duplicate names / a real success are
    // conclusive and still returned as-is; null (page not a credible management view)
    // falls through exactly like before.
    const fallbackEligible = !!direct && direct.found === false
      && (direct.reason === 'management-row-or-required-fields-timeout' || direct.reason === 'management-row-read-failed');
    if (direct && !fallbackEligible) { receiptPage=page; return direct; }
    await managerPage.goto(managementUrl,{waitUntil:'domcontentloaded',timeout:60000});
    if(String(expectedAccountId||accountId)!==String(accountId))return {found:false,reason:'management-account-identity-unknown'};
    const settled=await settleManagementIdentity(accountId);
    if(!settled.ok)return {found:false,reason:settled.reason};
    const obstruction=await dismissKnownManagementObstructions(accountId);
    if(obstruction&&obstruction.reason&&obstruction.reason!=='management-obstruction-read-unsupported')return {found:false,reason:'management-obstruction-unknown'};
    const clicked=await selectPlanTab(managerPage,'商品自选');
    if(!clicked||clicked.clicked!==true)return {found:false,reason:'management-product-self-tab-not-found'};
    const readOnce=async()=>{
      let first;
      try { first=await prepareList(managerPage,'商品自选'); }
      catch (error) {
        const info = await traceReadError(managerPage,'prepare',error);
        return { reason:'management-row-read-failed', paginationPending:!!error?.paginationMetrics,
          stop:info?.challenge || info?.rateNotice };
      }
      if (first?.hasNext || (scanPrior === true && (!direct || direct.reason==='management-row-or-required-fields-timeout'))) {
        const scanned = await readPriorPages(planName, priorTrace(planName, clicked, settled.identity, onPriorScan));
        if (scanned?.reason === 'prior-no-row' && !scanPrior) return {reason:'management-row-or-required-fields-timeout'};
        // A multi-page row may appear before its fields. Use the same single
        // read-only reload as for an incomplete single-page result.
        if (['prior-incomplete','prior-scan-unreadable'].includes(scanned?.reason)) return {reason:scanned.reason,stop:scanned.stop,paginationPending:scanned.paginationPending};
        if (scanned) return {scanned};
        if (first?.hasNext) return {reason:'management-row-read-failed'};
      }
      try { return {result:await until(()=>managerPage.evaluate(readManagementRowsInPage,planName),managementRowComplete(accountId),managementRowCompleteTimeoutMs,'management-row-complete')}; }
      catch(error) {
        await traceReadError(managerPage,'rows',error);
        if(/management-row-complete-timeout/.test(String(error&&error.message||'')))return {reason:'management-row-or-required-fields-timeout'};
        return {reason:'management-row-read-failed'};
      }
    };
    let read=await readOnce();
    if(read.scanned)return read.scanned;
    // A partial row and a stale last-page count can occur consecutively.
    // Each has one read-only recovery. A second reload is allowed only
    // for a newly observed pagination mismatch after the first reload.
    let reloaded=false, waitedForCount=false;
    for (let attempt=0;attempt<2;attempt++) {
      if (read.stop || read.result || typeof managerPage.reload!=='function' ||
          !['management-row-or-required-fields-timeout','management-row-read-failed','prior-incomplete','prior-scan-unreadable'].includes(read.reason)) break;
      if (attempt && (waitedForCount || !read.paginationPending)) break;
      if (read.paginationPending) waitedForCount=true;
      // The new plan can appear before the server updates the count. Allow
      // propagation once, with no clicks or requests during the wait.
      if (read.paginationPending) await (ctx.waitForCountSync || sleep)(60000);
      try { await managerPage.reload({waitUntil:'domcontentloaded',timeout:60000}); } catch(_) { return {found:false,reason:'management-row-or-required-fields-timeout'}; }
      const resettled=await settleManagementIdentity(accountId);
      if(!resettled.ok)return {found:false,reason:resettled.reason};
      const again=await dismissKnownManagementObstructions(accountId);
      if(again&&again.reason&&again.reason!=='management-obstruction-read-unsupported')return {found:false,reason:'management-obstruction-unknown'};
      const reclicked=await selectPlanTab(managerPage,'商品自选');
      if(!reclicked||reclicked.clicked!==true)return {found:false,reason:'management-product-self-tab-not-found'};
      read=await readOnce();
      if(read.scanned)return read.scanned;
      reloaded=!!read.result;
    }
    if(!read.result)return {found:false,reason:read.reason||'management-row-read-failed'};
    const result=read.result;
    if(result.accountId!==accountId)return {found:false,reason:'management-account-identity-drift'};
    if(result.rowCount!==1)return {found:true,uniqueRow:false,accountId,reason:'management-plan-name-not-unique'};
    return {found:true,uniqueRow:true,accountId,refreshed:reloaded,...result.rows[0]};
  }
  async function readCurrentShopEnableState() {
    try {
      const identity=await managerPage.evaluate(ctx.readAccountInPage);
      if(!identity||String(identity.accountId)!==String(accountId)||!/^https:\/\/qianchuan\.jinritemai\.com\/(?:uni-prom\/overall|overall-prom)(?:[/?#]|$)/i.test(String(identity.url||'')))return {readOk:false,enabled:null,reason:'current-shop-state-identity-or-route-unknown'};
      const readRows=ctx.readShopRowsInPage,readPagination=ctx.readShopPaginationInPage,goFirst=ctx.goFirstShopPageInPage,goNext=ctx.goNextShopPageInPage;
      if(typeof readRows!=='function'||typeof readPagination!=='function'||typeof goFirst!=='function'||typeof goNext!=='function')return {readOk:false,enabled:null,reason:'current-shop-state-read-contract-missing'};
      const allRows=[];
      for(const tabName of ['商品自选','全店托管']) {
        const tab=await selectPlanTab(managerPage,tabName);
        if(!tab||tab.clicked!==true)return {readOk:false,enabled:null,reason:'current-shop-state-tab-not-confirmed:'+tabName};
        await prepareList(managerPage,tabName);
        // R36: a just-switched tab may briefly show the PREVIOUS tab's cached total
        // or an intermediate total that later grows; the FIRST numeric total is not
        // settled. Settle the rows + pagination twice-consecutive-consistent (with
        // hasNext page math) BEFORE goFirst, then again on page 1, and never accept
        // an old / transient numeric. Timeout is an honest refusal, never enabled.
        let settled;
        try { settled=await settleShopTabList(readRows,readPagination); }
        catch(error){ return {readOk:false,enabled:null,reason:'current-shop-state-tab-settle-timeout:'+tabName}; }
        const first=await managerPage.evaluate(goFirst);
        if(first&&first.reason)return {readOk:false,enabled:null,reason:'current-shop-state-first-page-unavailable:'+tabName};
        try { settled=await settleShopTabList(readRows,readPagination,1); }
        catch(error){ return {readOk:false,enabled:null,reason:'current-shop-state-tab-settle-timeout:'+tabName}; }
        let shape=settled.shape;
        if(shape.activePage!==1)return {readOk:false,enabled:null,reason:'current-shop-state-first-page-not-settled:'+tabName};
        const allTabRows=[];const total=shape.total;const pageSize=shape.pageSize;
        if(!Number.isInteger(total)||total<1||!Number.isInteger(pageSize)||pageSize<1)return {readOk:false,enabled:null,reason:'current-shop-state-list-incomplete:'+tabName};
        const totalPages=Math.ceil(total/pageSize);let currentPage=1;
        for(let pageNo=1;pageNo<=totalPages;pageNo++) {
          if(shape.total!==total)return {readOk:false,enabled:null,reason:'current-shop-state-total-drift:'+tabName};
          if(shape.activePage!==pageNo)return {readOk:false,enabled:null,reason:'current-shop-state-page-identity-unknown:'+tabName};
          if(shape.hasNext!==(pageNo<totalPages))return {readOk:false,enabled:null,reason:'current-shop-state-pagination-incomplete:'+tabName};
          const ids=shape.rows.map(row=>String(row.id||''));
          const expectedOnPage=pageNo<totalPages?pageSize:(total-(pageNo-1)*pageSize);
          if(ids.length!==expectedOnPage)return {readOk:false,enabled:null,reason:'current-shop-state-list-incomplete:'+tabName};
          if(ids.some(id=>!/^\d{12,20}$/.test(id))||new Set(ids).size!==ids.length||allTabRows.some(row=>ids.includes(String(row.id))))return {readOk:false,enabled:null,reason:'current-shop-state-row-ids-unknown:'+tabName};
          allTabRows.push(...shape.rows);
          if(pageNo<totalPages) {
            const before=ids.slice().sort().join(',');
            const move=await advanceList(managerPage,goNext);
            if(!move||move.clicked!==true)return {readOk:false,enabled:null,reason:'current-shop-state-next-page-unavailable:'+tabName};
            try { shape=await until(async()=>{const [r2,p2]=await Promise.all([managerPage.evaluate(readRows),managerPage.evaluate(readPagination)]);const s=shopSnapshotShape(r2,p2);if(!s||s.total!==total||s.activePage!==pageNo+1)return null;if(s.rows.map(row=>String(row.id||'')).sort().join(',')===before)return null;return s;},x=>x!==null,managementTabSettleTimeoutMs,'current-shop-state-page'); }
            catch(error){ return {readOk:false,enabled:null,reason:'current-shop-state-page-transition-timeout:'+tabName}; }
          }
        }
        if(allTabRows.length!==total)return {readOk:false,enabled:null,reason:'current-shop-state-total-mismatch:'+tabName};
        allRows.push(...allTabRows);
      }
      const ids=allRows.map(row=>String(row.id||''));
      if(new Set(ids).size!==ids.length)return {readOk:false,enabled:null,reason:'current-shop-state-cross-tab-duplicate-plan-id'};
      const states=allRows.map(row=>row.switchChecked);
      if(states.some(value=>typeof value!=='boolean'))return {readOk:false,enabled:null,reason:'current-shop-state-switch-unknown'};
      if(states.some(value=>value!==states[0]))return {readOk:false,enabled:null,reason:'current-shop-state-mixed'};
      return {readOk:true,enabled:states[0],accountId:String(accountId),rowCount:states.length,source:'fresh-exact-shop-both-plan-tabs-complete-switches'};
    } catch(error) { return {readOk:false,enabled:null,reason:'current-shop-state-read-failed:'+(error&&error.message||'unknown')}; }
  }
  async function readExistingPlanIds() {
    return managerPage.evaluate(()=>[...document.querySelectorAll('tr[data-row-key]')].map(r=>r.getAttribute('data-row-key')).filter(x=>/^\d{12,20}$/.test(String(x))));
  }
  // Trusted read-only absence scan for the final-only resume path. It does NOT
  // reuse the plain publish main's readManagementRow semantics and makes ZERO
  // writes: it reuses the SAME managerPage / ctx identity + 商品自选 tab + the
  // existing shop row/pagination/first/next readers and exhaustively walks EVERY
  // page of the correct account's 商品自选 list. After a goto / tab switch the SPA
  // briefly shows the previous tab's cached total or an intermediate total that later
  // grows (real evidence: parseable total 10 while the tab actually has 32 rows across
  // 4 pages, hasNext true). The FIRST numeric total is therefore NOT trusted: the list
  // is settled only when rows + pagination are complete AND two consecutive reads agree
  // (total/pageSize/activePage/rows-length) AND the pagination is arithmetically
  // consistent (hasNext === activePage < ceil(total/pageSize)). Absence is confirmed ONLY
  // when the account is correct and stays identical on every page, the scan walks EVERY
  // page to the last (strict hasNext completion), the frozen total never drifts mid-scan,
  // ids are unique/non-duplicate, per-page row counts match the page capacity, and this
  // exact plan name appears 0 times (or a settled total===0 with a loaded empty state).
  // Any identity drift, mid-scan total change, timeout, missing field or unexhausted scan
  // returns absenceConfirmed:false. When absent it also returns every pre-existing plan id
  // (from ALL pages, not one page) so the caller can freeze the old-id set BEFORE the
  // single final click; a present name (>=1) is refused. It never clicks and never mutates state.
  async function readManagementAbsence({planName,accountId:expectedAccountId}={}) {
    const expected=String(expectedAccountId||accountId);
    if(expected!==String(accountId))return {absenceConfirmed:false,absent:false,present:false,reason:'absence-account-identity-unknown'};
    try {
      await managerPage.goto(managementUrl,{waitUntil:'domcontentloaded',timeout:60000});
      const settled=await settleManagementIdentity(accountId);
      if(!settled.ok)return {absenceConfirmed:false,absent:false,present:false,reason:settled.reason};
      const obstruction=await dismissKnownManagementObstructions(accountId);
      if(obstruction&&obstruction.reason&&obstruction.reason!=='management-obstruction-read-unsupported')return {absenceConfirmed:false,absent:false,present:false,reason:'management-obstruction-unknown'};
      const tab=await selectPlanTab(managerPage,'商品自选');
      if(!tab||tab.clicked!==true)return {absenceConfirmed:false,absent:false,present:false,reason:'absence-tab-not-confirmed'};
      if(typeof ctx.readShopRowsInPage!=='function'||typeof ctx.readShopPaginationInPage!=='function'||typeof ctx.goFirstShopPageInPage!=='function'||typeof ctx.goNextShopPageInPage!=='function')return {absenceConfirmed:false,absent:false,present:false,reason:'absence-read-contract-missing'};
      let listSettled;
      try { await prepareList(managerPage,'商品自选'); listSettled=await settleShopTabList(ctx.readShopRowsInPage,ctx.readShopPaginationInPage); }
      catch(error){ return {absenceConfirmed:false,absent:false,present:false,reason:'absence-tab-list-settle-timeout'}; }
      let shape=listSettled.shape;
      if(shape.activePage!==1){
        const first=await managerPage.evaluate(ctx.goFirstShopPageInPage);
        if(first&&first.reason)return {absenceConfirmed:false,absent:false,present:false,reason:'absence-first-page-unavailable'};
        try { listSettled=await settleShopTabList(ctx.readShopRowsInPage,ctx.readShopPaginationInPage,1); }
        catch(error){ return {absenceConfirmed:false,absent:false,present:false,reason:'absence-tab-list-settle-timeout'}; }
        shape=listSettled.shape;
        if(shape.activePage!==1)return {absenceConfirmed:false,absent:false,present:false,reason:'absence-first-page-not-settled'};
      }
      const baseTotal=shape.total,pageSize=shape.pageSize,totalPages=Math.ceil(baseTotal/pageSize);
      if(baseTotal===0){
        const emptyName=await managerPage.evaluate(readManagementRowsInPage,planName);
        const ident0=await managerPage.evaluate(ctx.readAccountInPage);
        if(!ident0||String(ident0.accountId)!==String(accountId))return {absenceConfirmed:false,present:false,reason:'absence-page-identity-drift'};
        if(emptyName&&emptyName.rowCount===0&&shape.emptyState===true&&shape.rows.length===0)
          return {absenceConfirmed:true,absent:true,present:false,seenPlanIds:[],accountId,account:expected,total:0,pages:1};
        return {absenceConfirmed:false,absent:false,present:false,reason:'absence-zero-total-not-confirmed-empty'};
      }
      const seenPlanIds=[];let nameMatches=0,scanned=0;
      for(let pageNo=1;pageNo<=totalPages;pageNo++){
        if(shape.total!==baseTotal)return {absenceConfirmed:false,present:false,reason:'absence-total-drift'};
        if(shape.activePage!==pageNo)return {absenceConfirmed:false,present:false,reason:'absence-page-identity-unknown'};
        if(shape.hasNext!==(pageNo<totalPages))return {absenceConfirmed:false,present:false,reason:'absence-pagination-incomplete'};
        const ident=await managerPage.evaluate(ctx.readAccountInPage);
        if(!ident||String(ident.accountId)!==String(accountId))return {absenceConfirmed:false,present:false,reason:'absence-page-identity-drift'};
        const nameRes=await managerPage.evaluate(readManagementRowsInPage,planName);
        if(!Number.isInteger(nameRes?.rowCount)||nameRes.rowCount<0)return {absenceConfirmed:false,present:false,reason:'absence-name-read-incomplete'};
        nameMatches+=nameRes.rowCount;
        const ids=shape.rows.map(r=>String(r&&r.id||''));
        const expectedOnPage=pageNo<totalPages?pageSize:(baseTotal-(pageNo-1)*pageSize);
        if(ids.length!==expectedOnPage)return {absenceConfirmed:false,present:false,reason:'absence-row-count-mismatch'};
        if(ids.some(id=>!/^\d{12,20}$/.test(id))||new Set(ids).size!==ids.length)return {absenceConfirmed:false,present:false,reason:'absence-row-ids-unknown'};
        if(seenPlanIds.some(x=>ids.includes(x)))return {absenceConfirmed:false,present:false,reason:'absence-duplicate-plan-id'};
        seenPlanIds.push(...ids);scanned+=ids.length;
        if(pageNo<totalPages){
          const before=ids.slice().sort().join(',');
          const move=await advanceList(managerPage,ctx.goNextShopPageInPage);
          if(!move||move.clicked!==true)return {absenceConfirmed:false,present:false,reason:'absence-next-page-unavailable'};
          try { shape=await until(async()=>{const [r2,p2]=await Promise.all([managerPage.evaluate(ctx.readShopRowsInPage),managerPage.evaluate(ctx.readShopPaginationInPage)]);const s=shopSnapshotShape(r2,p2);if(!s||s.total!==baseTotal||s.activePage!==pageNo+1)return null;if(s.rows.map(x=>String(x&&x.id||'')).sort().join(',')===before)return null;return s;},x=>x!==null,managementTabSettleTimeoutMs,'absence-page'); }
          catch(error){ return {absenceConfirmed:false,present:false,reason:'absence-page-transition-timeout'}; }
        }
      }
      if(scanned!==baseTotal||seenPlanIds.length!==baseTotal)return {absenceConfirmed:false,present:false,reason:'absence-total-mismatch'};
      if(nameMatches>=1)return {absenceConfirmed:false,absent:false,present:true,seenPlanIds,account:expected,total:baseTotal,nameMatches,reason:'absence-plan-name-present'};
      return {absenceConfirmed:true,absent:true,present:false,seenPlanIds,account:expected,accountId:expected,total:baseTotal,pages:totalPages};
    } catch(error){ return {absenceConfirmed:false,present:false,reason:'absence-scan-failed:'+(error&&error.message||'unknown')}; }
  }
  async function saveCookies() {
    // R55 offline seam: tests substitute the whole live writeback (fingerprinted file
    // write + probe) with a stub result so the guidance phase's cookie-persisted contract
    // can be proven offline. Production callers pass no override and are unchanged.
    if (typeof ctx.saveCookies === 'function') return ctx.saveCookies();
    const session=opened&&opened.cookieSession;
    if(!session||!context||!session.filePath||!session.startFingerprint)return {status:'skipped',reason:'live-cookie-session-unavailable'};
    const probe=await managerPage.evaluate(guard.cookieIdentityProbe,accountId);
    const {writebackSessionCookies,fingerprintFile}=require(path.join(projectRoot,'src/login/cookie-writeback'));
    let expectedWrite=null;
    const ownedContext=new Proxy(context,{get(target,property){
      if(property!=='cookies')return Reflect.get(target,property,target);
      return async(...args)=>{
      const cookies=await Reflect.apply(Reflect.get(target,'cookies',target),target,args);
      if(Array.isArray(cookies)) {
        const serialized=JSON.stringify(cookies,null,2);
        expectedWrite={
          sha256:crypto.createHash('sha256').update(serialized,'utf8').digest('hex'),
          bytes:Buffer.byteLength(serialized,'utf8'),
          count:cookies.length,
          domains:new Set(cookies.map(cookie=>cookie&&cookie.domain)).size,
        };
      }
      return cookies;
      };
    }});
    const summary=await guard.runSaveCookies({}, {context:ownedContext,cookieSession:session,probe,accountId,writeback:opts=>writebackSessionCookies(opts)});
    if(summary.status==='saved') {
      const fp=fingerprintFile(session.filePath);
      const proof=guard.updateCookieSessionFingerprint(session,summary,expectedWrite,fp);
      if(!proof.updated)return {status:'failed',reason:proof.reason||'cookie-post-write-fingerprint-readback-mismatch'};
    }
    return {status:summary.status,reason:summary.reason||null,count:summary.count||null,bytes:summary.bytes||null,domains:summary.domains||null,conflict:summary.conflict===true};
  }
  const guidancePhase=()=>runGuidancePhase(page,{accountId,saveCookies,persistFlags:typeof ctx.persistFlags==='function'?ctx.persistFlags:async()=>{
    const captured=await page.evaluate(guidanceStorageCaptureInPage,accountId);
    return persistPrivateGuidanceState(guidanceFilePath(accountId,ctx.guidancePrivateDir),accountId,(captured&&captured.values)||[]);
  }});
  return {openCreationPage:async()=>{
    const creationPage=await context.newPage();
    await creationPage.goto(creationUrl,{waitUntil:'domcontentloaded',timeout:60000});
    page=creationPage;
    await sweepOverlays(page, 3); // 创建页一打开就清浮窗（用户指令：出现即点掉）
    const obs=await until(observe,x=>x.creation&&x.creation.accountId===accountId,30000,'creation-page-identity');
    const guidance=await guidancePhase();
    if(obs.creation.commissionChecked!==true) await page.evaluate(ensureCommissionInPage);
    const fresh=await observe();
    return {header:{originOk:/^https:\/\/qianchuan\.jinritemai\.com$/.test(new URL(fresh.url).origin),accountId:fresh.creation.accountId,commissionOptionPresent:fresh.creation.commissionChecked===true},guidance:{handled:guidance.handled,flagsSaved:guidance.flagsSaved===true}};
  },browseProducts,bindAccountsToAll,readMainTable,awaitMainTableStable,repairDraft,configurePlan,readFinalDialog,readModalLandscape,clickNativePublishPlan,awaitFinalDialog,readManagementRow,pauseReceipt,readManagementAbsence,readCurrentShopEnableState,readExistingPlanIds,saveCookies,commitPicker,
    observe:async()=>{
      const obs=await observe();
      if(obs.creation) obs.creation.roiPeriod=await page.evaluate(roiPeriodInPage);
      return obs;
    },
    clickFinalConfirm:async({expectedText})=>page.evaluate(clickFinalConfirmInPage,{text:expectedText}),
    evaluate:(fn,arg)=>page.evaluate(fn,fn===guard.publishApply?{...arg,require24h:true}:arg),
    get page(){return page;},get managerPage(){return managerPage;},get resolvedBoundAccounts(){return resolvedTargets?resolvedTargets.slice():null;},get guidancePrivateDir(){return ctx.guidancePrivateDir||null;}};
}

function shanghaiPlanName(date, planNumber, nowMs) {
  const now=new Date(nowMs===undefined?Date.now():nowMs);
  const p=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(now);
  const get=t=>(p.find(x=>x.type===t)||{}).value||'00';
  return `${date}_千川乘方_${get('hour')}:${get('minute')}:${get('second')}${planNumber>1?'_'+planNumber:''}`;
}

function reserveFinalAndRecord(attemptFile, frozen) {
  guard.consumeFinalConfirmationOnce(attemptFile,frozen.confirmationId,frozen.manifestHash);
}

async function inspectRecoveryOnly({root, unresolved, state, business}) {
  const biz=business||wf.BUSINESS;
  const {loadConfig}=require(path.join(root,'src/config'));
  const {openChengfangShop,readChengfangAccountInPage,clickChengfangSubTab,closeBrowser}=require(path.join(root,'src/adapters/chengfang-reader'));
  const result=loadConfig();if(!result.ready)throw new Error('project-config-not-ready');
  // Read-only recovery must NOT be blocked by the external monitor `enabled` flag,
  // and a generic shop whose config accountId is null must still be openable: the
  // unique named row is selected, a KNOWN local account that differs from the frozen
  // business account is refused, and an UNKNOWN local account defers to the live check
  // below BEFORE any sub-tab click or readback.
  const shopCfg=shopProfile.selectNamedShopConfig(result.config,biz.shop,{accountId:biz.accountId});
  // Thread the frozen business account into the navigation object as a HINT only;
  // the live identity is STILL re-checked below before any tab click / readback.
  const opened=await openChengfangShop({loginCfg:result.config.login,shopCfg:navigationShopCfg(shopCfg,biz.accountId),headless:false});
  try {
    const identity=await opened.target.evaluate(readChengfangAccountInPage);
    if(biz.accountId!=null&&String(identity.accountId)!==String(biz.accountId))throw new Error('recovery-account-identity-unknown');
    await opened.target.evaluate(clickChengfangSubTab('商品自选'));
    const active=state.active&&state.active.frozen;
    if(!active)return {status:'recovery-unresolved-no-frozen-plan',unresolvedCount:unresolved.length};
    const rows=await opened.target.evaluate(readManagementRowsInPage,active.planName);
    return {status:'read-only-recovery-observed',planName:active.planName,rowCount:rows.rowCount,accountId:rows.accountId,unresolvedCount:unresolved.length};
  } finally { await closeBrowser(opened.browser); }
}

// ── narrow final-confirm-only resumption (exported, dependency-injected) ──────
// resumeKnownFinalOnly resumes ONLY the single plan whose initial publish already
// dispatched but whose FINAL mutual-exclusion confirm stopped with reason
// 'unknown-or-new-final-dialog' and left finalConsumed empty. It NEVER replays the
// initial publish, never resets nonce/day-state/unknown back to dispatched, and does
// not open a browser/CDP or touch the network itself: every live reader and every
// file path is injected, and there is no import-time side effect (main() is not
// called). Normal `main` stays read-only-recovery; this is a deliberate, separately
// authorized entry the host brain may call with a page it ALREADY owns.
//
// R34A hardening:
//   * pre-existing plan IDs are FROZEN from the trusted management ABSENCE scan
//     BEFORE any consumption/click; the post-click "is this planId new?" test uses
//     that frozen set, never a re-read of the (already updated) management page, so
//     a just-created id can never be misclassified as plan-id-not-new;
//   * absence uses readManagementAbsence (a real createRealDrivers method): it must
//     report absenceConfirmed===true, correct account, an exhausted full-page scan and
//     the complete seenPlanIds. A found:false with timeout/identity-unknown/unexhausted
//     scan is NOT trusted and yields ZERO consumption and ZERO clicks;
//   * the frozen manifest hash is RECOMPUTED from the durable active.frozen and must
//     match its own claimed hash (no tampered frozen passing on copied fields);
//   * after a confirmed absence the creation page is re-observed fresh (name/30 unique
//     ids/integer manual>=1/ROI15/day300/commission ON/direct-pay OFF/origin/account)
//     and the modal must be the KNOWN unique body with a unique enabled semantic button;
//   * the final confirm stays a durable one-shot reservation BEFORE the single click;
//     any dispatch exception is recorded 'unknown' and never retried;
//   * business SUCCESS is persisted durably first (both attempt ledgers + published
//     products + day-state plans/firstPublishedPlan), and the ordinary enable hook is
//     only READ afterwards via planPostPublishEnable: a fresh readOk+enabled keeps
//     published-success (next main may continue to the next plan), while paused/mixed/
//     unknown or an unverified hook reports post-publish-enable-stopped WITHOUT discarding
//     the published fact and WITHOUT ever assuming it was enabled.
// S68: two exported entries share ONE private core. resumeKnownFinalOnly keeps its
// EXACT public manual contract (fresh humanAuth + durable manual consumption record
// required; it NEVER falls back to the scheduled policy). resumeScheduledKnownFinalOnly
// is the separate scheduled authority for the same single stopped final: same frozen/
// hash/day/initial-unknown/final-unconsumed/absence/30-goods/readback/durable-persist
// guards, but authorized by the durable recurring-user-policy marker + an exactly
// matching recurringAuth record + a TRUSTED fresh recurringPolicyProvider revalidation
// (before the absence scan, immediately before the final consumption and AGAIN
// immediately before the final click). It never requires or writes a manual
// consumption, never fabricates a human authorization, and NEVER allows the reopen /
// native-initial-click path. No API route and no runtime loop call it; the Root
// one-shot operator invokes it on the retained page only after acceptance.
const RECURRING_POLICY_AUTHORITY = 'recurring-user-policy';

async function resumeKnownFinalOnly(deps) { return resumeKnownFinalCore(deps || {}, 'manual'); }

async function resumeScheduledKnownFinalOnly(deps) {
  const dd = deps || {};
  const policyAuthorizedAt = new Date(typeof dd.nowMs === 'function' ? dd.nowMs() : (dd.nowMs != null ? dd.nowMs : Date.now())).toISOString();
  const r = await resumeKnownFinalCore(dd, 'scheduled');
  return (r && typeof r === 'object') ? Object.assign({}, r, { authorizedBy: RECURRING_POLICY_AUTHORITY, humanApproved: false, policyAuthorizedAt }) : r;
}

async function resumeKnownFinalCore(d, authorityMode) {
  const auto = authorityMode === 'scheduled';
  const nowOf = () => (typeof d.nowMs === 'function' ? d.nowMs() : (d.nowMs != null ? d.nowMs : Date.now()));
  const now = nowOf();
  // trusted business（客户 2026-10-11）：默认回落 legacy 冻结默认（accountId/roi/30 商品），
  // 显式传入则按该店身份/ROI 泛化；默认路径行为不变（legacy 兼容）。
  const business = wf.bizOf(d.business);
  const account = String(business.accountId);
  const expectedRoi = (typeof business.roi === 'number' && Number.isFinite(business.roi) && business.roi > 0) ? business.roi : 15;
  // 日预算随可信 business（S4：排程 policy 可到 450）；缺失回落 legacy 300，legacy 原行为不变。
  const expectedBudget = (typeof business.dailyBudget === 'number' && Number.isFinite(business.dailyBudget) && business.dailyBudget > 0) ? business.dailyBudget : 300;
  const refuse = (reason) => ({ status: 'refused', reason, clicked: false, clicks: 0 });
  const need = (name) => { if (typeof d[name] !== 'function') throw new Error('resume-dependency-missing:' + name); };
  for (const fn of ['observeCreation', 'readFinalDialog', 'clickFinalConfirm', 'readManagementRow', 'readManagementAbsence']) need(fn);
  if (!d.stateFile || !d.publishedFile || !d.attemptsFile) throw new Error('resume-file-scope-missing');

  const frozen = d.frozen;
  // 目录耗尽部分发布：以冻结商品数为准（1..店配置上限），不再强制满额 30。
  const productsPerPlan = (frozen && Number.isInteger(frozen.productsPerPlan) && frozen.productsPerPlan >= 1)
    ? frozen.productsPerPlan
    : ((frozen && Array.isArray(frozen.productIds) && frozen.productIds.length >= 1)
      ? frozen.productIds.length
      : (Number.isInteger(business.productsPerPlan) ? business.productsPerPlan : wf.BUSINESS.productsPerPlan));
  if (!frozen || !frozen.confirmationId || !frozen.manifestHash || !frozen.planName
    || !(Number.isInteger(frozen.planNumber) && frozen.planNumber >= 1 && frozen.planNumber <= 10)
    || !frozen.businessDate || !frozen.runId) return refuse('expected-frozen-incomplete');
  if (String(frozen.accountId) !== account) return refuse('expected-frozen-account-mismatch');

  // Same business-day guard: a stopped final confirm is only resumable today.
  if (wf.shanghaiDate(now) !== String(frozen.businessDate)) return refuse('business-date-changed');
  const businessDate = String(frozen.businessDate);

  let state;
  try { state = wf.loadDayState(d.stateFile, businessDate); } catch (e) { return refuse('day-state-unreadable:' + (e && e.message)); }
  const active = state.active;
  if (!active || active.status !== 'publish-unknown' || active.reason !== 'unknown-or-new-final-dialog') return refuse('not-the-unique-stopped-final-confirm');
  // Scheduled mode rides ONLY a durable active that itself records the recurring
  // policy authority; a manual-only stopped final never enters the auto path.
  if (auto && active.authorizedBy !== RECURRING_POLICY_AUTHORITY) return refuse('recurring-authority-marker-missing');
  const af = active.frozen;
  if (!af || af.confirmationId !== frozen.confirmationId || af.manifestHash !== frozen.manifestHash
    || Number(af.planNumber) !== Number(frozen.planNumber) || String(af.runId) !== String(frozen.runId)
    || String(af.businessDate) !== businessDate || String(af.accountId) !== account
    || af.planName !== frozen.planName) return refuse('active-frozen-mismatch');
  // Recompute the durable frozen's own hash: a tampered frozen (fields edited but the
  // hash copied, or vice-versa) fails this and cannot ride the resume path.
  if (wf.manifestHash(af) !== af.manifestHash) return refuse('frozen-manifest-tampered');
  if ((af.productIds || []).map(String).join(',') !== (frozen.productIds || []).map(String).join(',')) return refuse('frozen-product-ids-mismatch');

  // Authority block. MANUAL (unchanged contract): latest same-day human authorization
  // (host passes the user's explicit acceptance) plus the durable human-consumption
  // record already written by the confirmation UI; missing either still refuses and
  // there is NO scheduled fallback. SCHEDULED: an exactly-matching recurringAuth
  // record (authorizedBy recurring-user-policy, humanApproved:false — never a forged
  // human authorization) plus a TRUSTED fresh policy provider; the manual consumption
  // list is never required and never written on this path.
  const ha = auto ? null : d.humanAuth;
  if (auto) {
    const ra = d.recurringAuth;
    if (!ra || ra.authorizedBy !== RECURRING_POLICY_AUTHORITY || ra.humanApproved !== false
      || ra.confirmationId !== frozen.confirmationId || ra.manifestHash !== frozen.manifestHash
      || Number(ra.planNumber) !== Number(frozen.planNumber) || String(ra.businessDate) !== businessDate
      || ra.planName !== frozen.planName || String(ra.accountId) !== account) return refuse('recurring-authorization-mismatch');
    if (typeof d.recurringPolicyProvider !== 'function') return refuse('recurring-policy-provider-missing');
  } else {
    if (!ha || ha.authorized !== true || ha.confirmationId !== frozen.confirmationId
      || ha.manifestHash !== frozen.manifestHash || Number(ha.planNumber) !== Number(frozen.planNumber)
      || String(ha.businessDate) !== businessDate || ha.planName !== frozen.planName) return refuse('human-authorization-mismatch');
    const consumed = (state.confirmationConsumptions || []).filter(c => c && c.confirmationId === frozen.confirmationId && c.manifestHash === frozen.manifestHash && Number(c.planNumber) === Number(frozen.planNumber));
    if (consumed.length === 0) return refuse('human-consumption-record-missing');
  }

  // Initial attempt must exist as 'unknown' (the official stop overwrote dispatched);
  // finalConsumed must be absent (this is the FIRST final attempt, never a replay).
  let attempts;
  try { attempts = guard.loadAttemptsStore(d.attemptsFile); } catch (e) { return refuse('attempts-unreadable:' + (e && e.message)); }
  const init = attempts.consumed[frozen.confirmationId];
  if (!init || init.status !== 'unknown' || init.manifestHash !== frozen.manifestHash
    || String(init.runId) !== String(frozen.runId) || String(init.businessDate) !== businessDate
    || Number(init.planNumber) !== Number(frozen.planNumber)) return refuse('initial-attempt-not-unknown');
  if (Object.prototype.hasOwnProperty.call(attempts.finalConsumed, frozen.confirmationId)) return refuse('final-already-consumed');

  // Fresh scheduled-authority revalidation (auto mode only). Root passes a TRUSTED
  // provider that reads the actual verified localhost policy state fresh on EVERY
  // call; any provider error, unreadable shape, disabled / autoConfirm-off policy,
  // budget drift, removed/disabled/foreign shop, ROI drift, an out-of-range cap or a
  // frozen planNumber above the cap, and any Shanghai-day change fail closed here
  // with ZERO future marks/clicks. Manual mode never calls this.
  async function scheduledAuthorityDrift() {
    if (wf.shanghaiDate(nowOf()) !== businessDate) return 'business-date-changed';
    let fresh;
    try { fresh = await d.recurringPolicyProvider(); } catch (e) { return 'recurring-policy-provider-failed:' + (e && e.message); }
    const policy = fresh && fresh.policy;
    const shop = fresh && fresh.shop;
    if (!policy || typeof policy !== 'object') return 'recurring-policy-unreadable';
    if (policy.enabled !== true) return 'recurring-policy-disabled';
    if (policy.autoConfirm !== true) return 'recurring-policy-autoconfirm-off';
    if (!guard.samePositiveDecimalValue(policy.dailyBudget, expectedBudget)) return 'recurring-policy-budget-drift';
    if (!shop || typeof shop !== 'object' || shop.missing === true) return 'recurring-policy-shop-missing';
    if (shop.deleted === true) return 'recurring-policy-shop-deleted';
    // Real provider shape: `shop.id` is the shop NAME / internal application identifier,
    // NEVER the ad accountId, so it is deliberately NOT compared to the account. Identity
    // is proven ONLY by the four strict checks below; a MISSING identity/ROI field is never
    // defaulted to "allowed" (fail closed), and enabled must be exactly true.
    if (shop.enabled !== true) return 'recurring-policy-shop-disabled';
    if (shop.name == null || String(shop.name) !== String(business.shop)) return 'recurring-policy-shop-name-drift';
    if (shop.accountId == null || String(shop.accountId) === '' || String(shop.accountId) !== account) return 'recurring-policy-shop-account-drift';
    if (shop.targetRoi == null || String(shop.targetRoi) === '' || !guard.samePositiveDecimalValue(shop.targetRoi, expectedRoi)) return 'recurring-policy-roi-drift';
    // Per-shop cap: a valid 1..10 shop value wins, else a valid 1..10 policy value,
    // else the legacy default 3; the frozen planNumber must fit under it.
    let cap = 3;
    if (Number.isInteger(shop.plansPerShopPerDay) && shop.plansPerShopPerDay >= 1 && shop.plansPerShopPerDay <= 10) cap = shop.plansPerShopPerDay;
    else if (Number.isInteger(policy.plansPerShopPerDay) && policy.plansPerShopPerDay >= 1 && policy.plansPerShopPerDay <= 10) cap = policy.plansPerShopPerDay;
    if (Number(frozen.planNumber) > cap) return 'recurring-policy-plan-cap-exceeded';
    // S71 (Root date-boundary counterexample): the provider await above is a real async
    // boundary. The check at the TOP of this function proves the day was still correct
    // BEFORE the await, but the Shanghai business day may flip DURING it — the Root
    // reproduction shows a call that started on day D and resumed on day D+1 still
    // reaching the actual click. Re-verify the current Shanghai day AFTER the await so
    // that every await-to-click path (gate before absence, gate B before the final
    // consumption, gate C immediately before the final click) stays same-day fresh. A
    // flip here is still pre-click: gate B refuses with ZERO marks, gate C leaves the
    // already-reserved final 'unknown' (never replayed) and performs ZERO clicks.
    if (wf.shanghaiDate(nowOf()) !== businessDate) return 'business-date-changed';
    return null;
  }

  // Trusted read-only absence BEFORE anything is consumed or clicked. Only a fully
  // exhausted, correct-account scan that reports absenceConfirmed===true with a
  // complete seenPlanIds may proceed; the frozen old-id set is taken from here and is
  // the ONLY set used to judge the new plan id as "new" after the click.
  if (auto) { const drift = await scheduledAuthorityDrift(); if (drift) return refuse('scheduled-policy-drift-before-absence:' + drift); }
  const abs = await d.readManagementAbsence({ planName: frozen.planName, accountId: account });
  if (abs && abs.present === true) return refuse('already-published-in-manager');
  if (!abs || abs.absenceConfirmed !== true) return refuse('management-absence-untrusted');
  if (String(abs.accountId || abs.account) !== account) return refuse('management-absence-account-mismatch');
  if (!Array.isArray(abs.seenPlanIds)) return refuse('management-absence-seen-ids-missing');
  const frozenOldPlanIds = abs.seenPlanIds.map(String);

  // Fresh creation re-observe against the frozen manifest.
  const obs = await d.observeCreation();
  const o = obs && obs.creation ? obs.creation : obs;
  if (!o || o.originOk !== true || o.pathOk !== true || String(o.accountId) !== account) return refuse('creation-origin-or-account-drift');
  if (String(o.planName) !== String(frozen.planName)) return refuse('creation-plan-name-drift');
  if (Number(o.uniqueProductCount) !== productsPerPlan || Number(o.productRowCount) !== productsPerPlan
    || !Array.isArray(o.productIds) || o.productIds.length !== productsPerPlan) return refuse('creation-product-count-drift');
  const fIds = (frozen.productIds || []).map(String).slice().sort().join(',');
  const oIds = o.productIds.map(String).slice().sort().join(',');
  if (!fIds || fIds !== oIds) return refuse('creation-product-ids-not-frozen');
  const rows = Array.isArray(o.rows) ? o.rows : [];
  if (o.eachRowHasManualAccount !== true || rows.length !== productsPerPlan
    || !rows.every(r => r && Number.isInteger(Number(r.manualAccounts)) && Number(r.manualAccounts) >= 1)) return refuse('creation-manual-account-drift');
  // S67/S68: ROI/budget equality uses the accepted strict decimal guard, so an
  // observed '15.00'/'300.00' is the same authorized value without Number rounding;
  // every other creation gate (origin/path/account/planName/30 ids/manual>=1/
  // commission/direct-pay/publish-button-count) is unchanged.
  if (!guard.samePositiveDecimalValue(o.roi, expectedRoi) || !guard.samePositiveDecimalValue(o.budget, expectedBudget) || o.commissionChecked !== true
    || o.optionalDirectPayChecked !== false || Number(o.publishButtonCount) !== 1) return refuse('creation-config-drift');

  // ── shared success/failure persistence ─────────────────────────────────────
  // Persist the business fact durably FIRST (attempt ledgers + published products +
  // day-state + firstPublishedPlan), then only READ the ordinary enable hook (never
  // extended, never assumed). `finalClicks` distinguishes a real final-confirm from a
  // DIRECT publish (platform submitted with no dialog): a direct success NEVER writes a
  // finalConsumed / never fakes a final click -- only the reopen marker records its
  // result. `reopenClicks` (0/1) mirrors the controlled one-shot reopen accounting.
  async function commitPublishedSuccess(outcome, { reopenClicks, finalClicks, readback }) {
    const hadFinal = finalClicks > 0;
    if (outcome.outcome !== 'success') {
      // Preserve unknown/failed: no replay; a real final stays 'unknown'; the initial is
      // never promoted to success; the reopen marker locks the second reopen.
      if (hadFinal) guard.recordFinalConfirmationOutcome(d.attemptsFile, frozen.confirmationId, 'unknown');
      guard.recordPublicationOutcome(d.attemptsFile, frozen.confirmationId, outcome.outcome === 'failed' ? 'failed' : 'unknown');
      if (reopenClicks) { try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {} }
      const latest = wf.loadDayState(d.stateFile, businessDate);
      latest.active = { ...(latest.active || {}), status: 'publish-unknown', planNumber: frozen.planNumber, frozen, reason: outcome.reason || 'resume-not-confirmed' };
      wf.persistDayState(d.stateFile, latest);
      return { status: outcome.outcome === 'failed' ? 'failed' : 'unknown', reason: outcome.reason || 'resume-not-confirmed', planId: outcome.planId || null, clicked: hadFinal, clicks: finalClicks, reopenClicks, finalClicks, noReplay: true };
    }
    let finalDurable = true;
    if (hadFinal) finalDurable = guard.recordFinalConfirmationOutcome(d.attemptsFile, frozen.confirmationId, 'success');
    const initialDurable = guard.recordPublicationOutcome(d.attemptsFile, frozen.confirmationId, 'success');
    if (finalDurable !== true || initialDurable !== true) {
      return { status: 'unknown', reason: 'resume-outcome-not-durable', planId: outcome.planId, clicked: hadFinal, clicks: finalClicks, reopenClicks, finalClicks, noReplay: true };
    }
    try {
      const pubStore = wf.loadPublishedStore(d.publishedFile, d.seedFile);
      const next = wf.appendPublished(pubStore, { productIds: frozen.productIds, planId: outcome.planId, date: businessDate });
      wf.persistPublished(d.publishedFile, next);
      const updated = wf.loadDayState(d.stateFile, businessDate);
      updated.plans = [...(updated.plans || []), { planNumber: frozen.planNumber, status: 'success', planId: String(outcome.planId), manifestHash: frozen.manifestHash }];
      if (Number(frozen.planNumber) === 1 && !updated.firstPublishedPlan) {
        updated.firstPublishedPlan = { planNumber: 1, status: 'success', planId: String(outcome.planId), account_id: account, product_ids: frozen.productIds.slice(), planName: frozen.planName, manifestHash: frozen.manifestHash, businessDate, runId: frozen.runId };
      }
      updated.lastSelected = []; updated.runId = frozen.runId; updated.businessDate = businessDate;
      wf.persistDayState(d.stateFile, updated);
      if (reopenClicks) guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'success');
    } catch (error) {
      return { status: 'unknown', reason: 'resume-write-back-failed:' + (error && error.message), planId: outcome.planId, clicked: hadFinal, clicks: finalClicks, reopenClicks, finalClicks, noReplay: true };
    }
    let enableObservation = { action: 'stop', status: 'unknown-current-state', reason: 'enable-read-hook-not-provided' };
    let current = { readOk: false, enabled: null, reason: 'enable-read-hook-not-provided' };
    if (typeof d.readCurrentShopEnableState === 'function') {
      try { current = await d.readCurrentShopEnableState(); } catch (error) { current = { readOk: false, enabled: null, reason: 'enable-read-failed:' + (error && error.message) }; }
      enableObservation = wf.planPostPublishEnable(current, {});
    }
    const publishedSuccess = true;
    const enableOk = current.readOk === true && current.enabled === true && enableObservation.status === 'already-enabled';
    try {
      const latest = wf.loadDayState(d.stateFile, businessDate);
      if (enableOk) latest.active = null;
      else latest.active = { ...(latest.active || {}), status: 'post-publish-enable-stopped', planNumber: frozen.planNumber, frozen, planId: String(outcome.planId), reason: (current.reason || enableObservation.gap || enableObservation.reason || 'current-shop-not-safely-enabled') };
      wf.persistDayState(d.stateFile, latest);
    } catch (error) {
      return { status: 'unknown', reason: 'resume-enable-state-persist-failed:' + (error && error.message), planId: outcome.planId, clicked: hadFinal, clicks: finalClicks, reopenClicks, finalClicks, noReplay: true };
    }
    if (typeof d.saveCookies === 'function') { try { await d.saveCookies(); } catch (_) {} }
    return {
      status: 'success', publishedSuccess, directPublish: finalClicks === 0, planId: String(outcome.planId), clicked: hadFinal, clicks: finalClicks, reopenClicks, finalClicks, readback,
      postPublishEnable: { status: enableOk ? 'already-enabled' : (enableObservation.status || 'unknown-current-state'), reason: enableOk ? null : (current.reason || enableObservation.gap || enableObservation.reason || null), actionTaken: false, continueNextPlan: enableOk === true },
    };
  }

  // Known unique final dialog present: reserve + single final click + readback + persist.
  // Used both by the default final-only path (reopenClicks 0) and by a controlled reopen
  // that brought the known dialog back (reopenClicks 1). The "is this planId new?" test
  // uses ONLY the pre-click frozen old-id set; the management page is never re-scanned.
  async function finalizeKnownDialogClick(reopenClicks, expectedText) {
    // Gate B (auto): fresh policy + Shanghai-day revalidation IMMEDIATELY before the
    // final consumption; drift here is still pre-mark -> plain refuse, ZERO marks and
    // ZERO clicks on any ledger.
    if (auto) {
      const drift = await scheduledAuthorityDrift();
      if (drift) return { status: 'refused', reason: 'scheduled-policy-drift-before-final-consume:' + drift, clicked: false, clicks: 0, reopenClicks, finalClicks: 0, noAction: true };
    }
    try {
      guard.consumeFinalConfirmationOnce(d.attemptsFile, frozen.confirmationId, frozen.manifestHash, auto ? {
        // Scheduled (auto) recovery rides an INDEPENDENT strict policy context: it is the
        // recurring-user-policy authority (humanApproved:false) bound to the exact frozen
        // scope, with a real ISO policyAuthorizedAt. It NEVER carries a human authorization
        // field and NEVER falls back to the manual path; the guard stores only structured
        // policy fields on record.recovery.
        authorizedBy: RECURRING_POLICY_AUTHORITY,
        humanApproved: false,
        policyAuthorizedAt: new Date(nowOf()).toISOString(),
        confirmationId: frozen.confirmationId,
        manifestHash: frozen.manifestHash,
        runId: String(frozen.runId),
        businessDate,
        planNumber: Number(frozen.planNumber),
        accountId: account,
        planName: frozen.planName,
      } : {
        reason: 'unknown-or-new-final-dialog', humanAuthorizedAt: String(ha.at || new Date(now).toISOString()), humanConfirmation: '确认发布',
      });
    } catch (e) { return { status: 'refused', reason: 'final-confirm-consume-failed:' + (e && e.message), clicked: false, clicks: 0, reopenClicks, finalClicks: 0 }; }
    // Gate C (auto): revalidate AGAIN immediately before the final click. The final is
    // already durably reserved, so drift here performs ZERO actual clicks, marks the
    // reserved final 'unknown' (the reservation is NEVER cleared -> no replay) and
    // never claims a click happened.
    if (auto) {
      const drift = await scheduledAuthorityDrift();
      if (drift) {
        try { guard.recordFinalConfirmationOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
        return { status: 'unknown', reason: 'scheduled-policy-drift-before-final-click:' + drift, clicked: false, clicks: 0, reopenClicks, finalClicks: 0, noReplay: true };
      }
    }
    let finalClick;
    try {
      finalClick = await d.clickFinalConfirm({ expectedText, confirmationId: frozen.confirmationId, manifestHash: frozen.manifestHash });
    } catch (error) {
      try { guard.recordFinalConfirmationOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
      if (reopenClicks) { try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {} }
      return { status: 'unknown', reason: 'final-confirm-dispatch-unknown:' + (error && error.message), clicked: false, clicks: 1, reopenClicks, finalClicks: 1, noReplay: true };
    }
    if (!finalClick || finalClick.clicked !== true) {
      try { guard.recordFinalConfirmationOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
      if (reopenClicks) { try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {} }
      return { status: 'unknown', reason: (finalClick && finalClick.reason) || 'final-confirm-not-confirmed', clicked: false, clicks: 1, reopenClicks, finalClicks: 1, noReplay: true };
    }
    const readback = await d.readManagementRow({ planName: frozen.planName, accountId: account });
    const outcome = wf.classifyPublishOutcome(readback, { planName: frozen.planName, accountId: account, existingPlanIds: frozenOldPlanIds, productsPerPlan, roi: expectedRoi, dailyBudget: expectedBudget });
    return commitPublishedSuccess(outcome, { reopenClicks, finalClicks: 1, readback });
  }

  // Known unique modal + unique enabled semantic button, read fresh before reserving.
  const dlg = await d.readFinalDialog();
  const knownFinalNow = !!dlg && dlg.visible === true && wf.matchFinalExclusionDialog(dlg.text).known && wf.resolveFinalPublishButton(dlg.confirmTarget).ok;
  if (knownFinalNow) return finalizeKnownDialogClick(0, dlg.text);

  // The known final dialog is NOT present. Default stays final-only -> refuse, and the
  // scheduled AUTO mode NEVER opens this controlled reopen (no native initial click, no
  // allowReopenMissingFinal honouring). Only an EXPLICIT opt-in, one-shot, controlled
  // reopen in MANUAL mode may proceed, and only after we can DEFINITIVELY prove no final
  // or other blocking modal is present (a bare visible:false with an ambiguous reason is
  // never treated as "no modal"). This path never generalises to an unknown retry: it is
  // the single already-authorized first plan whose final modal disappeared, with the
  // final still unconsumed.
  if (auto || d.allowReopenMissingFinal !== true) return refuse('final-dialog-unknown-or-new');
  for (const fn of ['readModalLandscape', 'clickNativePublishPlan', 'awaitFinalDialog']) {
    if (typeof d[fn] !== 'function') return refuse('reopen-dependency-missing:' + fn);
  }
  let landscape;
  try { landscape = await d.readModalLandscape(); } catch (e) { return refuse('reopen-modal-landscape-read-failed:' + (e && e.message)); }
  if (!landscape || landscape.ok !== true || landscape.noBlockingModal !== true) return refuse('reopen-modal-landscape-unproven');
  if (landscape.finalPresent === true) return refuse('reopen-final-modal-present');

  // Durable one-shot reopen marker BEFORE the single native click; it can never be
  // cleared, so any later exception/timeout/crash refuses a second reopen and default
  // main still routes to read-only recovery. A persistence failure throws -> 0 clicks.
  try {
    guard.consumeReopenOnce(d.attemptsFile, frozen.confirmationId, { businessDate, runId: String(frozen.runId), manifestHash: frozen.manifestHash, planNumber: frozen.planNumber });
  } catch (e) {
    if (/already consumed/.test(String(e && e.message))) return refuse('reopen-already-consumed');
    if (/invalid|unreadable/.test(String(e && e.message))) return refuse('reopen-marker-store-invalid');
    return refuse('reopen-marker-write-failed:' + (e && e.message));
  }

  // Single native "发布计划" reopen click. Reuses guard.publishApply semantics (the
  // injected dep must itself re-derive every DOM precondition and refuse any visible
  // dialog) -- never a copied unbounded locator.
  let nativeClick;
  try {
    nativeClick = await d.clickNativePublishPlan({ observation: obs.observation, planNumber: frozen.planNumber, accountId: account, productIds: frozen.productIds, planName: frozen.planName, roi: String(expectedRoi), budget: String(expectedBudget) });
  } catch (error) {
    try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
    return { status: 'unknown', reason: 'reopen-native-dispatch-unknown:' + (error && error.message), clicked: false, clicks: 0, reopenClicks: 1, finalClicks: 0, noReplay: true };
  }
  if (!nativeClick || nativeClick.clicked !== true) {
    try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
    return { status: 'unknown', reason: (nativeClick && nativeClick.reason) || 'reopen-native-not-confirmed', clicked: false, clicks: 0, reopenClicks: 1, finalClicks: 0, noReplay: true };
  }

  // Bounded fresh read of the known unique final dialog after the reopen.
  let dlg2;
  try { dlg2 = await d.awaitFinalDialog(); } catch (error) {
    try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
    return { status: 'unknown', reason: 'reopen-await-final-dialog-failed:' + (error && error.message), clicked: false, clicks: 0, reopenClicks: 1, finalClicks: 0, noReplay: true };
  }
  const knownAfterReopen = !!dlg2 && dlg2.visible === true && wf.matchFinalExclusionDialog(dlg2.text).known && wf.resolveFinalPublishButton(dlg2.confirmTarget).ok;
  const visibleButUnknown = !!dlg2 && dlg2.visible === true && !knownAfterReopen;
  const noDialogAfterReopen = !!dlg2 && dlg2.visible === false && dlg2.noDialog === true;
  if (visibleButUnknown) {
    try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
    return { status: 'unknown', reason: 'reopen-new-unknown-modal', clicked: false, clicks: 0, reopenClicks: 1, finalClicks: 0, noReplay: true };
  }
  if (knownAfterReopen) return finalizeKnownDialogClick(1, dlg2.text);
  if (noDialogAfterReopen) {
    // No dialog at all: the platform may have submitted directly. Verify with a fresh
    // management readback; ONLY a confirmed exact name + NEW id + complete settings is a
    // real direct success, and it NEVER fabricates a finalConsumed / final click.
    const readback = await d.readManagementRow({ planName: frozen.planName, accountId: account });
    const outcome = wf.classifyPublishOutcome(readback, { planName: frozen.planName, accountId: account, existingPlanIds: frozenOldPlanIds, productsPerPlan, roi: expectedRoi, dailyBudget: expectedBudget });
    if (outcome.outcome !== 'success') {
      guard.recordPublicationOutcome(d.attemptsFile, frozen.confirmationId, 'unknown');
      try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
      const latest = wf.loadDayState(d.stateFile, businessDate);
      latest.active = { ...(latest.active || {}), status: 'publish-unknown', planNumber: frozen.planNumber, frozen, reason: outcome.reason || 'reopen-direct-not-confirmed' };
      wf.persistDayState(d.stateFile, latest);
      return { status: 'unknown', reason: outcome.reason || 'reopen-direct-readback-unconfirmed', planId: outcome.planId || null, clicked: false, clicks: 0, reopenClicks: 1, finalClicks: 0, noReplay: true };
    }
    return commitPublishedSuccess(outcome, { reopenClicks: 1, finalClicks: 0, readback });
  }
  // Missing / ambiguous post-click evidence: stop as unknown, never reopen a second time.
  try { guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'unknown'); } catch (_) {}
  return { status: 'unknown', reason: 'reopen-final-dialog-evidence-ambiguous', clicked: false, clicks: 0, reopenClicks: 1, finalClicks: 0, noReplay: true };
}

// ── R40 Objective B: browser-write-free / ad-click-free fact reconciliation ─────
// The main brain already performed a REAL controlled publish/reopen for the single
// already-authorized first plan and the platform really generated it, but the local
// driver readback FAILED (active is 'publish-unknown' with a CHANGED reason and the
// one-shot final/reopen markers are already consumed as unknown). This entry ONLY
// reconciles the durable local facts from a fresh, trusted READ of the real management
// row. It NEVER opens a browser, NEVER clicks publish/final/reopen, NEVER reserves or
// consumes a nonce, NEVER resets the original unknown one-shot records to retryable, and
// NEVER re-reads the current plan ids to define the "old" set (the complete prior old-id
// list is INJECTED by the main brain as trusted evidence). It is deliberately separate
// from normal `main` / HTTP confirm / selection binding, which are unchanged.
//
// Success requires, all together: unique frozen scope match to the durable active, same
// business day, recomputed manifest hash intact, exact same CID/run/account/name/30
// product ids, an existing same-CID/hash human authorization + durable consumption
// record, the initial attempt still durably 'unknown' with the final AND reopen markers
// already present (unknown/pending), and a fresh readManagementRow whose row passes the
// UNCHANGED wf.classifyPublishOutcome (account / exact name / NEW id outside the injected
// old set / 30 products / 1-or-2 manual accounts / ROI 15 / day 300 / commission / a
// legal live 投放 status). Only then are the original ledgers promoted to a real success
// and the published products + day plan + firstPublishedPlan appended (idempotent: a
// second run never duplicates). The publication fact is persisted BEFORE the fresh
// shop-enable READ; if the shop is not verifiably all-enabled (paused / mixed / unknown)
// the active stays post-publish-enable-stopped with the new id and we NEVER fake enabled
// and NEVER clear it. A persistence failure keeps the already-written facts and reports
// without any re-publish. Plans 2 & 3 are not prepared or published here.
async function reconcilePublishedReadbackOnly(deps) {
  const d = deps || {};
  const now = typeof d.nowMs === 'function' ? d.nowMs() : (d.nowMs != null ? d.nowMs : Date.now());
  // trusted business（客户 2026-10-11）：默认回落 legacy 冻结默认；显式传入按该店身份/ROI 泛化。
  const business = wf.bizOf(d.business);
  const account = String(business.accountId);
  const expectedRoi = (typeof business.roi === 'number' && Number.isFinite(business.roi) && business.roi > 0) ? business.roi : 15;
  const refuse = (reason) => ({ status: 'refused', reason, clicked: false, clicks: 0, noAction: true });

  // Fail closed against any accidental live-action wiring: this entry only READS.
  for (const forbidden of ['clickFinalConfirm', 'clickNativePublishPlan', 'awaitFinalDialog', 'consumeFinalConfirmationOnce', 'consumeReopenOnce', 'reserveConfirmation', 'startPublish', 'publishApply']) {
    if (typeof d[forbidden] === 'function') return refuse('reconcile-forbids-live-action-dependency:' + forbidden);
  }
  for (const fn of ['readManagementRow', 'readCurrentShopEnableState']) {
    if (typeof d[fn] !== 'function') throw new Error('reconcile-dependency-missing:' + fn);
  }
  if (!d.stateFile || !d.publishedFile || !d.attemptsFile) throw new Error('reconcile-file-scope-missing');
  if (!Array.isArray(d.trustedPriorOldPlanIds)) return refuse('trusted-prior-old-plan-ids-missing');

  const frozen = d.frozen;
  if (!frozen || !frozen.confirmationId || !frozen.manifestHash || !frozen.planName
    || !(Number.isInteger(frozen.planNumber) && frozen.planNumber >= 1 && frozen.planNumber <= 10)
    || !frozen.businessDate || !frozen.runId) return refuse('expected-frozen-incomplete');
  if (String(frozen.accountId) !== account) return refuse('expected-frozen-account-mismatch');
  if (wf.shanghaiDate(now) !== String(frozen.businessDate)) return refuse('business-date-changed');
  const businessDate = String(frozen.businessDate);
  const productsPerPlan = (Number.isInteger(frozen.productsPerPlan) && frozen.productsPerPlan >= 1)
    ? frozen.productsPerPlan
    : ((Array.isArray(frozen.productIds) && frozen.productIds.length >= 1)
      ? frozen.productIds.length
      : (Number.isInteger(business.productsPerPlan) ? business.productsPerPlan : wf.BUSINESS.productsPerPlan));

  let state;
  try { state = wf.loadDayState(d.stateFile, businessDate); } catch (e) { return refuse('day-state-unreadable:' + (e && e.message)); }

  let attempts;
  try { attempts = guard.loadAttemptsStore(d.attemptsFile); } catch (e) { return refuse('attempts-unreadable:' + (e && e.message)); }
  const init = attempts.consumed[frozen.confirmationId];
  if (!init || init.manifestHash !== frozen.manifestHash
    || String(init.runId) !== String(frozen.runId) || String(init.businessDate) !== businessDate
    || Number(init.planNumber) !== Number(frozen.planNumber)) return refuse('initial-attempt-missing');

  // Idempotent already-reconciled path: the initial is durably success -> never append
  // again. This is checked BEFORE the publish-unknown guard because a completed reconcile
  // leaves active as post-publish-enable-stopped (or null), not publish-unknown. Re-read
  // (read-only) to confirm the durable day plan / published plan / real management row all
  // still agree on the same NEW id; any disagreement is a conflict stop, never a rewrite.
  if (init.status === 'success') {
    const dayPlan = (state.plans || []).find(p => Number(p.planNumber) === Number(frozen.planNumber) && p.status === 'success' && p.planId);
    let pubStore = null;
    try { pubStore = wf.loadPublishedStore(d.publishedFile, d.seedFile); } catch (e) { return refuse('published-unreadable:' + (e && e.message)); }
    if (!dayPlan) return refuse('already-success-but-day-plan-missing');
    const inPublished = pubStore.plans.some(p => String(p.planId) === String(dayPlan.planId));
    if (!inPublished) return refuse('already-success-but-published-missing');
    const readback = await d.readManagementRow({ planName: frozen.planName, accountId: account });
    const outcome = wf.classifyPublishOutcome(readback, { planName: frozen.planName, accountId: account, existingPlanIds: d.trustedPriorOldPlanIds.map(String), productsPerPlan, roi: expectedRoi, dailyBudget: business.dailyBudget });
    if (outcome.outcome !== 'success' || String(outcome.planId) !== String(dayPlan.planId)) return refuse('already-success-reconcile-conflict');
    return { status: 'alreadyReconciled', planId: String(dayPlan.planId), clicked: false, clicks: 0, noAction: true, noReplay: true };
  }

  // The reconcile-unknown path: the durable active is the unique publish-unknown stopped
  // publication (with the post-resume CHANGED reason) whose one-shot markers are already
  // consumed as unknown/pending.
  const active = state.active;
  if (!active || active.status !== 'publish-unknown') return refuse('not-the-unique-unknown-publication');
  const af = active.frozen;
  if (!af || af.confirmationId !== frozen.confirmationId || af.manifestHash !== frozen.manifestHash
    || Number(af.planNumber) !== Number(frozen.planNumber) || String(af.runId) !== String(frozen.runId)
    || String(af.businessDate) !== businessDate || String(af.accountId) !== account
    || af.planName !== frozen.planName) return refuse('active-frozen-mismatch');
  if (wf.manifestHash(af) !== af.manifestHash) return refuse('frozen-manifest-tampered');
  if ((af.productIds || []).map(String).join(',') !== (frozen.productIds || []).map(String).join(',')) return refuse('frozen-product-ids-mismatch');

  const ha = d.humanAuth;
  if (!ha || ha.authorized !== true || ha.confirmationId !== frozen.confirmationId
    || ha.manifestHash !== frozen.manifestHash || Number(ha.planNumber) !== Number(frozen.planNumber)
    || String(ha.businessDate) !== businessDate || ha.planName !== frozen.planName) return refuse('human-authorization-mismatch');
  const humanConsumed = (state.confirmationConsumptions || []).filter(c => c && c.confirmationId === frozen.confirmationId && c.manifestHash === frozen.manifestHash && Number(c.planNumber) === Number(frozen.planNumber));
  if (humanConsumed.length === 0) return refuse('human-consumption-record-missing');

  const finalRec = attempts.finalConsumed[frozen.confirmationId];
  const reopenRec = (attempts.reopenConsumed || {})[frozen.confirmationId];

  // Only the unique frozen where the initial is still 'unknown' AND BOTH the final and
  // reopen one-shot markers are already consumed (unknown/pending) is reconcilable here.
  if (init.status !== 'unknown') return refuse('initial-attempt-not-unknown');
  if (!finalRec || !['unknown', 'pending'].includes(finalRec.status)) return refuse('final-marker-not-unknown');
  if (!reopenRec || !['unknown', 'pending'].includes(reopenRec.status)) return refuse('reopen-marker-not-unknown');

  // Trusted fresh READ of the real management row; classify with the injected prior old
  // ids ONLY (never a re-read of the now-updated management page as the old set).
  const readback = await d.readManagementRow({ planName: frozen.planName, accountId: account });
  const outcome = wf.classifyPublishOutcome(readback, { planName: frozen.planName, accountId: account, existingPlanIds: d.trustedPriorOldPlanIds.map(String), productsPerPlan, roi: expectedRoi, dailyBudget: business.dailyBudget });
  if (outcome.outcome !== 'success') {
    // Never promote; the original unknown one-shot records and the publish-unknown active
    // stay exactly as they are; report honestly; zero live action.
    return { status: outcome.outcome === 'failed' ? 'failed' : 'unknown', reason: outcome.reason || 'reconcile-readback-not-confirmed', planId: outcome.planId || null, clicked: false, clicks: 0, noAction: true, noReplay: true };
  }
  const planId = String(outcome.planId);

  // Promote the ORIGINAL one-shot records to the real success (they already exist; this is
  // not a new consumption). Durable first; a non-durable promotion stops before any file
  // append, keeping the unknown facts intact and taking no further action.
  let finalDurable = true;
  try { finalDurable = guard.recordFinalConfirmationOutcome(d.attemptsFile, frozen.confirmationId, 'success'); } catch (_) { finalDurable = false; }
  const initialDurable = guard.recordPublicationOutcome(d.attemptsFile, frozen.confirmationId, 'success');
  let reopenDurable = true;
  try { reopenDurable = guard.recordReopenOutcome(d.attemptsFile, frozen.confirmationId, 'success'); } catch (_) { reopenDurable = false; }
  if (finalDurable !== true || initialDurable !== true || reopenDurable !== true) {
    return { status: 'unknown', reason: 'reconcile-outcome-not-durable', planId, clicked: false, clicks: 0, noAction: true, noReplay: true };
  }

  // Append published products + day plan + firstPublishedPlan, idempotent against a
  // second run. On any write error keep what was already written and report (no re-publish).
  try {
    const pubStore = wf.loadPublishedStore(d.publishedFile, d.seedFile);
    if (!pubStore.plans.some(p => String(p.planId) === planId)) {
      const next = wf.appendPublished(pubStore, { productIds: frozen.productIds, planId, date: businessDate });
      wf.persistPublished(d.publishedFile, next);
    }
    const updated = wf.loadDayState(d.stateFile, businessDate);
    if (!(updated.plans || []).some(p => String(p.planId) === planId && Number(p.planNumber) === Number(frozen.planNumber))) {
      updated.plans = [...(updated.plans || []), { planNumber: frozen.planNumber, status: 'success', planId, manifestHash: frozen.manifestHash }];
    }
    if (Number(frozen.planNumber) === 1 && !updated.firstPublishedPlan) {
      updated.firstPublishedPlan = { planNumber: 1, status: 'success', planId, account_id: account, product_ids: frozen.productIds.slice(), planName: frozen.planName, manifestHash: frozen.manifestHash, businessDate, runId: frozen.runId };
    }
    updated.lastSelected = []; updated.runId = frozen.runId; updated.businessDate = businessDate;
    wf.persistDayState(d.stateFile, updated);
  } catch (error) {
    return { status: 'unknown', reason: 'reconcile-write-back-failed:' + (error && error.message), planId, clicked: false, clicks: 0, noAction: true, noReplay: true };
  }

  // Fresh shop-enable READ happens AFTER the publication fact is durable. Never assume or
  // force enabled: paused / mixed / unknown keeps post-publish-enable-stopped WITH the new
  // id and does NOT clear active. No enable hook is wired or invoked here; the lock / daily
  // dedup are unchanged; a 凌晨 already_on record is never treated as now-enabled.
  let current = { readOk: false, enabled: null, reason: 'enable-read-failed' };
  try { current = await d.readCurrentShopEnableState(); } catch (error) { current = { readOk: false, enabled: null, reason: 'enable-read-failed:' + (error && error.message) }; }
  const enableObservation = wf.planPostPublishEnable(current, {});
  const enableOk = current.readOk === true && current.enabled === true && enableObservation.status === 'already-enabled';
  try {
    const latest = wf.loadDayState(d.stateFile, businessDate);
    if (enableOk) latest.active = null;
    else latest.active = { ...(latest.active || {}), status: 'post-publish-enable-stopped', planNumber: frozen.planNumber, frozen, planId, reason: (current.reason || enableObservation.gap || enableObservation.reason || 'current-shop-not-safely-enabled') };
    wf.persistDayState(d.stateFile, latest);
  } catch (error) {
    return { status: 'unknown', reason: 'reconcile-enable-state-persist-failed:' + (error && error.message), planId, clicked: false, clicks: 0, noAction: true, noReplay: true };
  }
  return {
    status: 'success', reconciled: true, planId, clicked: false, clicks: 0, noAction: true, noReplay: true, readback,
    postPublishEnable: { status: enableOk ? 'already-enabled' : (enableObservation.status || 'unknown-current-state'), reason: enableOk ? null : (current.reason || enableObservation.gap || enableObservation.reason || null), actionTaken: false, continueNextPlan: enableOk === true },
  };
}


async function sweepOverlays(page, rounds) {
  // 2026-11-22 深扫（用户实证：UNI_PROM 蓝色引导卡页面内 querySelectorAll 看不见——高度怀疑
  // shadow DOM/iframe）：Playwright 定位器自动穿透 open shadow DOM，page.frames() 覆盖全部
  // iframe；精确匹配跳过家族文本的可见按钮，找到即点（用户指令：浮窗出现立即点掉）。
  // 2026-11-22 续：敏敏店实机数字翻页器被 ovui-popup__mask + guideAnchor 挡住且无「跳过」
  // 文案——补扫 popup/guide 关闭叉；若遮罩仍在且本轮零点击，再发一次 Escape（不点业务 CTA）。
  const DEEP_LABELS = ['跳过', '跳过引导', '我知道了', '知道了'];
  const CLOSE_SELS = [
    '[class*="ovui-popup"] [class*="close"]',
    '[class*="ovui-popup__close"]',
    '[class*="guideAnchor"] [aria-label*="关闭"]',
    '[class*="ovui-popup"] [aria-label*="关闭"]',
    '[class*="ovui-popup"] [title*="关闭"]',
    '[class*="shepherd"] [class*="cancel"]',
    '[class*="shepherd"] [class*="close"]',
    '[class*="shepherd"] [aria-label*="关闭"]',
    '[class*="shepherd"] [aria-label*="Close"]',
    '.shepherd-cancel-icon',
  ];
  let total = 0;
  let lastMask = false;
  let escapedOnce = false;
  for (let i = 0; i < (rounds || 2); i++) {
    let clickedThisRound = 0;
    try {
      for (const frame of page.frames()) {
        for (const label of DEEP_LABELS) {
          let cand = null;
          try {
            // 「跳过」在蓝色引导卡上经常是 span/div，且可能在 open shadow 里。
            // getByText exact 能穿透 shadow，并且不会匹配外层整张卡片。
            cand = (label === '跳过' || label === '跳过引导')
              ? frame.getByText(label, { exact: true })
              : frame.locator('button:has-text("' + label + '"), a:has-text("' + label + '"), [role="button"]:has-text("' + label + '")');
          } catch (_) { continue; }
          let n = 0; try { n = await cand.count(); } catch (_) { continue; }
          const limit = (label === '跳过' || label === '跳过引导') ? 6 : 2;
          for (let k = 0; k < Math.min(n, limit); k++) {
            const el = cand.nth(k);
            let vis = false; try { vis = await el.isVisible(); } catch (_) { continue; }
            if (!vis) continue;
            const t = String(await el.innerText().catch(() => '')).replace(/\s+/g, '');
            if (t !== label) continue; // 精确关闭语义文本（绝不点业务 CTA）
            try { await el.click({ timeout: 2500 }); clickedThisRound += 1; total += 1;
              console.warn('[plan-publisher] deep-sweep clicked "' + label + '" frame=' + String(frame.url()).slice(0, 90));
            } catch (e) { console.warn('[plan-publisher] deep-sweep found-but-click-failed "' + label + '": ' + String(e && e.message || e).slice(0, 80)); }
          }
        }
        for (const sel of CLOSE_SELS) {
          let cand = null;
          try { cand = frame.locator(sel); } catch (_) { continue; }
          let n = 0; try { n = await cand.count(); } catch (_) { continue; }
          for (let k = 0; k < Math.min(n, 2); k++) {
            const el = cand.nth(k);
            let vis = false; try { vis = await el.isVisible(); } catch (_) { continue; }
            if (!vis) continue;
            const t = String(await el.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
            if (/(删除|暂停|终止|确认发布|提交|去设置|去开启|立即投放)/.test(t)) continue;
            // 2026-11-22：深扫点关闭叉曾把商品选择抽屉一起关掉（随后 native-scroll 找不到
            // .product-list）。凡祖先是选品/绑号工作抽屉，一律不点——即便该叉也挂在
            // ovui-popup 下（抽屉面板本身可能带 popup 类）。body 级 shepherd/guide
            // 不在抽屉 DOM 内，仍可点。
            let inWorkDrawer = true;
            try {
              inWorkDrawer = await el.evaluate((node) => {
                const txt = (e) => String(e.textContent || '').replace(/\s+/g, ' ').trim();
                const clsOf = (e) => String((e.className && e.className.baseVal !== undefined) ? e.className.baseVal : (e.className || ''));
                for (let n = node, i = 0; n && i < 16; n = n.parentElement, i++) {
                  const tt = txt(n);
                  const cls = clsOf(n);
                  if (/已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(tt) && /下一步/.test(tt)) return true;
                  if (/当前商品已选/.test(tt) || /为商品添加抖音号/.test(tt)) return true;
                  if (/ovui-drawer(?!__wrap)/i.test(cls)) {
                    const rr = n.getBoundingClientRect();
                    if (rr.width >= 400 && rr.height >= 400) return true;
                  }
                }
                return false;
              });
            } catch (_) { inWorkDrawer = true; }
            if (inWorkDrawer) continue;
            try { await el.click({ timeout: 2500 }); clickedThisRound += 1; total += 1;
              console.warn('[plan-publisher] deep-sweep clicked popup-close frame=' + String(frame.url()).slice(0, 90));
            } catch (e) { console.warn('[plan-publisher] deep-sweep popup-close-failed: ' + String(e && e.message || e).slice(0, 80)); }
          }
        }
      }
    } catch (_) { /* 深扫异常不阻断 */ }
    let r = null;
    try { r = await page.evaluate(overlaySweepInPage, { maxClicks: 3 }); } catch (_) {}
    if (r && r.clicked) { clickedThisRound += r.clicked; total += r.clicked;
      console.warn('[plan-publisher] overlay-sweep round ' + (i + 1) + ' clicked=' + r.clicked + ' ' + JSON.stringify(r.actions || [])); }
    lastMask = !!(r && r.popupMaskPresent);
    // Escape 只能用于「没有任何业务抽屉」的纯弹层。商品选择抽屉 / 账号绑定抽屉打开时
    // Escape 会直接关掉抽屉（2026-11-22：pager timeout 回到「添加商品」；live7 绑定阶段
    // Escape 把账号抽屉关掉后反复 bind-start）。有抽屉时只点 popup 关闭叉 / 跳过文案。
    // 同一轮 sweepOverlays 调用最多 Escape 一次——遮罩若不消，重复 Escape 只会伤抽屉。
    if (!clickedThisRound && lastMask && !escapedOnce && page && page.keyboard && typeof page.keyboard.press === 'function') {
      let businessSurfaceOpen = false;
      try {
        businessSurfaceOpen = await page.evaluate(() => {
          const visible = (el) => { try { const r = el.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; } catch (_) { return false; } };
          const txt = (el) => String(el.textContent || '').replace(/\s+/g, ' ').trim();
          const clsOf = (el) => String((el.className && el.className.baseVal !== undefined) ? el.className.baseVal : (el.className || ''));
          return Array.prototype.slice.call(document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="drawer"],[class*="Drawer"],[class*="modal"],[class*="Modal"]'))
            .filter(visible)
            .some(el => {
              const t = txt(el);
              const cls = clsOf(el);
              // 商品选择抽屉
              if (/已选\s*\d+\s*\/\s*(?:[1-9]|[12]\d|30)/.test(t) && /全部/.test(t) && /下一步/.test(t)) return true;
              // 账号绑定抽屉（当前商品已选 / 抖音号+确定）
              if (/当前商品已选/.test(t)) return true;
              if (/抖音号/.test(t) && /确定/.test(t) && /ovui-drawer|Drawer/i.test(cls)) return true;
              // 2026-11-22：草稿「删除」确认框——Escape 会直接关掉确认且行仍在，
              // 随后 confirmDraftRemoval 报 draft-remove-row-still-present。
              if (/确定要删除商品吗/.test(t) || (/删除商品时/.test(t) && /已添加的抖音号/.test(t))) return true;
              if (/(^|[^\w])删除([^\w]|$)/.test(t) && /确认|确定/.test(t) && /取消/.test(t)) return true;
              // 任何足够大的 ovui-drawer 面板都当工作面（禁止 Escape）
              if (/ovui-drawer(?!__wrap)/i.test(cls)) {
                const rr = el.getBoundingClientRect();
                if (rr.width >= 400 && rr.height >= 400) return true;
              }
              return false;
            });
        });
      } catch (_) { businessSurfaceOpen = true; /* 探测失败时保守：禁止 Escape */ }
      if (!businessSurfaceOpen) {
        try {
          await page.keyboard.press('Escape');
          clickedThisRound += 1; total += 1; escapedOnce = true;
          console.warn('[plan-publisher] overlay-sweep Escape after persistent ovui-popup mask');
          await new Promise(res => setTimeout(res, 400));
          try { r = await page.evaluate(overlaySweepInPage, { maxClicks: 0 }); lastMask = !!(r && r.popupMaskPresent); } catch (_) {}
        } catch (_) { /* Escape 失败不阻断 */ }
      } else {
        console.warn('[plan-publisher] overlay-sweep skip Escape while business surface open');
      }
    }
    if (!clickedThisRound) return { clicked: total, rounds: i, popupMaskPresent: lastMask };
    await new Promise(res => setTimeout(res, 400));
  }
  return { clicked: total, popupMaskPresent: lastMask };
}

async function main() {
  let releaseLock=null, opened=null, ui=null, preserveOwnedBrowser=false, postPublishEnableObservation=null;
  try {
    const root=guard.resolveProjectRoot(process.env);
    const shopArg=shopProfile.parseShopArg(process.argv.slice(2));
    if(shopArg.error)throw new Error(shopArg.error);
    const legacyProfile=shopProfile.profileFromBusiness(wf.BUSINESS);
    const legacyDefault=(!shopArg.shop||shopArg.shop===wf.BUSINESS.shop)&&!shopArg.account&&!shopArg.targets;
    const {openChengfangShop,createChengfangController,readChengfangAccountInPage,clickChengfangSubTab,collectChengfangRowsInPage,collectChengfangPaginationInPage,clickChengfangFirstPageInPage,clickChengfangNextPageInPage,closeBrowser}=require(path.join(root,'src/adapters/chengfang-reader'));
    const {loadConfig}=require(path.join(root,'src/config'));
    const cfg=loadConfig();if(!cfg.ready)throw new Error('project-config-not-ready');
    // 手动入口也必须用页面保存的 ROI/预算（客户 2026-10-11）：ROI 取本店配置 targetRoi
    // （buildShopProfile 同一条严格校验，脏值一律拒绝），预算取正式 planPublishing.dailyBudget，
    // 缺省保持 legacy 15/300。ROI/预算变动**不**改变目录派生（slug 只由店名+账户决定）。
    const manualBudget=(function(){
      const pp=(cfg.config&&cfg.config.planPublishing)||{};
      const b=pp.dailyBudget;
      if(b===undefined||b===null)return 300;
      if(typeof b!=='number'||!Number.isFinite(b)||!(b>0))throw new Error('plan-publishing-budget-invalid');
      return b;
    })();
    let business,paths,shopCfg=null;
    if(legacyDefault){
      // Unique-by-name selection that IGNORES the external monitor `enabled` flag
      // (an enabled:false row must never exclude the explicitly named default shop)
      // while still requiring the KNOWN legacy account to match.
      shopCfg=shopProfile.selectNamedShopConfig(cfg.config,wf.BUSINESS.shop,{accountId:wf.BUSINESS.accountId});
      business=shopProfile.buildShopProfile({...legacyProfile,roi:shopCfg.targetRoi,dailyBudget:manualBudget,maxPlansPerDay:shopCfg.plansPerShopPerDay});
      // The default shop's runtime scope is account-independent and known before any
      // browser, so its original lock-before-open ordering is preserved EXACTLY (no
      // behaviour change for the existing flat files / lock).
      paths=publisherStatePaths(legacyProfile,true);
    } else {
      shopCfg=shopProfile.selectShopConfig(cfg.config,shopArg.shop);
      business=shopProfile.buildShopProfile({
        shop:shopCfg.name,
        accountId:shopCfg.accountId!=null?shopCfg.accountId:shopArg.account,
        boundAccounts:(shopArg.targets&&shopArg.targets.length)?shopArg.targets:(shopCfg.boundAccounts||null),
        roi:shopCfg.targetRoi,
        dailyBudget:manualBudget,
        maxPlansPerDay:shopCfg.plansPerShopPerDay,
        creationPath:(shopCfg.creationPath||wf.BUSINESS.creationPath),
      });
    }
    const date=wf.shanghaiDate(Date.now());
    if(legacyDefault)releaseLock=acquireLock(paths.lockFile);
    // Identity is proven from the LIVE session BEFORE any account-scoped path, lock or
    // state/history read/write. A generic shop whose configured accountId is null must
    // never create a `...__pending` directory or claim a published history before its
    // real 千川 account is known; only a verified identity derives the per-account
    // runtime scope. A same-name shop resolving to a different account is a distinct
    // scope; the same shop + account keeps its existing directory/history in place.
    // The verified business account (frozen profile or CLI --account read from the
    // live header) is threaded into the EXISTING home-navigation object as a HINT
    // only; the live identity is STILL re-proven by verifyLiveIdentity below and the
    // CLI/live match gate is unchanged. The hint never authenticates or writes config.
    opened=await openChengfangShop({loginCfg:cfg.config.login,shopCfg:navigationShopCfg(shopCfg,business.accountId),headless:false});
    const identity=await opened.target.evaluate(readChengfangAccountInPage);
    const liveCheck=shopProfile.verifyLiveIdentity(business,String(identity.accountId));
    if(!liveCheck.ok)throw new Error(liveCheck.reason);
    if(shopArg.account&&String(shopArg.account)!==liveCheck.accountId)throw new Error('cli-account-does-not-match-live-session');
    if(!business.accountId||String(business.accountId)!==liveCheck.accountId)business=shopProfile.buildShopProfile({...business,accountId:liveCheck.accountId});
    // NOW derive the account-scoped runtime paths + lock, then read this shop's state.
    if(!legacyDefault){
      paths=publisherStatePaths(business,false);
      releaseLock=acquireLock(paths.lockFile);
    }
    const STATE_FILE=paths.stateFile, PUBLISHED_FILE=paths.publishedFile, ATTEMPTS_FILE=paths.attemptsFile;
    const stateRaw=fs.existsSync(STATE_FILE)?JSON.parse(fs.readFileSync(STATE_FILE,'utf8')):null;
    const attempts=guard.loadAttemptsStore(ATTEMPTS_FILE);
    const unresolved=listManualUnresolved(attempts);
    if(shouldRunReadOnlyRecovery(stateRaw||{},attempts)) {
      const recovery=await inspectRecoveryOnly({root,unresolved,state:stateRaw||{},business});
      console.log(JSON.stringify({op:'stopped',reason:'read-only-recovery-required',recovery}));
      return;
    }
    const state=wf.loadDayState(STATE_FILE,date);
    const published=wf.loadPublishedStore(PUBLISHED_FILE,paths.seedFile,business.accountId);
    if(published.seeded)wf.persistPublished(PUBLISHED_FILE,published);
    // Per-shop state binding: a shop directory may only ever belong to one verified
    // 千川 account. A same-name shop later resolved to a different account stops here
    // instead of mixing histories.
    if(paths.isolated){
      const identityFile=path.join(paths.dir,'shop-identity.json');
      if(fs.existsSync(identityFile)){
        let prev=null;try{prev=JSON.parse(fs.readFileSync(identityFile,'utf8'));}catch(_){prev=null;}
        const same=shopProfile.assertSameShopIdentity({shop:business.shop,accountId:prev&&prev.accountId},{shop:business.shop,accountId:liveCheck.accountId});
        if(!same.ok)throw new Error('shop-state-identity-binding-conflict:'+same.reason);
      } else {
        atomicWrite(identityFile,{shop:business.shop,accountId:liveCheck.accountId,verifiedAt:new Date().toISOString()});
      }
    }
    const tab=await opened.target.evaluate(clickChengfangSubTab('商品自选'));
    if(!tab||tab.clicked!==true)throw new Error('management-product-self-tab-not-observed');
    const context=opened.context;
    // Restore this account's completed guidance flags before any new creation
    // document's app scripts run; a missing/invalid private file never injects.
    // The SAME scope feeds the driver's flag SAVE below, so a generic shop writes
    // to (and later restores from) ITS OWN account-scoped guidance dir; the legacy
    // default keeps the historical LOCALAPPDATA location for both ends.
    const guidanceScope=guidanceScopeFor(paths);
    const guidanceRestore=await installGuidanceRestore(context,business.accountId,guidanceScope.restoreOptions);
    console.log(JSON.stringify({op:'guidance-restore-init',registered:guidanceRestore.registered===true,count:guidanceRestore.count||0,reason:guidanceRestore.reason||null}));
    const runId='plan-publisher-'+date+'-'+crypto.randomBytes(8).toString('hex');
    const history=wf.loadPublishedStore(PUBLISHED_FILE,paths.seedFile,business.accountId);
    const publishedIds=wf.selectionIdsForDay(history, state, date);
    const consumedToday=Object.values(attempts.consumed||{}).filter(r=>r.businessDate===date&&r.status==='success');
    // S17：本日份数必须把**已证明的手动原生 UI 发布事实**一并算入（否则会把已真实发布的
    // 第 1 份当未发布、从 1 重新准备）。无手动事实时与 consumedToday.length+1 逐字一致。
    // CLI 每日份数上限：采用本店有效 maxPlansPerDay（合法整数 1..10，缺省回落 3），
    // 与调度器/publisher/workflow 同一"合法配置可覆盖 Frozen 默认"口径，绝不无条件放宽到 >10。
    const cliMaxPlans = (Number.isInteger(business.maxPlansPerDay) && business.maxPlansPerDay >= 1 && business.maxPlansPerDay <= 10)
      ? business.maxPlansPerDay : 3;
    let planNumber=Math.min(cliMaxPlans+1,nextPlanNumberForDay(state,attempts,date,business.accountId,(published.plans||[])));
    if(planNumber>cliMaxPlans){console.log(JSON.stringify({op:'stopped',reason:'daily-plan-limit-reached'}));return;}
    let dayState={...state,runId,businessDate:date,active:null,lastSelected:[],plans:[...(state.plans||[])]};
    const persist=next=>{Object.assign(dayState,next);wf.persistDayState(STATE_FILE,dayState);};
    const managerPage=opened.target;
    let attemptsNow=guard.loadAttemptsStore(ATTEMPTS_FILE);
    const confirmationConsumed=new Set(Object.entries(attemptsNow.consumed||{}).filter(([,r])=>r.status!=='failed').map(([id])=>id));
    const confirmationErrors=new Map();
    ui=createConfirmationServer({host:'127.0.0.1',port:0,consumed:confirmationConsumed,reserveConfirmation:async(auth,frozen)=>{
      const latest=wf.loadDayState(STATE_FILE,date);
      if(!latest.active||latest.active.frozen.manifestHash!==frozen.manifestHash)throw new Error('confirmation-plan-state-drift');
      latest.confirmationConsumptions=[...(latest.confirmationConsumptions||[]),{confirmationId:frozen.confirmationId,manifestHash:frozen.manifestHash,planNumber:frozen.planNumber,at:new Date().toISOString()}];
      latest.active={...latest.active,status:'confirmation-consumed'};wf.persistDayState(STATE_FILE,latest);dayState=latest;
    },onError:async(error,frozen)=>{
      const reason='confirmation-handler-error:'+(error&&error.message||'unknown');
      confirmationErrors.set(frozen.confirmationId,reason);
      try { const latest=wf.loadDayState(STATE_FILE,date);latest.active={...(latest.active||{}),status:'publish-unknown',planNumber:frozen.planNumber,frozen,reason};wf.persistDayState(STATE_FILE,latest);dayState=latest; } catch (_) {}
    }});
    const address=await ui.start();
    console.log(JSON.stringify({op:'confirmation-ui',url:`http://127.0.0.1:${address.port}/`,host:'127.0.0.1',stable:true}));
    while(planNumber<=cliMaxPlans) {
      if(wf.shanghaiDate(Date.now())!==date){console.log(JSON.stringify({op:'stopped',reason:'business-date-changed-restart-required'}));break;}
      const activeState=wf.loadDayState(STATE_FILE,date);
      if(wf.hasUnresolvedPlan(activeState))throw new Error('day-state-pending-or-unknown-read-only-recovery-required');
      dayState={...activeState,runId,businessDate:date,active:null,lastSelected:[]};
      const attemptedSet=new Set(dayState.attempted||[]);const hints={...(dayState.hints||{})};
      const drivers=createRealDrivers({useSuggestedRoi:true,onCatalogEnd:page=>recordCatalogEnd(paths,business,wf.shanghaiDate(Date.now()),page),page:null,managerPage,context,dayState,persist,publishedIds,attemptedSet,hints,accountId:business.accountId,business,boundAccounts:business.boundAccounts||null,productsPerPlan:business.productsPerPlan,creationUrl:business.creationUrl,managementUrl:shopProfile.managementUrlFor(business),legacyBusiness:legacyDefault,guidancePrivateDir:guidanceScope.privateDir,opened,projectRoot:root,planNumber,runId,dismissObstructions:true,cancelConfirmHandling:true,requireDrawerStability:true,readAccountInPage:readChengfangAccountInPage,clickSubTab:clickChengfangSubTab,createPlanController:createChengfangController,readShopRowsInPage:collectChengfangRowsInPage,readShopPaginationInPage:collectChengfangPaginationInPage,goFirstShopPageInPage:clickChengfangFirstPageInPage,goNextShopPageInPage:clickChengfangNextPageInPage});
      // The manager page/context and drivers are held for the complete run. Each
      // preparation creates its own fresh creation page and never carries an old
      // selected list or confirmation into the next plan.
      const prep=await wf.preparePlan({
        useSuggestedRoi:true,planNumber,runId,businessDate:date,dayState,business,publishedIds:[...publishedIds],publishedSet:publishedIds,
        requireRealDrivers:true,openCreationPage:drivers.openCreationPage,browseProducts:drivers.browseProducts,
        commitPicker:drivers.commitPicker,getResolvedBoundAccounts:()=>drivers.resolvedBoundAccounts,
        bindAccountsToAll:drivers.bindAccountsToAll,readMainTable:drivers.readMainTable,awaitMainTableStable:drivers.awaitMainTableStable,repairDraft:drivers.repairDraft,
        configurePlan:drivers.configurePlan,persistState:persist,hints,nowMs:Date.now(),
      });
      if(prep.status!=='ready-awaiting-confirmation') {
        preserveOwnedBrowser=true;
        dayState.active={status:'preparing',reason:prep.reason,planNumber};persist(dayState);
        console.log(JSON.stringify({op:'stopped',stage:prep.stage,reason:prep.reason,planNumber}));break;
      }
      const frozen=prep.frozen;
      business=shopProfile.buildShopProfile({...business,roi:frozen.roi});
      // Adopt the RESOLVED profile for freeze/confirmation/publish. A generic shop that
      // started with null targets discovers them during preparation; main must NOT keep
      // the initial null-target profile (which would skip the frozen-target identity
      // check at confirmation). Prefer the driver's own resolved set, fall back to the
      // frozen manifest's set; the legacy default profile is unchanged (already equal).
      const driverResolved=drivers.resolvedBoundAccounts;
      const resolvedBound=(driverResolved&&driverResolved.length)?driverResolved:(frozen.boundAccounts||null);
      if(resolvedBound&&resolvedBound.length&&String((business.boundAccounts||[]).join(','))!==String(resolvedBound.join(','))){
        business=shopProfile.buildShopProfile({...business,boundAccounts:resolvedBound});
      }
      dayState.active={status:'ready-awaiting-confirmation',frozen,planNumber};dayState.lastSelected=frozen.productIds.slice();dayState.hints=hints;persist(dayState);
      const existingPlanIds=await drivers.readExistingPlanIds();
      let publishCallbackFinished=false;
      // Hand the UI the SAME resolved trusted profile used for publish, so the
      // confirmation page shows this shop and the confirm gate authorizes against
      // it (never the frozen artifact or the HTTP form). `business` here is the
      // profile adopted above after driver target discovery; the legacy default is
      // unchanged (already equal to BUSINESS).
      ui.setPlan(frozen,async(_authorization,_planAtStart,body)=>{
        let result;
        try {
          const request={...body,method:'POST',planNumber:Number(body.planNumber),acceptedDisclosures:body.acceptedDisclosures===true||body.acceptedDisclosures==='true'};
          result=await wf.publishConfirmedPlan(frozen,request,{
            nowMs:()=>Date.now(),observe:drivers.observe,runPublishPlan:guard.runPublishPlan,business,
            publishDeps:{attemptsFile:ATTEMPTS_FILE,evaluate:drivers.evaluate,onEvent:()=>{},
              contract:{boundAccounts:frozen.boundAccounts,productsPerPlan:Number.isInteger(frozen.productsPerPlan)?frozen.productsPerPlan:((frozen.productIds||[]).length||business.productsPerPlan),roi:business.roi,dailyBudget:business.dailyBudget,maxPlansPerDay:business.maxPlansPerDay,isLegacy:legacyDefault}},
            approvedFirstPlan:planNumber===1?null:dayState.firstPublishedPlan,
            readFinalDialog:drivers.readFinalDialog,awaitFinalDialog:drivers.awaitFinalDialog,consumeFinalConfirmation:(_f,_a)=>reserveFinalAndRecord(ATTEMPTS_FILE,frozen),
            recordFinalConfirmationOutcome:(_f,status)=>guard.recordFinalConfirmationOutcome(ATTEMPTS_FILE,frozen.confirmationId,status),
            clickFinalConfirm:drivers.clickFinalConfirm,readManagementRow:drivers.readManagementRow,existingPlanIds,
          });
        } catch(error) { result={status:'unknown',reason:'confirmed-flow-exception:'+(error&&error.message||'unknown')}; }
        let outcome=result.status==='success'?'success':result.status==='failed'?'failed':'unknown';
        const cookie=await drivers.saveCookies().catch(error=>({status:'failed',reason:error.message}));
        try {
          const updated=wf.loadDayState(STATE_FILE,date);
          updated.active={status:outcome==='success'?'publish-finalizing':'publish-unknown',planNumber,frozen,reason:result.reason||null,planId:result.planId||null};
          wf.persistDayState(STATE_FILE,updated);dayState=updated;
          if(outcome==='success') {
            const newStore=wf.appendPublished(wf.loadPublishedStore(PUBLISHED_FILE,paths.seedFile,business.accountId),{productIds:frozen.productIds,planId:result.planId,date});
            wf.persistPublished(PUBLISHED_FILE,newStore);for(const id of frozen.productIds)publishedIds.add(String(id));
            updated.plans=[...(updated.plans||[]),{planNumber,status:'success',planId:String(result.planId),manifestHash:frozen.manifestHash}];
            if(planNumber===1)updated.firstPublishedPlan={planNumber:1,status:'success',planId:String(result.planId),account_id:business.accountId,product_ids:frozen.productIds.slice(),planName:frozen.planName,manifestHash:frozen.manifestHash,businessDate:date,runId};
          }
          if(result.finalClick&&result.finalClick.clicked===true) {
            const finalStatus=guard.recordFinalConfirmationOutcome(ATTEMPTS_FILE,frozen.confirmationId,outcome==='success'?'success':'unknown');
            if(finalStatus!==true){const prior=result.reason||'unknown';outcome='unknown';result={...result,status:'unknown',reason:'final-confirm-outcome-not-durable:'+prior};}
          }
          const initialStatus=guard.recordPublicationOutcome(ATTEMPTS_FILE,frozen.confirmationId,outcome);
          if(initialStatus!==true){
            const prior=result.reason||'unknown';
            const hasConsume=!!(guard.loadAttemptsStore(ATTEMPTS_FILE).consumed||{})[frozen.confirmationId];
            outcome='unknown';
            result={...result,status:'unknown',reason:hasConsume?('publication-outcome-not-durable:'+prior):('publication-consume-missing:'+prior)};
          }
          updated.active={status:outcome==='success'?'post-publish-enable-check-pending':'publish-unknown',planNumber,frozen,reason:result.reason||null,planId:result.planId||null,cookieStatus:cookie.status};
          if(outcome==='success'){updated.lastSelected=[];updated.runId=runId;updated.businessDate=date;}
          wf.persistDayState(STATE_FILE,updated);dayState=updated;
        } catch(error) {
          outcome='unknown';result={...result,status:'unknown',reason:'publication-state-persist-failed:'+(error&&error.message||'unknown')};
          try {
            guard.recordFinalConfirmationOutcome(ATTEMPTS_FILE,frozen.confirmationId,'unknown');
            guard.recordPublicationOutcome(ATTEMPTS_FILE,frozen.confirmationId,'unknown');
            const latest=wf.loadDayState(STATE_FILE,date);latest.active={status:'publish-unknown',planNumber,frozen,reason:result.reason};wf.persistDayState(STATE_FILE,latest);dayState=latest;
          } catch(persistError) { confirmationErrors.set(frozen.confirmationId,result.reason+':state-recovery-persist-failed'); }
        }
        console.log(JSON.stringify({op:'cookie-writeback',planNumber,status:cookie.status,reason:cookie.reason||null,count:cookie.count||null,domains:cookie.domains||null}));
        if(outcome==='success') {
          const current=await drivers.readCurrentShopEnableState();
          postPublishEnableObservation=wf.planPostPublishEnable(current,{});
          console.log(JSON.stringify({op:'post-publish-enable-readback',accountId:current.accountId||null,readOk:current.readOk===true,enabled:typeof current.enabled==='boolean'?current.enabled:null,rowCount:current.rowCount||null,status:postPublishEnableObservation.status,reason:current.reason||postPublishEnableObservation.gap||null,actionTaken:false}));
          if(postPublishEnableObservation.action==='stop') {
            const latest=wf.loadDayState(STATE_FILE,date);
            latest.active={...(latest.active||{}),status:'post-publish-enable-stopped',postPublishEnable:{status:postPublishEnableObservation.status,reason:current.reason||postPublishEnableObservation.gap||null}};
            wf.persistDayState(STATE_FILE,latest);dayState=latest;preserveOwnedBrowser=true;
          } else if(postPublishEnableObservation.status==='already-enabled') {
            const latest=wf.loadDayState(STATE_FILE,date);
            latest.active={...(latest.active||{}),status:'published-success',postPublishEnable:{status:postPublishEnableObservation.status}};
            wf.persistDayState(STATE_FILE,latest);dayState=latest;
          } else {
            const latest=wf.loadDayState(STATE_FILE,date);
            latest.active={...(latest.active||{}),status:'post-publish-enable-stopped',postPublishEnable:{status:postPublishEnableObservation.status,reason:'no-verified-normal-enable-hook'}};
            wf.persistDayState(STATE_FILE,latest);dayState=latest;preserveOwnedBrowser=true;
          }
        }
        console.log(JSON.stringify({op:'publish-result',planNumber,status:result.status,planId:result.planId||null,reason:result.reason||null}));
        publishCallbackFinished=true;
        return result;
      },{business});
      await new Promise(resolve=>{const timer=setInterval(()=>{let s;try{s=wf.loadDayState(STATE_FILE,date);}catch(_){if(confirmationErrors.has(frozen.confirmationId)){clearInterval(timer);resolve();}return;}if(confirmationErrors.has(frozen.confirmationId)||publishCallbackFinished&&(!s.active||['published-success','publish-unknown','post-publish-enable-stopped','preparation-stopped'].includes(s.active.status))){clearInterval(timer);resolve();}},500);});
      const after=wf.loadDayState(STATE_FILE,date);
      if(confirmationErrors.has(frozen.confirmationId)){console.log(JSON.stringify({op:'stopped',reason:'confirmation-handler-error-read-only-recovery-required'}));break;}
      if(after.active&&after.active.status==='published-success') {
        if(postPublishEnableObservation&&postPublishEnableObservation.status==='already-enabled') { planNumber++;continue; }
        preserveOwnedBrowser=true;console.log(JSON.stringify({op:'stopped',reason:'post-publish-current-shop-state-not-safely-enabled'}));break;
      }
      if(after.active&&['publish-unknown','post-publish-enable-stopped','preparation-stopped','confirmation-consumed','publish-finalizing'].includes(after.active.status))preserveOwnedBrowser=true;
      break;
    }
    const cookie=await createRealDrivers({page:managerPage,managerPage,context,dayState,persist,publishedIds,attemptedSet:new Set(dayState.attempted||[]),hints:dayState.hints||{},accountId:business.accountId,boundAccounts:business.boundAccounts||null,productsPerPlan:business.productsPerPlan,creationUrl:business.creationUrl,managementUrl:shopProfile.managementUrlFor(business),legacyBusiness:legacyDefault,guidancePrivateDir:guidanceScope.privateDir,opened,projectRoot:root,planNumber,runId,readAccountInPage:readChengfangAccountInPage,clickSubTab:clickChengfangSubTab}).saveCookies().catch(e=>({status:'failed',reason:e.message}));
    console.log(JSON.stringify({op:'cookie-writeback',status:cookie.status,reason:cookie.reason||null,count:cookie.count||null,domains:cookie.domains||null}));
    if(!postPublishEnableObservation)console.log(JSON.stringify({op:'post-publish-enable-readback',status:'not-applicable-no-new-publish',actionTaken:false}));
  } catch(error) {
    if(opened)preserveOwnedBrowser=true;
    console.log(JSON.stringify({op:'stopped',reason:String(error&&error.message||error)}));
  } finally {
    if(ui) await ui.stop().catch(()=>{});
    if(opened&&opened.browser&&!preserveOwnedBrowser) { const {closeBrowser}=require(path.join(guard.resolveProjectRoot(process.env),'src/adapters/chengfang-reader')); await closeBrowser(opened.browser).catch(()=>{}); }
    if(releaseLock)releaseLock();
  }
}

// ── R42 explicit-failure, one-shot replacement retry helper ──────────────────
// The ONLY real entry that may re-drive a previously-failed same-day second plan
// after the platform explicitly refused it (e.g. "发布失败 … 商品已下架"). It does
// NOT re-implement any browser business: it (1) leaves the trusted durable
// explicit-platform-failure trace on the ORIGINAL frozen via the guard, then
// (2) delegates to the UNCHANGED wf.publishConfirmedPlan with a thin wrapper that
// injects the retryOfConfirmationId into the guard command. The retry entitlement
// is never fabricated here: it is proven from the ledger inside
// guard.consumePublicationOnce, and every other precondition (new CID/hash, same
// run/date/account/planNumber/planName, exact 29 retained + 1 replaced, no other
// in-flight unknown) is enforced there before any click. A single helper call can
// therefore open at most ONE new retry; the original record is bound forever.
async function publishExplicitFailureReplacementOnly(deps) {
  const d = deps || {};
  const required = ['attemptsFile', 'oldFrozen', 'newFrozen', 'trustedFailureProof', 'humanRequest', 'observe'];
  const missing = required.filter(k => d[k] == null);
  if (missing.length) throw new Error('explicit-failure-replacement dependency missing: ' + missing.join(','));
  // 1. Trusted, durable evidence of the ORIGINAL explicit platform refusal.
  const failureRecord = guard.recordExplicitPlatformFailure(d.attemptsFile, d.oldFrozen, d.trustedFailureProof);
  const retryOfConfirmationId = String(d.oldFrozen.confirmationId);
  // 2. Carry the retry authorization through the unchanged human-gated flow.
  const retryRunner = (cmd, runDeps) => guard.runPublishPlan(
    { ...cmd, authorization: { ...(cmd && cmd.authorization), retryOfConfirmationId } },
    runDeps,
  );
  const result = await wf.publishConfirmedPlan(d.newFrozen, d.humanRequest, {
    ...d,
    runPublishPlan: retryRunner,
    approvedFirstPlan: d.approvedFirstPlan,
  });
  return {
    status: (result && result.status) || 'unknown',
    planId: (result && result.planId) || null,
    reason: (result && result.reason) || null,
    retryOfConfirmationId,
    failedProductId: failureRecord && failureRecord.explicitPlatformFailure
      ? failureRecord.explicitPlatformFailure.failingProductId : null,
  };
}

// ── S4 每日排程真实发布入口（客户 2026-10-11）────────────────────────────────
// main() 之外的唯一"递归/排程"真实入口，与 main 完全同源：复用现有 production
// openShop 实时身份发现（配置 accountId=null 也不预先 blocked、不要求人工填号、
// 绝不借其它店身份、绝不硬编码）、账号绑定/填写/prepare 冻结（真实 nonce +
// manifestHash）、guard.runPublishPlan 的发布前一次性初始消费、已知最终弹窗的
// 一次性消费与有界 await、管理页**新 planId** readback，以及同一耐久落盘顺序。
// 自动发布只由**已持久化的显式 policy（enabled && autoConfirm）**加调用参数共同决定，
// 默认一律人工；授权来源如实记 authorizedBy='recurring-user-policy'，绝不伪造
// humanApproved。单次调用只发布指定业务日的下一份计划（账本推导），绝不准备第 4 份；
// 任何未决/未知只读停止、不重放；跨日旧 manifest 停止；关闭自有浏览器前保存 Cookie。
function scheduledErrorText(error) {
  return String((error && (error.reason || error.message)) || error || 'unknown');
}

// R41 scope(1): a PROVEN-successful publication whose post-publish ENABLE step stopped
// (active=post-publish-enable-stopped) is the one stale state a trusted readback may close
// without human replay. This classifier is pure and deliberately over-strict: every field
// must agree across day-state, attempts ledger and the frozen manifest, the manifest hash
// must recompute, and zero manual-unresolved records may exist. Anything weaker (pending /
// unknown / final-markers not success / hash mismatch / planId absent) returns not-closable
// and callers keep the ORIGINAL read-only-recovery block untouched. Date policy (cross-day
// vs same-day) is the caller's decision, not this function's.
function classifyProvenEnableStoppedState(stateRaw, attempts, business) {
  const st = stateRaw || {};
  const att = attempts || {};
  const a = st.active || {};
  if (a.status !== 'post-publish-enable-stopped') return { closable: false, reason: 'not-enable-stopped' };
  if (listManualUnresolved(att).length > 0) return { closable: false, reason: 'manual-unresolved-present' };
  const frozen = a.frozen || {};
  if (!frozen.confirmationId || !frozen.manifestHash || !frozen.planName || !frozen.accountId || !frozen.runId) {
    return { closable: false, reason: 'frozen-identity-incomplete' };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(frozen.businessDate || ''))) return { closable: false, reason: 'frozen-date-missing' };
  if (String(st.businessDate || '') !== String(frozen.businessDate)) return { closable: false, reason: 'state-date-mismatch' };
  let recomputed = null;
  try { recomputed = typeof wf.manifestHash === 'function' ? wf.manifestHash(frozen) : null; } catch (_) { recomputed = null; }
  if (!recomputed || recomputed !== String(frozen.manifestHash)) return { closable: false, reason: 'frozen-manifest-hash-mismatch' };
  if (!business || business.accountId == null || String(business.accountId) !== String(frozen.accountId)) {
    return { closable: false, reason: 'account-not-current-live-identity' };
  }
  const cid = String(frozen.confirmationId);
  const rec = (att.consumed || {})[cid];
  if (!rec || rec.status !== 'success') return { closable: false, reason: 'publication-consumption-not-proven-success' };
  // 与本机正式记录实际形态对齐：必要身份（runId/businessDate/planNumber/manifestHash）
  // 必须存在且严格一致；accountId/planName 由重算一致的冻结 hash、当前同店 live 身份、
  // 同份成功 day/store 与唯一管理行回读绑定，正式消费记录常不携带这两个字段——携带时
  // 绝不接受不匹配，缺失时不虚构比对（其余门槛一律不放宽）。
  const identityAgree = typeof rec.runId === 'string' && rec.runId === String(frozen.runId || '')
    && typeof rec.businessDate === 'string' && rec.businessDate === String(frozen.businessDate)
    && Number(rec.planNumber) === Number(frozen.planNumber)
    && typeof rec.manifestHash === 'string' && rec.manifestHash === String(frozen.manifestHash)
    && (rec.accountId == null || String(rec.accountId) === String(frozen.accountId))
    && (rec.planName == null || String(rec.planName) === String(frozen.planName));
  if (!identityAgree) return { closable: false, reason: 'consumption-identity-mismatch' };
  const fin = (att.finalConsumed || {})[cid];
  if (fin !== undefined && (!fin || fin.status !== 'success')) return { closable: false, reason: 'final-consumption-not-success' };
  const reopen = (att.reopenConsumed || {})[cid];
  if (reopen !== undefined) return { closable: false, reason: 'reopen-record-present' };
  const planId = String(a.planId || frozen.planId || '');
  if (!/^\d{12,20}$/.test(planId)) return { closable: false, reason: 'plan-id-not-proven' };
  const plansEntry = (Array.isArray(st.plans) ? st.plans : []).find(p => p && Number(p.planNumber) === Number(frozen.planNumber));
  if (!plansEntry || plansEntry.status !== 'success' || String(plansEntry.planId) !== planId
    || String(plansEntry.manifestHash || '') !== String(frozen.manifestHash)) {
    return { closable: false, reason: 'day-plan-success-not-proven' };
  }
  return {
    closable: true,
    planNumber: Number(frozen.planNumber),
    planId,
    confirmationId: cid,
    planName: String(frozen.planName),
    manifestHash: String(frozen.manifestHash),
    closedBusinessDate: String(frozen.businessDate),
    stopReason: a.reason || null,
  };
}

// Durable, race-safe close of a proven enable-stopped state: re-reads the file, requires the
// exact same active confirmationId/planId as the classification snapshot, appends a permanent
// fact (history preserved — the original enable-failure reason is recorded verbatim), then
// clears `active`. Returns closed:false WITHOUT writing if anything changed meanwhile.
function applyProvenEnableStoppedClose(stateFile, closable, opts) {
  const o = opts || {};
  const nowIso = new Date(typeof o.nowMs === 'function' ? o.nowMs() : Date.now()).toISOString();
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) { return { closed: false, reason: 'state-unreadable-at-close' }; }
  const a = (raw && raw.active) || {};
  if (a.status !== 'post-publish-enable-stopped') return { closed: false, reason: 'state-changed-before-close' };
  const f = a.frozen || {};
  if (String(f.confirmationId || '') !== String(closable.confirmationId)) return { closed: false, reason: 'state-confirmation-changed-before-close' };
  if (String(a.planId || f.planId || '') !== String(closable.planId)) return { closed: false, reason: 'state-plan-id-changed-before-close' };
  raw.provenPublishEnableFacts = Array.isArray(raw.provenPublishEnableFacts) ? raw.provenPublishEnableFacts.slice() : [];
  const fact = {
    businessDate: closable.closedBusinessDate, planNumber: closable.planNumber, planId: closable.planId,
    confirmationId: closable.confirmationId, manifestHash: closable.manifestHash,
    enableStopReason: a.reason || closable.stopReason || null, status: 'post-publish-enable-stopped',
    closedAt: nowIso, closedBy: 'proven-publication-readback',
  };
  raw.provenPublishEnableFacts.push(fact);
  raw.active = null;
  try { atomicWrite(stateFile, raw); } catch (_) { return { closed: false, reason: 'state-write-failed-at-close' }; }
  return { closed: true, fact };
}

// Readback drivers for recovery/close: the SAME createRealDrivers production path, only with
// a no-op persist and empty in-memory sets (read-only; durable writes happen via their own
// atomic writers). o.successManagementReadTimeoutMs is passed through for offline tests only.
function recoveryReadbackDrivers(o, opened, business, adapterRoot, readAccountFn, clickSubTabFn, readers, legacyDefault, stateRaw) {
  return createRealDrivers({
    page: opened.target, managerPage: opened.target, context: opened.context,
    dayState: stateRaw || {}, persist: () => {}, publishedIds: new Set(), attemptedSet: new Set(), hints: {},
    accountId: business.accountId, business, boundAccounts: business.boundAccounts || null,
    productsPerPlan: business.productsPerPlan, creationUrl: business.creationUrl,
    managementUrl: shopProfile.managementUrlFor(business), legacyBusiness: legacyDefault === true,
    opened, projectRoot: adapterRoot, planNumber: 1, runId: 'readback-recovery',
    readAccountInPage: readAccountFn, clickSubTab: clickSubTabFn,
    createPlanController: readers.createChengfangController, readShopRowsInPage: readers.collectChengfangRowsInPage, readShopPaginationInPage: readers.collectChengfangPaginationInPage,
    goFirstShopPageInPage: readers.clickChengfangFirstPageInPage, goNextShopPageInPage: readers.clickChengfangNextPageInPage,
    successManagementReadTimeoutMs: Number.isInteger(o.successManagementReadTimeoutMs) && o.successManagementReadTimeoutMs > 0 ? o.successManagementReadTimeoutMs : undefined,
  });
}

// R65 A/B: whitelisted preparation-diagnostic packet that crosses the parent boundary.
// Only fixed-enum strings, numeric counts, booleans and short generated planName pass.
// Identity presence is boolean-only, no IDs, no row text, no URLs, no cookies, no paths.
// R67: stage and reason are CLOSED enums/whitelists — an arbitrary prep.reason (cookie,
// token, URL or path material is never screened by length) becomes 'other-preparation-stop'.
// Only the diagnostic packet is hardened; prep itself is never mutated.
const PREP_DIAG_STAGES = new Set(['driver-contract','state-recovery','creation-header','selection','selection-incomplete','account-binding','account-rebinding','readiness','readiness-after-repair','plan-settings']);
const PREP_DIAG_REASONS = new Set(['plan-settings-readback-mismatch','account-drawer-footer-row-state-conflict','batch-result-panel-target-not-verified']);
function buildScheduledPreparationDiagnostic(prep) {
  if (!prep || typeof prep !== 'object') return null;
  const numStr = v => (typeof v === 'string' && /^\d+(?:\.\d{1,4})?$/.test(v) && v.length <= 16) ? v : null;
  const numVal = v => (typeof v === 'number' && Number.isFinite(v)) ? v : numStr(v);
  const boolVal = v => (v === true || v === false) ? v : null;
  const planName = v => (typeof v === 'string' && /^[\u3400-\u4DBF\u4E00-\u9FFF0-9_:.\-]{1,48}$/.test(v)) ? v : null;
  const stage = PREP_DIAG_STAGES.has(prep.stage) ? prep.stage : null;
  const reason = (typeof prep.reason !== 'string' || prep.reason.length === 0) ? null
    : (PREP_DIAG_REASONS.has(prep.reason) ? prep.reason : 'other-preparation-stop');
  const packet = { stage, reason };
  const diag = prep.settingsDiag && typeof prep.settingsDiag === 'object' ? prep.settingsDiag : null;
  if (diag) {
    const pick = side => side && typeof side === 'object' ? {
      roi: numVal(side.roi), budget: numVal(side.budget),
      commissionChecked: boolVal(side.commissionChecked),
      optionalDirectPayChecked: boolVal(side.optionalDirectPayChecked),
      planName: planName(side.planName),
    } : null;
    packet.settings = { expected: pick(diag.expected), observed: pick(diag.observed) };
  }
  const bd = prep.bindingDiag && typeof prep.bindingDiag === 'object' ? prep.bindingDiag : null;
  if (bd) {
    const phase = typeof bd.phase === 'string' && /^(initial-auto-drawer|reopened-anchor|panel-candidate|pre-header|panel-navigation|before-header)$/.test(bd.phase) ? bd.phase : null;
    const cnt = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
    packet.binding = { phase, rowCount: cnt(bd.rowCount), knownCheckedCount: cnt(bd.knownCheckedCount), unknownStateCount: cnt(bd.unknownStateCount), selectedCount: cnt(bd.selectedCount), totalCount: cnt(bd.totalCount) };
  }
  if (prep.guidanceDiagnostic && typeof prep.guidanceDiagnostic === 'object') {
    packet.guidance = sanitizeGuidanceDiagnostic(prep.guidanceDiagnostic);
  }
  packet.identityPresent = !!(prep.businessDate && prep.stage);
  return packet;
}

async function runScheduledPlan(businessInput, opts) {
  const o = opts || {};
  const nowOf = () => (typeof o.nowMs === 'function' ? o.nowMs() : (Number.isFinite(o.nowMs) ? o.nowMs : Date.now()));
  const log = typeof o.onLog === 'function' ? o.onLog : () => {};
  const AUTHORIZED_BY = 'recurring-user-policy';
  // 最终结果记录（2026-11-21）：finally 里据此判断是否留存"卡点页面"截图（用户要看卡在哪）
  let lastOutcome = null;
  const result = (status, reason, extra) => {
    lastOutcome = { status, reason: reason || null };
    return {
      status, reason: reason || null, planId: null, authorizedBy: AUTHORIZED_BY, humanApproved: false,
      recurringPolicyAuthorized: policyApproved(), ...(extra || {}),
    };
  };
  // policyProvider（新鲜读取）优先于入口快照：排程侧传入的是"当前已生效配置"，
  // 入口检查也必须是那一份，不能拿调用方冻结的旧快照授权。
  const policy = typeof o.policyProvider === 'function'
    ? (() => { try { return o.policyProvider(); } catch (_) { return null; } })()
    : (o.policy !== undefined && o.policy !== null ? o.policy : null);
  function policyApproved() {
    return o.autoConfirm === true && !!policy && policy.enabled === true && policy.autoConfirm === true;
  }
  if (!policyApproved()) return result('blocked', 'auto-publish-not-authorized', { noAction: true });
  const businessDate = String(o.businessDate || wf.shanghaiDate(nowOf()));
  if (businessDate !== wf.shanghaiDate(nowOf())) return result('blocked', 'scheduled-business-date-changed', { noAction: true });

  const adapterRoot = o.projectRoot || guard.resolveProjectRoot(process.env);
  const loadConfigFn = typeof o.loadConfig === 'function' ? o.loadConfig : () => require(path.join(adapterRoot, 'src/config')).loadConfig();
  let cfg;
  try { cfg = loadConfigFn(); } catch (error) { return result('failed', 'scheduled-config-load-failed:' + scheduledErrorText(error), { noAction: true }); }
  if (!cfg || cfg.ready !== true || !cfg.config || !Array.isArray(cfg.config.shops)) return result('blocked', 'project-config-not-ready', { noAction: true });

  const inputShop = String((businessInput && (businessInput.shop || businessInput.name)) || '').trim();
  if (!inputShop) return result('failed', 'scheduled-shop-missing', { noAction: true });
  const inputAccount = businessInput && businessInput.accountId != null && String(businessInput.accountId) !== '' ? String(businessInput.accountId) : null;
  let shopCfg;
  try { shopCfg = shopProfile.selectNamedShopConfig(cfg.config, inputShop, { accountId: inputAccount }); }
  catch (error) { return result('failed', 'scheduled-shop-selection-failed:' + scheduledErrorText(error), { noAction: true }); }

  let business;
  try {
    business = shopProfile.buildShopProfile({
      shop: inputShop,
      accountId: inputAccount != null ? inputAccount : (shopCfg.accountId != null && String(shopCfg.accountId) !== '' ? String(shopCfg.accountId) : null),
      boundAccounts: (businessInput && businessInput.boundAccounts && businessInput.boundAccounts.length) ? businessInput.boundAccounts : (shopCfg.boundAccounts || null),
      productsPerPlan: businessInput && businessInput.productsPerPlan,
      roi: o.roi != null ? o.roi : (businessInput && businessInput.roi),
      dailyBudget: o.dailyBudget != null ? o.dailyBudget : (businessInput && businessInput.dailyBudget),
      commissionIncluded: businessInput && businessInput.commissionIncluded,
      directPay: businessInput && businessInput.directPay,
      maxPlansPerDay: businessInput && businessInput.maxPlansPerDay,
      creationPath: (businessInput && businessInput.creationPath) || shopCfg.creationPath || wf.BUSINESS.creationPath,
    });
  } catch (error) { return result('failed', 'scheduled-profile-invalid:' + scheduledErrorText(error), { noAction: true }); }

  const legacyProfile = shopProfile.profileFromBusiness(wf.BUSINESS);
  const stateRoot = o.stateRoot || ROOT;
  // 每日本份上限：采用调度器带来的**本店有效**plansPerShopPerDay（合法整数 1..10，缺省回落 3）。
  // 默认无配置覆盖仍为 3（第 4 份一律拒绝），合法配置可放到 1..10；绝不无条件放宽 Frozen 上界。
  const maxPlans = (Number.isInteger(o.plansPerShopPerDay) && o.plansPerShopPerDay >= 1 && o.plansPerShopPerDay <= 10)
    ? o.plansPerShopPerDay : 3;
  // 新鲜授权核查（客户 2026-10-11）：入口查一次**不够**——prepare 可能耗时数分钟，期间用户
  // 可能停用、改 ROI/预算或删店。初始消费/点击前与最终消费/点击前各核一次，只信**当前**
  // policyProvider / currentShopProvider 给出的当前配置，不信入口冻结快照。漂移后一律零未来
  // 点击、绝不消费新确认；初始已点击后才发现漂移只能保持 unknown（绝不重点初始）。
  function freshPolicy() {
    if (typeof o.policyProvider === 'function') { try { return o.policyProvider(); } catch (_) { return null; } }
    return policy;
  }
  function freshShopConfig() {
    if (typeof o.currentShopProvider !== 'function') return null;
    try { const s = o.currentShopProvider(); return s ? s : { missing: true }; } catch (_) { return { unreadable: true }; }
  }
  // Page target is a policy setting, separate from the per-draft bid.
  const policyTargetRoi = business.roi;
  function policyDriftReason() {
    if (o.autoConfirm !== true) return 'auto-confirm-not-authorized';
    const p = freshPolicy();
    if (!p || p.enabled !== true || p.autoConfirm !== true) return 'policy-disabled-or-not-autoconfirmed';
    if (wf.shanghaiDate(nowOf()) !== businessDate) return 'business-date-changed';
    const shop = freshShopConfig();
    if (shop && shop.unreadable === true) return 'current-config-unreadable';
    // 当前配置里已找不到本店（等效于删除/改名脱离配置）：一律 fail-closed，零未来点击。
    if (shop && shop.missing === true) return 'shop-missing-from-current-config';
    // 每店每日份数漂移：以**当前**店铺配置 plansPerShopPerDay（合法整数 1..10）优先，
    // 否则回落全局 policy.plansPerShopPerDay（1..3），再否则默认 3。派发所带份数必须与
    // 该"当前有效上限"逐字一致；页面把数量改小（如 6→3）即刻视为漂移，停止后续点击。
    if (Number.isInteger(o.plansPerShopPerDay)) {
      let currentLimit = Number.isInteger(p.plansPerShopPerDay) ? p.plansPerShopPerDay : 3;
      if (shop && Object.prototype.hasOwnProperty.call(shop, 'plansPerShopPerDay')) {
        const n = shop.plansPerShopPerDay;
        if (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 10) currentLimit = n;
      }
      if (Number(o.plansPerShopPerDay) !== currentLimit) return 'policy-plans-drift';
    }
    if (p.dailyBudget != null && Number(p.dailyBudget) !== Number(o.dailyBudget)) return 'policy-budget-drift';
    if (shop) {
      if (shop.deleted === true) return 'shop-deleted';
      if (shop.accountId != null && String(shop.accountId) !== '' && String(shop.accountId) !== String(business.accountId)) return 'shop-account-drift';
      if (shop.targetRoi != null && String(shop.targetRoi) !== String(policyTargetRoi)) return 'shop-roi-drift';
      if (Number(shop.productsPerPlan ?? wf.BUSINESS.productsPerPlan) !== business.productsPerPlan) return 'shop-products-per-plan-drift';
    }
    return null;
  }
  // 与 main 一致：默认店的 runtime scope 事先已知，保持"先锁后开"的原顺序；
  // 账号未知（null）的店必须先用同一店 Cookie 证明身份，才派生按账户隔离的路径与锁。
  let legacyDefault = shopProfile.isLegacyDefaultProfile(business, legacyProfile);
  let paths = null, releaseLock = null, opened = null, readers = null, drivers = null;
  let preserveOwnedBrowser = false, cookiesSaved = false;
  // runId is generated BEFORE navigation so a pre-open failure can bind its zero-publication proof
  // to the exact run invocation (reuses the existing scheme, moved earlier — not a new one).
  const runId = 'plan-scheduler-' + businessDate + '-' + crypto.randomBytes(8).toString('hex');
  try {
    if (legacyDefault) { paths = scheduledStatePaths(business, true, stateRoot); releaseLock = acquireLock(paths.lockFile); }
    readers = o.readers || require(path.join(adapterRoot, 'src/adapters/chengfang-reader'));
    const openShopFn = typeof o.openShop === 'function' ? o.openShop : readers.openChengfangShop;
    const readAccountFn = typeof o.readAccountInPage === 'function' ? o.readAccountInPage : readers.readChengfangAccountInPage;
    const clickSubTabFn = typeof o.clickSubTab === 'function' ? o.clickSubTab : readers.clickChengfangSubTab;
    if (typeof openShopFn !== 'function' || typeof readAccountFn !== 'function') return result('failed', 'scheduled-reader-capability-missing', { noAction: true });
    opened = await openShopFn({
      loginCfg: cfg.config.login,
      shopCfg: navigationShopCfg(shopCfg, business.accountId),
      ...(shopCfg.id === '敏姐女装定制' ? { waitForMinjieDialogExit: true } : {}),
      headless: o.headless === true,
      ...(process.platform === 'darwin' && o.headless === true ? { useFullChromium: true } : {}),
    });
    if (!opened || !opened.target || !opened.context) { preserveOwnedBrowser = true; return result('failed', 'scheduled-shop-open-incomplete', { noAction: true }); }
    // 严格当前 Cookie 广告身份验证：配置账号未知即采用实时账号；已知但不符一律拒绝。
    const identity = await opened.target.evaluate(readAccountFn);
    const liveCheck = shopProfile.verifyLiveIdentity(business, String(identity && identity.accountId));
    if (!liveCheck.ok) { preserveOwnedBrowser = true; return result('blocked', 'live-account-identity-unverified:' + liveCheck.reason, { noAction: true }); }
    if (!business.accountId || String(business.accountId) !== liveCheck.accountId) {
      business = shopProfile.buildShopProfile({ ...business, accountId: liveCheck.accountId });
      legacyDefault = shopProfile.isLegacyDefaultProfile(business, legacyProfile);
    }
    if (!paths) { paths = scheduledStatePaths(business, legacyDefault, stateRoot); releaseLock = acquireLock(paths.lockFile); }
    if (fs.existsSync(path.join(paths.dir, 'catalog-rest-days', businessDate + '.json')) && readCatalogRest(business, businessDate, stateRoot)) return result('skipped', 'catalog-rest-day', { noAction: true });
    const STATE_FILE = paths.stateFile, PUBLISHED_FILE = paths.publishedFile, ATTEMPTS_FILE = paths.attemptsFile;

    const stateRaw = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : null;
    const attempts = guard.loadAttemptsStore(ATTEMPTS_FILE);
    if (shouldRunReadOnlyRecovery(stateRaw || {}, attempts)) {
      // R41 scope(1): the formal auto entry may ONLY self-close a CROSS-DAY enable-stopped
      // stale state whose publication is proven successful by the durable ledger AND by a
      // live management readback of the exact unique new row. Same-day unresolved states,
      // pending/unknown anything: keep the original read-only-recovery block verbatim
      // (no replay, no weakening; explicit recovery is a separate trusted entry point).
      const closable = classifyProvenEnableStoppedState(stateRaw, attempts, business);
      let closedNow = false;
      if (closable.closable && closable.closedBusinessDate !== businessDate) {
        let rb = null;
        try {
          const rbDrivers = recoveryReadbackDrivers(o, opened, business, adapterRoot, readAccountFn, clickSubTabFn, readers, legacyDefault, stateRaw);
          rb = await rbDrivers.readManagementRow({ planName: closable.planName, accountId: business.accountId });
        } catch (_) { rb = null; }
        if (rb && rb.found === true && rb.uniqueRow === true && String(rb.planId) === String(closable.planId)) {
          const applied = applyProvenEnableStoppedClose(STATE_FILE, closable, { nowMs: nowOf() });
          closedNow = applied.closed === true;
          if (closedNow) log('info', 'scheduled-enable-stopped-closed ' + closable.closedBusinessDate + ' plan' + closable.planNumber + ' ' + closable.planId);
        }
      }
      if (!closedNow) {
        preserveOwnedBrowser = true;
        return result('blocked', 'read-only-recovery-required', { noAction: true, noReplay: true });
      }
    }
    const dayStateInitial = wf.loadDayState(STATE_FILE, businessDate);
    if (wf.hasUnresolvedPlan(dayStateInitial)) {
      preserveOwnedBrowser = true;
      return result('blocked', 'read-only-recovery-required-day-state', { noAction: true, noReplay: true });
    }
    const published = wf.loadPublishedStore(PUBLISHED_FILE, paths.seedFile, business.accountId);
    if (published.seeded) wf.persistPublished(PUBLISHED_FILE, published);
    // 按店状态目录只能属于一个已验证账户（与 main 同一条绑定规则）。
    if (paths.isolated) {
      const identityFile = path.join(paths.dir, 'shop-identity.json');
      if (fs.existsSync(identityFile)) {
        let prev = null; try { prev = JSON.parse(fs.readFileSync(identityFile, 'utf8')); } catch (_) { prev = null; }
        const same = shopProfile.assertSameShopIdentity({ shop: business.shop, accountId: prev && prev.accountId }, { shop: business.shop, accountId: liveCheck.accountId });
        if (!same.ok) { preserveOwnedBrowser = true; return result('blocked', 'shop-state-identity-binding-conflict:' + same.reason, { noAction: true }); }
      } else {
        atomicWrite(identityFile, { shop: business.shop, accountId: liveCheck.accountId, verifiedAt: new Date(nowOf()).toISOString() });
      }
    }
    const tab = await opened.target.evaluate(clickSubTabFn('商品自选'));
    if (!tab || tab.clicked !== true) { preserveOwnedBrowser = true; return result('failed', 'management-product-self-tab-not-observed'); }
    const context = opened.context;
    const guidanceScope = guidanceScopeFor(paths);
    const guidanceRestore = await installGuidanceRestore(context, business.accountId, guidanceScope.restoreOptions);
    log('info', 'scheduled-guidance-restore ' + (guidanceRestore.registered === true) + ' ' + (guidanceRestore.reason || ''));
    const history = wf.loadPublishedStore(PUBLISHED_FILE, paths.seedFile, business.accountId);
    const publishedIds = wf.selectionIdsForDay(history, dayStateInitial, businessDate);
    for (const record of Object.values(attempts.consumed)) {
      if (record.status === 'expired-unresolved') {
        const prior = record.quarantine.active.frozen;
        if (prior.accountId !== business.accountId || prior.businessDate >= businessDate ||
            wf.manifestHash(prior) !== prior.manifestHash) throw new Error('prior-quarantine-scope-drift');
        for (const id of prior.productIds) publishedIds.add(String(id));
      }
    }
    // 账本推导"本业务日的下一份"：调度器计数只是参考，耐久账本才是唯一权威。
    const consumedToday = Object.values(attempts.consumed || {}).filter(r => r && r.businessDate === businessDate && r.status === 'success');
    // S17：已证明手动原生 UI 发布事实同样占本日份数（防已真实发布的一份被当未发布重发）。
    const planNumber = nextPlanNumberForDay(dayStateInitial, attempts, businessDate, business.accountId, (published.plans || []));
    if (planNumber > maxPlans) {
      return result('blocked', 'daily-plan-limit-reached', { planNumber: null, succeededToday: consumedToday.length, noAction: true });
    }
    const useAllCatalog = dayStateInitial.catalogFallbackToAll === true
      || (dayStateInitial.active?.status === 'preparation-stopped'
        && [
          'scheduled-run-exception:native-catalog-anomaly:catalog-cursor-chain-broken',
          'scheduled-run-exception:native-advance-guide-state-not-persisted',
        ].includes(dayStateInitial.active.reason));
    const closedAbsent = dayStateInitial.active?.status === 'preparation-stopped'
      && dayStateInitial.active.source === 'scheduled-readback-absent-close'
      && dayStateInitial.businessDate === businessDate;
    const retryClosedPicker = dayStateInitial.active?.status === 'preparation-stopped'
      && (dayStateInitial.active.reason === 'prepare-stopped:creation-dialog-still-visible'
        || (dayStateInitial.active.reason === 'prepare-stopped:catalog-exhausted-all-unbindable'
          && dayStateInitial.lastSelected.some(id => wf.parseMainTableRow(dayStateInitial.hints?.[id]?.text).manualAccounts > 0)));
    let dayState = {
      ...dayStateInitial, runId, businessDate, active: null, lastSelected: [], plans: [...(dayStateInitial.plans || [])],
      ...(useAllCatalog ? { catalogFallbackToAll: true } : {}),
    };
    const persist = next => { Object.assign(dayState, next); wf.persistDayState(STATE_FILE, dayState); };
    const attemptedSet = new Set(dayState.attempted || []);
    const hints = { ...(dayState.hints || {}) };
    let retryEligibleIds = closedAbsent || retryClosedPicker ? dayStateInitial.lastSelected : null;
    const exhaustedRetry = dayStateInitial.active?.status === 'preparation-stopped'
      && dayStateInitial.cursor?.category === '全部' && !dayStateInitial.lastSelected.length
      && dayStateInitial.active.reason === 'prepare-stopped:catalog-exhausted-or-safe-pagination-boundary';
    if (exhaustedRetry && !dayStateInitial.triedPriorBindings) {
      const eligible = Object.entries(hints).filter(([id, hint]) => {
        const row = wf.parseMainTableRow(hint.text);
        return row.productId === id && row.manualAccounts > 0 && !row.alreadyPlanned && !hint.reviewFailed && !publishedIds.has(id);
      }).map(([id]) => id);
      if (eligible.length) {
        retryEligibleIds = eligible;
        dayState.triedPriorBindings = true;
      }
    }
    const driversFactory = typeof o.driversFactory === 'function' ? o.driversFactory : createRealDrivers;
    drivers = driversFactory({
      useSuggestedRoi: o.useSuggestedRoi === true,
      page: null, managerPage: opened.target, context, dayState, persist, publishedIds, attemptedSet, hints,
      dismissPlanGuides: readers.dismissKnownChengfangOverlays,
      onReadError: event => {
        if (!o.driversFactory) fs.appendFileSync(path.join(ROOT,'stuck-page.log'),
          new Date().toISOString()+' '+JSON.stringify({shop:business.shop,planNumber,...event})+'\n',{mode:0o600});
      },
      onCatalogEnd: page => recordCatalogEnd(paths, business, wf.shanghaiDate(nowOf()), page),
      retryEligibleIds,
      assertPreparationDay: () => {
        if(wf.shanghaiDate(nowOf())!==businessDate)throw new Error('scheduled-preparation-business-date-changed');
      },
      accountId: business.accountId, business, boundAccounts: business.boundAccounts || null,
      productsPerPlan: business.productsPerPlan, creationUrl: business.creationUrl,
      managementUrl: shopProfile.managementUrlFor(business), legacyBusiness: legacyDefault,
      guidancePrivateDir: guidanceScope.privateDir, opened, projectRoot: adapterRoot, planNumber, runId,
      readAccountInPage: readAccountFn, clickSubTab: clickSubTabFn,
      dismissObstructions: true, cancelConfirmHandling: true, requireDrawerStability: true,
      createPlanController: readers.createChengfangController, readShopRowsInPage: readers.collectChengfangRowsInPage, readShopPaginationInPage: readers.collectChengfangPaginationInPage,
      goFirstShopPageInPage: readers.clickChengfangFirstPageInPage, goNextShopPageInPage: readers.clickChengfangNextPageInPage,
      awaitFinalDialogTimeoutMs: Number.isInteger(o.awaitFinalDialogTimeoutMs) ? o.awaitFinalDialogTimeoutMs : undefined,
    });
    // The detached draft has no selected rows. A settings failure or an
    // unreadable binding panel does not disqualify the products it contained.
    const retryFromFirstCategory = dayStateInitial.active?.status === 'preparation-stopped'
      && ['prepare-stopped:platform-suggested-roi-unavailable', 'prepare-stopped:roi-budget-fields-not-unique', 'prepare-stopped:batch-result-panel-target-not-verified']
        .includes(dayStateInitial.active.reason);
    const prep = await wf.preparePlan({
      useSuggestedRoi: o.useSuggestedRoi === true,
      planNumber, runId, businessDate, dayState, business, publishedIds: [...publishedIds], publishedSet: publishedIds,
      requireRealDrivers: true, openCreationPage: drivers.openCreationPage, browseProducts: drivers.browseProducts,
      commitPicker: drivers.commitPicker, getResolvedBoundAccounts: () => drivers.resolvedBoundAccounts,
      ...(useAllCatalog ? { categoryOrder: ['全部'] } : {}),
      restartExhaustedCatalog: closedAbsent || retryClosedPicker || retryFromFirstCategory || (useAllCatalog && dayStateInitial.cursor?.category !== '全部')
        || (dayStateInitial.active?.status === 'preparation-stopped'
          && dayStateInitial.cursor?.category === '全部'
          && (dayStateInitial.active.reason === 'prepare-stopped:catalog-exhausted-all-unbindable'
            || (dayStateInitial.lastSelected.length === 0
              && dayStateInitial.active.reason === 'prepare-stopped:catalog-exhausted-or-safe-pagination-boundary'))),
      reuseClosedDraftCandidates: dayStateInitial.active?.status === 'preparation-stopped'
        && [
          'prepare-stopped:manual-account-bind-readback-does-not-match-recorded-outcome',
          'prepare-stopped:review-or-rows-not-stable-after-configuration',
        ].includes(dayStateInitial.active.reason),
      bindAccountsToAll: drivers.bindAccountsToAll, readMainTable: drivers.readMainTable, awaitMainTableStable: drivers.awaitMainTableStable, repairDraft: drivers.repairDraft,
      configurePlan: drivers.configurePlan, persistState: persist, hints, nowMs: nowOf(),
      onPreparationDiagnostic: typeof o.onPreparationDiagnostic === 'function' ? o.onPreparationDiagnostic : (summary => { try { log('info', 'scheduled-readiness-summary ' + JSON.stringify(summary)); } catch (_) {} }),
    });
    if (prep.status !== 'ready-awaiting-confirmation') {
      // R65 A/B: emit ONE sanitized preparation-diagnostic packet BEFORE the existing zero-close
      // return/closure path. Only whitelisted settings/binding/guidance fields are copied; identity
      // presence is boolean-only. Raw expected/observed, driver objects, row text, IDs, URLs,
      // cookies and paths are NEVER propagated.
      try {
        const safePacket = buildScheduledPreparationDiagnostic(prep);
        if (safePacket) log('warn', 'scheduled-preparation-diagnostic ' + JSON.stringify(safePacket));
      } catch (_) { /* diagnostics must never alter business flow */ }
      // prep 以"停止"返回（非 ready）但**不抛异常**：旧代码在此直接 blocked 返回，把当日该份永久
      // 留在 active:preparing，只能靠只读恢复事后收口。这里复用与 scheduled-run-catch **同一**严格
      // 耐久判据 applyProvenPreparationClose：在**持锁**下**新鲜重读**两份文件，只有正面证明本日该份
      // 从未进入任何消费（六 zeros 齐全、无 frozen/CID/手动未决、runId/份号/业务日逐字相符）才收口为
      // preparation-stopped，并带回既有 mapper 要求的 identity/planNumber/runId/businessDate/
      // preparationClosure 形状；原 prep reason 与 stage 逐字保留在结果与耐久事实里。任何证明不严
      // （文件缺失/损坏、有 frozen/CID/消费痕迹、手动未决、plan 记录、身份/日期/phase 不符等）一律
      // 保持原 blocked/noAction 语义与 canonical 状态纹丝不动，绝不伪造证明、绝不改写 attempts、
      // 绝不清状态、绝不允许未知初始/最终消费重试。
      const prepReason = 'prepare-stopped:' + (prep.reason || prep.stage);
      if (paths) {
        let closure = null;
        try {
          closure = applyProvenPreparationClose(paths.stateFile, paths.attemptsFile, businessDate, {
            source: 'scheduled-prepare-stopped', reason: prepReason,
            shop: business && business.shop, accountId: business && business.accountId,
          }, { nowMs: nowOf });
        } catch (_) { closure = null; }
        if (closure && closure.closed === true) {
          // 已证明零消费收口（非未决发布）：与既有 catch 清理一致，允许关闭自有 headless 浏览器，
          // 不保留、不外泄 owned browser；其它失败的资源语义一律不动。
          log('warn', 'scheduled-preparation-closed ' + closure.fact.planNumber + ' ' + closure.fact.runId + ' ' + closure.fact.reason);
          return result('preparation-stopped', prepReason, {
            stage: prep.stage, noAction: true, noReplay: true,
            planNumber: closure.fact.planNumber, businessDate, runId: closure.fact.runId,
            preparationClosure: closure.fact,
          });
        }
      }
      preserveOwnedBrowser = true;
      return result('blocked', prepReason, { stage: prep.stage, noAction: true });
    }
    const frozen = prep.frozen;
    if (o.useSuggestedRoi === true) business = shopProfile.buildShopProfile({...business, roi:frozen.roi});
    const driverResolved = drivers.resolvedBoundAccounts;
    const resolvedBound = (driverResolved && driverResolved.length) ? driverResolved : (frozen.boundAccounts || null);
    if (resolvedBound && resolvedBound.length && String((business.boundAccounts || []).join(',')) !== String(resolvedBound.join(','))) {
      business = shopProfile.buildShopProfile({ ...business, boundAccounts: resolvedBound });
    }
    dayState.active = { status: 'ready-awaiting-confirmation', frozen, planNumber, authorizedBy: AUTHORIZED_BY };
    dayState.lastSelected = frozen.productIds.slice(); dayState.hints = hints; persist(dayState);
    const existingPlanIds = await drivers.readExistingPlanIds();
    // 派发前 fresh 跨日检查：绝不用今天的身份/manifest 组合配昨天的业务日。
    // 未发生任何消费/点击：用既有 pre-initial policy-cancel 收口，避免跨日后
    // ready-awaiting-confirmation 卡住新业务日（2026-11-23 瑾漂亮一夜备好未发）。
    if (wf.shanghaiDate(nowOf()) !== businessDate || frozen.businessDate !== businessDate) {
      const driftReason = 'business-date-changed-before-dispatch';
      let closure = null;
      try {
        closure = applyProvenPreInitialPolicyCancelClose(STATE_FILE, ATTEMPTS_FILE, businessDate, {
          reason: driftReason,
          source: 'scheduled-business-date-changed-before-dispatch',
          shop: business.shop, accountId: business.accountId,
        }, { nowMs: nowOf });
      } catch (_) { closure = null; }
      if (closure && closure.closed === true) {
        log('warn', 'scheduled-preparation-closed ' + closure.fact.planNumber + ' ' + closure.fact.runId + ' ' + closure.fact.reason);
        return result('preparation-stopped', driftReason, {
          planNumber: closure.fact.planNumber, businessDate, runId: closure.fact.runId,
          noAction: true, noReplay: true, preparationClosure: closure.fact,
        });
      }
      preserveOwnedBrowser = true;
      return result('blocked', driftReason, { planNumber, noAction: true, noReplay: true });
    }
    const request = {
      method: 'POST', action: '确认发布本计划', nonce: frozen.nonce, planNumber: Number(frozen.planNumber),
      manifestHash: frozen.manifestHash, businessDate: frozen.businessDate, acceptedDisclosures: true,
      authorizedBy: AUTHORIZED_BY, recurringPolicyConfirmed: true,
    };
    const attemptsNow = guard.loadAttemptsStore(ATTEMPTS_FILE);
    const confirmationConsumed = new Set(Object.entries(attemptsNow.consumed || {}).filter(([, r]) => r && r.status !== 'failed').map(([id]) => id));
    // 初始消费/点击前最后一道新鲜授权：任何漂移都在**任何点击与任何消费之前**停止。
    const driftBeforeInitial = policyDriftReason();
    if (driftBeforeInitial) {
      const driftReason = 'scheduled-policy-drift-before-initial:' + driftBeforeInitial;
      // 未发生任何消费/点击。R126: prove it from the ORIGINAL ready/frozen state + independent
      // attempts store, then write the durable preparation closure (existing mapper contract:
      // preparationClosure fact → scheduler in-lock close → unsubmitted/backoff). The frozen
      // nonce/CID are preserved only as an audit disposition; they are never replayed and no
      // consumption is fabricated. If the proof does not hold, stop and leave active untouched —
      // never clear frozen first and then claim "no frozen".
      let closure = null;
      try {
        closure = applyProvenPreInitialPolicyCancelClose(STATE_FILE, ATTEMPTS_FILE, businessDate, {
          reason: driftReason, source: 'scheduled-policy-cancel-before-initial',
          shop: business && business.shop, accountId: business && business.accountId,
        }, { nowMs: nowOf });
      } catch (_) { closure = null; }
      if (closure && closure.closed === true) {
        log('warn', 'scheduled-policy-cancel-closed ' + closure.fact.planNumber + ' ' + closure.fact.runId + ' ' + driftReason);
        return result('preparation-stopped', driftReason, {
          planNumber: closure.fact.planNumber, businessDate, runId: closure.fact.runId,
          preparationClosure: closure.fact, noAction: true, noReplay: true,
        });
      }
      preserveOwnedBrowser = true;
      return result('blocked', driftReason, { planNumber, manifestHash: frozen.manifestHash, noAction: true, noReplay: true });
    }
    const innerGate = typeof o.runPublishGate === 'function' ? o.runPublishGate : guard.runPublishPlan;
    const normalizePreConsumeRefusalReason = (reasonText) => String(reasonText == null ? '' : reasonText)
      .trim().replace(/^pre-consume-refused(?::\s*|$)/, '');
    const closePreConsumeRefusal = (source, reasonText) => {
      const text = normalizePreConsumeRefusalReason(reasonText);
      return applyProvenPreInitialPolicyCancelClose(
        STATE_FILE, ATTEMPTS_FILE, businessDate,
        {
          reason: text ? 'pre-consume-refused:' + text : 'pre-consume-refused',
          source, shop: business.shop, accountId: business.accountId,
        },
        {
          nowMs: nowOf,
          strictZeroProof: true,
          expected: {
            planNumber, runId, businessDate, confirmationId: frozen.confirmationId,
            manifestHash: frozen.manifestHash, accountId: business.accountId,
            planName: frozen.planName, nonce: frozen.nonce,
          },
        },
      );
    };
    // Both pre-consume refusal branches share this outcome. A failed closure (strict proof
    // unavailable, active identity drift, or persist failure) returns unknown/noReplay and
    // never falls through to the generic publish-unknown writeback.
    const finishPreConsumeRefusal = (reasonText, source) => {
      const text = normalizePreConsumeRefusalReason(reasonText);
      let closure;
      try { closure = closePreConsumeRefusal(source, text); }
      catch (error) {
        return result('unknown', 'pre-consume-refused-closure-failed:persist-error:'
          + scheduledErrorText(error) + (text ? ':' + text : ''), {
          planNumber, businessDate, runId, accountId: business.accountId,
          noAction: true, noReplay: true,
        });
      }
      if (closure.closed) {
        preserveOwnedBrowser = true;
        return result('preparation-stopped', closure.fact.reason, {
          planNumber, businessDate, runId, accountId: business.accountId,
          noAction: true, noReplay: true, preparationClosure: closure.fact,
        });
      }
      return result('unknown', 'pre-consume-refused-closure-failed:'
        + (closure.reason || 'unknown') + (text ? ':' + text : ''), {
        planNumber, businessDate, runId, accountId: business.accountId,
        noAction: true, noReplay: true,
      });
    };
    let res;
    try {
      res = await wf.publishConfirmedPlan(frozen, request, {
        nowMs: () => nowOf(), observe: drivers.observe,
        // Explicit scheduled opt-in: only this caller may see the private pre-consume typed
        // error surface as a distinguishable refusal instead of the legacy unknown shape.
        preConsumeRefusalOptIn: true,
        // 点击前的即时新鲜核查：门本身不改（仍是原 guard.runPublishPlan / 注入门），
        // 只在**派发那一步**再确认一次授权未漂移；拒绝即抛，由 wf 归为 initial-publish
        // unknown（零点击、绝不重放），绝不假装成功。
        runPublishPlan: async (cmd, gateDeps) => {
          const why = policyDriftReason();
          if (why) {
            const driftError = new Error('scheduled-policy-drift-before-initial-click:' + why);
            driftError.publicationPreConsume = true;
            driftError.publicationStage = 'scheduled-drift-before-initial-click';
            throw driftError;
          }
          return innerGate(cmd, gateDeps);
        },
        business, consumed: confirmationConsumed,
        publishDeps: {
          attemptsFile: ATTEMPTS_FILE, evaluate: drivers.evaluate, onEvent: () => {},
          contract: {
            firstReceiptProof: { date: businessDate, limit: business.productsPerPlan,
              plans: dayStateInitial.plans, published: history.plans },
            boundAccounts: frozen.boundAccounts,
            productsPerPlan: Number.isInteger(frozen.productsPerPlan) ? frozen.productsPerPlan : (frozen.productIds || []).length || business.productsPerPlan,
            roi: business.roi, dailyBudget: business.dailyBudget, maxPlansPerDay: business.maxPlansPerDay, isLegacy: legacyDefault,
          },
        },
        approvedFirstPlan: planNumber === 1 ? null : dayState.firstPublishedPlan,
        readFinalDialog: drivers.readFinalDialog, awaitFinalDialog: drivers.awaitFinalDialog,
        // 最终消费/点击前同样新鲜核查：此时初始点击**已经发生**，拒绝只能保持 unknown
        // 且绝不重放初始；绝不在漂移后消费最终确认或点击最终按钮。
        consumeFinalConfirmation: () => {
          const why = policyDriftReason();
          if (why) throw new Error('scheduled-policy-drift-before-final-consume:' + why);
          return reserveFinalAndRecord(ATTEMPTS_FILE, frozen);
        },
        recordFinalConfirmationOutcome: (_f, status) => guard.recordFinalConfirmationOutcome(ATTEMPTS_FILE, frozen.confirmationId, status),
        clickFinalConfirm: async (arg) => {
          const why = policyDriftReason();
          if (why) return { clicked: false, reason: 'scheduled-policy-drift-before-final-click:' + why };
          return drivers.clickFinalConfirm(arg);
        },
        readManagementRow: drivers.readManagementRow, existingPlanIds,
      });
    } catch (error) {
      // 消费/点击前的确定失败：必须同时具备调用链 preConsume 标记、独立阶段标记与
      // 零消费/零点击证明；成立后在锁内新鲜重读并 durable 闭合为 preparation-stopped。
      // 闭合失败（严格 proof 不可用、状态漂移、写盘错误）保持 unknown 且绝不重放，
      // 也不落入后续通用 publish-unknown 写回；普通初始已点击异常仍走既有路径。
      const reasonText = scheduledErrorText(error);
      const preConsumeError = !!(error && error.publicationPreConsume === true
        && typeof error.publicationStage === 'string' && error.publicationStage !== '');
      if (preConsumeError) {
        if (preConsumeRefusalIsZeroConsumption('pre-consume-refused', ATTEMPTS_FILE, frozen.confirmationId, {
          preConsume: true, consumptionTouched: false, clickAttempted: false,
          businessDate, planNumber, runId,
        }, { strict: true })) {
          return finishPreConsumeRefusal(reasonText, 'scheduled-pre-consume-refused-exception');
        }
        return result('unknown', 'pre-consume-refused-closure-failed:precondition-proof-unavailable'
          + (reasonText ? ':' + reasonText : ''), {
          planNumber, businessDate, runId, accountId: business.accountId,
          noAction: true, noReplay: true,
        });
      }
      res = { status: 'unknown', reason: 'scheduled-flow-exception:' + reasonText };
    }
    if (res && res.status === 'pre-consume-refused') {
      const preConsumeStage = res.stage === 'pre-consume' && res.clickResult === null;
      if (preConsumeStage) {
        if (preConsumeRefusalIsZeroConsumption('pre-consume-refused', ATTEMPTS_FILE, frozen.confirmationId, {
          preConsume: true, consumptionTouched: false, clickAttempted: false,
          businessDate, planNumber, runId,
        }, { strict: true })) {
          return finishPreConsumeRefusal(res.reason, 'scheduled-pre-consume-refused');
        }
        return result('unknown', 'pre-consume-refused-closure-failed:precondition-proof-unavailable'
          + (res.reason ? ':' + res.reason : ''), {
          planNumber, businessDate, runId, accountId: business.accountId,
          noAction: true, noReplay: true,
        });
      }
      res = { ...res, status: 'unknown', reason: 'pre-consume-refused-but-consumed:' + (res.reason || 'unknown') };
    }
    if (res.status === 'refused' && res.reason === 'blocking-dialog-before-initial') {
      const reason = 'prepare-stopped:blocking-dialog-before-initial';
      const closure = applyProvenPreInitialPolicyCancelClose(STATE_FILE, ATTEMPTS_FILE, businessDate, {
        reason, source: 'scheduled-dialog-before-initial', shop: business.shop, accountId: business.accountId,
      }, { nowMs: nowOf });
      if (closure.closed) return result('preparation-stopped', reason, {
        planNumber, businessDate, runId, noAction: true, noReplay: true, preparationClosure: closure.fact,
      });
    }
    if (res.status === 'refused') {
      // 确认门/新鲜观察在**任何消费与任何点击之前**拒绝：账本无记录可写，诚实记 blocked。
      return result('blocked', 'confirmation-refused:' + (res.reason || 'refused'), { planNumber, manifestHash: frozen.manifestHash, noAction: true, noReplay: true });
    }
    let outcome = res.status === 'success' ? 'success' : res.status === 'failed' ? 'failed' : 'unknown';
    const postPublishPause = outcome==='success' && o.checkPublishedPause
      ? await require('./single-plan-pause.cjs').handleReceipt({check:o.checkPublishedPause,drivers,frozen,planId:res.planId}) : null;
    const cookie = await drivers.saveCookies().catch(error => ({ status: 'failed', reason: scheduledErrorText(error) }));
    cookiesSaved = true;
    try {
      const updated = wf.loadDayState(STATE_FILE, businessDate);
      updated.active = { ...(postPublishPause ? {postPublishPause} : {}), status: outcome === 'success' ? 'publish-finalizing' : 'publish-unknown', planNumber, frozen, reason: res.reason || null, planId: res.planId || null, authorizedBy: AUTHORIZED_BY };
      wf.persistDayState(STATE_FILE, updated); dayState = updated;
      if (outcome === 'success') {
        const newStore = wf.appendPublished(wf.loadPublishedStore(PUBLISHED_FILE, paths.seedFile, business.accountId), { productIds: frozen.productIds, planId: res.planId, date: businessDate });
        wf.persistPublished(PUBLISHED_FILE, newStore);
        for (const id of frozen.productIds) publishedIds.add(String(id));
        updated.plans = [...(updated.plans || []), { planNumber, status: 'success', planId: String(res.planId), manifestHash: frozen.manifestHash }];
        if (planNumber === 1) updated.firstPublishedPlan = { planNumber: 1, status: 'success', planId: String(res.planId), account_id: business.accountId, product_ids: frozen.productIds.slice(), planName: frozen.planName, manifestHash: frozen.manifestHash, businessDate, runId };
      }
      if (res.finalClick && res.finalClick.clicked === true) {
        const recorded = guard.recordFinalConfirmationOutcome(ATTEMPTS_FILE, frozen.confirmationId, outcome === 'success' ? 'success' : 'unknown');
        if (recorded !== true) {
          const prior = res.reason || 'unknown';
          outcome = 'unknown';
          res = { ...res, status: 'unknown', reason: 'final-confirm-outcome-not-durable:' + prior };
        }
      }
      const initialRecorded = guard.recordPublicationOutcome(ATTEMPTS_FILE, frozen.confirmationId, outcome);
      // 账本无 CID（消费从未落盘）时绝不能盖掉真实失败原因，否则只剩 publication-outcome-not-durable 无法排障。
      if (initialRecorded !== true) {
        const prior = res.reason || 'unknown';
        const hasConsume = !!(guard.loadAttemptsStore(ATTEMPTS_FILE).consumed || {})[frozen.confirmationId];
        outcome = 'unknown';
        res = {
          ...res, status: 'unknown',
          reason: hasConsume
            ? ('publication-outcome-not-durable:' + prior)
            : ('publication-consume-missing:' + prior),
        };
      }
      updated.active = { ...(postPublishPause ? {postPublishPause} : {}), status: outcome === 'success' ? 'post-publish-enable-check-pending' : 'publish-unknown', planNumber, frozen, reason: res.reason || null, planId: res.planId || null, cookieStatus: cookie.status, authorizedBy: AUTHORIZED_BY };
      if (outcome === 'success') { updated.lastSelected = []; updated.runId = runId; updated.businessDate = businessDate; }
      wf.persistDayState(STATE_FILE, updated); dayState = updated;
    } catch (error) {
      outcome = 'unknown';
      res = { ...res, status: 'unknown', reason: 'scheduled-state-persist-failed:' + scheduledErrorText(error) };
      try {
        guard.recordFinalConfirmationOutcome(ATTEMPTS_FILE, frozen.confirmationId, 'unknown');
        guard.recordPublicationOutcome(ATTEMPTS_FILE, frozen.confirmationId, 'unknown');
        const latest = wf.loadDayState(STATE_FILE, businessDate);
        latest.active = { status: 'publish-unknown', planNumber, frozen, reason: res.reason }; wf.persistDayState(STATE_FILE, latest); dayState = latest;
      } catch (_) {}
    }
    log('info', 'scheduled-cookie-writeback ' + (cookie.status || '') + ' ' + (cookie.reason || ''));
    // 普通开启不在这里做：本入口只**只读**核实当前店状态。真正的开启复用 Monitor
    // 既有正式能力（排程侧 enableShop 钩子），失败绝不回滚已发布事实。
    // 发布耐久事实（新 ID readback + 初始/最终消费已落盘 → outcome==='success'）与开启
    // 读数**相互独立**：active 保持 published-success，开启结果只作为独立
    // postPublishEnable 事实/失败记录；绝不因"暂停/读数未知"把已确认发布写成未决的
    // post-publish-enable-stopped（那会让本日剩余份数被只读恢复挡住而重复不出）。
    // 真正的 publish-unknown 仍然原样保留且绝不重放。
    let postPublishEnable = null;
    if (outcome === 'success') {
      let current = { readOk: false, enabled: null, reason: 'enable-read-failed' };
      try { current = await drivers.readCurrentShopEnableState(); } catch (error) { current = { readOk: false, enabled: null, reason: 'enable-read-failed:' + scheduledErrorText(error) }; }
      // 本入口对开启**只读**：无论读数结论如何，actionTaken 恒为 false（与持久化的
      // enableFact/active 一致），开启动作只属于排程侧 enableShop 钩子。
      postPublishEnable = { ...wf.planPostPublishEnable(current, {}), actionTaken: false };
      const enableFact = { status: postPublishEnable.status, reason: current.reason || postPublishEnable.gap || null, actionTaken: false };
      try {
        const latest = wf.loadDayState(STATE_FILE, businessDate);
        latest.active = { ...(latest.active || {}), status: 'published-success', postPublishEnable: enableFact, actionTaken: false };
        wf.persistDayState(STATE_FILE, latest); dayState = latest;
      } catch (error) {
        // 只写失败开启事实这一笔；已确认的发布成功不降级为 unknown。
        postPublishEnable = { ...postPublishEnable, stateWriteFailed: true };
        enableFact.reason = 'enable-state-persist-failed:' + scheduledErrorText(error);
        try {
          const retry = wf.loadDayState(STATE_FILE, businessDate);
          retry.active = { ...(retry.active || {}), status: 'published-success', postPublishEnable: enableFact, actionTaken: false };
          wf.persistDayState(STATE_FILE, retry); dayState = retry;
        } catch (_) { /* 日状态仍不可写：attempts/published 已落盘，排程按真实日读数计数 */ }
      }
    }
    if (outcome !== 'success') preserveOwnedBrowser = true;
    return result(outcome, res.reason || null, {
      planId: res.planId || null, planNumber, confirmationId: frozen.confirmationId, manifestHash: frozen.manifestHash,
      businessDate, runId, cookieStatus: cookie.status || null, postPublishEnable, ...(postPublishPause ? {postPublishPause} : {}),
      clicks: (res.clickResult && res.clickResult.clicked === true ? 1 : 0) + (res.finalClick && res.finalClick.clicked === true ? 1 : 0),
      noReplay: outcome !== 'success',
    });
  } catch (error) {
    const reason = scheduledErrorText(error);
    // R65 C: emit one safe guidance diagnostic BEFORE the existing zero-close logic,
    // without masking the original error text or changing any downstream result/status.
    try {
      const gd = error && error.guidanceDiagnostic;
      if (gd) {
        const packet = { stage: 'guidance', reason: null, guidance: sanitizeGuidanceDiagnostic(gd), identityPresent: !!businessDate };
        log('warn', 'scheduled-preparation-diagnostic ' + JSON.stringify(packet));
      }
    } catch (_) { /* diagnostics never alter the flow */ }
    if (/read-only recovery|pending\/unknown/i.test(reason)) {
      preserveOwnedBrowser = true;
      return result('blocked', 'read-only-recovery-required:' + reason, { noAction: true, noReplay: true });
    }
    // R42 scope(S8/B)：准备异常只有在**正面证明当日该份从未进入任何消费**时才收口为
    // preparation-stopped（noAction，非未决发布）；任何 frozen/CID/消费痕迹/文件不可读一律
    // 保持原 unknown+noReplay，绝不放松、绝不据此自动重发。
    if (opened && paths) {
      let closure = null;
      try {
        closure = applyProvenPreparationClose(paths.stateFile, paths.attemptsFile, businessDate, {
          source: 'scheduled-run-catch', reason: 'scheduled-run-exception:' + reason,
          shop: business && business.shop, accountId: business && business.accountId,
        }, { nowMs: nowOf });
      } catch (_) { closure = null; }
      if (closure && closure.closed === true) {
        log('warn', 'scheduled-preparation-closed ' + closure.fact.planNumber + ' ' + closure.fact.runId + ' ' + closure.fact.reason);
        return result('preparation-stopped', 'scheduled-run-exception:' + reason, {
          noAction: true, noReplay: true, planNumber: closure.fact.planNumber, businessDate, runId: closure.fact.runId,
          preparationClosure: closure.fact,
        });
      }
    }
    if (!opened) {
      // 预导航打开失败（尚未取得任何活动页 → 结构上不可能有任何发布/消费）。只有对当日日状态与
      // attempts **新鲜回读**、正面证明"无任何发布/消费记录"（proveNoPublicationPreOpen）时，才以
      // 可安全重试的 'unsubmitted' 返回并带回耐久无发布证明；证明不成立一律保持原 failed
      // （绝不放宽、绝不按错误文本放行、绝不据此自动重发未知/已消费的份）。
      let pub = null;
      try {
        const p = scheduledStatePaths(business, legacyDefault, stateRoot);
        pub = proveNoPublicationPreOpen(p.stateFile, p.attemptsFile, businessDate, {
          planNumber: Number.isInteger(o.planNumber) && o.planNumber >= 1 ? o.planNumber : null,
          accountId: business.accountId == null ? null : String(business.accountId),
          shop: business.shop, runId,
        });
      } catch (_) { pub = null; }
      if (pub && pub.ok) {
        preserveOwnedBrowser = false;
        return result('unsubmitted', 'scheduled-pre-navigation-open-failed:' + reason, {
          businessDate, runId, noAction: true, noReplay: false, publicationProof: pub.proof,
        });
      }
    }
    preserveOwnedBrowser = !!opened;
    return result(opened ? 'unknown' : 'failed', 'scheduled-run-exception:' + reason, { noReplay: !!opened });
  } finally {
    if (opened) {
      // 2026-11-21 卡点页面留存（用户要求"卡在哪里给我看"）：非成功收口且浏览器还在时，
      // 关闭前截图 + 落 URL 到 plan-publisher/stuck-page.png / stuck-page.log。
      if (lastOutcome && lastOutcome.status !== 'success') {
        try {
          const pg = drivers?.page || opened.target;
          if (pg && typeof pg.screenshot === 'function' && !pg.isClosed()) {
            const shotPath = path.join(ROOT, 'stuck-page.png');
            await pg.screenshot({ path: shotPath, fullPage: false, timeout: 5000 });
            const urlNow = new URL(pg.url()).pathname;
            fs.writeFileSync(path.join(ROOT, 'stuck-page.log'),
              `${new Date().toISOString()} status=${lastOutcome.status} reason=${lastOutcome.reason || ''}\nurl=${urlNow}\n`, { flag: 'a' });
            log('warn', `卡点页面已截图: ${shotPath} (url=${String(urlNow).slice(0, 80)})`);
          }
        } catch (_) { /* 截图失败不影响收口 */ }
      }
      // A headless browser retained after an unknown result keeps the one-shot
      // patrol worker alive and suppresses subsequent shop retries. Preserve
      // the durable unknown and screenshot, then release only this owned browser.
      if (!preserveOwnedBrowser || o.headless === true) {
        if (!cookiesSaved && !preserveOwnedBrowser) {
          try {
            const drv = drivers || createRealDrivers({ page: opened.target, managerPage: opened.target, context: opened.context, dayState: {}, persist: () => {}, publishedIds: new Set(), attemptedSet: new Set(), hints: {}, accountId: business.accountId, business, opened, projectRoot: adapterRoot, planNumber: 1, runId: 'scheduled-cleanup' });
            await drv.saveCookies();
          } catch (_) {}
        }
        const closeFn = typeof o.closeBrowser === 'function' ? o.closeBrowser : (readers && readers.closeBrowser);
        if (closeFn && opened.browser) await Promise.resolve(closeFn(opened.browser)).catch(() => {});
      }
    }
    if (releaseLock) releaseLock();
  }
}

// 排程 readDaySuccess 的真实读数（同店 namespace，含手动发布成功）：
//  * 已知账户：legacy 走原扁平文件，其它店走 shop-state/<slug>__<account> 隔离目录；
//  * 账户未知：只按该目录 own 的 shop-identity.json（店名精确 + 合法账户）定位本店；
//    多候选（同名店多账户目录）一律抛错——绝不"猜第一家"、绝不跨店借用身份；完全没有
//    已验证目录 = 可证明的今日零成功（不是"读数不可知"）；
//  * 文件损坏/不可读：抛错（排程据此把该店记 unknown，绝不静默按 0 重发）。
// 成功数 = 日状态 plans(status success, 同 businessDate) 与 attempts consumed(同日 success)
// 的 planNumber 去重并集。
function readDaySuccessForShop(shopLike, businessDate, opts) {
  const o = opts || {};
  const root = o.stateRoot || ROOT;
  const shop = String((shopLike && (shopLike.shop || shopLike.name)) || '').trim();
  if (!shop) throw new Error('day-success-shop-missing');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(businessDate || ''))) throw new Error('day-success-date-invalid');
  const cfgAccount = shopLike && shopLike.accountId != null && String(shopLike.accountId) !== '' ? String(shopLike.accountId) : null;
  const legacyProfile = shopProfile.profileFromBusiness(wf.BUSINESS);
  let dirs;
  if (cfgAccount !== null) {
    dirs = shopProfile.isLegacyDefaultProfile({ shop, accountId: cfgAccount }, legacyProfile)
      ? [root] : [path.join(root, 'shop-state', shopProfile.shopSlug({ shop, accountId: cfgAccount }))];
  } else if (shop === legacyProfile.shop) {
    const resolved = resolveLocalPreparationState(shop, null, root);
    if (!resolved.ok || !resolved.legacy) throw new Error('day-success-legacy-identity-unverified:' + resolved.reason);
    dirs = [{ dir: root, account: resolved.accountId }];
  } else {
    const base = path.join(root, 'shop-state');
    let names = [];
    try { names = fs.existsSync(base) ? fs.readdirSync(base) : []; } catch (error) { throw new Error('day-success-state-unreadable:' + scheduledErrorText(error)); }
    // 目录名前缀只是纵深防御；同店身份的权威证明是该目录 own 的 shop-identity.json。
    // 前缀命中即视为本店候选目录：其中 identity **缺失/损坏/店名冲突/账户非法一律抛明确
    // 不可知**（读数不可信时绝不返回 0 让排程重发）；只有前缀完全无命中才是可证明的零。
    const prefix = shopProfile.shopSlug({ shop }).replace(/__pending$/, '') + '__';
    dirs = [];
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const dir = path.join(base, name);
      const identityFile = path.join(dir, 'shop-identity.json');
      if (!fs.existsSync(identityFile)) throw new Error('day-success-identity-missing:' + name);
      let identity = null;
      try { identity = JSON.parse(fs.readFileSync(identityFile, 'utf8')); } catch (error) {
        throw new Error('day-success-identity-corrupt:' + name + ':' + scheduledErrorText(error));
      }
      if (!identity || typeof identity !== 'object') throw new Error('day-success-identity-corrupt:' + name);
      if (String(identity.shop) !== shop) throw new Error('day-success-identity-shop-conflict:' + name);
      const account = identity.accountId != null ? String(identity.accountId) : '';
      if (!/^\d{6,24}$/.test(account)) throw new Error('day-success-identity-account-invalid:' + name);
      dirs.push({ dir, account });
    }
    const unique = [...new Set(dirs.map(d => d.dir))];
    // 0 个候选：本店从未建立任何已验证状态目录（可证明的今日零成功，不是"读数不可知"）。
    // >1 个候选（同名店多账户目录）：绝不"猜第一家"，抛错让排程按 unknown 停止。
    if (unique.length > 1) throw new Error('day-success-identity-ambiguous:' + unique.length);
    if (unique.length === 0) return 0;
    dirs = [unique[0]];
  }
  const successes = new Set();
  for (const entry of dirs) {
    const dir = typeof entry === 'string' ? entry : entry.dir;
    const loopAccount = typeof entry === 'string' ? cfgAccount : entry.account;
    const stateFile = path.join(dir, 'plan-publisher-state.json');
    const attemptsFile = path.join(dir, 'plan-publication-attempts.json');
    if (fs.existsSync(stateFile)) {
      let st;
      try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (error) { throw new Error('day-success-state-corrupt:' + scheduledErrorText(error)); }
      if (st && String(st.businessDate) === String(businessDate)) {
        for (const p of (st.plans || [])) if (p && p.status === 'success' && Number.isInteger(Number(p.planNumber))) successes.add(Number(p.planNumber));
        // 合法 manualUI 回读作为独立已证明 fact 纳入计数（按 account/date/planNumber/唯一 planId，
        // 与 published store、dayplans 一致防漂移，并与 controller consumption 去重）。
        // fail-closed：同店同日任一已证明事实无法闭环即抛不可知，绝不静默少报而诱发排程重发。
        const dayFacts = (Array.isArray(st.manualUiPublicationFacts) ? st.manualUiPublicationFacts : [])
          .filter(f => f && String(f.businessDate || '') === String(businessDate) && (loopAccount == null || String(f.accountId || '') === String(loopAccount)));
        if (dayFacts.length) {
          const pubFile = path.join(dir, 'published-products.json');
          if (!fs.existsSync(pubFile)) throw new Error('day-success-manual-fact-published-missing');
          let pub;
          try { pub = JSON.parse(fs.readFileSync(pubFile, 'utf8')); } catch (error) { throw new Error('day-success-published-corrupt:' + scheduledErrorText(error)); }
          const pubPlans = (pub && Array.isArray(pub.plans)) ? pub.plans : [];
          const proven = manualUiSuccessPlanNumbers(st, businessDate, loopAccount, pubPlans);
          for (const n of proven) successes.add(n);
          for (const f of dayFacts) {
            const n = Number(f && f.planNumber);
            if (f && f.status === 'published-success' && String(f.source || '') === wf.MANUAL_UI_SOURCE && Number.isInteger(n) && !proven.has(n)) {
              throw new Error('day-success-manual-fact-inconsistent:' + n);
            }
          }
        }
      }
    }
    if (fs.existsSync(attemptsFile)) {
      let store;
      try { store = guard.loadAttemptsStore(attemptsFile); } catch (error) { throw new Error('day-success-attempts-corrupt:' + scheduledErrorText(error)); }
      for (const rec of Object.values(store.consumed || {})) {
        if (rec && String(rec.businessDate) === String(businessDate) && rec.status === 'success' && Number.isInteger(Number(rec.planNumber))) successes.add(Number(rec.planNumber));
      }
    }
  }
  return successes.size;
}

// 账号发现（运行时能力）：配置 accountId=null 的店用**生产 openShop + 严格同店 Cookie
// 身份验证**取真实千川账户；只读、零点击，关闭浏览器前保存 Cookie。为不预先要求人工填号、
// 也**绝不借用其它店身份**而：成功返回 accountId 字符串；身份确实未知/未通过同店验证时返回
// { error } 具体原因（排程保留原始原因，仅对明确的提交前导航故障按退避重试）。
// 能力缺失返回 { error:'discovery-capability-unavailable' }。
// headless 由调用方透传（内部免审核后台发布与 runPlan 一致走无窗口）。
async function discoverShopAccountByLiveSession(shopCfg, business, opts) {
  const o = opts || {};
  const adapterRoot = o.projectRoot || guard.resolveProjectRoot(process.env);
  const readers = o.readers || require(path.join(adapterRoot, 'src/adapters/chengfang-reader'));
  const openShopFn = typeof o.openShop === 'function' ? o.openShop : readers.openChengfangShop;
  const readAccountFn = typeof o.readAccountInPage === 'function' ? o.readAccountInPage : readers.readChengfangAccountInPage;
  if (typeof openShopFn !== 'function' || typeof readAccountFn !== 'function') return { error: 'discovery-capability-unavailable' };
  let loginCfg = o.loginCfg;
  if (loginCfg === undefined) {
    try {
      const cfg = (typeof o.loadConfig === 'function' ? o.loadConfig() : require(path.join(adapterRoot, 'src/config')).loadConfig());
      loginCfg = cfg && cfg.config ? cfg.config.login : null;
    } catch (_) { loginCfg = null; }
  }
  let opened = null, account = null;
  // 加严（2026-11-02）：discovery 打开链必须把店铺显式登记的 authRecoveryPolicy
  // （简尚=fix3-four）透传到 openShop → openQianchuanHome 的恢复链，最终进入
  // buildAuthFailureSuffix；缺省时仍由 reader 回退 shopCfg.authRecoveryPolicy。
  const restoreCandidatePolicy = o.restoreCandidatePolicy
    || (shopCfg && shopCfg.authRecoveryPolicy)
    || undefined;
  try {
    opened = await openShopFn({
      loginCfg,
      shopCfg: navigationShopCfg(shopCfg, business && business.accountId),
      ...(shopCfg.id === '敏姐女装定制' ? { waitForMinjieDialogExit: true } : {}),
      headless: o.headless === true,
      ...(process.platform === 'darwin' && o.headless === true ? { useFullChromium: true } : {}),
      restoreCandidatePolicy,
    });
    if (!opened || !opened.target) return { error: 'discovery-open-incomplete' };
    const identity = await opened.target.evaluate(readAccountFn);
    const check = shopProfile.verifyLiveIdentity(business || { accountId: null }, String(identity && identity.accountId));
    if (!check.ok) return { error: 'discovery-identity-unverified:' + (check.reason || 'unknown') };
    account = check.accountId;
    try {
      const drv = createRealDrivers({ page: opened.target, managerPage: opened.target, context: opened.context, dayState: {}, persist: () => {}, publishedIds: new Set(), attemptedSet: new Set(), hints: {}, accountId: account, business: { accountId: account }, opened, projectRoot: adapterRoot, planNumber: 1, runId: 'account-discovery' });
      await drv.saveCookies();
    } catch (_) {}
    return account;
  } catch (e) {
    return { error: 'discovery-open-failed:' + scheduledErrorText(e) };
  } finally {
    if (opened && opened.browser) {
      const closeFn = typeof o.closeBrowser === 'function' ? o.closeBrowser : readers.closeBrowser;
      if (closeFn) await Promise.resolve(closeFn(opened.browser)).catch(() => {});
    }
  }
}

// R41 scope(3): the EXPLICIT trusted scheduled read-only recovery entry. Deliberately
// separate from the old manual `reconcilePublishedReadbackOnly` (whose humanAuth /
// confirmationConsumptions semantics stay untouched and un-weakened): recurring-policy plans
// persist PUBLICATION and ENABLE as separate facts, so recovery promotes only a live-readback-
// PROVEN publication, and records the enable result as an independent postPublishEnable fact
// (never post-publish-enable-stopped, never a guessed success):
//   (a) same-day publish-unknown originating from this policy whose ONLY unresolved ledger
//       entry is that initial consumption → strict same-shop live identity + real management
//       readback + wf.classifyPublishOutcome must say success (unique exact-name row, new
//       planId, complete fields) before any durable write; per-fact immediate persistence;
//   (b) a proven enable-stopped state (same- or cross-day) → the same readback-gated durable
//       close the formal entry applies;
//   (c) already-promoted states return alreadyReconciled without touching the page
//       (idempotent across restarts and repeated calls);
//   (d) anything unproven / ambiguous / drifted: ZERO state change, noReplay:true, and the
//       honest 'unknown' — never a replay of a possibly-published plan, never another shop's
//       identity, never a fabricated account.
async function recoverShopDayReadback(shopLike, businessDate, opts) {
  const o = opts || {};
  const expected = o.expectedReadback;
  const shop = String((shopLike && (shopLike.shop || shopLike.name)) || '').trim();
  if (!shop) return { ok: false, status: 'failed', reason: 'recovery-shop-missing' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(businessDate || ''))) return { ok: false, status: 'failed', reason: 'recovery-business-date-invalid' };
  const nowMs = typeof o.nowMs === 'function' ? o.nowMs : () => Date.now();
  const adapterRoot = o.projectRoot || guard.resolveProjectRoot(process.env);
  const stateRoot = o.stateRoot || ROOT;
  const legacyProfile = shopProfile.profileFromBusiness(wf.BUSINESS);
  const summaryBase = { businessDate, shop };
  let cfg;
  try {
    cfg = typeof o.loadConfig === 'function' ? o.loadConfig() : require(path.join(adapterRoot, 'src/config')).loadConfig();
  } catch (error) { return { ok: false, status: 'failed', reason: 'recovery-config-load-failed:' + scheduledErrorText(error) }; }
  if (!cfg || cfg.ready !== true || !cfg.config || !Array.isArray(cfg.config.shops)) return { ok: false, status: 'blocked', reason: 'project-config-not-ready' };
  const inputAccount = shopLike && shopLike.accountId != null && String(shopLike.accountId) !== '' ? String(shopLike.accountId) : null;
  let shopCfg;
  try { shopCfg = shopProfile.selectNamedShopConfig(cfg.config, shop, { accountId: inputAccount }); }
  catch (error) { return { ok: false, status: 'failed', reason: 'recovery-shop-selection-failed:' + scheduledErrorText(error) }; }
  let business;
  try {
    business = shopProfile.buildShopProfile({
      shop,
      accountId: inputAccount != null ? inputAccount : (shopCfg.accountId != null && String(shopCfg.accountId) !== '' ? String(shopCfg.accountId) : null),
      boundAccounts: shopCfg.boundAccounts || null,
      roi: shopCfg.targetRoi,
      dailyBudget: Number.isFinite(shopCfg.dailyBudget) && shopCfg.dailyBudget > 0 ? shopCfg.dailyBudget : 300,
      maxPlansPerDay: shopCfg.plansPerShopPerDay,
      creationPath: shopCfg.creationPath || wf.BUSINESS.creationPath,
    });
  } catch (error) { return { ok: false, status: 'failed', reason: 'recovery-profile-invalid:' + scheduledErrorText(error) }; }
  let readers = o.readers;
  if (!readers) { try { readers = require(path.join(adapterRoot, 'src/adapters/chengfang-reader')); } catch (_) { readers = null; } }
  if (!readers) return { ok: false, status: 'failed', reason: 'recovery-reader-capability-missing' };
  const openShopFn = typeof o.openShop === 'function' ? o.openShop : readers.openChengfangShop;
  const readAccountFn = typeof o.readAccountInPage === 'function' ? o.readAccountInPage : readers.readChengfangAccountInPage;
  const clickSubTabFn = typeof o.clickSubTab === 'function' ? o.clickSubTab : readers.clickChengfangSubTab;
  if (typeof openShopFn !== 'function' || typeof readAccountFn !== 'function') return { ok: false, status: 'failed', reason: 'recovery-reader-capability-missing' };
  let recoveryStage = 'scope';
  let opened = null, releaseLock = null, drivers = null, identityVerified = false;
  try {
    if (expected) {
      if (!inputAccount || business.accountId !== inputAccount) {
        return { ok: false, status: 'blocked', reason: 'recovery-account-not-bound' };
      }
      releaseLock = acquireLock(scheduledStatePaths(business, shopProfile.isLegacyDefaultProfile(business, legacyProfile), stateRoot).lockFile);
    }
    recoveryStage = 'open';
    opened = await openShopFn({
      loginCfg: cfg.config.login, shopCfg: navigationShopCfg(shopCfg, business.accountId), headless: o.headless === true,
      ...(expected && process.platform === 'darwin' && o.headless === true ? { useFullChromium: true } : {}),
      ...(expected && shopCfg.authRecoveryPolicy ? { restoreCandidatePolicy: shopCfg.authRecoveryPolicy } : {}),
    });
    if (!opened || !opened.target || !opened.context) return { ok: false, status: 'failed', reason: 'recovery-shop-open-incomplete' };
    recoveryStage = 'identity';
    const identity = await opened.target.evaluate(readAccountFn);
    const liveCheck = shopProfile.verifyLiveIdentity(business, String(identity && identity.accountId));
    if (!liveCheck.ok) return { ok: false, status: 'blocked', reason: 'live-account-identity-unverified:' + liveCheck.reason };
    business = shopProfile.buildShopProfile({ ...business, accountId: liveCheck.accountId });
    identityVerified = true;
    const legacyDefault = shopProfile.isLegacyDefaultProfile(business, legacyProfile);
    const paths = scheduledStatePaths(business, legacyDefault, stateRoot);
    if (!releaseLock) releaseLock = acquireLock(paths.lockFile);
    const STATE_FILE = paths.stateFile, PUBLISHED_FILE = paths.publishedFile, ATTEMPTS_FILE = paths.attemptsFile;
    if (paths.isolated) {
      const identityFile = path.join(paths.dir, 'shop-identity.json');
      if (fs.existsSync(identityFile)) {
        let prev = null; try { prev = JSON.parse(fs.readFileSync(identityFile, 'utf8')); } catch (_) { prev = null; }
        const same = shopProfile.assertSameShopIdentity({ shop: business.shop, accountId: prev && prev.accountId }, { shop: business.shop, accountId: liveCheck.accountId });
        if (!same.ok) return { ok: false, status: 'blocked', reason: 'shop-state-identity-binding-conflict:' + same.reason };
      }
    }
    if (!fs.existsSync(STATE_FILE)) return { ok: true, status: 'nothingToRecover', reason: 'no-day-state-file', ...summaryBase, accountId: business.accountId };
    recoveryStage = 'scope';
    const stateRaw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (expected) {
      // The normal attempts writer only creates reopenConsumed on first
      // reopen. This path verifies an existing submission, never zero usage.
      const rawAttempts = readStrictLocalAttemptsStore(ATTEMPTS_FILE, {
        allowMissingReopen: ['prior-incomplete', 'prior-scan-unreadable', 'management-row-read-failed', 'management-row-or-required-fields-timeout',
          'management-identity-hydrate-timeout'].includes(expected.reason),
      });
      if (!rawAttempts.ok) return { ok: false, status: 'unknown', noReplay: true, reason: rawAttempts.reason };
    }
    const attempts = guard.loadAttemptsStore(ATTEMPTS_FILE);
    const a = (stateRaw && stateRaw.active) || {};
    const frozen = a.frozen || {};
    const cid = String(frozen.confirmationId || '');
    const priorInitialOnly = expected && a.reason === 'unknown-or-new-final-dialog'
      && a.planNumber === 1 && businessDate < wf.shanghaiDate(nowMs())
      && attempts.finalConsumed?.[cid] === undefined && Array.isArray(stateRaw.plans) && stateRaw.plans.length === 0;
    if (expected && (a.status !== 'publish-unknown' || a.authorizedBy !== 'recurring-user-policy'
      || a.reason !== expected.reason || String(stateRaw.businessDate) !== businessDate || stateRaw.unknown || stateRaw.pending
      || (stateRaw.shop != null && String(stateRaw.shop) !== shop)
      || (stateRaw.accountId != null && String(stateRaw.accountId) !== business.accountId)
      || String(frozen.businessDate) !== businessDate || String(frozen.accountId) !== business.accountId
      || (frozen.shop != null && String(frozen.shop) !== shop)
      || a.planNumber !== expected.planNumber || Number(frozen.planNumber) !== expected.planNumber
      || !cid || cid !== expected.confirmationId || frozen.manifestHash !== expected.manifestHash
      || SCHEDULED_RUN_ORIGIN_RE.exec(String(frozen.runId || ''))?.[1] !== businessDate
      || (!attempts.finalConsumed?.[cid] && !priorInitialOnly) || attempts.reopenConsumed?.[cid])) {
      return { ok: false, status: 'unknown', noReplay: true, reason: 'scheduled-readback-scope-changed' };
    }
    drivers = recoveryReadbackDrivers(o, opened, business, adapterRoot, readAccountFn, clickSubTabFn, readers, legacyDefault, stateRaw);
    // (c) idempotent: the SAME scheduled confirmation already durably promoted → no page read.
    if (a.status === 'published-success' && cid && String(frozen.businessDate || '') === businessDate
      && (attempts.consumed || {})[cid] && (attempts.consumed || {})[cid].status === 'success'
      && (Array.isArray(stateRaw.plans) ? stateRaw.plans : []).some(p => p && Number(p.planNumber) === Number(frozen.planNumber) && p.status === 'success'
        && String(p.manifestHash || '') === String(frozen.manifestHash))) {
      return { ok: true, status: 'alreadyReconciled', planNumber: Number(frozen.planNumber), planId: String(a.planId || ''), confirmationId: cid, manifestHash: String(frozen.manifestHash), ...summaryBase, accountId: business.accountId };
    }
    // (a) scheduled-origin same-day publish-unknown promotion, proof-first.
    if (a.status === 'publish-unknown' && String(stateRaw.businessDate || '') === businessDate && a.authorizedBy === 'recurring-user-policy' && cid) {
      const unresolved = listManualUnresolved(attempts);
      // 2026-11-22：publication-outcome-not-durable 且 attempts 对该 CID 完全无记录
      // （consume 从未落盘），confirmationConsumptions 也无该 CID，管理页按 planName 也找不到
      // → 证明「未入账且平台无计划」，收口为 preparation-stopped，允许同日重派。
      // 绝不能在这里升格成功；有任何 ledger / 管理页命中仍走原 recovery。
      const rec0 = (attempts.consumed || {})[cid];
      const cc0 = Array.isArray(stateRaw.confirmationConsumptions) ? stateRaw.confirmationConsumptions : [];
      const ccHit = cc0.some(c => c && String(c.confirmationId || '') === cid);
      if (!expected && !rec0 && unresolved.length === 0 && !ccHit && frozen.planName) {
        const absence = await drivers.readManagementAbsence({ planName: String(frozen.planName), accountId: business.accountId });
        if (absence?.absenceConfirmed === true && absence.absent === true
          && String(absence.accountId) === String(business.accountId)) {
          const latest = wf.loadDayState(STATE_FILE, businessDate);
          const la = latest.active || {};
          if (!la || String((la.frozen || {}).confirmationId || '') !== cid || la.status !== 'publish-unknown') {
            return { ok: true, status: 'unknown', noReplay: true, reason: 'state-changed-before-absent-close', ...summaryBase, accountId: business.accountId };
          }
          latest.active = {
            status: 'preparation-stopped',
            planNumber: Number(frozen.planNumber),
            runId: String(frozen.runId || ''),
            businessDate,
            originalPhase: 'publish-unknown',
            reason: 'publish-unknown-unledgered-absent:' + String(a.reason || ''),
            source: 'scheduled-readback-absent-close',
            closedAt: new Date(nowMs()).toISOString(),
            authorizedBy: 'recurring-user-policy',
          };
          wf.persistDayState(STATE_FILE, latest);
          return {
            ok: true, status: 'closedAbsent', noReplay: true,
            reason: 'publish-unknown-unledgered-absent',
            planNumber: Number(frozen.planNumber), planName: String(frozen.planName),
            confirmationId: cid, ...summaryBase, accountId: business.accountId,
          };
        }
      }
      // 只允许同一冻结确认号的初始/最终未决（真实发布中断会同时留下两种记录）；
      // 跨 CID、跨店、跨日或任何其他人工未决一律拒绝。
      const soleScope = unresolved.every(u => u.id === cid);
      const anyThis = unresolved.length === 0 ? (((attempts.consumed || {})[cid] || {}).status === 'success') : true;
      const rec = (attempts.consumed || {})[cid];
      // 严格核对记录**实际携带**的身份字段（runId/businessDate/planNumber/manifestHash
      // 必须存在且一致）；accountId/planName 若记录未携带则不虚构比对，携带则必须一致。
      const presentFieldsAgree = (r) => r
        && typeof r.runId === 'string' && r.runId === String(frozen.runId || '')
        && typeof r.businessDate === 'string' && r.businessDate === businessDate
        && Number(r.planNumber) === Number(frozen.planNumber)
        && typeof r.manifestHash === 'string' && r.manifestHash === String(frozen.manifestHash)
        && (r.accountId == null || String(r.accountId) === String(business.accountId))
        && (r.planName == null || String(r.planName) === String(frozen.planName || ''));
      const recAgree = !!rec && ['pending', 'dispatched', 'unknown', 'success'].includes(rec.status) && presentFieldsAgree(rec)
        && typeof rec.runId === 'string' && typeof rec.businessDate === 'string'
        && Number.isInteger(Number(rec.planNumber)) && typeof rec.manifestHash === 'string';
      const fin = (attempts.finalConsumed || {})[cid];
      const finOk = fin === undefined || (['pending', 'unknown', 'success'].includes(fin.status)
        && (fin.runId == null || String(fin.runId) === String(frozen.runId || ''))
        && (fin.businessDate == null || String(fin.businessDate) === businessDate)
        && (fin.planNumber == null || Number(fin.planNumber) === Number(frozen.planNumber))
        && (fin.manifestHash == null || String(fin.manifestHash) === String(frozen.manifestHash))
        && (fin.accountId == null || String(fin.accountId) === String(business.accountId))
        && (fin.planName == null || String(fin.planName) === String(frozen.planName || '')));
      const reopen = (attempts.reopenConsumed || {})[cid];
      const reopenOk = reopen === undefined || ['pending', 'unknown', 'success'].includes(reopen.status);
      if (!soleScope || !anyThis || !recAgree || !finOk || !reopenOk) {
        return { ok: true, status: 'unknown', noReplay: true, reason: 'recovery-scope-not-sole-scheduled-unknown', ...summaryBase, accountId: business.accountId };
      }
      // R5：恢复的是**历史已发计划**；期望参数必须取自该冻结清单重验哈希后的历史 ROI/预算/
      // 商品数，绝不拿当前页面设置（用户可能已改 ROI/预算）顶替。冻结期望缺失、哈希不符或
      // 数值不合法时 fail-closed：零改写、绝不判成功，也绝不回退当前设置。
      const frozenRoi = Number(frozen.roi);
      const frozenBudget = Number(frozen.dailyBudget);
      const frozenProducts = Array.isArray(frozen.productIds) ? frozen.productIds.length : NaN;
      if (wf.manifestHash(frozen) !== String(frozen.manifestHash || '')
        || !(Number.isFinite(frozenRoi) && frozenRoi > 0)
        || !(Number.isFinite(frozenBudget) && frozenBudget > 0)
        || !(Number.isInteger(frozenProducts) && frozenProducts > 0)) {
        return { ok: true, status: 'unknown', noReplay: true, reason: 'recovery-frozen-expectation-unproven', ...summaryBase, accountId: business.accountId };
      }
      recoveryStage = 'row';
      let rb = null;
      try { rb = await drivers.readManagementRow({ planName: String(frozen.planName), accountId: business.accountId,
        scanPrior: priorInitialOnly && shop === '敏敏高定私服', onPriorScan: o.onPriorScan }); } catch (_) { rb = priorInitialOnly && shop === '敏敏高定私服' ? { found: false, reason: 'management-row-read-failed' } : null; }
      const publishedStore = wf.loadPublishedStore(PUBLISHED_FILE, paths.seedFile, business.accountId);
      const existingPlanIds = [...new Set([
        ...(publishedStore.plans || []).map(p => String((p && p.planId) || '')).filter(Boolean),
        ...(Array.isArray(stateRaw.plans) ? stateRaw.plans : []).map(p => String((p && p.planId) || '')).filter(Boolean),
      ])];
      const cls = wf.classifyPublishOutcome(rb, {
        planName: String(frozen.planName), accountId: business.accountId, existingPlanIds,
        productsPerPlan: frozenProducts, roi: frozenRoi, dailyBudget: frozenBudget,
      });
      // 半完成恢复收敛：同确认的消费已耐久 success、发布清单已耐久含该 planId（同日），
      // 但日状态尚未记账 → 回读命中重复 planId 不再判死；仅把**该已证明归属本确认**的
      // planId 从既有清单剔除后重新分类。其余任何重复/漂移检查原样保留。
      let clsFinal = cls;
      if (cls.outcome !== 'success' && String(cls.reason || '') === 'plan-id-not-new'
        && rb && rb.found === true && rb.uniqueRow === true) {
        const dupId = String(rb.planId || '');
        const finNow0 = (attempts.finalConsumed || {})[cid];
        const durableHalf = ((attempts.consumed || {})[cid] || {}).status === 'success'
          && (finNow0 === undefined || finNow0.status === 'success')
          && dupId !== ''
          && (publishedStore.plans || []).some(p => p && String(p.planId || '') === dupId && String(p.date || '') === businessDate)
          && !(Array.isArray(stateRaw.plans) ? stateRaw.plans : []).some(p => p && Number(p.planNumber) === Number(frozen.planNumber) && p.status === 'success');
        if (durableHalf) {
          const recl = wf.classifyPublishOutcome(rb, {
            planName: String(frozen.planName), accountId: business.accountId,
            existingPlanIds: existingPlanIds.filter(id => id !== dupId),
            productsPerPlan: frozenProducts, roi: frozenRoi, dailyBudget: frozenBudget,
          });
          if (recl.outcome === 'success') clsFinal = recl;
        }
      }
      if (clsFinal.outcome !== 'success') {
        return { ok: true, status: 'unknown', noReplay: true, reason: String(clsFinal.reason || 'readback-did-not-prove-success'), planNumber: Number(frozen.planNumber), ...summaryBase, accountId: business.accountId };
      }
      const planId = String(clsFinal.planId || (rb && rb.planId) || '');
      if (!/^\d{12,20}$/.test(planId)) return { ok: true, status: 'unknown', noReplay: true, reason: 'recovered-plan-id-invalid', ...summaryBase, accountId: business.accountId };
      const postPublishPause = o.checkPublishedPause && businessDate===wf.shanghaiDate(nowMs())
        ? await require('./single-plan-pause.cjs').handleReceipt({check:o.checkPublishedPause,drivers,frozen,planId}) : null;
      // per-fact immediate persistence, attempts first so a crash can never leave the day
      // state claiming success while the ledger still shows an unresolved publish.
      recoveryStage = 'persist';
      const storeNow = guard.loadAttemptsStore(ATTEMPTS_FILE);
      if ((storeNow.consumed || {})[cid] && storeNow.consumed[cid].status !== 'success'
        && guard.recordPublicationOutcome(ATTEMPTS_FILE, cid, 'success') !== true) {
        return { ok: true, status: 'unknown', noReplay: true, reason: 'recovery-attempts-write-failed', ...summaryBase, accountId: business.accountId };
      }
      const finNow = (storeNow.finalConsumed || {})[cid];
      if (finNow && finNow.status !== 'success'
        && guard.recordFinalConfirmationOutcome(ATTEMPTS_FILE, cid, 'success') !== true) {
        return { ok: true, status: 'unknown', noReplay: true, reason: 'recovery-final-write-failed', ...summaryBase, accountId: business.accountId };
      }
      if (!(publishedStore.plans || []).some(p => String((p && p.planId) || '') === planId)) {
        wf.persistPublished(PUBLISHED_FILE, wf.appendPublished(publishedStore, { productIds: (frozen.productIds || []).map(String), planId, date: businessDate }));
      }
      const latest = wf.loadDayState(STATE_FILE, businessDate);
      const la = latest.active || {};
      if (!la || String((la.frozen || {}).confirmationId || '') !== cid) {
        return { ok: true, status: 'unknown', noReplay: true, reason: 'state-changed-before-recovery-persist', ...summaryBase, accountId: business.accountId };
      }
      latest.plans = Array.isArray(latest.plans) ? latest.plans.slice() : [];
      if (!latest.plans.some(p => p && Number(p.planNumber) === Number(frozen.planNumber) && p.status === 'success' && String(p.planId || '') === planId)) {
        latest.plans.push({ planNumber: Number(frozen.planNumber), status: 'success', planId, manifestHash: String(frozen.manifestHash) });
      }
      if (Number(frozen.planNumber) === 1 && !latest.firstPublishedPlan) {
        latest.firstPublishedPlan = { planNumber: 1, status: 'success', planId, account_id: business.accountId, product_ids: (frozen.productIds || []).map(String).slice(), planName: String(frozen.planName), manifestHash: String(frozen.manifestHash), businessDate, runId: String(frozen.runId || '') };
      }
      let current = { readOk: false, enabled: null, reason: 'enable-read-not-attempted' };
      try { current = await drivers.readCurrentShopEnableState(); } catch (error) { current = { readOk: false, enabled: null, reason: 'enable-read-failed:' + scheduledErrorText(error) }; }
      const planFact = wf.planPostPublishEnable(current, {});
      // 发布/开启分离：开启结论只作为独立事实；绝不写 post-publish-enable-stopped。
      latest.active = {
        status: 'published-success', planNumber: Number(frozen.planNumber), frozen, planId,
        authorizedBy: 'recurring-user-policy',
        postPublishEnable: { status: planFact.status, reason: current.reason || planFact.gap || null, actionTaken: false },
        ...(postPublishPause ? {postPublishPause} : {}), actionTaken: false, recoveredBy: 'scheduled-readback-recovery', recoveredAt: new Date(nowMs()).toISOString(),
        ...(priorInitialOnly ? { recoveredFrom: a.reason } : {}),
      };
      wf.persistDayState(STATE_FILE, latest);
      return { ok: true, status: 'recovered', ...(postPublishPause ? {postPublishPause} : {}), planNumber: Number(frozen.planNumber), planId, confirmationId: cid, manifestHash: String(frozen.manifestHash), enableStatus: planFact.status, ...summaryBase, accountId: business.accountId };
    }
    // (b) proven enable-stopped (same- or cross-day) → readback-gated durable close.
    if (a.status === 'post-publish-enable-stopped') {
      const closable = classifyProvenEnableStoppedState(stateRaw, attempts, business);
      if (!closable.closable) {
        return { ok: true, status: 'unknown', noReplay: true, reason: 'enable-stopped-not-proven:' + closable.reason, ...summaryBase, accountId: business.accountId };
      }
      let rb2 = null;
      try { rb2 = await drivers.readManagementRow({ planName: closable.planName, accountId: business.accountId }); } catch (_) { rb2 = null; }
      if (!(rb2 && rb2.found === true && rb2.uniqueRow === true && String(rb2.planId) === String(closable.planId))) {
        return { ok: true, status: 'unknown', noReplay: true, reason: 'enable-stopped-readback-not-proven', closedBusinessDate: closable.closedBusinessDate, ...summaryBase, accountId: business.accountId };
      }
      const applied = applyProvenEnableStoppedClose(STATE_FILE, closable, { nowMs });
      if (!applied.closed) {
        return { ok: true, status: 'unknown', noReplay: true, reason: applied.reason, ...summaryBase, accountId: business.accountId };
      }
      return { ok: true, status: 'closed', planNumber: closable.planNumber, planId: closable.planId, confirmationId: closable.confirmationId, manifestHash: closable.manifestHash, closedBusinessDate: closable.closedBusinessDate, ...summaryBase, accountId: business.accountId };
    }
    // (e) R42 scope(S8/B)：当日排程 origin 准备停滞（preparing、无 frozen/CID/manifest、任何
    // 初始/最终/reopen/手动消费都不存在）→ 耐久收口为 preparationClosed（不是发布成功）。
    // 证明不齐一律诚实 unknown、零改写、零重放；本分支**从不读管理页**，纯文件正面证据。
    if (a.status === 'preparing') {
      const chk = provePreparationZeroConsumption(stateRaw, attempts, businessDate);
      if (!chk.ok) {
        return { ok: true, status: 'unknown', noReplay: true, reason: 'preparation-closure-not-proven:' + chk.reason, ...summaryBase, accountId: business.accountId };
      }
      const closure = applyProvenPreparationClose(STATE_FILE, ATTEMPTS_FILE, businessDate, {
        source: 'read-only-recovery', reason: String(a.reason || 'preparing-stall-observed-by-readonly-recovery'),
        shop: business.shop, accountId: business.accountId,
      }, { nowMs });
      if (closure.closed !== true) {
        return { ok: true, status: 'unknown', noReplay: true, reason: closure.reason, ...summaryBase, accountId: business.accountId };
      }
      return { ok: true, status: 'preparationClosed', planNumber: closure.fact.planNumber, runId: closure.fact.runId, closedAt: closure.fact.closedAt, reason: closure.fact.reason, preparationClosure: closure.fact, ...summaryBase, accountId: business.accountId };
    }
    // (e2) 幂等收敛：publisher 侧已耐久收口（catch 或前次恢复写入）但排程账本尚未映射 →
    // 由耐久事实重新派生同一 preparationClosed 证明，零再改写。
    // R42 scope(S9)：与 (e) 同一门槛——日状态携带 unknown/pending 未决旗标时绝不重派生收口。
    if (a.status === 'preparation-stopped' && !stateRaw.unknown && !stateRaw.pending) {
      const facts = (Array.isArray(stateRaw.preparationClosureFacts) ? stateRaw.preparationClosureFacts : [])
        .filter(f => f && f.status === 'preparationClosed' && String(f.businessDate || '') === businessDate
          && String(f.accountId || '') === String(business.accountId)
          && SCHEDULED_RUN_ORIGIN_RE.test(String(f.runId || ''))
          && Number.isInteger(Number(f.planNumber)) && Number(f.planNumber) >= 1
          && strictZeroConsumptionProof(f.zeroConsumptionProof));
      const last = facts.slice(-1)[0];
      if (last) {
        return { ok: true, status: 'preparationClosed', alreadyClosed: true, planNumber: Number(last.planNumber), runId: String(last.runId), closedAt: last.closedAt || null, reason: String(last.reason || ''), preparationClosure: last, ...summaryBase, accountId: business.accountId };
      }
    }
    // (d) any other unresolved shape: honest unknown, zero mutation, zero replay.
    if (wf.hasUnresolvedPlan(stateRaw) || listManualUnresolved(attempts).length > 0) {
      return { ok: true, status: 'unknown', noReplay: true, reason: 'unresolved-state-not-recoverable-by-readback', ...summaryBase, accountId: business.accountId };
    }
    // (b2) 中断收敛：旧 enable-stopped 已耐久关闭（facts 已落盘、active 已清空）但排程
    // 账本尚未释放——由耐久证明重新派生 'closed'，绝不把普通 nothingToRecover 泛化成可释放。
    const closedFacts = (Array.isArray(stateRaw.provenPublishEnableFacts) ? stateRaw.provenPublishEnableFacts : [])
      .filter(f => f && String(f.businessDate || '') === businessDate && f.status === 'post-publish-enable-stopped'
        && /^\d{12,20}$/.test(String(f.planId || '')) && f.confirmationId
        && /^[a-f0-9]{64}$/i.test(String(f.manifestHash || ''))
        && Number.isInteger(Number(f.planNumber)) && Number(f.planNumber) >= 1)
      .slice(-1)[0] || null;
    if (closedFacts) {
      const frec = (attempts.consumed || {})[String(closedFacts.confirmationId)];
      const ffin = (attempts.finalConsumed || {})[String(closedFacts.confirmationId)];
      const freopen = (attempts.reopenConsumed || {})[String(closedFacts.confirmationId)];
      if (frec && frec.status === 'success' && String(frec.manifestHash || '') === String(closedFacts.manifestHash)
        && Number(frec.planNumber) === Number(closedFacts.planNumber)
        && (!ffin || ffin.status === 'success') && freopen === undefined) {
        return { ok: true, status: 'closed', planNumber: Number(closedFacts.planNumber), planId: String(closedFacts.planId), confirmationId: String(closedFacts.confirmationId), manifestHash: String(closedFacts.manifestHash), closedBusinessDate: String(closedFacts.businessDate), recoveredFromDurableFact: true, ...summaryBase, accountId: business.accountId };
      }
    }
    return { ok: true, status: 'nothingToRecover', ...summaryBase, accountId: business.accountId };
  } catch (error) {
    return { ok: false, status: 'failed', recoveryStage, reason: 'recovery-exception:' + scheduledErrorText(error) };
  } finally {
    if (!expected && opened && identityVerified) {
      try {
        const drv = drivers || createRealDrivers({ page: opened.target, managerPage: opened.target, context: opened.context, dayState: {}, persist: () => {}, publishedIds: new Set(), attemptedSet: new Set(), hints: {}, accountId: business.accountId, business, opened, projectRoot: adapterRoot, planNumber: 1, runId: 'recovery-cleanup' });
        await Promise.resolve(drv.saveCookies()).catch(() => {});
      } catch (_) { /* Cookie 保存失败不改变只读恢复结论 */ }
    }
    if (opened && opened.browser) {
      const closeFn = typeof o.closeBrowser === 'function' ? o.closeBrowser : (readers && readers.closeBrowser);
      if (closeFn) await Promise.resolve(closeFn(opened.browser)).catch(() => {});
    }
    if (releaseLock) releaseLock();
  }
}

// ── S17 手动原生 UI 发布入账（仅 Root 操作者显式调用，绝不自动触发）──────────────
// 用户在原生千川页面上亲手完成的一次真实发布（Main 因 known-partial-notice-not-closeable
// 停在 preparing），必须能被**如实**纳入当日份数，而**不是**重发、也**不是**伪造一次
// controller 消费。此入口：
//   * 只做只读回读 + 独立事实落账；不点击、不接 API/定时器、不接任何 live-action 依赖；
//   * 要求 operatorAuthorized===true + 完整原生 preflight receipt + 现场 Cookie 证明的
//     账户一致 + 管理页**唯一同名同 planId** 行经既有 classifyPublishOutcome 判成功；
//   * 任何缺失/漂移（收据/账户/日/run/份号/名/商品数/唯一性/绑定 0/ROI/预算/佣金/未决消费/
//     缺 attempts/operator 未授权）在原 preparing 上**零未来点击、零消费、零导入**停下；
//   * 证明通过后才按「事实 → published → dayplans → active」顺序落盘，全程不写 attempts，
//     绝不伪造 manifestHash / nonce / consumed / finalConsumed / reopen；
//   * 中断后重入：同 receipt + 实际管理回读证明 → 幂等补齐，active 最后才收敛。
function manualUiSuccessPlanNumbers(state, businessDate, accountId, publishedPlans) {
  const s = state || {};
  const facts = Array.isArray(s.manualUiPublicationFacts) ? s.manualUiPublicationFacts : [];
  const plans = Array.isArray(s.plans) ? s.plans : [];
  const out = new Set();
  for (const f of facts) {
    if (!f || f.status !== 'published-success' || String(f.source || '') !== wf.MANUAL_UI_SOURCE) continue;
    if (String(f.businessDate || '') !== String(businessDate)) continue;
    if (accountId != null && String(f.accountId || '') !== String(accountId)) continue;
    const n = Number(f.planNumber);
    if (!Number.isInteger(n) || n < 1 || n > 3) continue;
    const planId = String(f.planId || '');
    if (!/^\d{12,20}$/.test(planId)) continue;
    if (!/^[a-f0-9]{64}$/i.test(String(f.receiptHash || ''))) continue;
    // 防漂移：必须与 dayplans 的成功条目、以及（提供时）published store 的 planId 一致。
    const dp = plans.find(p => p && Number(p.planNumber) === n && p.status === 'success' && String(p.source || '') === wf.MANUAL_UI_SOURCE);
    if (!dp || String(dp.planId || '') !== planId) continue;
    if (Array.isArray(publishedPlans) && !publishedPlans.some(p => p && String(p.planId || '') === planId)) continue;
    out.add(n);
  }
  return out;
}
// 当日「下一份」份号：attempts.consumed 的同日成功数 + 尚未被消费覆盖的已证明手动事实数 + 1。
// 无手动事实时与既有 consumedToday.length + 1 完全一致（绝不改变普通 publisher 行为）。
function nextPlanNumberForDay(state, attempts, businessDate, accountId, publishedPlans) {
  const consumed = Object.values((attempts && attempts.consumed) || {})
    .filter(r => r && String(r.businessDate) === String(businessDate) && r.status === 'success');
  const consumedNums = new Set(consumed.map(r => Number(r.planNumber)));
  const manual = manualUiSuccessPlanNumbers(state, businessDate, accountId, publishedPlans);
  for (const plan of state?.plans || []) {
    if (plan.source !== 'platform-inventory') continue;
    const first = state.firstPublishedPlan;
    if (plan.planNumber !== 1 || plan.businessDate !== businessDate || plan.accountId !== accountId ||
        plan.status !== 'success' || first?.account_id !== accountId || first.planId !== plan.planId ||
        !Array.isArray(first.product_ids) || first.product_ids.length !== 30 || new Set(first.product_ids).size !== 30 ||
        publishedPlans.filter(p => p.date === businessDate && p.planId === plan.planId).length !== 1 ||
        consumedNums.has(1)) throw new Error('platform-inventory-first-plan-conflict');
    manual.add(1);
  }
  const extraManual = [...manual].filter(n => !consumedNums.has(n)).length;
  return consumed.length + extraManual + 1;
}

async function reconcileManualUiPublication(deps) {
  const d = deps || {};
  const now = typeof d.nowMs === 'function' ? d.nowMs() : (d.nowMs != null ? d.nowMs : Date.now());
  const refuse = (reason, extra) => ({ status: 'refused', reason, written: 0, clicked: false, clicks: 0, noAction: true, noReplay: true, ...(extra || {}) });

  // 1. 显式 Root 操作者授权 + 授权来源（缺一不可）
  if (d.operatorAuthorized !== true) return refuse('operator-not-authorized');
  const authorizationSource = String(d.authorizationSource || '').trim();
  if (!authorizationSource) return refuse('authorization-source-missing');

  // 2. 绝不接线任何真实点击/消费能力（误接即拒绝，绝不"顺手"复用）
  for (const forbidden of ['clickFinalConfirm', 'clickNativePublishPlan', 'awaitFinalDialog', 'consumeFinalConfirmationOnce', 'consumeReopenOnce', 'consumePublicationOnce', 'reserveConfirmation', 'consumeFinalConfirmation', 'startPublish', 'publishApply', 'runPublishPlan']) {
    if (typeof d[forbidden] === 'function') return refuse('manual-reconcile-forbids-live-action-dependency:' + forbidden);
  }
  if (typeof d.readManagementRow !== 'function') throw new Error('manual-reconcile-dependency-missing:readManagementRow');
  if (!d.stateFile || !d.publishedFile || !d.attemptsFile) throw new Error('manual-reconcile-file-scope-missing');
  if (!Array.isArray(d.existingPlanIds)) return refuse('existing-plan-ids-missing');

  const business = wf.bizOf(d.business);
  const account = String(business.accountId);

  // 3. 完整原生 preflight receipt 严格校验（口径与既有 profile 一致）
  const receipt = d.receipt;
  const v = wf.validateManualUiReceipt(receipt, business);
  if (!v.ok) return refuse('receipt-invalid:' + v.reason);
  const businessDate = String(receipt.businessDate);
  if (wf.shanghaiDate(now) !== businessDate) return refuse('business-date-not-today');
  const observedPlanId = String(d.observedPlanId || '');
  if (!/^\d{12,20}$/.test(observedPlanId)) return refuse('observed-plan-id-invalid');

  // 4. 现场 Cookie 证明的真实账户必须与本店身份一致（离线由 fake provider 注入）
  const verifiedAccountId = d.verifiedAccountId != null ? String(d.verifiedAccountId) : null;
  if (verifiedAccountId === null) return refuse('live-account-not-verified');
  if (verifiedAccountId !== account) return refuse('live-account-mismatch');

  // 3b. 锁是**必填**前提：手动回读证明的 durable 写入必须实际持锁，缺失或获取失败一律在
  // 任何写入之前拒绝；operator 授权绝不构成绕过，也绝不新增任何 stateRoot 旁路。
  if (!d.lockFile) return refuse('manual-reconcile-lock-required');
  let releaseLock = null;
  try { releaseLock = acquireLock(d.lockFile); }
  catch (e) { return refuse('manual-reconcile-lock-busy:' + scheduledErrorText(e)); }
  try {
    // 原始 state 必须在任何 loadDayState 归一 / 任何写入**之前**读取并严格校验：
    // loadDayState 只回显当日游标字段，会把顶层 unknown/pending 静默丢掉；绝不能让一个
    // 真实未决被归一后当作「已可收口」而错误 success（幂等重入同样不得吞掉新的未决）。
    let rawStateText = null;
    try { rawStateText = fs.readFileSync(d.stateFile, 'utf8'); }
    catch (e) { return refuse('day-state-unreadable:' + ((e && e.code) || (e && e.message))); }
    let rawState = null;
    try { rawState = JSON.parse(rawStateText); } catch (_) { return refuse('day-state-unparseable'); }
    if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) return refuse('day-state-invalid-shape');
    if (rawState.unknown === true || rawState.pending === true) return refuse('day-state-unresolved-flag-present');
    let state;
    try { state = wf.loadDayState(d.stateFile, businessDate); } catch (e) { return refuse('day-state-unreadable:' + (e && e.message)); }
    // 「完整真实 attempts 存在」是放行前提之一：guard loader 的 ENOENT→空 store 是「首次尝试」
    // 的全局语义，不得改；但手动回读证明绝不把「文件缺失/被删」当作零消费证据（缺失即拒绝）。
    if (!fs.existsSync(d.attemptsFile)) return refuse('attempts-store-missing');
    // guard.loadAttemptsStore 对缺失的 finalConsumed/reopenConsumed 会用默认空对象补齐——那是
    // 「首次尝试」的全局语义，不能当作本店本日「零消费完整证明」。手动回读证明必须**先读原始
    // JSON**，严格确认 consumed/finalConsumed/reopenConsumed 三张表都存在且为普通对象；
    // 缺失 / null / 数组 / 畸形一律拒绝且零改写，绝不用 defaults 冒充完整证明。
    let rawAttemptsText = null;
    try { rawAttemptsText = fs.readFileSync(d.attemptsFile, 'utf8'); }
    catch (e) { return refuse('attempts-store-unreadable:' + ((e && e.code) || (e && e.message))); }
    let rawAttempts = null;
    try { rawAttempts = JSON.parse(rawAttemptsText); } catch (_) { return refuse('attempts-store-unparseable'); }
    if (!rawAttempts || typeof rawAttempts !== 'object' || Array.isArray(rawAttempts)) return refuse('attempts-store-invalid-shape');
    for (const tableName of ['consumed', 'finalConsumed', 'reopenConsumed']) {
      const table = rawAttempts[tableName];
      if (!table || typeof table !== 'object' || Array.isArray(table)) return refuse('attempts-' + tableName + '-missing-or-invalid');
    }
    let attempts;
    try { attempts = guard.loadAttemptsStore(d.attemptsFile); } catch (e) { return refuse('attempts-unreadable:' + (e && e.message)); }
    if (!attempts || typeof attempts !== 'object' || !attempts.consumed || typeof attempts.consumed !== 'object') return refuse('attempts-store-unreadable');

    const receiptHash = wf.manualUiReceiptHash(receipt);
    const facts = Array.isArray(state.manualUiPublicationFacts) ? state.manualUiPublicationFacts : [];
    const priorFact = facts.find(f => f && f.status === 'published-success' && String(f.planId || '') === observedPlanId) || null;
    const idempotent = !!priorFact
      && String(priorFact.source || '') === wf.MANUAL_UI_SOURCE
      && String(priorFact.receiptHash || '') === receiptHash
      && Number(priorFact.planNumber) === 1
      && String(priorFact.businessDate || '') === businessDate
      && String(priorFact.accountId || '') === account
      && String(priorFact.runId || '') === String(receipt.runId);

    if (!idempotent) {
      // 仅允许此确切手动来源的 preparing：无 frozen/nonce/确认痕迹、零消费、无他处未决。
      const a = state.active || null;
      if (!a || a.status !== 'preparing') return refuse('not-manual-preparing-origin');
      if (state.unknown || state.pending) return refuse('day-state-unresolved-flag-present');
      if (String(state.businessDate || '') !== businessDate) return refuse('state-business-date-mismatch');
      if (Number(a.planNumber) !== 1) return refuse('active-plan-number-invalid');
      if (a.frozen || a.confirmationId != null || a.manifestHash != null || a.planId != null || a.nonce != null) return refuse('confirmation-artifacts-present');
      const runId = String(a.runId || (rawState && rawState.runId) || '');
      const origin = wf.MANUAL_RUN_ORIGIN_RE.exec(runId);
      if (!origin || origin[1] !== businessDate) return refuse('run-origin-not-manual');
      if (runId !== String(receipt.runId)) return refuse('receipt-run-id-mismatch');
      if (!Array.isArray(state.plans)) return refuse('plans-list-unreadable');
      if (state.plans.some(p => p && Number(p.planNumber) === 1)) return refuse('plan-number-already-in-day-plans');
      if (!Array.isArray(state.confirmationConsumptions)) return refuse('confirmation-consumptions-unreadable');
      if (state.confirmationConsumptions.length > 0) return refuse('confirmation-consumption-present');
      for (const mapName of ['consumed', 'finalConsumed', 'reopenConsumed']) {
        for (const rec of Object.values(attempts[mapName] || {})) {
          if (!rec) continue;
          if (String(rec.runId || '') === String(receipt.runId)) return refuse(mapName + '-consumption-for-run');
          if (String(rec.businessDate || '') === businessDate && Number(rec.planNumber) === 1) return refuse(mapName + '-consumption-for-same-day-plan');
        }
      }
      if (listManualUnresolved(attempts).length > 0) return refuse('manual-unresolved-present');
    }

    // 4b. 原始 firstPublishedPlan：若已记录一份**不同**的成功首份（planId / 日期 / 账户 /
    // 商品合同冲突），说明当日首份已被别的计划占用。此时绝不能在保留错误 first 的同时把
    // 当前回读记为成功——必须在任何写之前核对，冲突即零写拒绝。若原 first 与本次合同一致，
    // 则保留原记录、不重写（避免任何漂移）。
    const rawFirst = rawState.firstPublishedPlan;
    if (rawFirst && typeof rawFirst === 'object' && !Array.isArray(rawFirst) && rawFirst.status === 'success') {
      const fProducts = Array.isArray(rawFirst.product_ids) ? rawFirst.product_ids.map(String) : [];
      const sameProducts = fProducts.length === v.productIds.length
        && JSON.stringify([...fProducts].sort()) === JSON.stringify([...v.productIds].sort());
      const firstConsistent = Number(rawFirst.planNumber) === 1
        && String(rawFirst.planId || '') === observedPlanId
        && String(rawFirst.account_id || rawFirst.accountId || '') === account
        && String(rawFirst.businessDate || '') === businessDate
        && sameProducts;
      if (!firstConsistent) return refuse('first-published-plan-conflict');
    }

    // 5. published store 现状（幂等重入时自有 planId 从"已存在集合"剔除后重判）
    let pubStore = null;
    try { pubStore = wf.loadPublishedStore(d.publishedFile, d.seedFile, account); } catch (e) { return refuse('published-unreadable:' + (e && e.message)); }
    const baseExisting = d.existingPlanIds.map(String);
    if (!idempotent && baseExisting.includes(observedPlanId)) return refuse('plan-id-not-new');
    const classifyExisting = idempotent ? baseExisting.filter(id => id !== observedPlanId) : baseExisting;

    // 6. 真实管理页回读：唯一同名同 planId 行 + 30 商品 / 1-2 账号 / ROI / 预算 / 佣金
    let readback = null;
    try { readback = await d.readManagementRow({ planName: String(receipt.planName), accountId: account }); }
    catch (e) { return refuse('management-readback-failed:' + (e && e.message)); }
    const outcome = wf.classifyPublishOutcome(readback, {
      planName: String(receipt.planName), accountId: account, existingPlanIds: classifyExisting,
      productsPerPlan: business.productsPerPlan, roi: business.roi, dailyBudget: business.dailyBudget,
    });
    if (outcome.outcome !== 'success') return refuse('management-readback-not-success:' + (outcome.reason || outcome.outcome));
    if (String(outcome.planId) !== observedPlanId) return refuse('observed-plan-id-mismatch');

    // ── 全部检查已通过，才开始 durable 写：事实 → published → dayplans → active ──
    let written = 0;
    const originalReason = idempotent
      ? (priorFact.originalReason == null ? null : String(priorFact.originalReason))
      : (state.active && state.active.reason != null ? String(state.active.reason) : null);
    const runId = String(receipt.runId);
    const fact = idempotent ? priorFact : wf.buildManualUiPublicationFact({
      planId: observedPlanId, planName: receipt.planName, businessDate, runId, accountId: account,
      receiptHash, authorizationSource, productIds: v.productIds, originalReason, nowMs: now,
    });

    try {
      const cur = wf.loadDayState(d.stateFile, businessDate);
      cur.manualUiPublicationFacts = Array.isArray(cur.manualUiPublicationFacts) ? cur.manualUiPublicationFacts : [];
      if (!cur.manualUiPublicationFacts.some(f => f && String(f.planId || '') === observedPlanId && String(f.receiptHash || '') === receiptHash)) {
        cur.manualUiPublicationFacts.push(fact);
      }
      wf.persistDayState(d.stateFile, cur);
      written |= 1;
    } catch (e) { return { status: 'unknown', reason: 'manual-reconcile-fact-write-failed:' + (e && e.message), written, clicked: false, clicks: 0, noReplay: true }; }

    try {
      const store = wf.loadPublishedStore(d.publishedFile, d.seedFile, account);
      if (!(store.plans || []).some(p => String((p && p.planId) || '') === observedPlanId)) {
        wf.persistPublished(d.publishedFile, wf.appendPublished(store, { productIds: v.productIds, planId: observedPlanId, date: businessDate }));
      }
      written |= 2;
    } catch (e) { return { status: 'unknown', reason: 'manual-reconcile-published-write-failed:' + (e && e.message), written, clicked: false, clicks: 0, noReplay: true }; }

    try {
      const cur = wf.loadDayState(d.stateFile, businessDate);
      cur.plans = Array.isArray(cur.plans) ? cur.plans.slice() : [];
      if (!cur.plans.some(p => p && Number(p.planNumber) === 1 && p.status === 'success' && String(p.planId || '') === observedPlanId)) {
        cur.plans.push({ planNumber: 1, status: 'success', planId: observedPlanId, source: wf.MANUAL_UI_SOURCE, receiptHash, businessDate });
      }
      if (!cur.firstPublishedPlan) {
        cur.firstPublishedPlan = { planNumber: 1, status: 'success', planId: observedPlanId, account_id: account, product_ids: v.productIds.slice(), planName: String(receipt.planName), source: wf.MANUAL_UI_SOURCE, receiptHash, businessDate, runId };
      }
      cur.lastSelected = [];
      wf.persistDayState(d.stateFile, cur);
      written |= 4;
    } catch (e) { return { status: 'unknown', reason: 'manual-reconcile-day-plan-write-failed:' + (e && e.message), written, clicked: false, clicks: 0, noReplay: true }; }

    try {
      const cur = wf.loadDayState(d.stateFile, businessDate);
      cur.active = {
        status: 'published-success', planNumber: 1, planId: observedPlanId,
        source: wf.MANUAL_UI_SOURCE, receiptHash, originalPhase: 'preparing', originalReason,
        runId, businessDate, manualUiReconciledAt: new Date(now).toISOString(),
      };
      wf.persistDayState(d.stateFile, cur);
      written |= 8;
    } catch (e) { return { status: 'unknown', reason: 'manual-reconcile-active-write-failed:' + (e && e.message), written, clicked: false, clicks: 0, noReplay: true }; }

    return {
      status: idempotent ? 'alreadyReconciled' : 'success', reconciled: true, planNumber: 1, planId: observedPlanId,
      receiptHash, source: wf.MANUAL_UI_SOURCE, clicked: false, clicks: 0, noAction: true, noReplay: true,
      productIds: v.productIds.slice(), readback,
    };
  } finally {
    if (releaseLock) releaseLock();
  }
}

// ── S71：前一业务日「已知最终确认未提交」的一次性只读式收口（导出，仅 Root 显式调用）──
// 现场事实：某业务日的排程 run 停在「已知最终互斥弹窗」上（active = publish-unknown /
// unknown-or-new-final-dialog，初始消费耐久 unknown，finalConsumed 与 reopenConsumed 都缺席），
// 随后浏览器会话丢失（原进程已退出且未复活），最终确认从未真正提交。若原样保留，这个跨日的
// dangling unknown 会阻塞**次日**的正常任务。
//
// 本入口只解除该陈旧范围的阻塞，它**不是**一次发布、**不是**平台失败判定、**不是**重试授权：
//   * 绝不打开浏览器 / CDP / 网络，绝不点击、绝不发布、绝不重放；
//   * 绝不写 finalConsumed / reopenConsumed 标记，绝不删除原确认记录，绝不写 explicitFailure /
//     重试授权，绝不改动 cap / 预算 / 成功计数 / published 文件；
//   * 仅有两处耐久改写：(1) 本 CID 的初始记录由 'unknown' 转为终态 'failed' 并附结构化
//     resolution（kind = expired-known-final-unsubmitted，显式标注 NOT 平台发布失败），完整保留
//     previousStatus / 原记录 / 冻结清单 / 已知 final 观测 / 会话丢失证明 / 新鲜 absence 证明与时间、
//     以及 closureHash；(2) 当日 active 变为明确终态 'closed-unsubmitted'（保留原 frozen 与
//     resolutionRef 引用，历史追加进 expiredUnsubmittedClosures，绝不丢历史）。
//
// 失败即保守（fail-closed）：下列每一条都必须由**可信 host 证据**新鲜成立；任何缺失 / 漂移 /
// 身份变化 / 管理页 present / absence 不完整 / 同日或未来业务日 / 已存在 final 或 reopen 记录 /
// 存在其他未决范围 / callbacks 前后状态或账本哈希漂移，一律**零存储改写**。收口为原子写
// (tmp+rename)、持有真实 publisher lock、带 CAS 防并发漂移，且幂等：半完成（账本已终态而 active
// 仍 publish-unknown）在重新新鲜验证同一 scope 后可续完；两者皆完成时报告 already-closed。
const EXPIRED_UNSUBMITTED_KIND = 'expired-known-final-unsubmitted';

function expiredCloseScopeHash(parts) {
  return sha256Hex((parts || []).map(p => (p == null ? '\u0000null' : String(p))).join('\u0001'));
}

async function closeExpiredScheduledKnownFinalUnsubmitted(deps) {
  const d = deps || {};
  const nowOf = () => (typeof d.nowMs === 'function' ? d.nowMs() : (d.nowMs != null ? d.nowMs : Date.now()));
  const refuse = (reason) => ({ status: 'refused', reason, changed: false, clicks: 0, finalWrites: 0, noAction: true });

  const business = wf.bizOf(d.business);
  const account = String(business.accountId);
  const stateFile = d.stateFile;
  const attemptsFile = d.attemptsFile;
  if (!stateFile || !attemptsFile) throw new Error('expired-close-file-scope-missing');
  for (const fn of ['knownFinalObservationProvider', 'sessionLossProvider', 'readManagementAbsence']) {
    if (typeof d[fn] !== 'function') throw new Error('expired-close-dependency-missing:' + fn);
  }

  const frozen = d.frozen;
  if (!frozen || typeof frozen !== 'object' || !frozen.confirmationId || !frozen.manifestHash || !frozen.planName
    || !(Number.isInteger(frozen.planNumber) && frozen.planNumber >= 1 && frozen.planNumber <= 10)
    || !/^\d{4}-\d{2}-\d{2}$/.test(String(frozen.businessDate || '')) || !frozen.runId
    || String(frozen.accountId) !== account) return refuse('expected-frozen-incomplete');
  const businessDate = String(frozen.businessDate);
  const cid = String(frozen.confirmationId);
  const expectedFrozenHash = String(frozen.manifestHash);

  // (1) 严格「旧」业务日：old < **入口冻结的本次当前上海日**。同日/未来一律拒绝。入口冻结
  //     currentDay 后，所有 await callbacks 之后与任何写前都必须复核同一 currentDay（只比
  //     oldDay<newDay 会漏掉证明期间「今天翻明天」的漂移：明天仍 > oldDay 却已不是本次当前日）。
  const currentDay = wf.shanghaiDate(nowOf());
  const dayStillFrozen = () => wf.shanghaiDate(nowOf()) === currentDay;
  const closeStartedMs = nowOf();
  const CLOSE_FRESH_MS = 5 * 60 * 1000;
  // loss/abs 的 observedAt 必须来自本次新鲜 callback 的观测窗口：有效、非未来、且不早于入口
  // （旧 JSON 重放会因 observedAt 陈旧而在此拒绝）。
  const freshObserved = (ms) => Number.isFinite(ms) && ms <= nowOf() && ms >= closeStartedMs - CLOSE_FRESH_MS;
  if (!(businessDate < currentDay)) return refuse('business-date-not-old');

  const readRaw = (file) => {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (e) { if (e && e.code === 'ENOENT') return null; throw new Error('expired-close-unreadable:' + ((e && e.code) || (e && e.message))); }
  };
  let stateText; let attemptsText; let state; let attempts;
  try {
    stateText = readRaw(stateFile);
    attemptsText = readRaw(attemptsFile);
    if (stateText === null || attemptsText === null) return refuse('durable-state-missing');
    state = JSON.parse(stateText);
    attempts = guard.loadAttemptsStore(attemptsFile);
  } catch (e) { return refuse('expired-close-unreadable:' + (e && e.message)); }
  const scopeHash0 = expiredCloseScopeHash([stateText, attemptsText]);

  // (2) durable active 必须是**本 scope**：排程停在已知 final 的未提交态，或（幂等续完）
  //     同一 scope 已 closed-unsubmitted。冻结必须自洽、可重算，且 shop/account 精确绑定。
  const active = state && state.active;
  if (!active || typeof active !== 'object') return refuse('no-active-scope');
  const stoppedOpen = active.status === 'publish-unknown' && active.reason === 'unknown-or-new-final-dialog';
  const closedActive = active.status === 'closed-unsubmitted';
  if (!stoppedOpen && !closedActive) return refuse('not-the-unique-stopped-final-confirm');
  if (stoppedOpen && active.authorizedBy !== RECURRING_POLICY_AUTHORITY) return refuse('recurring-authority-marker-missing');
  if (closedActive && active.reason !== EXPIRED_UNSUBMITTED_KIND) return refuse('closed-active-not-expired-unsubmitted');
  if (String(state.businessDate || '') !== businessDate) return refuse('state-business-date-mismatch');
  const af = active.frozen;
  if (!af || String(af.confirmationId) !== cid || String(af.manifestHash) !== expectedFrozenHash
    || Number(af.planNumber) !== Number(frozen.planNumber) || String(af.runId) !== String(frozen.runId)
    || String(af.businessDate) !== businessDate || String(af.accountId) !== account
    || String(af.planName) !== String(frozen.planName)) return refuse('active-frozen-mismatch');
  if (wf.manifestHash(af) !== af.manifestHash) return refuse('frozen-manifest-tampered');
  if ((af.productIds || []).map(String).join(',') !== (frozen.productIds || []).map(String).join(',')) return refuse('frozen-product-ids-mismatch');
  if (String(af.shop != null ? af.shop : business.shop) !== String(business.shop)) return refuse('frozen-shop-mismatch');
  // 目录耗尽部分发布允许 frozen.productsPerPlan < 店配置上限；其它情况仍必须对齐店配置。
  if (frozen.productsPerPlan != null) {
    const fp = Number(frozen.productsPerPlan);
    const bp = Number(business.productsPerPlan);
    const partialOk = frozen.catalogExhaustedPartial === true
      && Number.isInteger(fp) && fp >= 1 && fp <= bp
      && Array.isArray(frozen.productIds) && frozen.productIds.length === fp;
    if (!partialOk && fp !== bp) return refuse('frozen-products-per-plan-drift');
  }

  // (3) 同 CID 初始消费：unknown（待收口）或已是同一 resolution 的终态 failed（幂等续完）。
  //     finalConsumed 与 reopenConsumed 必须**双双缺席**。
  const init = (attempts.consumed || {})[cid];
  if (!init || typeof init !== 'object') return refuse('initial-attempt-missing');
  const terminal = init.status === 'failed' && !!init.resolution && init.resolution.kind === EXPIRED_UNSUBMITTED_KIND;
  if (!terminal && init.status !== 'unknown') return refuse('initial-attempt-not-unknown');
  if (String(init.manifestHash) !== expectedFrozenHash || String(init.runId) !== String(frozen.runId)
    || String(init.businessDate) !== businessDate || Number(init.planNumber) !== Number(frozen.planNumber)) return refuse('initial-attempt-scope-mismatch');
  if (init.accountId != null && String(init.accountId) !== account) return refuse('initial-attempt-account-mismatch');
  if (init.planName != null && String(init.planName) !== String(frozen.planName)) return refuse('initial-attempt-planName-mismatch');
  if (terminal !== closedActive) {
    // 账本终态与 active 终态必须同步：只终态一半 = 半完成（续完）或状态被外力改写（拒绝）。
    if (terminal && !stoppedOpen) return refuse('inconsistent-half-close-state');
    if (closedActive && !terminal) return refuse('inconsistent-closed-state');
  }
  if (Object.prototype.hasOwnProperty.call(attempts.finalConsumed || {}, cid)) return refuse('final-record-present');
  if (Object.prototype.hasOwnProperty.call(attempts.reopenConsumed || {}, cid)) return refuse('reopen-record-present');

  // (4) 本份无人工消费记录，且不存在**其他**未决范围；本份号也从未被记为成功。
  if ((Array.isArray(state.confirmationConsumptions) ? state.confirmationConsumptions : []).some(c => c && String(c.confirmationId) === cid)) return refuse('human-consumption-recorded');
  if (listManualUnresolved(attempts).some(u => String(u.id) !== cid)) return refuse('other-unresolved-scope-present');
  if ((Array.isArray(state.plans) ? state.plans : []).some(p => p && Number(p.planNumber) === Number(frozen.planNumber))) return refuse('plan-number-already-recorded');
  // 不绑定本 CID 的日级 unknown/pending 旗标：语义无法归因到本范围，一律拒绝且**绝不顺手清空**。
  if (state.unknown === true || state.pending === true) return refuse('unbound-day-unknown-flag');

  // 幂等短路：已完整收口。
  if (terminal && closedActive) {
    return { status: 'already-closed', changed: false, clicks: 0, finalWrites: 0, noAction: true,
      closedBusinessDate: businessDate, closureHash: (init.resolution && init.resolution.closureHash) || null };
  }

  // (5) 可信 host 观测到的「已知最终警告」：身份 / planName / frozen scope 匹配、严格命中
  //     wf.FINAL_EXCLUSION_TEXT，且时间有序有效（shownAt <= lostAt）。
  let obs;
  try { obs = await d.knownFinalObservationProvider(); }
  catch (e) { return refuse('known-final-observation-failed:' + (e && e.message)); }
  if (!obs || typeof obs !== 'object') return refuse('known-final-observation-missing');
  if (String(obs.accountId || '') !== account || String(obs.planName || '') !== String(frozen.planName)
    || String(obs.confirmationId || '') !== cid || String(obs.manifestHash || '') !== expectedFrozenHash
    || String(obs.runId || '') !== String(frozen.runId) || String(obs.businessDate || '') !== businessDate
    || Number(obs.planNumber) !== Number(frozen.planNumber)) return refuse('known-final-observation-scope-mismatch');
  if ((obs.productIds || []).map(String).join(',') !== (frozen.productIds || []).map(String).join(',')) return refuse('known-final-observation-product-ids-mismatch');
  if (obs.shop != null && String(obs.shop) !== String(business.shop)) return refuse('known-final-observation-shop-mismatch');
  if (!wf.matchFinalExclusionDialog(obs.text).known) return refuse('known-final-observation-text-not-known');
  const shownAt = Date.parse(String(obs.shownAt || ''));
  const lostAt = Date.parse(String(obs.lostAt || ''));
  if (!Number.isFinite(shownAt) || !Number.isFinite(lostAt) || !(shownAt <= lostAt)) return refuse('known-final-warning-time-invalid');
  // shownAt 必须是真实、非未来、且不早于冻结时刻的可信 host 观测（frozen 之前不可能出现该警告）。
  const frozenAtMs = Date.parse(String(frozen.frozenAt || ''));
  if (!Number.isFinite(frozenAtMs) || shownAt < frozenAtMs) return refuse('known-final-observation-before-freeze');
  const nowAtObs = nowOf();
  if (shownAt > nowAtObs || lostAt > nowAtObs) return refuse('known-final-observation-time-future');
  // 观测必须携带原会话 owner pid；后续会话丢失证明须严格匹配同一 pid。
  const obsPid = Number(obs.pid);
  if (!Number.isSafeInteger(obsPid) || obsPid <= 0) return refuse('known-final-observation-pid-missing');

  // (6) 可信会话丢失证明：原会话进程已退出且未复活，身份匹配 frozen scope，时间晚于会话丢失。
  let loss;
  try { loss = await d.sessionLossProvider(); }
  catch (e) { return refuse('session-loss-proof-failed:' + (e && e.message)); }
  if (!loss || typeof loss !== 'object') return refuse('session-loss-proof-missing');
  if (String(loss.accountId || '') !== account || String(loss.planName || '') !== String(frozen.planName)
    || String(loss.confirmationId || '') !== cid || String(loss.manifestHash || '') !== expectedFrozenHash
    || String(loss.runId || '') !== String(frozen.runId) || String(loss.businessDate || '') !== businessDate
    || Number(loss.planNumber) !== Number(frozen.planNumber)) return refuse('session-loss-proof-scope-mismatch');
  // 显式证明：会话确实退出（exited===true）且未复活（revived===false），缺字段一律拒绝。
  if (loss.exited !== true) return refuse('session-loss-exit-unconfirmed');
  if (loss.revived !== false) return refuse('session-revived-not-lost');
  const lossPid = Number(loss.pid);
  if (!Number.isSafeInteger(lossPid) || lossPid <= 0) return refuse('session-loss-pid-invalid');
  // 会话丢失证明必须指向观测中记录的同一原会话 owner pid，任意「正 pid」不得通过。
  if (lossPid !== obsPid) return refuse('session-loss-pid-mismatch');
  const exitedAt = Date.parse(String(loss.exitedAt || ''));
  if (!Number.isFinite(exitedAt) || !(lostAt <= exitedAt)) return refuse('session-loss-time-invalid');
  const nowAtLoss = nowOf();
  if (exitedAt > nowAtLoss) return refuse('session-loss-time-future');
  // 会话丢失证明必须来自**本次新鲜 callback** 的观测窗口，不能是旧 JSON 重放。
  const lossObservedAt = Date.parse(String(loss.observedAt || ''));
  if (!freshObserved(lossObservedAt)) return refuse('session-loss-observed-at-stale');
  if (lossObservedAt < exitedAt) return refuse('session-loss-observed-before-exit');

  // (7) 新鲜、完整、同账户的管理页 absence 回读：present / 未确认 / 身份不符 / 非完整遍历 / 重复 id /
  //     total 不匹配 / 无 pages 证据，一律拒绝。超时绝不当 absence。
  let abs;
  try { abs = await d.readManagementAbsence({ planName: String(frozen.planName), accountId: account }); }
  catch (e) { return refuse('management-absence-read-failed:' + (e && e.message)); }
  if (!abs || typeof abs !== 'object') return refuse('management-absence-missing');
  if (abs.present === true || abs.found === true) return refuse('plan-present-in-management');
  if (abs.absenceConfirmed !== true) return refuse('management-absence-untrusted');
  if (String(abs.accountId != null ? abs.accountId : abs.account) !== account) return refuse('management-absence-account-mismatch');
  if (!Array.isArray(abs.seenPlanIds)) return refuse('management-absence-seen-ids-missing');
  const seenPlanIds = abs.seenPlanIds.map(String);
  if (new Set(seenPlanIds).size !== seenPlanIds.length) return refuse('management-absence-seen-ids-not-unique');
  if (!Number.isInteger(abs.total) || abs.total !== seenPlanIds.length) return refuse('management-absence-total-mismatch');
  if (!Number.isInteger(abs.pages) || abs.pages < 1) return refuse('management-absence-pages-unverified');
  // absence 回读必须来自本次新鲜窗口（有效、非未来、不早于入口）。
  const absObservedAt = Date.parse(String(abs.observedAt || ''));
  if (!freshObserved(absObservedAt)) return refuse('management-absence-observed-at-stale');

  // (8) callbacks 期间身份 / 日期 / 状态哈希不得漂移。
  let stateText2; let attemptsText2;
  try { stateText2 = readRaw(stateFile); attemptsText2 = readRaw(attemptsFile); }
  catch (e) { return refuse('expired-close-recheck-unreadable:' + (e && e.message)); }
  if (expiredCloseScopeHash([stateText2, attemptsText2]) !== scopeHash0) return refuse('scope-drift-during-proofs');
  if (!dayStillFrozen()) return refuse('current-day-changed-during-proof');

  const nowIso = new Date(nowOf()).toISOString();
  const lockFile = d.lockFile || path.join(path.dirname(stateFile), 'plan-publisher.lock');
  const writeState = typeof d.atomicWriteState === 'function' ? d.atomicWriteState : atomicWrite;
  let releaseLock;
  try { releaseLock = (typeof d.acquireLock === 'function' ? d.acquireLock : acquireLock)(lockFile); }
  catch (e) { return refuse('expired-close-lock-unavailable:' + ((e && e.message) || e)); }
  try {
    // CAS：持锁后**完整重读 state + attempts 原始字节**并与证明窗口 snapshot 精确比对；
    // 任意额外 CID/字段/状态变化（例如 frozen.roi 被改而 manifest 字符串未变）都必须拒绝，
    // 不能只比 manifest 字符串。随后再由同一份字节重新校验 frozen 自洽与身份。
    let stateText3; let attemptsText3;
    try { stateText3 = readRaw(stateFile); attemptsText3 = readRaw(attemptsFile); }
    catch (e) { return refuse('expired-close-cas-unreadable:' + (e && e.message)); }
    if (stateText3 === null || attemptsText3 === null) return refuse('scope-drift-before-close');
    if (expiredCloseScopeHash([stateText3, attemptsText3]) !== scopeHash0) return refuse('scope-drift-before-close');
    if (!dayStillFrozen()) return refuse('current-day-changed-during-proof');
    let casAttempts;
    try { casAttempts = guard.loadAttemptsStore(attemptsFile); } catch (e) { return refuse('expired-close-cas-unreadable:' + (e && e.message)); }
    const casInit = (casAttempts.consumed || {})[cid];
    if (!casInit || typeof casInit !== 'object') return refuse('scope-drift-before-close');
    const casTerminal = casInit.status === 'failed' && !!casInit.resolution && casInit.resolution.kind === EXPIRED_UNSUBMITTED_KIND;
    if (casInit.status !== 'unknown' && !casTerminal) return refuse('scope-drift-before-close');
    if (String(casInit.manifestHash) !== expectedFrozenHash || String(casInit.runId) !== String(frozen.runId)
      || String(casInit.businessDate) !== businessDate || Number(casInit.planNumber) !== Number(frozen.planNumber)) return refuse('scope-drift-before-close');
    if (casInit.accountId != null && String(casInit.accountId) !== account) return refuse('initial-attempt-account-mismatch');
    if (casInit.planName != null && String(casInit.planName) !== String(frozen.planName)) return refuse('initial-attempt-planName-mismatch');
    if (Object.prototype.hasOwnProperty.call(casAttempts.finalConsumed || {}, cid)) return refuse('final-record-present');
    if (Object.prototype.hasOwnProperty.call(casAttempts.reopenConsumed || {}, cid)) return refuse('reopen-record-present');
    let casState;
    try { casState = JSON.parse(stateText3); } catch (_) { return refuse('state-unreadable-at-close'); }
    const casActive = casState && casState.active;
    if (!casActive || String((casActive.frozen || {}).confirmationId || '') !== cid) return refuse('state-changed-before-close');
    if (casActive.status === 'closed-unsubmitted') {
      return { status: 'already-closed', changed: false, clicks: 0, finalWrites: 0, noAction: true, closedBusinessDate: businessDate };
    }
    if (casActive.status !== 'publish-unknown' || casActive.reason !== 'unknown-or-new-final-dialog') return refuse('state-changed-before-close');
    // 持锁后重新校验 frozen 自洽（可重算 hash）与完整身份，任一字段漂移即拒绝。
    const casFrozen = casActive.frozen;
    if (!casFrozen || wf.manifestHash(casFrozen) !== casFrozen.manifestHash) return refuse('state-changed-before-close');
    if (String(casFrozen.manifestHash) !== expectedFrozenHash || String(casFrozen.confirmationId) !== cid
      || String(casFrozen.runId) !== String(frozen.runId) || String(casFrozen.businessDate) !== businessDate
      || Number(casFrozen.planNumber) !== Number(frozen.planNumber) || String(casFrozen.accountId) !== account
      || String(casFrozen.planName) !== String(frozen.planName)) return refuse('state-changed-before-close');
    if ((casFrozen.productIds || []).map(String).join(',') !== (frozen.productIds || []).map(String).join(',')) return refuse('state-changed-before-close');
    if (String(casFrozen.shop != null ? casFrozen.shop : business.shop) !== String(business.shop)) return refuse('state-changed-before-close');
    // 不绑定本 CID 的日级 unknown/pending 旗标：持锁后同样拒绝，绝不顺手清旗标。
    if (casState.unknown === true || casState.pending === true) return refuse('unbound-day-unknown-flag');

    let closureHash;
    let wroteAttempts = false;
    if (!casTerminal) {
      const resolution = {
        kind: EXPIRED_UNSUBMITTED_KIND,
        notPlatformFailure: true,
        notPublishSuccess: true,
        previousStatus: 'unknown',
        originalRecord: casInit,
        frozen: casActive.frozen || af,
        knownFinalObservation: {
          accountId: account, planName: String(frozen.planName), confirmationId: cid, manifestHash: expectedFrozenHash,
          runId: String(frozen.runId), businessDate, planNumber: Number(frozen.planNumber),
          productIds: (frozen.productIds || []).map(String), textKnown: true,
          shownAt: String(obs.shownAt), lostAt: String(obs.lostAt),
        },
        sessionLoss: { pid: Number(loss.pid), exitedAt: String(loss.exitedAt), revived: false, accountId: account, observedAt: String(loss.observedAt || '') },
        absenceProof: { accountId: account, present: false, absenceConfirmed: true, seenPlanIds, total: abs.total, pages: abs.pages, observedAt: String(abs.observedAt || '') },
        closedBusinessDate: businessDate,
        closedAt: nowIso,
        closedBy: 'expired-known-final-unsubmitted',
      };
      resolution.closureHash = expiredCloseScopeHash([businessDate, cid, expectedFrozenHash, 'unknown', seenPlanIds.join(','), nowIso]);
      closureHash = resolution.closureHash;
      const nextAttempts = { ...casAttempts, consumed: { ...casAttempts.consumed, [cid]: { ...casInit, status: 'failed', at: nowIso, resolution } } };
      try { guard.persistAttemptsStore(attemptsFile, nextAttempts); wroteAttempts = true; }
      catch (e) {
        return { status: 'half-completed', reason: 'expired-close-attempts-write-failed:' + (e && e.message), changed: false, wroteAttempts: false, wroteState: false, clicks: 0, finalWrites: 0, noReplay: true };
      }
    } else {
      closureHash = (casInit.resolution && casInit.resolution.closureHash) || null;
    }

    // 账本写后、state 写前：确认 state 原始字节未漂移，且当前日仍为入口冻结日。若漂移则
    // 报告 half-completed（账本已终态），**绝不覆盖并发写**；重新新鲜验证同一 scope 后可幂等续完。
    let stateText4;
    try { stateText4 = readRaw(stateFile); }
    catch (e) { return { status: 'half-completed', reason: 'expired-close-state-recheck-failed:' + (e && e.message), changed: wroteAttempts, wroteAttempts, wroteState: false, clicks: 0, finalWrites: 0, noReplay: true }; }
    if (stateText4 !== stateText3) return { status: 'half-completed', reason: 'expired-close-state-drift-before-write', changed: wroteAttempts, wroteAttempts, wroteState: false, clicks: 0, finalWrites: 0, noReplay: true };
    if (!dayStillFrozen()) return { status: 'half-completed', reason: 'current-day-changed-before-write', changed: wroteAttempts, wroteAttempts, wroteState: false, clicks: 0, finalWrites: 0, noReplay: true };

    const nextState = { ...casState };
    nextState.expiredUnsubmittedClosures = Array.isArray(casState.expiredUnsubmittedClosures) ? casState.expiredUnsubmittedClosures.slice() : [];
    nextState.expiredUnsubmittedClosures.push({
      businessDate, planNumber: Number(frozen.planNumber), confirmationId: cid, manifestHash: expectedFrozenHash,
      kind: EXPIRED_UNSUBMITTED_KIND, closureHash, closedAt: nowIso,
      priorDayFlags: { unknown: casState.unknown === true, pending: casState.pending === true },
    });
    // 不绑定本 CID 的日级 unknown/pending 旗标一律不清（上面已对其零改写拒绝）。
    nextState.active = {
      ...casActive, status: 'closed-unsubmitted', reason: EXPIRED_UNSUBMITTED_KIND, closedBusinessDate: businessDate,
      resolutionRef: { kind: EXPIRED_UNSUBMITTED_KIND, closureHash, closedAt: nowIso, confirmationId: cid, manifestHash: expectedFrozenHash },
    };
    try { writeState(stateFile, nextState); }
    catch (e) {
      return { status: 'half-completed', reason: 'expired-close-state-write-failed:' + (e && e.message), changed: wroteAttempts, wroteAttempts, wroteState: false, clicks: 0, finalWrites: 0, noReplay: true };
    }
    return {
      status: casTerminal ? 'completed' : 'closed', changed: true, wroteAttempts, wroteState: true,
      clicks: 0, finalWrites: 0, noReplay: true, closedBusinessDate: businessDate, closureHash,
    };
  } finally {
    try { if (typeof releaseLock === 'function') releaseLock(); } catch (_) {}
  }
}

module.exports={needsNativeRepairAdvance,publisherStatePaths,bindingAccountsSnapshotSettled,bindingPanelSettled,accountDrawerCancelConfirmInPage,managementObstructionActionInPage,publishExplicitFailureReplacementOnly,atomicWrite,acquireLock,until,listManualUnresolved,shouldRunReadOnlyRecovery,proveNoPublicationPreOpen,proveSchedulerReleaseProof,provePreInitialPolicyCancelState,applyProvenPreInitialPolicyCancelClose,recoverLocalPreparationClose,sha256Hex,preOpenSourceHash,currentPreOpenSourceHash,nativeAdvanceCursor,navigationShopCfg,pickerBatchStateMatches,normalizeCatalogCategory,catalogTabForCategory,isNativeScrollCategory,isNativeScrollTab,unionCatalogIds,parseCatalogRequestUrl,parseCatalogResponseBody,nativeScrollStateInPage,nativeScrollStepInPage,restoreNativeMarkerNudgeInPage,createCatalogTransport,CATEGORY_TAB,NATIVE_SCROLL_CATEGORIES,NATIVE_SCROLL_TABS,CATALOG_ORIGIN,CATALOG_PATH,CATALOG_INITIAL_CURSOR,CATALOG_NATIVE_MODE,openPickerInPage,ensureCommissionInPage,ensureDirectPayOffInPage,drawerSnapshotInPage,clickDrawerTabInPage,numericPickerPagingInPage,selectNativeCardInPage,deselectNativeCardInPage,removeNativeCardInPage,confirmDraftRemovalInPage,bindingDrawerSnapshotInPage,bindingRowTooltipInPage,selectAllAccountsInPage,applyBatchAccountsInPage,confirmBatchAccountsApplyInPage,batchAddAllModalSnapshotInPage,confirmBatchAddAllModalInPage,batchResultSnapshotInPage,acknowledgeBatchResultInPage,closeKnownPartialResultInPage,acceptPartialDraftWarningInPage,openAnchorManagementInPage,cancelAutoOpenedDrawerInPage,selectBindingDrawerPanelInPage,bindingOverlaySnapshotInPage,classifyAndCancelAutoPullInPage,readMainTableInPage,creationPlanNameInPage,readManagementRowsInPage,dialogLandscapeSnapshotInPage,finalDialogSnapshotInPage,clickFinalConfirmInPage,guidanceActionInPage,guidanceStorageCaptureInPage,guidanceRestoreInitScript,isAllowedGuidanceKey,validateGuidanceState,guidanceFilePath,guidanceScopeFor,readPrivateGuidanceState,persistPrivateGuidanceState,installGuidanceRestore,runGuidanceOnPage,runGuidancePhase,handleLateGuidanceBeforeNativeAdvance,createRealDrivers,buildScheduledPreparationDiagnostic,shanghaiPlanName,inspectRecoveryOnly,resumeKnownFinalOnly,resumeScheduledKnownFinalOnly,reconcilePublishedReadbackOnly,runScheduledPlan,readDaySuccessForShop,discoverShopAccountByLiveSession,classifyProvenEnableStoppedState,applyProvenEnableStoppedClose,recoverShopDayReadback,scheduledErrorText,reconcileManualUiPublication,manualUiSuccessPlanNumbers,nextPlanNumberForDay,closeExpiredScheduledKnownFinalUnsubmitted,sweepOverlays,main};

module.exports.resolvePublisherStatePaths = resolvePublisherStatePaths;

if(require.main===module)main();

module.exports.recordCatalogEnd = recordCatalogEnd;
module.exports.readCatalogRest = readCatalogRest;
module.exports.nextBusinessDate = nextBusinessDate;

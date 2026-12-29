'use strict';
// R123 offline behavioural regression for the REAL post-incident hardening:
//   * known creation guidance (跳过 / 我知道了) and known management obstructions
//   * panel-load / stale-cache proof before availability is judged
//   * explicit duplicate evidence only (gray is never a duplicate)
//   * whole-batch vs partial draft repair + durable forward cursor
//   * late review-failure coverage after binding/configuration
//   * known cancel-confirm + positive close before re-opening the anchor
//   * one bounded read-only refresh of the correct management page
// No network, no browser, no cookies, no production state, no timers beyond the
// bounded waits already used by the production code. Run:
//   node --test publisher/flow-hardening-r123.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const wf = require('./plan-workflow.cjs');
const rp = require('./run-plans.cjs');

// ── tiny in-workspace DOM harness (only the surfaces the callbacks read) ─────
let SEQ = 0;
const ElementProto = {
  getAttribute(name) {
    if (name === 'class') return this.className != null ? String(this.className) : null;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  },
  setAttribute(name, val) { if (name === 'class') { this.className = val; return; } this.attrs[name] = String(val); },
  getBoundingClientRect() { const r = this.__rect; const w = r ? r[0] : 0; const h = r ? r[1] : 0; return { width: w, height: h, x: 0, y: 0, top: 0, bottom: h }; },
  get innerText() { return this.__textValue(); },
  get textContent() { return this.__textValue(); },
  get children() { return this.__kids; },
  get parentElement() { return this.parent; },
  __textValue() { let s = ''; const walk = n => { if (n.__text != null) s += n.__text + ' '; for (const ch of n.__kids) walk(ch); }; walk(this); return s.replace(/\s+/g, ' ').trim(); },
  querySelectorAll(sel) { const out = []; const walk = n => { for (const ch of n.__kids) { if (matchesSel(ch, sel)) out.push(ch); walk(ch); } }; walk(this); return out; },
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  closest(sel) { let n = this; while (n) { if (matchesSel(n, sel)) return n; n = n.parent; } return null; },
  contains(other) { let n = other; while (n) { if (n === this) return true; n = n.parent; } return false; },
  click() { this.__clicks = (this.__clicks || 0) + 1; },
  attachShadow() { return null; },
  addEventListener(type, fn) { this.__ev = this.__ev || {}; (this.__ev[type] = this.__ev[type] || []).push(fn); },
  dispatchEvent(ev) {
    this.__ev = this.__ev || {};
    for (const fn of (this.__ev[ev.type] || [])) fn.call(this, ev);
    if (ev.bubbles && this.parent) this.parent.dispatchEvent(ev);
    return true;
  },
};
function parseCompound(str) {
  const parts = []; let i = 0;
  const tm = str.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tm) { parts.push({ t: 'tag', v: tm[0].toUpperCase() }); i = tm[0].length; }
  while (i < str.length) {
    if (str[i] === '[') {
      const close = str.indexOf(']', i); const inside = str.slice(i + 1, close);
      const am = inside.match(/^([a-zA-Z-]+)([*^$]?=)?"?([^"]*)"?:?$/);
      if (am && am[2]) parts.push({ t: 'attr', name: am[1], op: am[2], val: am[3] });
      else parts.push({ t: 'attr', name: inside.trim(), op: 'present' });
      i = close + 1;
    } else if (str[i] === '.') { const mm = str.slice(i).match(/^\.([A-Za-z0-9_-]+)/); parts.push({ t: 'class', v: mm[1] }); i += mm[0].length; }
    else i++;
  }
  return parts;
}
function matchPart(el, p) {
  if (p.t === 'tag') return el.tagName === p.v;
  if (p.t === 'class') return (' ' + el.className + ' ').includes(' ' + p.v + ' ');
  if (p.t === 'attr') {
    const cur = el.getAttribute(p.name);
    if (p.op === 'present') return cur != null;
    if (cur == null) return false;
    if (p.op === '=') return cur === p.val;
    if (p.op === '*=') return cur.includes(p.val);
    return false;
  }
  return false;
}
function matchesSel(el, selStr) {
  return selStr.split(',').some(g => {
    const chain = g.trim().split(/\s+/).filter(Boolean);
    if (!chain.length) return false;
    const compound = (node, c) => { const ps = parseCompound(c); return ps.length > 0 && ps.every(p => matchPart(node, p)); };
    let node = el;
    if (!compound(node, chain[chain.length - 1])) return false;
    for (let i = chain.length - 2; i >= 0; i--) {
      node = node.parent;
      while (node && !compound(node, chain[i])) node = node.parent;
      if (!node) return false;
    }
    return true;
  });
}
function El(tag, opts = {}, kids = []) {
  const el = Object.create(ElementProto);
  el.tagName = String(tag).toUpperCase();
  el.__seq = SEQ++;
  el.attrs = {};
  el.className = opts.class != null ? opts.class : '';
  el.__text = opts.text != null ? String(opts.text) : null;
  el.__rect = opts.rect || [200, 40];
  el.disabled = opts.disabled === true;
  if (opts.checked !== undefined) el.checked = opts.checked === true;
  el.__kids = []; el.parent = null; el.__ev = {};
  if (opts.attrs) for (const k in opts.attrs) el.attrs[k] = String(opts.attrs[k]);
  for (const ch of kids) { if (!ch) continue; ch.parent = el; el.__kids.push(ch); }
  return el;
}
function makeCtx(bodyKids, locationOverride = {}) {
  const body = El('body', {}, bodyKids || []);
  const doc = {
    body,
    querySelectorAll(sel) { const out = []; const walk = n => { for (const ch of n.__kids) { if (matchesSel(ch, sel)) out.push(ch); walk(ch); } }; walk(body); return out; },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
  const ctx = {
    document: doc,
    location: { origin: 'https://qianchuan.jinritemai.com', pathname: '/overall-prom', search: '?aavid=' + wf.BUSINESS.accountId, ...locationOverride },
    getComputedStyle: el => ({ visibility: el.__vis || 'visible', display: 'block' }),
    MouseEvent: class MouseEvent { constructor(type, init) { this.type = type; this.bubbles = !!(init && init.bubbles); this.cancelable = !!(init && init.cancelable); } },
    Event: class Event { constructor(type, init) { this.type = type; this.bubbles = !!(init && init.bubbles); } },
    URLSearchParams, console: { log() {} },
  };
  vm.createContext(ctx);
  return { run(fn, arg) { const a = arguments.length > 1 ? ', ' + JSON.stringify(arg) : ''; return vm.runInContext('(' + fn.toString() + ').call(this' + a + ')', ctx); }, ctx, doc };
}
const plain = v => JSON.parse(JSON.stringify(v));

test('draft removal counts an overlapping dialog and popover once and ignores its empty platform mask', () => {
  const accountId = wf.BUSINESS.accountId;
  const productId = '385000000000000001';
  const removeProof = { rowProof: true, accountId, productId, route: 'create-ad/overall-product' };
  const location = { pathname: '/' + removeProof.route, search: '?aavid=' + accountId };
  const navigator = () => El('div', { class: 'qc-page-navigator-container', text: 'ID: ' + accountId });
  const confirm = El('button', { text: '确认' });
  const cancel = El('button', { text: '取消' });
  const dialog = El('div', { class: 'oc-modal-wrap', attrs: { role: 'dialog' } }, [
    El('div', { class: 'oc-popover-content', attrs: { role: 'dialog' } }, [
      El('h2', { text: '确定要删除商品吗？' }),
      El('div', { text: '删除商品时，已添加的抖音号、素材将同步被清空' }),
      cancel, confirm,
    ]),
  ]);
  const mask = El('div', { class: 'aurora-qc-modal-mask aurora-qc-modal-mask-blur' });
  const unrelated = El('div', { attrs: { role: 'dialog' } }, [El('button', { text: '确认' })]);
  const blocked = makeCtx([navigator(), mask, dialog, unrelated], location);
  assert.throws(() => blocked.run(rp.confirmDraftRemovalInPage, { accountId, productId, removeProof }), /draft-remove-known-modal-not-unique/);
  assert.equal(confirm.__clicks || 0, 0);
  const ready = makeCtx([navigator(), mask, dialog.__kids[0]], location);
  assert.deepEqual(plain(ready.run(rp.confirmDraftRemovalInPage, { accountId, productId, removeProof })), { confirmed: true, known: true });
  assert.equal(confirm.__clicks, 1);
  assert.equal(cancel.__clicks || 0, 0);
});

// ── 1. known creation guidance: 跳过 / 我知道了 only ─────────────────────────
test('R123 guidance accepts 跳过 / 我知道了 inside the known mask only, unknown label stays untouched', () => {
  const mask = (label, rect = [300, 200]) => El('div', { class: 'c-lib-guide-mask', rect }, [
    El('div', { text: '新手引导 第1步' }),
    El('button', { class: 'c-lib-guide-button', text: label }),
  ]);
  const dom = makeCtx([mask('跳过')], { pathname: '/uni-creation/overall-product-multi', search: '?aavid=' + wf.BUSINESS.accountId });
  const snap = plain(dom.run(rp.guidanceActionInPage, { mode: 'snapshot', accountId: wf.BUSINESS.accountId }));
  assert.equal(snap.present, true);
  assert.equal(snap.roots.length, 1);
  assert.equal(snap.roots[0].label, '跳过');
  const stepped = plain(dom.run(rp.guidanceActionInPage, { mode: 'step', accountId: wf.BUSINESS.accountId, ...snap.roots[0] }));
  assert.equal(stepped.clicked, true);
  assert.equal(stepped.label, '跳过');

  const known = makeCtx([mask('我知道了')], { pathname: '/uni-creation/overall-product-multi', search: '?aavid=' + wf.BUSINESS.accountId });
  assert.equal(plain(known.run(rp.guidanceActionInPage, { mode: 'snapshot', accountId: wf.BUSINESS.accountId })).roots[0].label, '我知道了');

  const foreign = makeCtx([mask('开启货款直投')], { pathname: '/uni-creation/overall-product-multi', search: '?aavid=' + wf.BUSINESS.accountId });
  const fs = plain(foreign.run(rp.guidanceActionInPage, { mode: 'snapshot', accountId: wf.BUSINESS.accountId }));
  assert.equal(fs.present, false);
  assert.match(fs.unknown, /guidance-unknown-root-shape/);
  assert.throws(() => foreign.run(rp.guidanceActionInPage, { mode: 'step', accountId: wf.BUSINESS.accountId, order: 0, kind: 'clib', content: 'x', label: '开启货款直投' }), /guidance-unknown-root-shape/);
});

test('R123 跳过 has explicit priority over 下一步 inside one real guide; same-priority duplicates stay unknown', () => {
  const guide = El('div', { class: 'c-lib-guide-mask', rect: [300, 200] }, [
    El('div', { text: '新手引导 第1步' }),
    El('button', { class: 'c-lib-guide-button', text: '下一步' }),
    El('button', { class: 'c-lib-guide-button', text: '跳过' }),
  ]);
  const dom = makeCtx([guide], { pathname: '/uni-creation/overall-product-multi', search: '?aavid=' + wf.BUSINESS.accountId });
  const snap = plain(dom.run(rp.guidanceActionInPage, { mode: 'snapshot', accountId: wf.BUSINESS.accountId }));
  assert.equal(snap.present, true);
  assert.equal(snap.roots.length, 1);
  assert.equal(snap.roots[0].label, '跳过', 'dismiss control wins the deterministic priority');
  assert.equal(plain(dom.run(rp.guidanceActionInPage, { mode: 'step', accountId: wf.BUSINESS.accountId, ...snap.roots[0] })).label, '跳过');

  const ambiguous = El('div', { class: 'c-lib-guide-mask', rect: [300, 200] }, [
    El('button', { class: 'c-lib-guide-button', text: '下一步' }),
    El('button', { class: 'c-lib-guide-button', text: '下一步' }),
  ]);
  const two = makeCtx([ambiguous], { pathname: '/uni-creation/overall-product-multi', search: '?aavid=' + wf.BUSINESS.accountId });
  const s2 = plain(two.run(rp.guidanceActionInPage, { mode: 'snapshot', accountId: wf.BUSINESS.accountId }));
  assert.equal(s2.present, false);
  assert.match(s2.unknown, /guidance-unknown-root-shape/);
  assert.throws(() => two.run(rp.guidanceActionInPage, { mode: 'step', accountId: wf.BUSINESS.accountId }), /guidance-unknown-root-shape/);
});

// ── 2. known management obstructions + refusals ─────────────────────────────
function mgmtRoot(kind) {
  if (kind === 'marketing') return El('div', { class: 'ovui-modal', text: '营销广告 限时活动' }, [
    El('button', { class: 'close', attrs: { 'aria-label': '关闭' }, text: '' }),
  ]);
  if (kind === 'balance') return El('div', { class: 'ovui-modal', text: '账户余额不足 请及时充值' }, [
    El('button', { text: '我知道了' }),
  ]);
  if (kind === 'unknown-two-close') return El('div', { class: 'ovui-modal', text: '营销广告 活动' }, [
    El('button', { attrs: { 'aria-label': '关闭' }, text: '' }),
    El('button', { attrs: { 'aria-label': '关闭' }, text: '' }),
  ]);
  if (kind === 'main-action') return El('div', { class: 'ovui-modal', text: '投放乘方 开启货款直投' }, [
    El('button', { text: '我知道了' }),
  ]);
  return null;
}
test('R123 management obstructions: only the known balance/营销 close is clicked, unknown and main actions are zero-click', () => {
  const account = wf.BUSINESS.accountId;
  const m = makeCtx([mgmtRoot('marketing')]);
  const s1 = plain(m.run(rp.managementObstructionActionInPage, { mode: 'snapshot', accountId: account }));
  assert.deepEqual(s1.kinds, ['marketing']);
  assert.equal(plain(m.run(rp.managementObstructionActionInPage, { mode: 'step', accountId: account })).clicked, true);

  const b = makeCtx([mgmtRoot('balance')]);
  assert.deepEqual(plain(b.run(rp.managementObstructionActionInPage, { mode: 'snapshot', accountId: account })).kinds, ['balance']);
  assert.equal(plain(b.run(rp.managementObstructionActionInPage, { mode: 'step', accountId: account })).label, '我知道了');

  const u = makeCtx([mgmtRoot('unknown-two-close')]);
  const us = plain(u.run(rp.managementObstructionActionInPage, { mode: 'snapshot', accountId: account }));
  assert.equal(us.present, true);
  assert.match(us.unknown, /management-obstruction-unknown/);
  assert.throws(() => u.run(rp.managementObstructionActionInPage, { mode: 'step', accountId: account }));

  const main = makeCtx([mgmtRoot('main-action')]);
  assert.match(plain(main.run(rp.managementObstructionActionInPage, { mode: 'snapshot', accountId: account })).unknown, /management-obstruction-unknown/);
  assert.throws(() => main.run(rp.managementObstructionActionInPage, { mode: 'step', accountId: account }));

  const wrongPath = makeCtx([mgmtRoot('balance')], { pathname: '/uni-creation/overall-product-multi' });
  assert.throws(() => wrongPath.run(rp.managementObstructionActionInPage, { mode: 'snapshot', accountId: account }), /management-obstruction-page-not-authorized/);
  const wrongShop = makeCtx([mgmtRoot('balance')], { search: '?aavid=9999999999999999' });
  assert.throws(() => wrongShop.run(rp.managementObstructionActionInPage, { mode: 'snapshot', accountId: account }), /management-obstruction-page-not-authorized/);
});

// ── 3. panel loading proof (spinner + exact set + active + footer) ───────────
const IDS30 = Array.from({ length: 30 }, (_, i) => '38458116252485' + String(55000 + i));
function snapOf(over = {}) {
  return Object.assign({
    ok: true,
    spinnerCount: 0,
    panelProductIds: IDS30.slice(),
    activeProductIds: [IDS30[0]],
    rows: [{ ids: ['79863866'], checked: false, labelDisabled: true }, { ids: ['9zmao_fushi'], checked: false, labelDisabled: false }],
    selectedCount: 0,
    totalCount: 30,
  }, over);
}
test('R123 a panel is usable only after the spinner is gone, the set is exact and the active is right', () => {
  assert.equal(rp.bindingPanelSettled(snapOf(), IDS30, IDS30[0]), true);
  assert.equal(rp.bindingPanelSettled(snapOf({ spinnerCount: 1 }), IDS30, IDS30[0]), false, 'spinner must block');
  assert.equal(rp.bindingPanelSettled(snapOf({ activeProductIds: [IDS30[1]] }), IDS30, IDS30[0]), false, 'stale active from previous panel');
  assert.equal(rp.bindingPanelSettled(snapOf({ panelProductIds: IDS30.slice(0, 29) }), IDS30, IDS30[0]), false, 'empty/incomplete panel set');
  assert.equal(rp.bindingPanelSettled(snapOf({ rows: [{ ids: ['79863866'], checked: null, labelDisabled: null }], selectedCount: null, totalCount: null }), IDS30, IDS30[0]), false, 'unfinished disabled row is not a settled state');
  // single manual account is a valid settled drawer
  assert.equal(rp.bindingAccountsSnapshotSettled(snapOf({ rows: [{ ids: ['9zmao_fushi'], checked: true }], selectedCount: 1, totalCount: 30 }), [], 30), true);
});

// ── 4. availability classification: gray is NOT duplicate ───────────────────
test('R123 only explicit copy proves duplicate; gray/disabled/unsettled never does', () => {
  const mark = wf.ALREADY_PLANNED_MARK;
  assert.equal(wf.classifyAvailabilityEvidence({ text: mark + ' 查看详情', settled: true }).kind, 'already-planned');
  assert.equal(wf.classifyAvailabilityEvidence({ text: '商品 A', checkboxState: 'disabled', settled: true }).kind, 'disabled-unknown');
  assert.equal(wf.classifyAvailabilityEvidence({ text: '商品 A', checkboxState: 'disabled', settled: true }).actionable, 'stop');
  const unsettled = wf.classifyAvailabilityEvidence({ text: mark, settled: false });
  assert.equal(unsettled.kind, 'unknown');
  assert.equal(unsettled.proven, false);
  assert.equal(wf.classifyAvailabilityEvidence({ text: 'x', manualAccounts: 0, manualEvidence: true }).kind, 'unbindable');
  assert.equal(wf.classifyAvailabilityEvidence({ text: '预估自动拉取 2 个', autoPullOnly: true }).actionable, 'remove-and-continue');
  assert.equal(wf.classifyAvailabilityEvidence({ text: 'x', manualAccounts: 2 }).kind, 'bound');
});

// ── 5. whole-batch vs partial removal + backfill ────────────────────────────
function row(id, extra = {}) { return Object.assign({ productId: id, manualAccounts: 2, manualEvidence: true, autoPullOnly: false, reviewFailed: false, alreadyPlanned: false, text: 'ID：' + id }, extra); }
test('R123 30 proven duplicates -> whole-batch removal and continue from the durable next page', () => {
  const rows = IDS30.map(id => row(id, { text: wf.ALREADY_PLANNED_MARK, manualAccounts: null, manualEvidence: false, alreadyPlanned: true }));
  const plan = wf.planRemovalAndBackfill({ rows, capacity: 30, catalogRemainingIds: IDS30.map(id => '90000000000000' + String(IDS30.indexOf(id)).padStart(4, '0')) });
  assert.equal(plan.mode, 'whole-batch-removal');
  assert.equal(plan.removeIds.length, 30);
  assert.equal(plan.requireNextPage, true);
  assert.equal(plan.backfillIds.length, 30);
  assert.equal(new Set(plan.removeIds).size, 30);
});

test('R123 a partially bad batch removes only the proven-bad rows and keeps the good ones', () => {
  const rows = IDS30.map((id, i) => i === 3 ? row(id, { reviewFailed: true }) : i === 7 ? row(id, { manualAccounts: 0, alreadyPlanned: false }) : row(id));
  const plan = wf.planRemovalAndBackfill({
    rows, capacity: 30,
    catalogRemainingIds: ['7777777777777001', '7777777777777002', '7777777777777003'],
    attemptedSet: new Set([IDS30[0]]),
    publishedSet: new Set([IDS30[1]]),
  });
  assert.equal(plan.mode, 'partial-removal');
  assert.deepEqual(plan.removeIds.sort(), [IDS30[3], IDS30[7]].sort());
  assert.equal(plan.backfillIds.length, 2);
  assert.ok(!plan.backfillIds.includes(IDS30[0]), 'attempted never re-picked');
  assert.ok(!plan.backfillIds.includes(IDS30[1]), 'local published never re-picked');
  assert.ok(!plan.backfillIds.includes(IDS30[2]), 'kept good product never re-picked');
});

test('R123 an unknown row blocks removal/backfill instead of being deleted as duplicate', () => {
  const rows = IDS30.map((id, i) => i === 0 ? row(id, { manualAccounts: null, manualEvidence: false, text: 'ID：' + id }) : row(id));
  const plan = wf.planRemovalAndBackfill({ rows, capacity: 30, catalogRemainingIds: ['8888888888888001'] });
  assert.equal(plan.removeIds.length, 0);
  assert.equal(plan.backfillIds.length, 0);
  assert.deepEqual(plan.blockedUnknownIds, [IDS30[0]]);
  assert.equal(plan.catalogExhausted, true);
});

// ── 6. durable cursor: real forward proof only ──────────────────────────────
test('R123 cursor advances only on the real next numeric page, never rewinds or fakes EOF', () => {
  const base = { category: '全部', page: 3, seenProductIds: [] };
  assert.equal(wf.advanceCatalogCursor(base, { kind: 'numeric', observedPage: 4, expectedPage: 3 }).ok, true);
  assert.equal(wf.advanceCatalogCursor(base, { kind: 'numeric', observedPage: 4, expectedPage: 3 }).cursor.page, 4);
  assert.equal(wf.advanceCatalogCursor(base, { kind: 'numeric', observedPage: 3, expectedPage: 3 }).reason, 'cursor-not-forward');
  assert.equal(wf.advanceCatalogCursor(base, { kind: 'numeric', observedPage: 5, expectedPage: 3 }).reason, 'cursor-page-skipped');
  assert.equal(wf.advanceCatalogCursor(base, { kind: 'numeric', observedPage: null, expectedPage: 3 }).ok, false);
  const native = { category: '店铺新品', page: 1, nativeEof: false };
  const n = wf.advanceCatalogCursor(native, { kind: 'native', category: '店铺新品', freshDistinctIds: true });
  assert.equal(n.ok, true); assert.equal(n.cursor.page, 1, 'native scroll never claims a numeric page');
  assert.equal(n.cursor.nativeEof, false);
  assert.equal(wf.advanceCatalogCursor(native, { kind: 'native', category: '店铺新品', freshDistinctIds: false }).reason, 'cursor-native-advance-unproven');
  assert.equal(wf.advanceCatalogCursor(native, { kind: 'native', category: '搜索趋势', freshDistinctIds: true }).reason, 'cursor-native-category-drift');
  assert.equal(wf.advanceCatalogCursor(native, { kind: 'native', category: '店铺新品', eofProven: true }).cursor.nativeEof, true);
  assert.equal(wf.advanceCatalogCursor(base, { kind: 'switch', category: '店铺新品' }).cursor.page, 1);
});

// ── 7. review stability contract ────────────────────────────────────────────
function readyRows() { return IDS30.map(id => ({ productId: id, manualAccounts: 2, manualEvidence: true, manualCountKnown: true, autoPullOnly: false, reviewFailed: false })); }
test('R123 review stability requires 30 valid + two stable reads + no late review failure', () => {
  assert.equal(wf.reviewStabilityContract({ rows: readyRows(), capacity: 30, stableReads: 2 }).ready, true);
  assert.equal(wf.reviewStabilityContract({ rows: readyRows(), capacity: 30, stableReads: 1 }).ready, false);
  const late = readyRows(); late[5].reviewFailed = true; late[5].text = wf.ALREADY_PLANNED_MARK;
  const bad = wf.reviewStabilityContract({ rows: late, capacity: 30, stableReads: 2 });
  assert.equal(bad.ready, false);
  assert.ok(bad.reasons.includes('review-failed'));
  const settings = wf.reviewStabilityContract({ rows: readyRows(), capacity: 30, stableReads: 2, settingsRequired: true, roi: 15, dailyBudget: 300, settings: { accountId: wf.BUSINESS.accountId, commissionChecked: true, optionalDirectPayChecked: false, roi: 15, budget: 301 } });
  assert.equal(settings.ready, false);
  assert.ok(settings.reasons.includes('budget-mismatch'));
});

// ── 8. late review failure after configuration: bounded repair, not a passive stop ─
test('R123 a late two-row review failure after configuration is replaced, rebound, reconfigured and re-proven', async () => {
  let stableCalls = 0, configureCalls = 0, bindCalls = 0, repairArgs = null;
  const late = readyRows();
  for (const i of [0, 1]) late[i] = { ...late[i], reviewFailed: true, text: 'ID：' + late[i].productId + ' 当前商品广告审核不通过，建议前往抖店修改，查看详情' };
  const next = readyRows().slice(2).concat([
    { productId: '3900000000000000001', manualAccounts: 2, manualEvidence: true, manualCountKnown: true, autoPullOnly: false, reviewFailed: false },
    { productId: '3900000000000000002', manualAccounts: 2, manualEvidence: true, manualCountKnown: true, autoPullOnly: false, reviewFailed: false },
  ]);
  const res = await wf.preparePlan({
    businessDate: '2026-10-17', planNumber: 1, runId: 'r123-offline', persistState: async () => {},
    openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: IDS30.slice(), attempted: [], cursor: { category: '全部', page: 1 } }),
    bindAccountsToAll: async () => { bindCalls++; return { ok: true, accountIds: wf.BUSINESS.boundAccounts.slice() }; },
    readMainTable: async () => next,
    awaitMainTableStable: async () => { stableCalls++; return { ok: true, rows: stableCalls === 2 ? late : (stableCalls === 1 ? readyRows() : next), stableReads: 2 }; },
    configurePlan: async () => { configureCalls++; return { ok: true, planName: '2026-10-17_千川乘方_12:00:00' }; },
    repairDraft: async args => {
      repairArgs = args;
      return { ok: true, mainRows: next, selectedCount: 30, progress: true };
    },
  });
  assert.equal(res.status, 'ready-awaiting-confirmation', JSON.stringify(res.reason || res.stage));
  assert.equal(configureCalls, 2, 'trusted parameters are configured again after the replacement');
  assert.equal(bindCalls, 2, 'the repaired batch is rebound');
  assert.equal(stableCalls >= 4, true, 'stable read is re-proven after rebind + reconfiguration');
  assert.deepEqual(repairArgs.removeIds.slice().sort(), IDS30.slice(0, 2).sort(), 'only the two late-failed rows are removed');
  assert.equal(repairArgs.requireNextPage, true);
  assert.equal(repairArgs.repairMode, 'partial-removal');
  assert.equal(res.frozen.productIds.length, 30);
  assert.equal(new Set(res.frozen.productIds).size, 30);
});

test('R123 a late UNKNOWN row still stops with zero removals and no reconfiguration', async () => {
  let configureCalls = 0, repairs = 0;
  const late = readyRows();
  late[5] = { productId: late[5].productId, manualAccounts: null, manualEvidence: false, autoPullOnly: false, reviewFailed: false, text: 'ID：' + late[5].productId };
  let stableCalls = 0;
  const res = await wf.preparePlan({
    businessDate: '2026-10-17', planNumber: 1, runId: 'r123-offline', persistState: async () => {},
    openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: IDS30.slice(), attempted: [], cursor: { category: '全部', page: 1 } }),
    bindAccountsToAll: async () => ({ ok: true, accountIds: wf.BUSINESS.boundAccounts.slice() }),
    readMainTable: async () => readyRows(),
    awaitMainTableStable: async () => { stableCalls++; return { ok: true, rows: stableCalls === 1 ? readyRows() : late, stableReads: 2 }; },
    configurePlan: async () => { configureCalls++; return { ok: true, planName: 'P' }; },
    repairDraft: async () => { repairs++; return { ok: true, mainRows: readyRows(), selectedCount: 30, progress: true }; },
  });
  assert.equal(res.status, 'stopped');
  assert.equal(res.stage, 'readiness-after-configuration');
  assert.equal(repairs, 0, 'unknown evidence never triggers removal');
  assert.equal(configureCalls, 1, 'no reconfiguration on an unknown row');
  assert.equal(res.frozen, undefined);
});

// ── 8b. whole-batch bind failure carries real evidence into repair ──────────
test('R123 all30 proven duplicate from a failed bind enters whole-batch repair with next-page proof', async () => {
  let repairs = 0, args = null;
  const rows = IDS30.map(productId => ({ productId, text: 'ID：' + productId + ' 商品与该抖音号已存在商品投放计划', manualAccounts: 0, manualEvidence: true, alreadyPlanned: true, reviewFailed: false }));
  let stableCalls = 0;
  const res = await wf.preparePlan({
    businessDate: '2026-10-17', planNumber: 1, runId: 'r123-offline', persistState: async () => {},
    requireRealDrivers: true, dayState: wf.newDayState('2026-10-17'),
    openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: IDS30.slice(), attempted: [], cursor: { category: '全部', page: 26 } }),
    bindAccountsToAll: async () => ({ ok: false, reason: 'account-anchor-no-usable-product', rows, failedIds: IDS30.slice() }),
    readMainTable: async () => rows,
    awaitMainTableStable: async () => { stableCalls++; return { ok: true, rows, stableReads: 2 }; },
    repairDraft: async x => { repairs++; args = x; return { ok: false, reason: 'offline-stop-after-proven-removal' }; },
    configurePlan: async () => { throw new Error('must not configure a fully duplicate batch'); },
  });
  assert.equal(repairs, 1);
  assert.equal(res.stage, 'repair');
  assert.equal(args.removeIds.length, 30);
  assert.equal(args.requireNextPage, true);
  assert.equal(args.repairMode, 'whole-batch-removal');
  assert.ok(stableCalls >= 1);
});

// ── 8c. the REAL bind driver returns rows/failedIds, not a bare anchor stop ─
test('R123 the real bind driver attaches verifiable rows and failedIds on failure', async () => {
  const ids = IDS30.slice();
  const baseRows = ids.map(productId => ({ productId, text: 'ID：' + productId, manualAccounts: 0, manualEvidence: true, manualCountKnown: true, autoPullOnly: false, reviewFailed: false }));
  let active = ids[0];
  const page = {
    url: () => 'https://qianchuan.jinritemai.com/uni-creation/overall-product-multi?aavid=' + wf.BUSINESS.accountId,
    evaluate: async (fn, arg) => {
      if (fn === rp.readMainTableInPage) return { ok: true, rows: baseRows };
      if (fn === rp.bindingDrawerSnapshotInPage) {
        return {
          ok: true, spinnerCount: 0, headerLabelDisabled: false,
          rows: [{ ids: ['79863866'], text: wf.ALREADY_PLANNED_MARK + ' 查看详情', checked: false, labelDisabled: true }],
          panelProductIds: ids, activeProductIds: [active], selectedCount: 0, totalCount: 30,
        };
      }
      if (fn === rp.selectBindingDrawerPanelInPage) { active = String(arg); return { clicked: true, id: String(arg) }; }
      if (fn === rp.guidanceActionInPage) return { present: false, unknown: null, roots: [] };
      return null;
    },
  };
  const driver = rp.createRealDrivers({
    page, managerPage: {}, context: {}, dayState: { lastSelected: [], cursor: { seenProductIds: [] } }, persist: async () => {},
    publishedIds: new Set(), attemptedSet: new Set(), hints: {}, accountId: wf.BUSINESS.accountId, opened: {}, projectRoot: __dirname,
    planNumber: 1, runId: 'offline', nativeScrollTimeoutMs: 60,
  });
  const res = await driver.bindAccountsToAll({ productIds: ids });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'account-anchor-no-usable-product');
  assert.equal(res.rows.length, 30, 'the real rows are returned, never swallowed');
  assert.equal(res.failedIds.length, 30, 'every explicitly duplicate row is named');
  assert.ok(res.rows.every(r => r.alreadyPlanned === true), 'the settled panel copy is carried per product');
  assert.equal(res.bindingEvidence.proven, true);
});

// ── 9. management readback: bounded refresh, exact match, new id ────────────
function mgmtDriver({ rowsBefore, rowsAfter, createPlanController, waitForCountSync, identity = wf.BUSINESS.accountId, reloads = 0 }) {
  let reads = 0, gotoCount = 0, reloadCount = 0, tabCount = 0;
  const managerPage = {
    goto: async () => { gotoCount++; },
    reload: async () => { reloadCount++; },
    evaluate: async (fn, arg) => {
      if (fn === rp.readManagementRowsInPage) { reads++; return reads === 1 ? rowsBefore : rowsAfter; }
      if (typeof fn === 'string') { tabCount++; return { clicked: true }; }
      if (fn && fn.name === 'readIdentity') return { accountId: identity, url: 'https://qianchuan.jinritemai.com/overall-prom?aavid=' + identity, hasSubTabs: true };
      throw new Error('unexpected management evaluate ' + (fn && fn.name));
    },
  };
  const driver = rp.createRealDrivers({
    page: null, managerPage, context: {}, dayState: {}, persist: async () => {}, publishedIds: new Set(),
    attemptedSet: new Set(), hints: {}, accountId: wf.BUSINESS.accountId, opened: {}, projectRoot: __dirname, planNumber: 1, runId: 'offline',
    readAccountInPage: function readIdentity() {}, clickSubTab: label => 'subtab:' + label,
    createPlanController, waitForCountSync, managementHydrateTimeoutMs: 200, successManagementReadTimeoutMs: 200, managementTabSettleTimeoutMs: 200, managementRowCompleteTimeoutMs: 200,
  });
  return { driver, stats: () => ({ reads, gotoCount, reloadCount, tabCount }) };
}
const PLAN_NAME = '2026-10-17_千川乘方_12:00:00';
const completeRow = (over = {}) => ({ planId: '1879276940967959', planName: PLAN_NAME, text: PLAN_NAME, productCount: 30, accountCount: 2, roi: 15, dailyBudget: 300, commissionIncluded: true, status: '投放中', ...over });
test('R123 stale SPA (46 rows, no same-name row) refreshes once, then 47-row exact new-id row succeeds', async () => {
  const h = mgmtDriver({ rowsBefore: { accountId: wf.BUSINESS.accountId, rowCount: 0, rows: [] }, rowsAfter: { accountId: wf.BUSINESS.accountId, rowCount: 1, rows: [completeRow()] } });
  const row = await h.driver.readManagementRow({ planName: PLAN_NAME, accountId: wf.BUSINESS.accountId });
  assert.equal(row.found, true); assert.equal(row.uniqueRow, true); assert.equal(row.refreshed, true);
  assert.equal(h.stats().reloadCount, 1, 'exactly one read-only refresh');
  assert.equal(h.stats().gotoCount, 1, 'no extra publish/reopen navigation');
  const outcome = wf.classifyPublishOutcome(row, { planName: PLAN_NAME, accountId: wf.BUSINESS.accountId, existingPlanIds: ['1879276940967958'], productsPerPlan: 30, roi: 15, dailyBudget: 300 });
  assert.equal(outcome.outcome, 'success');
  assert.equal(outcome.planId, '1879276940967959');
});

test('complete paused management row confirms publication but keeps the actual delivery status', () => {
  const accountId = wf.BUSINESS.accountId;
  const row = { found: true, uniqueRow: true, accountId, ...completeRow({ status: '已暂停', productCount: 5 }) };
  const expected = { planName: PLAN_NAME, accountId, existingPlanIds: [], productsPerPlan: 5, roi: 15, dailyBudget: 300 };
  assert.deepEqual(wf.classifyPublishOutcome(row, expected), {
    outcome: 'success', reason: null, planId: row.planId, status: '已暂停',
  });
  assert.equal(wf.classifyPublishOutcome({ ...row, dailyBudget: null }, expected).outcome, 'unknown');
  assert.equal(wf.classifyPublishOutcome({ ...row, status: '未投放' }, expected).outcome, 'unknown');
  assert.equal(wf.classifyPublishOutcome(row, { ...expected, existingPlanIds: [row.planId] }).outcome, 'unknown');
});

test('R123 refreshed row is still refused for old id / wrong shop / fuzzy name / missing field / other params', async () => {
  const cases = [
    ['old-id', completeRow({ planId: '1879276940967958' }), { existingPlanIds: ['1879276940967958'] }, 'plan-id-not-new'],
    ['wrong-shop', completeRow({ accountId: '9999999999999999' }), {}, 'account-identity-mismatch'],
    ['fuzzy-name', completeRow({ planName: PLAN_NAME + ' 副本' }), {}, 'plan-name-mismatch'],
    ['missing-field', completeRow({ dailyBudget: null }), {}, 'field-mismatch'],
    ['other-roi', completeRow({ roi: 12 }), {}, 'field-mismatch'],
    ['other-budget', completeRow({ dailyBudget: 301 }), {}, 'field-mismatch'],
    ['no-commission', completeRow({ commissionIncluded: false }), {}, 'field-mismatch'],
    ['count-29', completeRow({ productCount: 29 }), {}, 'field-mismatch'],
    ['account-0', completeRow({ accountCount: 0 }), {}, 'field-mismatch'],
  ];
  for (const [name, row, extra, reason] of cases) {
    const rb = { found: true, uniqueRow: true, accountId: wf.BUSINESS.accountId, ...row };
    if (name === 'wrong-shop') rb.accountId = row.accountId;
    const exp = { planName: PLAN_NAME, accountId: wf.BUSINESS.accountId, existingPlanIds: [], productsPerPlan: 30, roi: 15, dailyBudget: 300, ...extra };
    const out = wf.classifyPublishOutcome(rb, exp);
    assert.notEqual(out.outcome, 'success', name);
    assert.match(String(out.reason), new RegExp(reason), name + ' -> ' + out.reason);
  }
});

// ── 10. known cancel-confirm: unique enabled button, no force ───────────────
function drawerWithConfirm({ confirms = 1, copy = '确定要取消选择抖音号吗？ 不选择抖音号商品将无法正常进行投放，确定取消吗', disabled = false } = {}) {
  const drawer = El('div', { class: 'ovui-modal', text: '为商品添加抖音号' }, [El('button', { text: '取消' })]);
  if (confirms === 0) return drawer;
  const btns = [];
  for (let i = 0; i < confirms; i++) btns.push(El('button', { text: '确定', disabled }));
  const confirm = El('div', { class: 'ovui-modal', text: copy }, [
    El('button', { text: '再想想' }), ...btns,
  ]);
  return El('body-wrap', {}, [drawer, confirm]);
}
test('R123 cancel-confirm is copy-bound and clicks one enabled 确定; duplicates/drift/disabled stay zero-click', () => {
  const account = wf.BUSINESS.accountId;
  const loc = { pathname: '/uni-creation/overall-product-multi', search: '?aavid=' + account };
  const ok = makeCtx([drawerWithConfirm()], loc);
  const s = plain(ok.run(rp.accountDrawerCancelConfirmInPage, { mode: 'snapshot', accountId: account }));
  assert.equal(s.present, true); assert.equal(s.known, true); assert.equal(s.count, 1);
  assert.equal(plain(ok.run(rp.accountDrawerCancelConfirmInPage, { mode: 'step', accountId: account })).clicked, true);

  const two = makeCtx([drawerWithConfirm({ confirms: 2 })], loc);
  assert.equal(plain(two.run(rp.accountDrawerCancelConfirmInPage, { mode: 'snapshot', accountId: account })).known, true);
  assert.throws(() => two.run(rp.accountDrawerCancelConfirmInPage, { mode: 'step', accountId: account }), /cancel-confirm-button-not-unique/);

  const drift = makeCtx([drawerWithConfirm({ copy: '确定要取消选择抖音号吗？ 再想想' })], loc);
  assert.throws(() => drift.run(rp.accountDrawerCancelConfirmInPage, { mode: 'step', accountId: account }), /cancel-confirm-copy-drift/);

  const disabled = makeCtx([drawerWithConfirm({ disabled: true })], loc);
  assert.throws(() => disabled.run(rp.accountDrawerCancelConfirmInPage, { mode: 'step', accountId: account }), /cancel-confirm-button-not-enabled/);

  const wrongRoute = makeCtx([drawerWithConfirm()], { pathname: '/overall-prom', search: '?aavid=' + account });
  assert.throws(() => wrongRoute.run(rp.accountDrawerCancelConfirmInPage, { mode: 'snapshot', accountId: account }), /cancel-confirm-page-not-authorized/);
});

test('R123 driver closes the known cancel-confirm BEFORE re-opening the anchor (positive close proof)', async () => {
  const ids = IDS30.slice();
  const rows = ids.map((productId, i) => ({ productId, manualAccounts: i === 0 ? 2 : 0, manualEvidence: i === 0, autoPullOnly: false, reviewFailed: false }));
  const clicks = [];
  const state = { drawerClosed: false, confirmVisible: false };
  const page = {
    evaluate: async (fn, arg) => {
      if (fn === rp.readMainTableInPage) return { ok: true, rows };
      if (fn === rp.bindingDrawerSnapshotInPage) return state.drawerClosed ? { ok: false, reason: 'account-drawer-not-unique', count: 0 } : { ok: true, rows: [], panelProductIds: [], activeProductIds: [], selectedCount: null, totalCount: null };
      if (fn === rp.cancelAutoOpenedDrawerInPage) { clicks.push('cancel'); state.confirmVisible = true; return { cancelled: true }; }
      if (fn === rp.accountDrawerCancelConfirmInPage) {
        const mode = arg && arg.mode;
        if (mode === 'snapshot') return { present: state.confirmVisible, known: true, count: 1, drawerPresent: true };
        clicks.push('confirm'); state.confirmVisible = false; state.drawerClosed = true; return { clicked: true };
      }
      if (fn === rp.openAnchorManagementInPage) { clicks.push('open'); return { ok: false }; }
      return null;
    },
  };
  const driver = rp.createRealDrivers({
    page, managerPage: {}, context: {}, dayState: { lastSelected: [], cursor: { seenProductIds: [] } }, persist: async () => {},
    publishedIds: new Set(), attemptedSet: new Set(), hints: {}, accountId: wf.BUSINESS.accountId, opened: {}, projectRoot: __dirname,
    planNumber: 1, runId: 'offline', nativeScrollTimeoutMs: 100, cancelConfirmHandling: true,
  });
  const res = await driver.bindAccountsToAll({ productIds: ids });
  assert.equal(res.ok, false);
  assert.deepEqual(clicks, ['cancel', 'confirm', 'open'], 'cancel -> confirm -> proven close -> open');
  assert.equal(state.drawerClosed, true);
});

// ── 11. binding failure info enters the prepare/repair contract ─────────────
test('R123 bind failure ids + actual rows reach repairDraft without weakening removal evidence', async () => {
  let repairArgs = null;
  const late = readyRows(); late[4].manualAccounts = 0; late[4].manualEvidence = true;
  let stableCalls = 0;
  const res = await wf.preparePlan({
    businessDate: '2026-10-17', planNumber: 1, runId: 'r123-offline', persistState: async () => {},
    openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: IDS30.slice(), attempted: [], cursor: { category: '全部', page: 1 } }),
    bindAccountsToAll: async () => ({ ok: true, accountIds: wf.BUSINESS.boundAccounts.slice(), failedIds: [IDS30[4]], rows: late }),
    readMainTable: async () => late,
    awaitMainTableStable: async () => { stableCalls++; return { ok: true, rows: late, stableReads: 2 }; },
    repairDraft: async args => { repairArgs = args; return { ok: false, reason: 'offline-stop' }; },
    configurePlan: async () => ({ ok: true, planName: 'P' }),
  });
  assert.equal(res.status, 'stopped');
  assert.equal(res.stage, 'repair');
  assert.deepEqual(repairArgs.failedIds, [IDS30[4]]);
  assert.ok(Array.isArray(repairArgs.bindingRows));
  assert.equal(repairArgs.repairMode, 'partial-removal');
  assert.equal(repairArgs.requireNextPage, true);
  assert.deepEqual(repairArgs.removeIds, [IDS30[4]]);
  assert.ok(stableCalls >= 1);
});

// ── 12. hover-only duplicate tooltip: attributable, per account, fail-closed ─
// The REAL copy lives in a floating tooltip that appears only after the disabled
// ovui checkbox label is hovered. The fixture is a real (offline) DOM; the driver
// chain and the in-page callback are the production ones.
const A1 = '79863866', A2 = '9zmao_fushi';
function tooltipFixture(ids) {
  const panels = ids.map(id => El('div', { class: 'panel', attrs: { id } }));
  const table = El('table', {});
  const tooltip = El('div', { class: 'ovui-tooltip', attrs: { role: 'tooltip' }, text: '', rect: [0, 0] });
  const root = El('div', { class: 'ovui-modal', text: '为商品添加抖音号' }, [...panels, table]);
  const dom = makeCtx([root, tooltip], { pathname: '/uni-creation/overall-product-multi', search: '?aavid=' + wf.BUSINESS.accountId });
  const state = { active: ids[0], accounts: {}, mode: 'duplicate', residual: false, hovered: false };
  const rebuild = () => {
    for (const p of panels) p.className = 'panel';
    const active = panels.find(p => p.getAttribute('id') === state.active);
    if (active) active.className = 'panel active';
    table.__kids = [];
    for (const acct of (state.accounts[state.active] || [])) {
      const box = El('input', { attrs: { type: 'checkbox' }, rect: [16, 16] });
      const label = El('label', { class: 'ovui-checkbox ovui-checkbox--disabled' }, [box]);
      label.addEventListener('mouseover', () => {
        state.hovered = true;
        tooltip.__rect = [200, 40];
        tooltip.__text = state.mode === 'unknown' ? '该抖音号暂不可用' : '商品与该抖音号已存在商品投放计划 查看详情';
      });
      const hide = () => { state.hovered = false; tooltip.__rect = [0, 0]; };
      label.addEventListener('mouseout', hide);
      label.addEventListener('mouseleave', hide);
      const row = El('tr', {}, [El('td', { text: 'ID：' + acct }), El('td', {}, [label])]);
      row.parent = table; table.__kids.push(row);
    }
    const shown = state.residual || state.hovered;
    tooltip.__rect = shown ? [200, 40] : [0, 0];
    if (shown) tooltip.__text = state.mode === 'unknown' ? '该抖音号暂不可用' : '商品与该抖音号已存在商品投放计划 查看详情';
  };
  return { dom, state, rebuild };
}
function tooltipPage(ids, opt = {}) {
  const fx = tooltipFixture(ids);
  let active = opt.initialActive || ids[0];
  const accountsFor = id => (opt.twoRow === id ? [A1, A2] : [A1]);
  const page = {
    url: () => 'https://qianchuan.jinritemai.com/uni-creation/overall-product-multi?aavid=' + wf.BUSINESS.accountId,
    evaluate: async (fn, arg) => {
      if (fn === rp.readMainTableInPage) return { ok: true, rows: ids.map(productId => ({ productId, text: 'ID：' + productId, manualAccounts: 0, manualEvidence: true, manualCountKnown: true, autoPullOnly: false, reviewFailed: false })) };
      if (fn === rp.bindingDrawerSnapshotInPage) return {
        ok: true, spinnerCount: 0, panelProductIds: ids.slice(), activeProductIds: [active], selectedCount: 0, totalCount: 30, rowSignature: 'sig',
        headerLabelDisabled: true, rows: accountsFor(active).map(a => ({ ids: [a], checked: false, labelDisabled: opt.usable === active ? false : true })),
      };
      if (fn === rp.selectBindingDrawerPanelInPage) { active = String(arg); fx.state.hovered = false; if (opt.driftAfterSelect === active) active = ids[0]; return { clicked: true, id: String(arg) }; }
      if (fn === rp.bindingRowTooltipInPage) {
        fx.state.active = active;
        fx.state.accounts[active] = accountsFor(active);
        fx.state.mode = (opt.unknownTooltip === active || opt.unknownTooltip === '*') ? 'unknown' : 'duplicate';
        fx.state.residual = opt.residual === active;
        fx.rebuild();
        return fx.dom.run(rp.bindingRowTooltipInPage, arg);
      }
      if (fn === rp.guidanceActionInPage) return { present: false, unknown: null, roots: [] };
      if (fn === rp.openAnchorManagementInPage) return { ok: false };
      throw new Error('Unexpected ' + fn.name);
    },
  };
  return page;
}
function tooltipDriver(ids, opt) {
  return rp.createRealDrivers({
    page: tooltipPage(ids, opt), managerPage: {}, context: {}, dayState: { lastSelected: [], cursor: { seenProductIds: [] } }, persist: async () => {},
    publishedIds: new Set(), attemptedSet: new Set(), hints: {}, accountId: wf.BUSINESS.accountId, opened: {}, projectRoot: __dirname,
    planNumber: 1, runId: 'offline', nativeScrollTimeoutMs: 80, cancelConfirmHandling: true,
  });
}
test('R125 hover tooltip on every account row of all 30 panels proves a real whole-batch duplicate', async () => {
  const ids = IDS30.slice();
  const res = await tooltipDriver(ids, { twoRow: ids[4] }).bindAccountsToAll({ productIds: ids });
  assert.equal(res.ok, false);
  assert.equal(res.duplicateProven, true, JSON.stringify(res.reason));
  assert.equal(res.rows.length, 30);
  assert.equal(res.failedIds.length, 30);
  assert.ok(res.rows.every(r => r.alreadyPlanned === true), 'each product carries its own hover proof');
  assert.ok(res.rows[4].text.includes(wf.ALREADY_PLANNED_MARK));
  assert.equal(res.bindingEvidence.proven, true);
});
test('a binding drawer opened on the middle product checks the complete batch', async () => {
  const ids = IDS30.slice(0, 3);
  const res = await tooltipDriver(ids, { initialActive: ids[1] }).bindAccountsToAll({
    productIds: ids, catalogExhaustedPartial: true,
  });
  assert.equal(res.duplicateProven, true, res.reason);
  assert.deepEqual(res.failedIds, ids);
});
test('R125 unknown hover / residual tooltip never forge alreadyPlanned; full-gray still batch-rotates; usable voids exhaust', async () => {
  // 2026-11-22 用户纠正：乘方可选不可绑 —— hover 文案不是整批轮转前提；穷举置灰即可换批。
  // usable 账号出现则不得宣称「整批不可绑穷尽」。
  {
    const ids = IDS30.slice();
    const res = await tooltipDriver(ids, { unknownTooltip: IDS30[3] }).bindAccountsToAll({ productIds: ids });
    assert.equal(res.ok, false);
    assert.notEqual(res.duplicateProven, true);
    const badRow = res.rows.find(r => String(r.productId) === String(IDS30[3]));
    assert.notEqual(badRow.alreadyPlanned, true, 'unknown hover must not forge alreadyPlanned');
    assert.equal(res.batchUnbindableExhausted, true, 'full-gray exhaust still rotates the batch');
    assert.equal(res.failedIds.length, 30);
  }
  {
    const ids = IDS30.slice();
    const res = await tooltipDriver(ids, { residual: IDS30[5] }).bindAccountsToAll({ productIds: ids });
    assert.equal(res.ok, false);
    assert.notEqual(res.duplicateProven, true);
    assert.notEqual((res.rows.find(r => String(r.productId) === String(IDS30[5])) || {}).alreadyPlanned, true);
    assert.equal(res.batchUnbindableExhausted, true);
  }
  {
    const ids = IDS30.slice();
    const res = await tooltipDriver(ids, { usable: IDS30[7] }).bindAccountsToAll({ productIds: ids });
    assert.equal(res.ok, false);
    assert.notEqual(res.batchUnbindableExhausted, true, 'a usable account voids whole-batch unbindable exhaust');
  }
});

// ── 12b. stable main-table read must not drop the binder's hover proof ───────
test('R125 a fresh stable read without the tooltip text still repairs the hover-proven batch', async () => {
  const ids = IDS30.slice();
  let repairArgs = null;
  const bindingRows = ids.map(productId => ({ productId, text: 'ID：' + productId + ' ' + wf.ALREADY_PLANNED_MARK, manualAccounts: 0, manualEvidence: true, alreadyPlanned: true, duplicateEvidence: 'hover-tooltip' }));
  const fresh = ids.map(productId => ({ productId, text: 'ID：' + productId, manualAccounts: 0, manualEvidence: true, manualCountKnown: true }));
  const res = await wf.preparePlan({
    requireRealDrivers: true, businessDate: '2026-10-17', planNumber: 1, runId: 'r125-merge', persistState: async () => {},
    dayState: wf.newDayState('2026-10-17'), catalogRemainingIds: [],
    openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: ids, attempted: [], cursor: { category: '全部', page: 26 } }),
    bindAccountsToAll: async () => ({ ok: false, reason: 'account-anchor-no-usable-product', rows: bindingRows, failedIds: ids, duplicateProven: true }),
    readMainTable: async () => fresh,
    awaitMainTableStable: async () => ({ ok: true, rows: fresh, stableReads: 3 }),
    repairDraft: async args => { repairArgs = args; return { ok: false, reason: 'offline-stop-after-proven-removal' }; },
    configurePlan: async () => { throw new Error('must not configure a duplicate batch'); },
  });
  assert.equal(res.stage, 'repair', JSON.stringify(res.reason));
  assert.equal(repairArgs.removeIds.length, 30);
  assert.equal(repairArgs.provenDuplicateIds.length, 30, 'the explicit proof is handed to repair');
  assert.equal(repairArgs.repairMode, 'whole-batch-removal');
});

// ── 12c. 乘方可选不可绑：穷举置灰整批轮转（用户 2026-11-22，非联盟自动投）────
test('R125 chengfang selectable-but-unbindable batch rotates without hover alreadyPlanned copy', async () => {
  const ids = IDS30.slice();
  let repairArgs = null;
  // Main-table shape seen live: 「手动添加抖音号 自动拉取 0 个」with null manualAccounts from an
  // outdated reader; binder proves every panel gray via batchUnbindableExhausted.
  const fresh = ids.map(productId => ({
    productId,
    text: '商品 ID：' + productId + ' 手动添加抖音号 自动拉取 0 个',
    manualAccounts: null,
    manualEvidence: false,
    manualCountKnown: false,
    autoPullOnly: false,
  }));
  const bindingRows = ids.map(productId => ({
    productId,
    text: fresh.find(r => r.productId === productId).text,
    unbindableExhausted: true,
    autoPullOnly: true,
    manualAccounts: 0,
    manualEvidence: false,
    manualCountKnown: true,
    duplicateEvidence: 'panel-unbindable-exhausted',
  }));
  const res = await wf.preparePlan({
    requireRealDrivers: true, businessDate: '2026-11-22', planNumber: 1, runId: 'r125-unbindable', persistState: async () => {},
    dayState: wf.newDayState('2026-11-22'), catalogRemainingIds: ids.map((_, i) => '90000000000000' + String(i).padStart(4, '0')),
    openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: ids, attempted: [], cursor: { category: '全部', page: 3 } }),
    bindAccountsToAll: async () => ({
      ok: false, reason: 'account-anchor-no-usable-product', rows: bindingRows, failedIds: ids.slice(),
      batchUnbindableExhausted: true, duplicateProven: false,
    }),
    readMainTable: async () => fresh,
    awaitMainTableStable: async () => ({ ok: true, rows: fresh, stableReads: 2 }),
    repairDraft: async args => { repairArgs = args; return { ok: false, reason: 'offline-stop-after-proven-removal' }; },
    configurePlan: async () => { throw new Error('must not configure an unbindable batch'); },
  });
  assert.equal(res.stage, 'repair', JSON.stringify(res.reason));
  assert.equal(repairArgs.removeIds.length, 30);
  assert.equal(repairArgs.repairMode, 'whole-batch-removal');
  assert.equal(repairArgs.requireNextPage, true);
});

test('R125 parseMainTableRow treats 自动拉取 N 个 without 预估 as autoPullOnly', () => {
  const p = wf.parseMainTableRow('秋冬外套 ID：385000000000000002 店铺新品 手动添加抖音号 自动拉取 0 个');
  assert.equal(p.autoPullOnly, true);
  assert.equal(p.manualAccounts, 0);
  assert.equal(p.manualCountKnown, true);
});

test('rebinding mismatch repairs exact zero rows, keeps bound rows and stops on unknown rows', async () => {
  const firstIds = IDS30.slice();
  const nextIds = firstIds.map((_, i) => '90000000000000' + String(i).padStart(4, '0'));
  const zeroRows = ids => ids.map(productId => ({
    productId, text: '商品 ID：' + productId + ' 手动添加抖音号 自动拉取 0 个',
  }));
  for (const readback of ['zero', 'mixed', 'unknown']) {
    let binds = 0;
    const repairs = [];
    const replacement = zeroRows(nextIds);
    if (readback === 'mixed') replacement[0].text = '商品 ID：' + nextIds[0] + ' 1个抖音号 管理手动添加抖音号';
    if (readback === 'unknown') replacement[0].text = '商品 ID：' + nextIds[0] + ' 手动添加抖音号';
    const read = () => repairs.length ? replacement : zeroRows(firstIds).map(row => ({
      ...row, manualAccounts: 0, manualCountKnown: true, autoPullOnly: true,
    }));
    const res = await wf.preparePlan({
      requireRealDrivers: true, businessDate: '2026-11-23', planNumber: 1, runId: 'offline-rebind-mismatch',
      dayState: wf.newDayState('2026-11-23'), persistState: async () => {},
      openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
      browseProducts: async () => ({ ok: true, selectedIds: firstIds, attempted: [], cursor: { category: '全部', page: 3 } }),
      bindAccountsToAll: async () => ++binds === 1 ? { ok: true }
        : { ok: false, reason: 'manual-account-bind-readback-does-not-match-recorded-outcome' },
      readMainTable: async () => read(),
      awaitMainTableStable: async () => ({ ok: true, rows: read(), stableReads: 2 }),
      repairDraft: async args => {
        repairs.push(args);
        return repairs.length === 1 ? { ok: true, mainRows: replacement, selectedCount: 30, progress: true }
          : { ok: false, reason: 'offline-stop-after-second-rotation' };
      },
      configurePlan: async () => { throw new Error('must not configure an unbindable batch'); },
    });
    if (readback === 'unknown') {
      assert.equal(res.reason, 'manual-account-bind-readback-does-not-match-recorded-outcome');
      assert.equal(repairs.length, 1);
    } else {
      assert.equal(res.reason, 'offline-stop-after-second-rotation');
      assert.deepEqual(repairs[1].removeIds, readback === 'mixed' ? nextIds.slice(1) : nextIds);
      assert.equal(repairs[1].requireNextPage, true);
    }
  }
});

// ── 13. repair ordering: close the drawer BEFORE the first removal ───────────
function repairPage({ drawer = false, confirmKnown = true, rows = null, supported = true } = {}) {
  const calls = [];
  const state = { drawer, confirm: false };
  const page = {
    url: () => 'https://qianchuan.jinritemai.com/uni-creation/overall-product-multi?aavid=' + wf.BUSINESS.accountId,
    evaluate: async (fn, arg) => {
      if (fn === rp.readMainTableInPage) return { ok: true, rows: rows || [{ productId: IDS30[0], text: 'ID：' + IDS30[0], reviewFailed: true, manualAccounts: 1, manualEvidence: true }] };
      if (!supported && (fn === rp.bindingDrawerSnapshotInPage || fn === rp.cancelAutoOpenedDrawerInPage || fn === rp.accountDrawerCancelConfirmInPage || fn === rp.bindingOverlaySnapshotInPage)) throw new Error('Unexpected ' + fn.name);
      if (fn === rp.bindingDrawerSnapshotInPage) return state.drawer ? { ok: true, rows: [], count: 1 } : { ok: false, count: 0 };
      if (fn === rp.cancelAutoOpenedDrawerInPage) { calls.push('cancel'); state.confirm = true; return { cancelled: true }; }
      if (fn === rp.accountDrawerCancelConfirmInPage) {
        if (arg.mode === 'snapshot') return { present: state.confirm, known: confirmKnown, count: state.confirm ? 1 : 0, drawerPresent: state.drawer };
        calls.push('confirm'); state.confirm = false; state.drawer = false; return { clicked: true };
      }
      if (fn === rp.bindingOverlaySnapshotInPage) return { accountDrawerCount: state.drawer ? 1 : 0, blockingOverlayPresent: state.confirm };
      if (fn === rp.removeNativeCardInPage) { calls.push('remove'); throw new Error('ROOT_END_AFTER_FIRST_REMOVAL'); }
      throw new Error('Unexpected ' + fn.name);
    },
  };
  return { page, calls, state };
}
function repairDriver(page, extra = {}) {
  return rp.createRealDrivers({
    page, managerPage: {}, context: {}, dayState: { lastSelected: [IDS30[0]], cursor: { category: '全部', page: 5 } }, persist: async () => {},
    publishedIds: new Set(), attemptedSet: new Set(), hints: {}, accountId: wf.BUSINESS.accountId, opened: {}, projectRoot: __dirname,
    planNumber: 1, runId: 'r125-offline', cancelConfirmHandling: true, nativeScrollTimeoutMs: 80, ...extra,
  });
}
test('R125 repair closes the open drawer (cancel -> confirm -> proven closed) before the first removal', async () => {
  const h = repairPage({ drawer: true });
  const drv = repairDriver(h.page);
  const result = await drv.repairDraft({ removeIds: [IDS30[0]], backfillCount: 1, repairMode: 'partial-removal' });
  assert.deepEqual(result, { ok: false, reason: 'repair-draft-remove-click-failed:ROOT_END_AFTER_FIRST_REMOVAL' });
  assert.deepEqual(h.calls, ['cancel', 'confirm', 'remove']);
  assert.equal(h.state.drawer, false);
  assert.equal(h.state.confirm, false);
});
test('R125 an unknown cancel-confirm leaves the drawer open and performs zero removals', async () => {
  const h = repairPage({ drawer: true, confirmKnown: false });
  const res = await repairDriver(h.page).repairDraft({ removeIds: [IDS30[0]], backfillCount: 1, repairMode: 'partial-removal' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'draft-removal-cancel-confirm-unknown');
  assert.deepEqual(h.calls, ['cancel'], 'never clicks an unproven confirm and never removes');
});
test('R125 no drawer initially: proof still runs and the legacy path keeps removing', async () => {
  const h = repairPage({ drawer: false });
  const result = await repairDriver(h.page).repairDraft({ removeIds: [IDS30[0]], backfillCount: 1, repairMode: 'partial-removal' });
  assert.deepEqual(result, { ok: false, reason: 'repair-draft-remove-click-failed:ROOT_END_AFTER_FIRST_REMOVAL' });
  assert.deepEqual(h.calls, ['remove'], 'no cancel on a drawer-less page');
});
test('R125 a page without the drawer census keeps the pre-R125 path (no unknown evaluate regression)', async () => {
  const h = repairPage({ drawer: false, supported: false });
  const result = await repairDriver(h.page).repairDraft({ removeIds: [IDS30[0]], backfillCount: 1, repairMode: 'partial-removal' });
  assert.deepEqual(result, { ok: false, reason: 'repair-draft-remove-click-failed:ROOT_END_AFTER_FIRST_REMOVAL' });
  assert.deepEqual(h.calls, ['remove']);
});
test('R125 repair accepts a hover-proven duplicate id even when the fresh row has no manual evidence', async () => {
  const rows = [{ productId: IDS30[0], text: 'ID：' + IDS30[0], manualAccounts: null, manualEvidence: false, manualCountKnown: false }];
  const h = repairPage({ drawer: false, rows });
  const result = await repairDriver(h.page).repairDraft({ removeIds: [IDS30[0]], backfillCount: 1, repairMode: 'partial-removal', provenDuplicateIds: [IDS30[0]] });
  assert.deepEqual(result, { ok: false, reason: 'repair-draft-remove-click-failed:ROOT_END_AFTER_FIRST_REMOVAL' });
  assert.deepEqual(h.calls, ['remove']);

  const h2 = repairPage({ drawer: false, rows });
  const res = await repairDriver(h2.page).repairDraft({ removeIds: [IDS30[0]], backfillCount: 1, repairMode: 'partial-removal' });
  assert.equal(res.ok, false);
  assert.match(res.reason, /removal-lacks-explicit-current-row-evidence/);
  assert.deepEqual(h2.calls, [], 'without the proof nothing is removed');
});

// ── 14. S126: production drawer-contract exceptions must fail closed ─────────
test('R126 a production drawer census read exception is never treated as a legacy fake', async () => {
  const h = repairPage({ drawer: false, supported: false });
  const res = await repairDriver(h.page, { requireDrawerStability: true })
    .repairDraft({ removeIds: [IDS30[0]], backfillCount: 1, repairMode: 'partial-removal' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'account-drawer-census-unreadable-before-draft-removal');
  assert.deepEqual(h.calls, [], 'an unreadable production census performs zero removals');
});
test('R126 a production unknown authorization URL never defaults to allow', async () => {
  const h = repairPage({ drawer: false });
  h.page.url = () => { throw new Error('url unavailable'); };
  const res = await repairDriver(h.page, { requireDrawerStability: true })
    .repairDraft({ removeIds: [IDS30[0]], backfillCount: 1, repairMode: 'partial-removal' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'draft-removal-page-not-authorized');
  assert.deepEqual(h.calls, [], 'an unknown production URL performs zero removals');
});

// ── 15. S127: legacy attempts stores that legitimately omit unused optional maps ─
// The guard store requires `consumed`; `finalConsumed` / `reopenConsumed` are optional and an
// existing legacy file may simply not contain them. The pre-initial policy-cancel proof must
// read an ABSENT optional map as empty (never rewrite it into the source), while null / array /
// scalar optional values and a missing required `consumed` stay malformed.
const S127fs = require('node:fs');
const S127os = require('node:os');
const S127path = require('node:path');
const S127_CANCEL = 'scheduled-policy-drift-before-initial:policy-disabled-or-not-autoconfirmed';
const S127_SHOP = '敏敏高定私服';
const S127_ACCOUNT = '1696626252631053';
const S127_DATE = '2026-10-17';

function s127HistoryRecord(planNumber, status) {
  return { status: status || 'success', businessDate: '2026-10-16', planNumber,
    runId: 'plan-scheduler-2026-10-16-0123456789abcdef', manifestHash: 'ab'.repeat(32) };
}
function s127Store() {
  const store = { consumed: {}, finalConsumed: {} };
  for (let i = 1; i <= 19; i += 1) {
    store.consumed['closed-' + i] = s127HistoryRecord(i);
    store.finalConsumed['closed-' + i] = s127HistoryRecord(i);
  }
  return store;
}
function s127State() {
  const state = wf.newDayState(S127_DATE);
  state.active = { status: 'preparation-stopped', planNumber: 1, reason: S127_CANCEL,
    businessDate: S127_DATE, shop: S127_SHOP, accountId: S127_ACCOUNT };
  return state;
}
function s127WithFiles(mutateStore, fn) {
  const dir = S127fs.mkdtempSync(S127path.join(S127os.tmpdir(), 'r127-legacy-'));
  const stateFile = S127path.join(dir, 'plan-publisher-state.json');
  const attemptsFile = S127path.join(dir, 'plan-publication-attempts.json');
  const store = s127Store();
  mutateStore(store);
  S127fs.writeFileSync(stateFile, JSON.stringify(s127State(), null, 2));
  S127fs.writeFileSync(attemptsFile, JSON.stringify(store, null, 2));
  try { return fn(stateFile, attemptsFile); } finally { S127fs.rmSync(dir, { recursive: true, force: true }); }
}

test('R127 absent optional attempts maps prove zero reuse read-only; historical records and source bytes stay intact', () => {
  for (const mode of ['reopen-omitted-with-history', 'both-optional-omitted', 'all-three-empty-maps']) {
    s127WithFiles((store) => {
      if (mode !== 'all-three-empty-maps') delete store.reopenConsumed;
      if (mode === 'both-optional-omitted') delete store.finalConsumed;
      if (mode === 'all-three-empty-maps') { store.consumed = {}; store.finalConsumed = {}; store.reopenConsumed = {}; }
    }, (stateFile, attemptsFile) => {
      const before = S127fs.readFileSync(attemptsFile, 'utf8');
      const res = rp.provePreInitialPolicyCancelState(stateFile, attemptsFile, S127_DATE,
        { planNumber: 1, shop: S127_SHOP, accountId: S127_ACCOUNT });
      assert.equal(res.ok, true, mode + ': ' + JSON.stringify(res));
      assert.equal(res.proof.method, 'pre-initial-policy-cancel');
      assert.deepEqual(res.proof.zeroConsumptionProof, {
        initialConsumptions: 0, finalConsumptions: 0, reopenConsumptions: 0,
        manualUnresolved: 0, plansContainsNumber: false, confirmationConsumptionsRecorded: false,
      });
      assert.equal(res.proof.sourceHash, rp.preOpenSourceHash(S127fs.readFileSync(stateFile, 'utf8'), before));
      assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(before), 'reopenConsumed'),
        mode === 'both-optional-omitted' ? false : mode === 'all-three-empty-maps', mode + ': absent stays absent');
      assert.equal(S127fs.readFileSync(attemptsFile, 'utf8'), before, mode + ': proof never rewrites the attempts source');
      if (mode === 'reopen-omitted-with-history') {
        assert.equal(Object.keys(JSON.parse(before).consumed).length, 19);
        assert.equal(Object.keys(JSON.parse(before).finalConsumed).length, 19);
      }
    });
  }
});

test('R127 null/array/scalar optional maps and missing/invalid required consumed stay malformed', () => {
  const bad = [
    ['reopen null', s => { s.reopenConsumed = null; }],
    ['reopen array', s => { s.reopenConsumed = []; }],
    ['reopen scalar', s => { s.reopenConsumed = 'bad'; }],
    ['reopen number', s => { s.reopenConsumed = 7; }],
    ['final null', s => { s.finalConsumed = null; }],
    ['final array', s => { s.finalConsumed = []; }],
    ['final scalar', s => { s.finalConsumed = 'bad'; }],
    ['consumed missing', s => { delete s.consumed; }],
    ['consumed null', s => { s.consumed = null; }],
    ['consumed array', s => { s.consumed = []; }],
    ['consumed scalar', s => { s.consumed = 'bad'; }],
    ['today record in consumed', s => { s.consumed.today = { status: 'unknown', businessDate: S127_DATE, planNumber: 1 }; }],
    ['today record in finalConsumed', s => { s.finalConsumed.today = { status: 'pending', businessDate: S127_DATE, planNumber: 1 }; }],
    ['malformed historical record', s => { s.consumed.broken = { status: 'nope', businessDate: '2026-10-16', planNumber: 1 }; }],
  ];
  for (const [name, mutate] of bad) {
    s127WithFiles(mutate, (stateFile, attemptsFile) => {
      const before = S127fs.readFileSync(attemptsFile, 'utf8');
      const res = rp.provePreInitialPolicyCancelState(stateFile, attemptsFile, S127_DATE,
        { planNumber: 1, shop: S127_SHOP, accountId: S127_ACCOUNT });
      assert.equal(res.ok, false, name + ': ' + JSON.stringify(res));
      assert.match(String(res.reason), /^(policy-cancel-attempts-malformed|policy-cancel-attempt-record-(malformed|for-date))$/, name);
      assert.equal(S127fs.readFileSync(attemptsFile, 'utf8'), before, name + ': rejected proof never rewrites the source');
    });
  }
});

// ── 15. R128 panel-navigation target-stop diagnostic ───────────────────────
// The real failure exit `batch-result-panel-target-not-verified` used to return only a reason.
// These cases drive the ACTUAL createRealDrivers().bindAccountsToAll through both entry modes
// (known-partial notice + no-result-modal all-success) and assert the attached diag is the one
// from the LAST fresh read (numeric only, null when no snapshot could be read) while the stop,
// zero drawer commit and zero publish are unchanged.
const R128_IDS = IDS30.slice();
const R128_ANCHOR = R128_IDS[0];
const R128_FAIL = R128_IDS[1];
const R128_DIAG_UNKNOWN = {
  phase: 'panel-navigation', rowCount: 2, knownCheckedCount: 1,
  unknownStateCount: 1, selectedCount: 5, totalCount: 30,
};
function r128Page(mode, shape, ids = R128_IDS) {
  let active = R128_ANCHOR;
  const calls = { commit: 0, warning: 0, header: 0, batch: 0, removal: 0 };
  const rows = ids.map((productId, i) => ({
    productId, text: 'ID：' + productId, manualAccounts: i === 0 ? 1 : 0,
    manualEvidence: true, manualCountKnown: true, autoPullOnly: false,
    reviewFailed: false, alreadyPlanned: false,
  }));
  const proven = pid => ({
    ok: true, spinnerCount: 0, headerLabelDisabled: false,
    rows: [{ ids: [A1], checked: true, labelDisabled: false }],
    panelProductIds: ids.slice(), activeProductIds: [pid], selectedCount: 1, totalCount: 30,
  });
  // A "previous" panel stays fully proven; only the panel the batch navigated TO is broken.
  const failing = () => {
    if (shape === 'bound') return proven(active);
    if (shape === 'missing') return null;
    if (shape === 'gray' || shape === 'zero' || shape === 'zero-hidden-after-commit') return {
      ok: true, spinnerCount: 0, headerLabelDisabled: false,
      rows: [{ ids: [A1], checked: false, labelDisabled: shape === 'gray' }],
      panelProductIds: ids.slice(), activeProductIds: [active], selectedCount: 0, totalCount: 30,
    };
    // unknown row state + a footer that disagrees with the known checked count
    return {
      ok: true, spinnerCount: 0, headerLabelDisabled: false,
      rows: [{ ids: [A1], checked: true, labelDisabled: false }, { ids: [A2], checked: undefined, labelDisabled: false }],
      panelProductIds: ids.slice(), activeProductIds: [active], selectedCount: 5, totalCount: 30,
    };
  };
  const page = {
    url: () => 'https://qianchuan.jinritemai.com/uni-creation/overall-product-multi?aavid=' + wf.BUSINESS.accountId,
    evaluate: async (fn, arg) => {
      if (fn === rp.readMainTableInPage) return { ok: true, rows: (shape === 'bound' || shape === 'gray' || shape === 'zero' || shape === 'zero-hidden-after-commit') && calls.commit
        ? rows.map(r => r.productId === R128_FAIL && shape === 'zero-hidden-after-commit'
          ? { ...r, manualAccounts: null, manualEvidence: false, manualCountKnown: false }
          : { ...r, manualAccounts: r.productId === R128_FAIL && shape !== 'bound' ? 0 : 1 }) : rows };
      if (fn === rp.bindingDrawerSnapshotInPage) {
        if (shape === 'zero-hidden-after-commit' && calls.commit) return { ok: false, count: 0 };
        return active === R128_FAIL ? failing() : proven(active);
      }
      if (fn === rp.removeNativeCardInPage) { calls.removal++; throw new Error('ROOT_END_AFTER_FIRST_REMOVAL'); }
      if (fn === rp.accountDrawerCancelConfirmInPage) return { present: false, count: 0 };
      if (fn === rp.selectBindingDrawerPanelInPage) { active = String(arg); return { clicked: true, id: String(arg) }; }
      if (fn === rp.selectAllAccountsInPage) { calls.header++; return { clicked: true }; }
      if (fn === rp.applyBatchAccountsInPage) {
        if (mode === 'disabled') throw new Error('batch-apply-button-disabled');
        calls.batch++; return { clicked: true };
      }
      if (fn === rp.batchAddAllModalSnapshotInPage) return { modalCount: 1, productCount: ids.length - 1, accountCount: 1, drawerSettled: true };
      if (fn === rp.confirmBatchAddAllModalInPage) return { clicked: true };
      if (fn === rp.batchResultSnapshotInPage) return mode === 'partial'
        ? { present: true, known: true, settled: false }
        : { present: false, known: false, settled: false };
      if (fn === rp.closeKnownPartialResultInPage) return { closed: true };
      if (fn === rp.bindingOverlaySnapshotInPage) return { accountDrawerCount: shape === 'zero-hidden-after-commit' && calls.commit ? 0 : 1, blockingOverlayPresent: false };
      if (fn === rp.confirmBatchAccountsApplyInPage) { calls.commit++; return { clicked: true }; } // drawer 确定
      if (fn === rp.acceptPartialDraftWarningInPage) { calls.warning++; return { accepted: true }; }
      if (fn === rp.guidanceActionInPage) return { present: false, unknown: null, roots: [] };
      throw new Error('R128 unexpected ' + (fn && fn.name));
    },
  };
  const driver = () => rp.createRealDrivers({
    page, managerPage: {}, context: {}, dayState: { lastSelected: [], cursor: { seenProductIds: [] } }, persist: async () => {},
    publishedIds: new Set(), attemptedSet: new Set(), hints: {}, accountId: wf.BUSINESS.accountId, opened: {}, projectRoot: __dirname,
    planNumber: 1, runId: 'offline-r128', nativeScrollTimeoutMs: 60, cancelConfirmHandling: true,
  });
  return { driver, calls, rows };
}
test('R128 the real bind target stop carries the LAST fresh numeric diag (partial + no-modal full), zero drawer commit', async () => {
  const cases = [
    ['partial unknown-row', 'partial', 'unknown', R128_DIAG_UNKNOWN],
    ['no-modal full unknown-row', 'full', 'unknown', R128_DIAG_UNKNOWN],
    ['no-modal full unreadable snapshot', 'full', 'missing',
      { phase: 'panel-navigation', rowCount: null, knownCheckedCount: null, unknownStateCount: null, selectedCount: null, totalCount: null }],
  ];
  for (const [name, mode, shape, expected] of cases) {
    const fx = r128Page(mode, shape);
    const res = await fx.driver().bindAccountsToAll({ productIds: R128_IDS.slice() });
    assert.equal(res.ok, false, name + ': ' + JSON.stringify(res.reason));
    assert.equal(res.reason, 'batch-result-panel-target-not-verified', name + ': same fail-closed stop');
    assert.deepEqual(res.diag, expected, name + ': diag must be the LAST fresh read, never an earlier proven panel');
    assert.equal(Object.prototype.hasOwnProperty.call(res, 'duplicateProven'), false, name + ': a failed probe never becomes duplicate proof');
    assert.equal(res.rows.length, 30, name + ': the real rows still reach repair');
    assert.equal(fx.calls.commit, 0, name + ': zero drawer 确定 (no real publish path entered)');
    assert.equal(fx.calls.warning, 0, name + ': zero partial-warning accept');
    const raw = JSON.stringify(res.diag);
    assert.deepEqual(Object.keys(res.diag).sort(),
      ['knownCheckedCount', 'phase', 'rowCount', 'selectedCount', 'totalCount', 'unknownStateCount'], name + ': closed numeric whitelist only');
    assert.equal(raw.includes(A1), false, name + ': no account id');
    assert.equal(raw.includes(A2), false, name + ': no account id');
    assert.equal(raw.includes('ID：'), false, name + ': no row text');
    assert.equal(/https?:|\//.test(raw), false, name + ': no URL/path');
  }
});
test('a definite zero without a result modal is handed to draft repair after the other panels are verified', async () => {
  const fx = r128Page('full', 'zero');
  const res = await fx.driver().bindAccountsToAll({ productIds: R128_IDS.slice() });
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual(res.failedIds, [R128_FAIL]);
  assert.equal(fx.calls.commit, 1);
});
test('R128 that panel-navigation diag survives the real preparePlan stop and the scheduler packet verbatim', async () => {
  const fx = r128Page('full', 'unknown');
  const drv = fx.driver();
  let repairs = 0, configured = 0;
  const prep = await wf.preparePlan({
    requireRealDrivers: true, businessDate: '2026-10-17', planNumber: 1, runId: 'r128-prep', persistState: async () => {},
    dayState: wf.newDayState('2026-10-17'), catalogRemainingIds: [],
    openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: R128_IDS.slice(), attempted: [], cursor: { category: '全部', page: 26 } }),
    bindAccountsToAll: drv.bindAccountsToAll,
    readMainTable: drv.readMainTable,
    awaitMainTableStable: async () => ({ ok: true, rows: fx.rows, stableReads: 3 }),
    repairDraft: async () => { repairs++; return { ok: false, reason: 'offline-stop-after-diagnostic' }; },
    configurePlan: async () => { configured++; return { ok: true, planName: 'r128' }; },
  });
  assert.equal(prep.status, 'stopped', JSON.stringify(prep.reason));
  assert.equal(prep.stage, 'account-binding', 'the precise failing stage survives');
  assert.equal(prep.reason, 'batch-result-panel-target-not-verified', 'the original reason is not swallowed');
  assert.deepEqual(prep.bindingDiag, R128_DIAG_UNKNOWN, 'sanitizeBindingDiagnostic keeps exactly the numeric fields');
  assert.equal(repairs, 0, 'an unproven batch is never handed to repair');
  assert.equal(configured, 0, 'no configuration after a failed bind');
  const packet = rp.buildScheduledPreparationDiagnostic(prep);
  assert.equal(packet.stage, 'account-binding');
  assert.equal(packet.reason, 'batch-result-panel-target-not-verified', 'the scheduler packet keeps the exact fixed reason literal');
  assert.deepEqual(packet.binding, R128_DIAG_UNKNOWN);
  const serialized = JSON.stringify(packet);
  assert.equal(serialized.includes(A1), false);
  assert.equal(serialized.includes(A2), false);
  assert.equal(serialized.includes('ID：'), false);
  assert.equal(/https?:/.test(serialized), false);
  // The closed reason enum stays closed: only exact known literals pass, free text never does.
  assert.equal(rp.buildScheduledPreparationDiagnostic({ stage: 'account-binding', reason: 'sessionid=FAKE_SECRET' }).reason, 'other-preparation-stop');
  assert.equal(rp.buildScheduledPreparationDiagnostic({ stage: 'account-binding', reason: 'batch-result-panel-target-not-verified/../x' }).reason, 'other-preparation-stop');

  // scheduler pass-through: the same failure through the REAL scheduled entry logs the packet
  const r128fs = require('node:fs'), r128os = require('node:os'), r128path = require('node:path');
  const dir = r128fs.mkdtempSync(r128path.join(r128os.tmpdir(), 'r128-sched-'));
  const accountId = '1888123400000001', shopName = 'R128离线诊断透传店';
  const shopRow = { name: shopName, accountId, targetRoi: 17, dailyBudget: 300, enabled: true };
  const readAccountStub = () => {};
  const fakeOpened = {
    target: { evaluate: async fn => (fn === readAccountStub ? { accountId } : { clicked: true }) },
    context: { addInitScript: async () => {} }, browser: {},
  };
  const logs = [];
  const fx2 = r128Page('full', 'unknown');
  const drv2 = fx2.driver();
  const schedDriver = {
    openCreationPage: async () => ({ header: { originOk: true, accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: R128_IDS.slice(), attempted: [], cursor: { category: '全部', page: 26 } }),
    bindAccountsToAll: drv2.bindAccountsToAll,
    readMainTable: drv2.readMainTable,
    awaitMainTableStable: async () => ({ ok: true, rows: fx2.rows, stableReads: 3 }),
    repairDraft: async () => ({ ok: false, reason: 'offline-scheduler-stop' }),
    configurePlan: async () => ({ ok: true, planName: 'r128-scheduler' }),
    saveCookies: async () => ({ status: 'skipped' }),
  };
  let scheduled;
  try {
    scheduled = await rp.runScheduledPlan(
      { shop: shopName, accountId, boundAccounts: [A1], roi: 17, dailyBudget: 300 },
      {
        projectRoot: dir, stateRoot: dir, businessDate: '2026-10-17',
        nowMs: () => Date.parse('2026-10-17T06:00:00Z'),
        planNumber: 1, plansPerShopPerDay: 3, dailyBudget: 300, roi: 17, autoConfirm: true,
        policy: { enabled: true, autoConfirm: true, plansPerShopPerDay: 3, dailyBudget: 300 },
        loadConfig: () => ({ ready: true, config: { login: {}, shops: [shopRow] } }),
        onLog: (level, msg) => logs.push(level + ' ' + msg),
        readers: {
          openChengfangShop: async () => fakeOpened, readChengfangAccountInPage: readAccountStub,
          clickChengfangSubTab: () => () => ({ clicked: true }), closeBrowser: async () => {},
        },
        driversFactory: () => schedDriver,
      },
    );
  } finally {
    r128fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(scheduled && typeof scheduled === 'object', 'scheduled entry returned nothing');
  assert.equal(scheduled.reason, 'prepare-stopped:batch-result-panel-target-not-verified', 'the durable/result reason keeps the original literal: ' + JSON.stringify(scheduled.reason));
  assert.equal(scheduled.noAction, true);
  const diagLines = logs.filter(line => line.includes('scheduled-preparation-diagnostic '));
  assert.equal(diagLines.length, 1, 'exactly one sanitized packet is logged: ' + JSON.stringify(logs));
  const logged = JSON.parse(diagLines[0].slice(diagLines[0].indexOf('scheduled-preparation-diagnostic ') + 'scheduled-preparation-diagnostic '.length));
  assert.equal(logged.stage, 'account-binding');
  assert.equal(logged.reason, 'batch-result-panel-target-not-verified');
  assert.deepEqual(logged.binding, R128_DIAG_UNKNOWN);
  const all = logs.join('\n');
  assert.equal(all.includes(A1), false);
  assert.equal(all.includes(A2), false);
  assert.equal(all.includes('ID：'), false);
  assert.equal(fx2.calls.commit, 0, 'scheduler failure still performs zero drawer 确定');
});

test('catalog-end batches bind exactly their selected products, including a single product', async () => {
  for (const count of [1, 3]) {
    const ids = R128_IDS.slice(0, count);
    const fx = r128Page('full', 'zero', ids);
    const refused = await fx.driver().bindAccountsToAll({ productIds: ids });
    assert.equal(refused.reason, 'product-ids-not-exactly-30');
    assert.equal(fx.calls.commit, 0);
    const bound = await fx.driver().bindAccountsToAll({ productIds: ids, catalogExhaustedPartial: true });
    assert.equal(bound.ok, true, bound.reason);
    assert.equal(bound.productCount, count);
    assert.equal(fx.calls.commit, 1);
    assert.equal(fx.calls.batch, count === 1 ? 0 : 1);
    assert.deepEqual(bound.failedIds, count === 1 ? [] : [R128_FAIL]);
  }
});

test('a zero-selection retry scans from the start and only commits a small draft with last-page proof', async () => {
  const selectedRows = readyRows().slice(0, 3);
  const ids = selectedRows.map(r => r.productId);
  const targets = ['23000000'];
  const business = { ...wf.BUSINESS, shop: '合成店', accountId: '78000000', boundAccounts: null };
  for (const lastPageReached of [false, true]) {
    let scans = 0, commits = 0;
    let draft = selectedRows.map((row, i) => i === 0 ? { ...row, reviewFailed: true } : row);
    const result = await wf.preparePlan({
      business, businessDate: '2026-10-17', planNumber: 1, runId: 'catalog-end-offline',
      requireRealDrivers: true, persistState: async () => {},
      openCreationPage: async () => ({ header: { originOk: true, accountId: business.accountId, commissionOptionPresent: true } }),
      browseProducts: async request => {
        if (++scans === 1) return { ok: false, reason: 'below-20-last-page-not-reached', selectedIds: [] };
        assert.equal(request.allowAttemptedReuse, true);
        assert.equal(request.resetCursor, true);
        return { ok: false, reason: 'catalog-exhausted-or-safe-pagination-boundary', selectedIds: ids, lastPageReached };
      },
      commitPicker: async request => {
        commits++;
        assert.deepEqual(request, { baseSelectedCount: 0, expectedCapacity: 3, allowPartial: true });
        return { submitted: true };
      },
      bindAccountsToAll: async request => {
        assert.deepEqual(request, { productIds: ids, catalogExhaustedPartial: true });
        return { ok: true, rows: draft };
      },
      getResolvedBoundAccounts: () => targets,
      awaitMainTableStable: async request => {
        assert.equal(request.capacity, draft.length);
        return { ok: true, rows: draft, stableReads: 2 };
      },
      readMainTable: async () => draft,
      repairDraft: async request => {
        assert.equal(request.repairMode, 'remove-only-publish');
        assert.equal(request.backfillCount, 0);
        assert.deepEqual(request.removeIds, ids.slice(0, 1));
        draft = draft.slice(1);
        return { ok: true, mainRows: draft };
      },
      configurePlan: async () => ({ ok: true, planName: '2026-10-17_千川乘方_12:00:00' }),
    });
    assert.equal(scans, 2);
    assert.equal(commits, lastPageReached ? 1 : 0);
    if (lastPageReached) {
      assert.equal(result.status, 'ready-awaiting-confirmation', result.reason);
      assert.deepEqual(result.frozen.productIds, ids.slice(1));
      assert.deepEqual(result.frozen.boundAccounts, targets);
      assert.equal(result.frozen.productsPerPlan, 2);
    } else {
      assert.equal(result.reason, 'below-20-last-page-not-reached');
    }
  }
});

test('same-draft zero confirmed in the binder reaches removal even when the table hides the count', async () => {
  const ids = R128_IDS.slice(0, 3);
  const fixture = r128Page('full', 'zero-hidden-after-commit', ids);
  const drivers = fixture.driver();
  const bound = await drivers.bindAccountsToAll({ productIds: ids, catalogExhaustedPartial: true });
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.rows.find(row => row.productId === R128_FAIL).panelZeroConfirmed, true);
  const repaired = await drivers.repairDraft({ removeIds: [R128_FAIL], repairMode: 'remove-only-publish' });
  assert.match(repaired.reason, /ROOT_END_AFTER_FIRST_REMOVAL/);
  assert.equal(fixture.calls.removal, 1);
  const freshDriver = fixture.driver();
  const refused = await freshDriver.repairDraft({ removeIds: [R128_FAIL], repairMode: 'remove-only-publish' });
  assert.match(refused.reason, /^removal-lacks-explicit-current-row-evidence/);
  assert.equal(fixture.calls.removal, 1);
});

test('a catalog-end backfill can continue as a shorter exact batch after a rotation', async () => {
  const ids = IDS30.slice();
  const remaining = readyRows().slice(0, 2).map((row, index) => ({
    ...row, productId: '390000000000000000' + (index + 1),
  }));
  let draft = readyRows().map(row => ({ ...row, manualAccounts: 0, manualEvidence: false, autoPullOnly: true }));
  let binds = 0;
  const result = await wf.preparePlan({
    businessDate: '2026-10-17', planNumber: 1, runId: 'short-backfill-offline',
    requireRealDrivers: true, persistState: async () => {},
    openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
    browseProducts: async () => ({ ok: true, selectedIds: ids }),
    bindAccountsToAll: async request => {
      if (++binds === 1) assert.deepEqual(request.productIds, ids);
      else {
        assert.equal(request.catalogExhaustedPartial, true);
        assert.deepEqual(request.productIds, remaining.map(row => row.productId));
      }
      return { ok: true, rows: draft, accountIds: wf.BUSINESS.boundAccounts };
    },
    readMainTable: async () => draft,
    awaitMainTableStable: async request => {
      assert.equal(request.capacity, draft.length);
      return { ok: true, rows: draft, stableReads: 2 };
    },
    repairDraft: async request => {
      assert.equal(request.repairMode, 'whole-batch-removal');
      assert.equal(request.removeIds.length, 30);
      draft = remaining;
      return { ok: true, selectedCount: 2, mainRows: draft, catalogExhaustedPartial: true, lastPageReached: true };
    },
    configurePlan: async () => ({ ok: true, planName: '2026-10-17_千川乘方_12:00:00' }),
  });
  assert.equal(result.status, 'ready-awaiting-confirmation', result.reason);
  assert.equal(binds, 2);
  assert.deepEqual(result.frozen.productIds, remaining.map(row => row.productId));
});

test('a broken native cursor falls back to the independently checked all-products list with an empty picker', async () => {
  for (const hasSelection of [false, true]) {
    const calls = [];
    const phase = wf.preparePlan({
      businessDate: '2026-10-17', planNumber: 1, runId: 'native-fallback-offline',
      persistState: async () => {},
      openCreationPage: async () => ({ header: { originOk: true, accountId: wf.BUSINESS.accountId, commissionOptionPresent: true } }),
      browseProducts: async request => {
        calls.push(request.categories);
        if (calls.length === 1) {
          if (hasSelection) await request.onProgress({ lastSelected: IDS30.slice(0, 1) });
          throw new Error('native-catalog-anomaly:catalog-cursor-chain-broken');
        }
        assert.equal(request.resetCursor, true);
        assert.equal(request.allowAttemptedReuse, true);
        return { ok: true, selectedIds: IDS30 };
      },
      bindAccountsToAll: async () => ({ ok: true, accountIds: wf.BUSINESS.boundAccounts }),
      readMainTable: async () => readyRows(),
      configurePlan: async () => ({ ok: true, planName: '2026-10-17_千川乘方_12:00:00' }),
    });
    if (hasSelection) {
      await assert.rejects(phase, /catalog-cursor-chain-broken/);
      assert.equal(calls.length, 1);
    } else {
      const result = await phase;
      assert.equal(result.status, 'ready-awaiting-confirmation', result.reason);
      assert.deepEqual(calls[1], ['全部']);
    }
  }
});

test('explicit Aurora choose-account notice proves zero while a bare add button remains unknown', () => {
  const row = '女装 ID：' + IDS30[0];
  const unbound = wf.parseMainTableRow(row + ' 请为该商品选择要投放的抖音号，或开启联盟合作达人自动投 添加抖音号');
  const updated = row + ' 请为该商品选择要投放的抖音号，或开启“不选抖音号仅投商城”“联盟合作达人自动投” 添加抖音号';
  assert.equal(wf.parseMainTableRow(updated).manualAccounts, 0);
  assert.equal(wf.parseMainTableRow(updated + ' 管理抖音号').manualAccounts, null);
  assert.equal(unbound.manualAccounts, 0);
  assert.equal(unbound.manualCountKnown, true);
  assert.equal(wf.parseMainTableRow(row + ' 添加抖音号').manualAccounts, null);
});

test('a blocked headless shop releases its owned browser so the patrol worker can exit', async () => {
  const shop = { name: '离线店', accountId: '1888123400000001' };
  const browser = {};
  const closed = [];
  const result = await rp.runScheduledPlan({ shop: shop.name, accountId: shop.accountId }, {
    projectRoot: __dirname, headless: true,
    autoConfirm: true, policy: { enabled: true, autoConfirm: true },
    loadConfig: () => ({ ready: true, config: { login: {}, shops: [shop] } }),
    readers: {
      openChengfangShop: async () => ({ browser, context: {}, target: {
        evaluate: async () => ({ accountId: '1888123400000002' }),
      } }),
      readChengfangAccountInPage: () => {},
      closeBrowser: async owned => { closed.push(owned); },
    },
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.noAction, true);
  assert.deepEqual(closed, [browser]);
});

test('patrol counts the default shop receipt with an omitted configured account', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'default-shop-receipt-'));
  try {
    const date = '2026-11-25';
    fs.writeFileSync(path.join(dir, 'plan-publisher-state.json'), JSON.stringify({
      businessDate: date, plans: [{ planNumber: 1, status: 'success', planId: '1882790444545113' }],
    }));
    assert.equal(rp.readDaySuccessForShop({ shop: wf.BUSINESS.shop }, date, { stateRoot: dir }), 1);
    assert.equal(rp.readDaySuccessForShop({ shop: '另一间店' }, date, { stateRoot: dir }), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a disabled batch button preserves proven bindings and replaces only fully disabled products', async () => {
  for (const shape of ['bound', 'gray', 'zero']) {
    const ids = R128_IDS.slice(0, 3);
    const fixture = r128Page('disabled', shape, ids);
    const result = await fixture.driver().bindAccountsToAll({ productIds: ids, catalogExhaustedPartial: true });
    assert.equal(result.ok, shape !== 'zero', result.reason);
    assert.equal(fixture.calls.batch, 0);
    assert.equal(fixture.calls.commit, shape !== 'zero' ? 1 : 0);
    if (shape === 'gray') assert.deepEqual(result.failedIds, [R128_FAIL]);
    if (result.ok) assert.equal(result.batchApplied, false);
  }
});

test('发布后回读：普通计划也逐页核对，第二页精确命中，跨页同名拒绝', async () => {
  const accountId = wf.BUSINESS.accountId;
  const ids = Array.from({length:101}, (_,i)=>String(1880000000000000+i));
  let lazy=0, incomplete=0, reloads=0, stale=false, waits=0;
  let n, duplicate = false, mounted = false;
  const managerPage = {
    waitForTimeout: async ms=>assert.equal(ms,500),
    reload: async () => { reloads++; n=1; mounted=false; },
    goto: async () => { n = 1; mounted = false; },
    evaluate: async (fn, arg) => {
      if (typeof fn === 'string') return {clicked:true};
      const keys = ids.slice((n-1)*100,n*100);
      if (fn.name === 'account') return {accountId, url:'https://qianchuan.jinritemai.com/overall-prom',hasSubTabs:true};
      if (fn.name === 'rows') return {rows:keys.map(id=>({id}))};
      if (fn.name === 'pagination') return {total:101, activePage:n, hasNext:n===1, pageSize:100};
      if (fn === rp.readManagementRowsInPage) {
        assert.equal(arg.scan,true);
        const rows = n===2 || duplicate ? [completeRow({planId:keys[0]})] : [];
        if(rows.length && lazy>0){rows[0].accountCount=null;rows[0].productCount=null;lazy--;}
        if(rows.length && incomplete>0){rows[0].roi=null;incomplete--;}
        return {accountId, ids:keys, rows, rowCount:rows.length};
      }
      throw Error(fn.name);
    },
  };
  const d = rp.createRealDrivers({
    managerPage, accountId, readAccountInPage:function account(){}, clickSubTab:label=>label,
    readShopRowsInPage:function rows(){},readShopPaginationInPage:function pagination(){},
    createPlanController:()=>({
      switchView:async({tab})=>{ assert.equal(tab,'商品自选'); mounted=true; return {clicked:true}; },
      preparePlanList:async()=>{ assert.equal(mounted,true); return {hasNext:true}; },
      clickNextPage:async()=>{
        if(stale) {stale=false;throw Object.assign(Error('分页总数不同步'),{paginationMetrics:{total:101,planRows:2}});}
        n++;return {clicked:true}},
    }),
    waitForCountSync:async ms=>{waits++;assert.equal(ms,60000);},managementTabSettleTimeoutMs:2000, context:{},dayState:{},publishedIds:new Set(),attemptedSet:new Set(),hints:{},
  });
  const hit = await d.readManagementRow({planName:PLAN_NAME,accountId});
  assert.equal(hit.planId,ids[100],JSON.stringify(hit));
  assert.equal(hit.uniqueRow,true);
  lazy=4;
  assert.equal((await d.readManagementRow({planName:PLAN_NAME,accountId})).planId,ids[100]);
  assert.equal(reloads,0);
  assert.equal(lazy,0);
  incomplete=1;
  assert.equal((await d.readManagementRow({planName:PLAN_NAME,accountId})).planId,ids[100]);
  assert.equal(reloads,1);
  incomplete=2;
  assert.equal((await d.readManagementRow({planName:PLAN_NAME,accountId})).reason,'prior-incomplete');
  assert.equal(reloads,2);
  stale=true;
  assert.equal((await d.readManagementRow({planName:PLAN_NAME,accountId})).planId,ids[100]);
  assert.equal(waits,1);
  // The first reload fills the missing row fields, but the count is still stale.
  const originalReload=managerPage.reload;
  incomplete=1;
  // Make the first-page row match, so the first pass fails before advancing.
  let phase=0;
  const read=managerPage.evaluate;
  managerPage.evaluate=async(fn,arg)=>{
    const snap=await read(fn,arg);
    if (phase===0 && fn===rp.readManagementRowsInPage && n===1) {
      incomplete=0;
      return {...snap,rowCount:1,rows:[completeRow({planId:ids[0],roi:null})]};
    }
    return snap;
  };
  managerPage.reload=async()=>{await originalReload();if(++phase===1)stale=true;};
  assert.equal((await d.readManagementRow({planName:PLAN_NAME,accountId})).planId,ids[100]);
  assert.equal(waits,2);
  assert.equal(phase,2);
  duplicate=true;
  const fail = await d.readManagementRow({planName:PLAN_NAME,accountId});
  assert.equal(fail.reason,'prior-duplicate');
  assert.equal(reloads,5);
});

test('发布后分页读取异常最多刷新一次，连续异常仍保留未知', async () => {
  for (const persistent of [false,true]) {
    let count=0;
    const accountId=wf.BUSINESS.accountId;
    const waits=[];
    const h=mgmtDriver({waitForCountSync:async ms=>waits.push(ms),rowsBefore:{accountId,rowCount:1,rows:[completeRow()]},
      createPlanController:()=>({preparePlanList:async()=>{
        if (++count===1 || persistent) throw Object.assign(Error('分页核验失败'),{paginationMetrics:{total:76,planRows:77}});
        return {hasNext:false};
      }})});
    const row=await h.driver.readManagementRow({planName:PLAN_NAME,accountId});
    assert.equal(row.found,!persistent);
    assert.deepEqual(waits,[60000]);
    assert.equal(h.stats().reloadCount,1);
    assert.equal(h.stats().gotoCount,1);
    if (persistent) assert.equal(row.reason,'management-row-read-failed');
  }
});

test('整批更换时原生列表须先前进才能重新选满，部分补货不受影响', () => {
  const before = { category: '店铺新品', page: 1, seenProductIds: ['a','b'] };
  const wait = rp.needsNativeRepairAdvance;
  assert.equal(wait(before, before, false), true);
  assert.equal(wait(before, before, true), false);
  assert.equal(wait(before, {...before, seenProductIds: ['a','b','c']}, false), false);
  assert.equal(wait(before, {...before, category: '全部'}, false), false);
  assert.equal(wait(null, before, false), false);
});

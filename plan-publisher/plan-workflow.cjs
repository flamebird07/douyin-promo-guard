'use strict';
// High-level DETERMINISTIC plan-publish workflow (no LLM, no network at require
// time). It reuses the accepted R9 guard (direct-draft-controller.cjs) for every
// real page interaction and adds only the pure decision logic + persistent state
// needed to freeze today's proven 千川 商品自选 flow into a repeatable program.
//
// Design rules honored here:
//  - Nothing reads config/cookies/credentials at require time; requiring this
//    module has zero side effects (no file writes, no browser, no network).
//  - Every browser touch is an INJECTED dependency (deps.*), so the real
//    sequence is testable offline with fake pages/fixtures, and the same pure
//    functions below are what the tests exercise (never a parallel fake flow).
//  - Default start only PREPARES a plan and stops at 'ready-awaiting-confirmation';
//    publication requires an explicit, one-shot human POST confirmation bound to
//    a per-plan nonce + frozen-manifest hash + business date.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── fixed business configuration (瑾漂亮潮流服饰 / 千川乘方 商品自选) ──────────
const BUSINESS = Object.freeze({
  shop: '瑾漂亮潮流服饰',
  accountId: '1710242295996424',
  // The page account name may render as 伊人美 / 伊伊人美; identity is proven by
  // the navigator-header account ID, never by the display name.
  pageAccountNameVariants: ['伊人美', '伊伊人美'],
  productsPerPlan: 30,
  boundAccounts: Object.freeze(['79863866', '9zmao_fushi']),
  roi: 15,
  dailyBudget: 300,
  commissionIncluded: true,
  directPay: false,
  maxPlansPerDay: 3,
  creationPath: '/uni-creation/overall-product-multi',
  creationUrl: '/uni-creation/overall-product-multi?aavid=1710242295996424',
});

// Resolve the effective business profile for a call. An explicitly injected
// profile (the generic multi-shop path) wins; otherwise the frozen legacy
// default is used unchanged, so every existing call site keeps its exact
// behaviour while a different shop can be threaded through the same functions.
function bizOf(value) { return value && typeof value === 'object' ? value : BUSINESS; }

// 某 profile 本日合法份数上界：优先其已配置的 maxPlansPerDay（严格整数 1..10），
// 缺字段/非法一律回落默认 3。默认无覆盖仍只允许 1..3（第 4 份一律拒绝）；
// 配置为 6 时允许 1..6，但第 7 份仍拒绝——绝不无条件放宽，也绝不因配置回落而截断已真实成功的历史计数。
const DEFAULT_MAX_PLANS_PER_DAY = 3;
const MIN_MAX_PLANS_PER_DAY = 1;
const MAX_MAX_PLANS_PER_DAY = 10;
function effectivePlanLimit(biz) {
  if (biz && Object.prototype.hasOwnProperty.call(biz, 'maxPlansPerDay')) {
    const n = biz.maxPlansPerDay;
    if (typeof n === 'number' && Number.isInteger(n) && n >= MIN_MAX_PLANS_PER_DAY && n <= MAX_MAX_PLANS_PER_DAY) return n;
  }
  return DEFAULT_MAX_PLANS_PER_DAY;
}

// The explicit approved manual-binding targets a profile carries. A generic shop
// MUST carry its own discovered/frozen boundAccounts; this returns null when it
// carries none so the caller can fail closed rather than silently inherit the
// legacy default.
function configuredTargets(biz) {
  return biz && Array.isArray(biz.boundAccounts) && biz.boundAccounts.length
    ? [...new Set(biz.boundAccounts.map(String))] : null;
}
// True only for the frozen legacy default identity (shop + account match).
function isLegacyBusiness(biz) {
  return !biz || biz === BUSINESS
    || (String(biz.shop) === String(BUSINESS.shop) && biz.accountId != null && String(biz.accountId) === String(BUSINESS.accountId));
}
// Approved targets for a profile: its own when configured, the frozen legacy two
// for the legacy default identity, otherwise null (never the legacy default for a
// different shop — a generic profile without targets must stop).
function approvedTargets(biz) {
  const own = configuredTargets(biz);
  if (own) return own;
  if (isLegacyBusiness(biz)) return BUSINESS.boundAccounts.map(String);
  return null;
}

// Category browse order: recommended pools first, fall back to 全部 only when the
// recommendations are insufficient to fill 30 unique valid products (req 3).
const CATEGORY_TAB_ORDER = Object.freeze(['店铺新品', '破圈尖货', '搜索趋势', '全部']);

// Known final mutual-exclusion dialog (req 12). Comparison ignores whitespace
// only; anything else (new/unknown copy) stops and is surfaced to the human.
// This is the business BODY (header title + body) only. The footer button labels
// ("取消" / "确认发布") are NOT part of the body equality check; the confirm action
// is validated separately as a unique enabled semantic BUTTON (SPAN->closest button),
// so button copy can never be used to fabricate or gate the body match.
const FINAL_EXCLUSION_TEXT =
  '为保证乘方投放的唯一性，温馨提示您: 乘方投放时，受互斥影响的放量投放-全域投放计划、'
  + '控成本投放-全域投放计划将被删除（如有）。同时小店随心推订单将被终止，终止后不可恢复。 '
  + '若当前商品和抖音号已在全域投放，也可前往全域升级为乘方计划，升级后原有全域计划投放数据不受影响。';

// 2026-12-26 经确认的新版互斥提示，保留逐字匹配与点击前复核。
const FINAL_EXCLUSION_TEXT_V2 =
  '为保证乘方投放的唯一性，温馨提示您: 乘方投放时，受互斥影响的放量投放-全域投放计划、'
  + '控成本投放-全域投放计划将被删除（如有）。同时小店随心推订单将被终止，终止后不可恢复。 '
  + '若商品和抖音号已在全域投放，若直接新建乘方计划，需要重新冷启动有掉量风险，并且全域计划中对应的部分商品和抖音号将被移除，全部升级后原全域计划将会被删除 '
  + '强烈建议前往全域通过【一键升级】工具迁移乘方，原计划无缝升级，无需重新冷启。';

const AUTO_PULL_MARK = '已存在自动拉取投放计划，添加后将会关闭自动拉取抖音号功能';
const MIGRATION_MARK = '该商品已创建「全店托管」计划';
const PRECHECK_MARK = '根据系统前置检测，当前商品可能审核不通过';
const REVIEW_FAILED_MARK = '当前商品广告审核不通过';
// The ONLY positive platform copy that proves a product/account pair already has a
// plan. It comes from the real disabled checkbox of the account drawer (live hover
// text "商品与该抖音号已存在商品投放计划查看详情"). A gray/disabled checkbox alone is
// NOT duplicate evidence — it can be an incomplete load or an unauthorized account.
const ALREADY_PLANNED_MARK = '商品与该抖音号已存在商品投放计划';

// ── S17 手动原生 UI 发布入账（仅 Root 操作者显式调用）────────────────────────
// 用户在原生千川页面上亲自完成的一次真实发布，既不是本机 controller 的一次
// consume，也不是任何 frozen/nonce 确认。它的来源被永久标注为
// source='user-authorized-native-ui'，并以独立的 manualUiPublicationFacts 记账，
// 绝不伪造 manifestHash / nonce / consumed / finalConsumed / reopen 记录。
const MANUAL_UI_SOURCE = 'user-authorized-native-ui';
// 手动入账所绑定的精确手动来源 runId：就是 main() 自身的一次性 publisher runId。
// 排程来源（plan-scheduler-…）绝不走此入口，避免与排程/恢复语义混淆。
const MANUAL_RUN_ORIGIN_RE = /^plan-publisher-(\d{4}-\d{2}-\d{2})-[0-9a-f]{16}$/;

// ── time (Asia/Shanghai) ────────────────────────────────────────────────────
function shanghaiDate(nowMs) {
  const d = new Date(nowMs === undefined ? Date.now() : nowMs);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = t => (parts.find(p => p.type === t) || {}).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// ── atomic persistence helpers ──────────────────────────────────────────────
// Synchronous JSON writer with the EXACT same contract as before (write tmp + rename in
// the SAME directory, byte-identical JSON.stringify(data,null,2), fail-closed). On Windows
// a renameSync can fail with a TRANSIENT EPERM/EACCES/EBUSY even when nothing is actually
// wrong, which previously aborted the whole save. Now only TRANSIENT codes are retried a
// bounded number of times inside a small total synchronous wait (strictly under 1s). A
// final success is PROVEN by reading the target back; a persistent failure rethrows the
// original error and leaves the old target untouched (never deleted / never a guessed
// success). If the target already holds the exact intended bytes (positive identical-bytes
// evidence) the durable state is already correct, so we return WITHOUT renaming — never a
// success inferred from a failed rename alone.
function syncSleep(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function atomicWriteJson(file, data) {
  const tmp = file + '.tmp';
  const payload = JSON.stringify(data, null, 2);
  const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
  const MAX_ATTEMPTS = 6;         // bounded: never an infinite loop
  const MAX_TOTAL_WAIT_MS = 900;  // synchronous wait budget, under 1s
  const BACKOFF = [50, 100, 200, 300];
  const targetMatches = () => { try { return fs.readFileSync(file, 'utf8') === payload; } catch (_) { return false; } };
  let attempt = 0, waited = 0;
  for (;;) {
    attempt++;
    let err = null;
    try { fs.writeFileSync(tmp, payload); fs.renameSync(tmp, file); }
    catch (e) { err = e; }
    if (!err) {
      if (fs.readFileSync(file, 'utf8') !== payload) throw new Error('atomic-write-verify-mismatch');
      return;
    }
    if (!TRANSIENT.has(err.code)) throw err;   // real / non-transient: fail closed at once
    if (targetMatches()) return;               // positive identical-bytes proof (no rename needed)
    if (attempt >= MAX_ATTEMPTS) throw err;     // persistent lock: old target intact, visible failure
    const pause = BACKOFF[Math.min(attempt - 1, BACKOFF.length - 1)];
    if (waited + pause <= MAX_TOTAL_WAIT_MS) { syncSleep(pause); waited += pause; }
  }
}

// ── published-history store (independent, persistent, seed-once) (req 4) ────
function readPublishedSeed(seedFile) {
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  const fromPlans = (seed.plans || []).flatMap(p => (p.product_ids || []).map(String));
  const ids = Array.isArray(seed.productIds) && seed.productIds.length
    ? seed.productIds.map(String) : fromPlans;
  return {
    ids,
    plans: (seed.plans || []).map(p => ({ planId: String(p.planId), date: p.date || null, productIds: (p.product_ids || []).map(String) })),
    accountId: seed.accountId != null ? String(seed.accountId) : null,
  };
}

// Missing file => first run ever: seed ONCE from the packaged 120-id seed. Any
// other read failure fails closed (never silently reset history to empty).
function loadPublishedStore(file, seedFile, expectedAccountId) {
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') raw = null;
    else throw new Error('published store unreadable (fail-closed): ' + ((e && e.code) || e.message));
  }
  if (raw === null) {
    const seed = seedFile && fs.existsSync(seedFile) ? readPublishedSeed(seedFile) : { ids: [], plans: [], accountId: null };
    // A seed may only seed the EXACT shop it belongs to. An account-scoped
    // expectedAccountId with a foreign / unverifiable seed fails closed instead
    // of importing another shop's published history into this shop.
    if (expectedAccountId != null && seed.ids.length > 0 && String(seed.accountId || '') !== String(expectedAccountId)) {
      throw new Error('published seed account mismatch (fail-closed)');
    }
    return { seeded: true, seededFrom: seedFile || null, publishedIds: [...new Set(seed.ids)], plans: seed.plans };
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { throw new Error('published store invalid (fail-closed)'); }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.publishedIds)) {
    throw new Error('published store invalid (fail-closed)');
  }
  return { seeded: false, seededFrom: parsed.seededFrom || null, publishedIds: parsed.publishedIds.map(String), plans: parsed.plans || [] };
}

function appendPublished(store, plan) {
  const ids = [...new Set([...store.publishedIds, ...(plan.productIds || []).map(String)])];
  const plans = [...(store.plans || []), { planId: String(plan.planId), date: plan.date || null, productIds: (plan.productIds || []).map(String) }];
  return { seeded: false, seededFrom: store.seededFrom || null, publishedIds: ids, plans };
}

// 累计 publishedIds 仅用于历史核验。选品和补选共用上海业务日内的排除集合。
function selectionIdsForDay(store, state, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('invalid-selection-date');
  const sameDay = state?.businessDate === date;
  const ids = new Set(sameDay ? (state.alreadyPlannedIds || []).map(String) : []);
  const today = store.plans.filter(p => (p.date || p.businessDate) === date);
  for (const plan of today) {
    for (const id of plan.productIds || []) ids.add(String(id));
  }
  // 旧账本没有逐计划商品明细。只取当天成功回执和当天尝试过的历史发布商品。
  if (sameDay && today.some(p => !Array.isArray(p.productIds))) {
    const receipts = new Set(today.map(p => String(p.planId)));
    const first = state.firstPublishedPlan;
    if (first && receipts.has(String(first.planId))) {
      for (const id of first.product_ids || []) ids.add(String(id));
    }
    if (state.active && receipts.has(String(state.active.planId))) {
      for (const id of state.active.frozen?.productIds || []) ids.add(String(id));
    }
    const attempted = new Set((state.attempted || []).map(String));
    for (const id of store.publishedIds) if (attempted.has(String(id))) ids.add(String(id));
  }
  return ids;
}

function persistPublished(file, store) { atomicWriteJson(file, store); }

// ── per-business-day cursor state (reset on a new day) (req 4/5) ────────────
function newDayState(businessDate) {
  return {
    businessDate,
    page: 1,
    category: CATEGORY_TAB_ORDER[0],
    lastSelected: [],
    attempted: [],
    cursor: { category: CATEGORY_TAB_ORDER[0], page: 1, seenProductIds: [] },
    hints: {},
    plans: [],
    active: null,
    firstPublishedPlan: null,
    confirmationConsumptions: [],
    manualUiPublicationFacts: [],
  };
}
function loadDayState(file, businessDate) {
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') raw = null;
    else throw new Error('day-state unreadable (fail-closed): ' + ((e && e.code) || e.message));
  }
  if (raw === null) return newDayState(businessDate);
  const p = JSON.parse(raw);
  const unresolved = p && (p.unknown || p.pending === true || p.active && [
    'preparing', 'ready-awaiting-confirmation', 'confirmation-consumed', 'post-publish-enable-check-pending', 'post-publish-enable-stopped',
    'publish-pending', 'publish-finalizing', 'publish-unknown', 'final-confirm-pending', 'final-confirm-unknown',
  ].includes(p.active.status));
  if (p && p.businessDate !== businessDate && unresolved) {
    throw new Error('previous business date has pending/unknown plan state; read-only recovery required before a new run');
  }
  // Same-day continuation keeps page/category/lastSelected/attempted; a new day resets to
  // page 1 of the first category. attempted is a PER-DAY set, never a permanent
  // blacklist (a product that failed today is eligible again on a later day).
  if (p && p.businessDate === businessDate) {
    return {
      businessDate,
      page: Number.isInteger(p.page) && p.page >= 1 ? p.page : 1,
      category: CATEGORY_TAB_ORDER.includes(p.category) ? p.category : CATEGORY_TAB_ORDER[0],
      lastSelected: Array.isArray(p.lastSelected) ? p.lastSelected.map(String) : [],
      alreadyPlannedIds: (p.alreadyPlannedIds || []).map(String),
      attempted: Array.isArray(p.attempted) ? p.attempted.map(String) : [],
      autoPullExcluded: Array.isArray(p.autoPullExcluded) ? p.autoPullExcluded.map(String) : [],
      catalogFallbackToAll: p.catalogFallbackToAll === true,
      ...(p.catalogRemaining ? {catalogRemaining:p.catalogRemaining} : {}),
      cursor: p.cursor && typeof p.cursor === 'object'
        ? { category: CATEGORY_TAB_ORDER.includes(p.cursor.category) ? p.cursor.category : CATEGORY_TAB_ORDER[0], page: Number.isInteger(p.cursor.page) && p.cursor.page >= 1 ? p.cursor.page : 1, seenProductIds: Array.isArray(p.cursor.seenProductIds) ? p.cursor.seenProductIds.map(String) : [] }
        : { category: CATEGORY_TAB_ORDER.includes(p.category) ? p.category : CATEGORY_TAB_ORDER[0], page: Number.isInteger(p.page) && p.page >= 1 ? p.page : 1, seenProductIds: [] },
      hints: p.hints && typeof p.hints === 'object' ? p.hints : {},
      plans: Array.isArray(p.plans) ? p.plans : [],
      active: p.active || null,
      firstPublishedPlan: p.firstPublishedPlan || null,
      confirmationConsumptions: Array.isArray(p.confirmationConsumptions) ? p.confirmationConsumptions : [],
      // S17：手动原生 UI 发布的独立事实必须跨正常 persist 保留（绝不能因一次
      // loadDayState→persistDayState 往返而丢失，否则日计数会被误降、诱发重发）。
      manualUiPublicationFacts: Array.isArray(p.manualUiPublicationFacts) ? p.manualUiPublicationFacts : [],
    };
  }
  return newDayState(businessDate);
}
function persistDayState(file, st) { atomicWriteJson(file, st); }
function hasUnresolvedPlan(state) {
  const s = state || {};
  return !!(s.unknown || s.pending === true || s.active && [
    'preparing', 'ready-awaiting-confirmation', 'confirmation-consumed',
    'post-publish-enable-check-pending', 'post-publish-enable-stopped',
    'publish-pending', 'publish-finalizing', 'publish-unknown', 'final-confirm-pending', 'final-confirm-unknown',
  ].includes(s.active.status));
}

// ── product card parsing + hint merge (req 3/8) ─────────────────────────────
function parseProductId(text) {
  const m = /ID[:：\s]*(\d{15,20})/.exec(String(text || ''));
  return m ? m[1] : null;
}
function parseProductCard(card) {
  const text = String((card && card.text) || '');
  const productId = (card && card.id != null && String(card.id) !== '') ? String(card.id) : parseProductId(text);
  return {
    productId,
    text,
    selectable: !(card && card.disabled === true) && !!productId,
    migrationWarning: text.includes(MIGRATION_MARK),
    precheckRisk: text.includes(PRECHECK_MARK), // disclosable, NOT a hard reject
    reviewFailed: text.includes(REVIEW_FAILED_MARK), // explicit hard reject copy
  };
}

// Merge per-ID hints. A card that later stops showing a risk keeps the earlier
// saved hint (history is never erased); flags only ever turn on, text updates.
function mergeCardHints(prev, incoming) {
  const out = { ...(prev || {}) };
  for (const c of incoming || []) {
    if (!c || !c.productId) continue;
    const id = String(c.productId);
    const before = out[id] || { migrationWarning: false, precheckRisk: false, reviewFailed: false, text: '' };
    out[id] = {
      migrationWarning: before.migrationWarning || !!c.migrationWarning,
      precheckRisk: before.precheckRisk || !!c.precheckRisk,
      reviewFailed: before.reviewFailed || !!c.reviewFailed,
      text: c.text || before.text,
    };
  }
  return out;
}

// Deterministic per-page selection step (req 3/4). Skips already-published
// history, per-day attempted failures, and non-selectable cards; fills up to the
// remaining capacity in visible order.
function selectFromPage(state, cards, business) {
  const biz = bizOf(business);
  const selected = [...(state.selectedIds || [])];
  const published = state.publishedSet instanceof Set ? state.publishedSet : new Set((state.publishedSet || []).map(String));
  const attempted = state.attemptedSet instanceof Set ? state.attemptedSet : new Set((state.attemptedSet || []).map(String));
  const capacity = Number.isInteger(state.capacity) ? state.capacity : biz.productsPerPlan;
  let hints = state.hints || {};
  const newlySelected = [];
  for (const raw of cards || []) {
    if (selected.length >= capacity) break;
    const c = raw.productId ? raw : parseProductCard(raw);
    if (!c.productId || !c.selectable) continue;
    const id = String(c.productId);
    hints = mergeCardHints(hints, [c]);
    if (published.has(id) || attempted.has(id) || selected.includes(id)) continue;
    selected.push(id);
    newlySelected.push(id);
  }
  return { selectedIds: selected, hints, newlySelected, full: selected.length >= capacity };
}

// ── creation-header / commission gate (req 2) ───────────────────────────────
function verifyCreationHeader(obs, business) {
  const biz = bizOf(business);
  const o = obs || {};
  if (o.originOk !== true) return { ok: false, reason: 'origin-mismatch' };
  if (String(o.accountId || 'unknown') !== String(biz.accountId)) return { ok: false, reason: 'account-mismatch' };
  if (o.commissionOptionPresent !== true) {
    // The old SPA creation page lacked the 含达人佣金 option; if a freshly opened
    // page still lacks it we KEEP the current page, report, and stop (never guess
    // a switch, never click 联盟自动投 to change the copy, never drop a draft).
    return { ok: false, reason: 'commission-option-missing' };
  }
  return { ok: true, reason: null };
}

// ── account-drawer binding verification (req 6) ─────────────────────────────
function parseAccountDrawer(drawer) {
  const rows = (drawer && drawer.rows) || [];
  const norm = rows.map(r => {
    const text = String(r.text || '');
    const m = /ID[:：\s]*([0-9A-Za-z_]+)/.exec(text);
    return { id: m ? m[1] : null, text, checked: r.checked === true };
  });
  const selMatch = /当前商品已选[:：]\s*(\d+)\s*\/\s*(\d+)/.exec(String((drawer && drawer.text) || ''));
  return {
    rows: norm,
    selectedCount: selMatch ? Number(selMatch[1]) : null,
    capacity: selMatch ? Number(selMatch[2]) : null,
  };
}
function verifyAccountBinding(drawer, capacity, business) {
  const biz = bizOf(business);
  const d = parseAccountDrawer(drawer);
  const ids = d.rows.map(r => r.id).filter(Boolean);
  const targets = approvedTargets(biz);
  // rows may only carry approved target identities: a unique 1..N subset of the
  // configured candidates, never an extra/foreign account (R32 min-1). A generic
  // profile with no configured targets (live-discovery mode) carries the drawer
  // rows themselves as the frozen set, but STILL requires >=1 unique id and NEVER
  // silently inherits the legacy two (fail-closed).
  if (ids.length < 1 || new Set(ids).size !== ids.length
    || (targets ? (ids.length > targets.length || ids.some(i => !targets.includes(i))) : false)) {
    return { ok: false, reason: targets ? 'account-rows-not-target-subset' : 'account-rows-unresolved-no-configured-targets', ids };
  }
  if (!d.rows.every(r => r.checked)) return { ok: false, reason: 'an-account-row-not-checked', ids };
  const cap = Number.isInteger(capacity) ? capacity : biz.productsPerPlan;
  // footer 已选 must equal the checked target count (1 or 2); auto-pull never counts
  if (d.selectedCount !== ids.length) return { ok: false, reason: 'selected-count-not-checked-accounts', selectedCount: d.selectedCount };
  if (d.capacity != null && d.capacity !== cap) return { ok: false, reason: 'capacity-mismatch', capacity: d.capacity };
  return { ok: true, reason: null, checkedAccounts: ids, selectedCount: d.selectedCount, capacity: d.capacity };
}
// Choose an anchor product that already has at least one approved manual account
// bound (1 or 2), so a product whose accounts are momentarily unavailable can
// still be bound by a batch-apply from a valid anchor; the main table remains the
// source of truth.
function chooseAnchorProduct(mainRows) {
  for (const r of mainRows || []) {
    if (r.productId && Number.isInteger(r.manualAccounts) && r.manualAccounts >= 1 && !r.reviewFailed) return String(r.productId);
  }
  return null;
}

// ── main-table parsing + readiness gate + removal/backfill (req 7) ──────────
// Pure availability classification for ONE product/account observation. The only
// proven "already planned / unbindable" evidence is explicit platform copy or a
// definite current-row manual count of 0 with manual evidence. A gray checkbox, an
// empty load, a still-spinning panel, an unauthorized account and any unreadable
// state are 'disabled-unknown'/'unknown' and must STOP — never be deleted as a
// duplicate. `settled` is the caller's own proof that the panel finished loading
// (spinner gone, exact panel set, rows/footer stable); an unsettled observation is
// always unknown regardless of its visible text.
function classifyAvailabilityEvidence(input) {
  const o = input || {};
  const text = String(o.text || '');
  const settled = o.settled !== false;
  if (!settled) return { kind: 'unknown', proven: false, actionable: 'stop', reason: 'panel-not-settled' };
  if (text.includes(ALREADY_PLANNED_MARK)) return { kind: 'already-planned', proven: true, actionable: 'remove-and-continue', reason: 'explicit-already-planned-copy' };
  if (o.reviewFailed === true || text.includes(REVIEW_FAILED_MARK)) return { kind: 'review-failed', proven: true, actionable: 'remove-and-continue', reason: 'explicit-review-failed-copy' };
  if (Number.isInteger(o.manualAccounts) && o.manualAccounts >= 1) return { kind: 'bound', proven: false, actionable: 'keep', reason: 'manual-account-present' };
  if (o.autoPullOnly === true) return { kind: 'unbindable', proven: true, actionable: 'remove-and-continue', reason: 'auto-pull-only-no-manual' };
  if (o.manualEvidence === true && Number.isInteger(o.manualAccounts) && o.manualAccounts < 1) return { kind: 'unbindable', proven: true, actionable: 'remove-and-continue', reason: 'manual-count-zero' };
  if (o.checkboxState === 'disabled') return { kind: 'disabled-unknown', proven: false, actionable: 'stop', reason: 'gray-or-disabled-without-explicit-copy' };
  return { kind: 'unknown', proven: false, actionable: 'stop', reason: 'availability-evidence-unknown' };
}

// The fresh main table is the source of truth for COUNTS, but it cannot show a hover-only
// duplicate tooltip. When a failed bind already proved per-product explicit evidence for
// THIS batch, merge only matching explicit availability flags and a settled panel zero.
// The panel zero fills missing negative evidence and cannot replace a positive live count.
function mergeSettledPanelEvidence(freshRows, evidenceRows) {
  const rows = Array.isArray(freshRows) ? freshRows : [];
  const evidence = new Map((Array.isArray(evidenceRows) ? evidenceRows : [])
    .filter(r => r && r.productId)
    .map(r => [String(r.productId), r]));
  return rows.map(r => {
    const ev = r && r.productId ? evidence.get(String(r.productId)) : null;
    if (!ev) return r;
    const already = ev.alreadyPlanned === true;
    const review = ev.reviewFailed === true;
    const auto = ev.autoPullOnly === true;
    const panelZero = ev.panelZeroConfirmed === true
      && !(Number.isInteger(r.manualAccounts) && r.manualAccounts >= 1);
    if (!already && !review && !auto && !panelZero) return r;
    const text = String(r.text || '');
    return {
      ...r,
      text: (already && !text.includes(ALREADY_PLANNED_MARK)) ? (text + ' ' + ALREADY_PLANNED_MARK).trim() : text,
      alreadyPlanned: r.alreadyPlanned === true || already,
      reviewFailed: r.reviewFailed === true || review,
      autoPullOnly: r.autoPullOnly === true || auto,
      ...(panelZero ? { manualAccounts: 0, manualCountKnown: true, manualEvidence: true } : {}),
    };
  });
}

function parseMainTableRow(rowText) {
  const text = String(rowText || '');
  const idMatches = [];
  const re = /ID[:：]\s*(\d{15,20})(?!\d)/g;
  let m;
  while ((m = re.exec(text))) idMatches.push(m[1]);
  const uniq = [...new Set(idMatches)];
  const mm = text.match(/(\d+)\s*个抖音号\s*管理(?:手动添加)?抖音号/);
  // Plain-text fallback for the native single-manual layout (no "N个抖音号" counter): the
  // ONLY positive copy is the full adjacency "non-empty name token + non-empty explicit
  // ID token + 管理(手动添加)抖音号" (the real row: "<店铺名> ID：9zmao_fushi 管理手动添加抖音号").
  // A product-ID-shaped token (15-20 digits) can never pose as the account, and a lone
  // manage button / lone name / lone ID stays unknown -- never guessed as manual.
  const singleManual = !mm && /(?:^|\s)\S+\s+ID\s*[:：]\s*(?!\d{15,20}(?:\s|$))\S+\s+管理(?:手动添加)?抖音号(?:\s|$)/.test(text);
  // 2026-11-21 页面版本适配（用户实测 Mac 新后台）：计数文案存在「预估自动拉取 N 个」与
  // 「自动拉取 N 个」两种形态（前者旧版/部分页面，后者当前创建页实测），同为 auto-pull-only
  // 已知零手动绑定状态，正则同时接受两种前缀。
  const autoPullOnly = !mm && !singleManual && /(?:预估)?自动拉取\s*\d+\s*个/.test(text);
  const explicitUnbound = !mm && !singleManual && !/管理(?:手动添加)?抖音号/.test(text)
    && (text.includes('请为该商品选择要投放的抖音号，或开启联盟合作达人自动投 添加抖音号')
      || text.includes('请为该商品选择要投放的抖音号，或开启“不选抖音号仅投商城”“联盟合作达人自动投” 添加抖音号'));
  const manualAccounts = mm ? Number(mm[1]) : (singleManual ? 1 : (autoPullOnly || explicitUnbound ? 0 : null));
  return {
    productId: uniq.length === 1 ? uniq[0] : null,
    ambiguous: uniq.length > 1,
    idCount: uniq.length,
    manualAccounts,
    // BOTH real copies are manual-management evidence: "N个抖音号 管理手动添加抖音号"
    // and "N个抖音号 管理抖音号". Auto-pull-only ("预估自动拉取 N 个" with no manual
    // management phrase) never counts as a manual binding.
    // A visible auto-pull-only counter is known state (zero manual bindings),
    // but it is not manual-binding evidence. Keep it distinct from an unknown
    // parse so the exact deficient row can be repaired without guessing.
    manualEvidence: !!mm || singleManual || explicitUnbound,
    manualCountKnown: !!mm || singleManual || autoPullOnly || explicitUnbound,
    autoPullOnly,
    reviewFailed: text.includes(REVIEW_FAILED_MARK),
    alreadyPlanned: text.includes(ALREADY_PLANNED_MARK),
    precheck: text.includes(PRECHECK_MARK),
  };
}

function evaluateReadiness(rows, capacity, business) {
  const biz = bizOf(business);
  const cap = Number.isInteger(capacity) ? capacity : biz.productsPerPlan;
  const parsed = (rows || []).map(r => (r.productId !== undefined ? r : parseMainTableRow(r.text || r)));
  const withId = parsed.filter(r => r.productId);
  const uniqueIds = [...new Set(withId.map(r => String(r.productId)))];
  const deficientIds = withId.filter(r => r.alreadyPlanned === true || r.reviewFailed === true || r.autoPullOnly === true || r.manualEvidence !== false && Number.isInteger(r.manualAccounts) && r.manualAccounts < 1).map(r => String(r.productId));
  const unknownManualIds = withId.filter(r => r.alreadyPlanned !== true && !r.reviewFailed && r.autoPullOnly !== true && (r.manualEvidence === false || !Number.isInteger(r.manualAccounts))).map(r => String(r.productId));
  const reviewFailedIds = withId.filter(r => r.reviewFailed).map(r => String(r.productId));
  const alreadyPlannedIds = withId.filter(r => r.alreadyPlanned).map(r => String(r.productId));
  const ambiguousCount = parsed.filter(r => r.ambiguous || r.idCount === 0).length;
  const ready = uniqueIds.length === cap
    && withId.length === cap
    && withId.every(r => r.alreadyPlanned !== true && r.autoPullOnly !== true && r.manualEvidence !== false && Number.isInteger(r.manualAccounts) && r.manualAccounts >= 1 && !r.reviewFailed);
  return {
    ready,
    uniqueCount: uniqueIds.length,
    uniqueIds,
    rowCount: parsed.length,
    deficientIds: [...new Set(deficientIds)],
    unknownManualIds: [...new Set(unknownManualIds)],
    reviewFailedIds: [...new Set(reviewFailedIds)],
    alreadyPlannedIds: [...new Set(alreadyPlannedIds)],
    ambiguousCount,
    capacity: cap,
  };
}

// Remove only rows with CURRENT real-row evidence of being clearly deficient
// (0 manual accounts; R32: 1 or 2 both qualify) or clearly review-failed; an
// unparsable/unknown row is
// NEVER removed on a parse failure. Then backfill from not-yet-attempted catalog
// products until 30 valid, each with at least 1 manual account, or the catalog is
// exhausted. Each candidate is tried at
// most once per day. Only the CURRENT creation local-draft products are removed;
// the workflow never clicks the management page's existing-ad delete.
function planRemovalAndBackfill(input) {
  const biz = bizOf(input.business);
  const capacity = Number.isInteger(input.capacity) ? input.capacity : biz.productsPerPlan;
  const rows = (input.rows || []).map(r => {
    if (r && r.unbindableExhausted === true) {
      return Object.assign({}, r, {
        autoPullOnly: true, manualAccounts: 0, manualEvidence: false, manualCountKnown: true,
      });
    }
    if (r && r.productId != null && Number.isInteger(r.manualAccounts)
      && (r.manualEvidence === true || r.autoPullOnly === true || r.alreadyPlanned === true || r.reviewFailed === true)) {
      return r;
    }
    const parsed = parseMainTableRow(String((r && r.text) || (r && r) || ""));
    return Object.assign({}, r, parsed, {
      productId: (r && r.productId != null) ? r.productId : parsed.productId,
      alreadyPlanned: (r && r.alreadyPlanned === true) || parsed.alreadyPlanned === true,
      reviewFailed: (r && r.reviewFailed === true) || parsed.reviewFailed === true,
      autoPullOnly: (r && r.autoPullOnly === true) || parsed.autoPullOnly === true,
      manualAccounts: Number.isInteger(r && r.manualAccounts) ? r.manualAccounts : parsed.manualAccounts,
      manualEvidence: (r && r.manualEvidence === true) ? true : parsed.manualEvidence,
      manualCountKnown: (r && r.manualCountKnown === true) || parsed.manualCountKnown === true,
    });
  });
  const evidenceById = input.evidenceById && typeof input.evidenceById === 'object' ? input.evidenceById : {};
  const classifications = [];
  const removeIds = [];
  const removeReasons = {};
  for (const r of rows) {
    if (!r.productId) continue; // unknown/ambiguous parse => keep, never delete
    const id = String(r.productId);
    const cls = classifyAvailabilityEvidence({ ...r, ...(evidenceById[id] || {}) });
    classifications.push({ productId: id, kind: cls.kind, proven: cls.proven, actionable: cls.actionable, reason: cls.reason });
    if (r.reviewFailed) { removeIds.push(id); removeReasons[id] = 'review-failed'; }
    else if (r.alreadyPlanned) { removeIds.push(id); removeReasons[id] = 'already-planned'; }
    else if (r.autoPullOnly === true || r.manualEvidence !== false && Number.isInteger(r.manualAccounts) && r.manualAccounts < 1) {
      removeIds.push(id); removeReasons[id] = 'manual-accounts-' + r.manualAccounts;
    }
  }
  const uniqueRemove = [...new Set(removeIds)];
  const unknownIds = rows.filter(r => r.productId && !r.alreadyPlanned && !r.reviewFailed && r.autoPullOnly !== true && (r.manualEvidence === false || !Number.isInteger(r.manualAccounts))).map(r => String(r.productId));
  const currentValid = new Set(rows.filter(r => r.productId && !r.alreadyPlanned && r.manualEvidence !== false && Number.isInteger(r.manualAccounts) && r.manualAccounts >= 1 && !r.reviewFailed && !uniqueRemove.includes(String(r.productId))).map(r => String(r.productId)));
  const need = Math.max(0, capacity - currentValid.size);
  const attempted = input.attemptedSet instanceof Set ? input.attemptedSet : new Set((input.attempted || []).map(String));
  const published = input.publishedSet instanceof Set ? input.publishedSet : new Set((input.published || []).map(String));
  const backfillIds = [];
  for (const id of (unknownIds.length ? [] : (input.catalogRemainingIds || []))) {
    if (backfillIds.length >= need) break;
    const s = String(id);
    if (currentValid.has(s) || attempted.has(s) || published.has(s) || backfillIds.includes(s)) continue;
    backfillIds.push(s);
  }
  // Whole-batch vs partial is derived ONLY from the proven removal set: all 30 proven
  // duplicate/unbindable/review-failed is the real batch case (remove the batch, then
  // continue from the durable forward cursor); a mixed batch removes only the proven
  // bad rows and keeps the good ones. Any unknown row blocks removals entirely (the
  // caller's existing stop) and is reported explicitly, never silently deleted.
  const mode = uniqueRemove.length === 0 ? 'no-removal'
    : (uniqueRemove.length >= capacity ? 'whole-batch-removal' : 'partial-removal');
  return {
    removeIds: uniqueRemove,
    removeReasons,
    backfillIds,
    need,
    mode,
    requireNextPage: uniqueRemove.length > 0,
    blockedUnknownIds: [...new Set(unknownIds)],
    classifications,
    unknownIds: [...new Set(unknownIds)],
    catalogExhausted: backfillIds.length < need,
  };
}

// ── durable cursor forward-proof + post-binding review stability ────────────
// The catalog cursor is durable and shop-scoped (persisted in that shop's day state).
// A cursor may only move FORWARD on real proof: for a numeric category the platform's
// own observed page number must be exactly previous+1; a native scroll category keeps
// its category/tab cursor and NEVER claims a numeric page; a category switch resets to
// page 1. A late guidance/cancel/backfill callback can therefore never rewind the
// cursor or fabricate EOF. EOF is a state, not a timeout.
function advanceCatalogCursor(cursor, proof) {
  const prev = { category: null, page: 1, ...(cursor || {}) };
  const p = proof || {};
  if (p.kind === 'switch') {
    if (!p.category) return { ok: false, reason: 'cursor-switch-category-missing', cursor: prev };
    return { ok: true, cursor: { ...prev, category: String(p.category), page: 1, nativeEof: false } };
  }
  if (p.kind === 'native') {
    if (!p.category || String(p.category) !== String(prev.category)) return { ok: false, reason: 'cursor-native-category-drift', cursor: prev };
    if (p.eofProven === true) return { ok: true, cursor: { ...prev, page: 1, nativeEof: true } };
    if (p.freshDistinctIds !== true) return { ok: false, reason: 'cursor-native-advance-unproven', cursor: prev };
    return { ok: true, cursor: { ...prev, page: 1, nativeEof: false } };
  }
  if (p.kind === 'numeric') {
    const observed = Number(p.observedPage);
    const expected = Number.isInteger(p.expectedPage) ? p.expectedPage : Number(prev.page);
    if (!Number.isInteger(observed) || observed < 1) return { ok: false, reason: 'cursor-page-unknown', cursor: prev };
    if (observed !== expected + 1) return { ok: false, reason: observed <= expected ? 'cursor-not-forward' : 'cursor-page-skipped', cursor: prev };
    return { ok: true, cursor: { ...prev, page: observed, nativeEof: false } };
  }
  return { ok: false, reason: 'cursor-proof-kind-unknown', cursor: prev };
}

// Final fresh gate before any publish: 30 unique rows, each with >=1 manual account,
// no review-failed row, and the exact settings, observed on at least two consecutive
// stable reads. Unknown / not-yet-stable / drifting settings is never ready.
function bindingReadbackReconciled(readiness, expectedIds) {
  const actual = new Set(readiness.uniqueIds);
  return readiness.rowCount === expectedIds.length && actual.size === expectedIds.length
    && expectedIds.every(id => actual.has(String(id))) && readiness.ambiguousCount === 0
    && readiness.unknownManualIds.length === 0
    && (readiness.ready || readiness.deficientIds.length > 0);
}

function reviewStabilityContract(input) {
  const o = input || {};
  const cap = Number.isInteger(o.capacity) ? o.capacity : bizOf(o.business).productsPerPlan;
  const readiness = o.readiness && typeof o.readiness === 'object' ? o.readiness : evaluateReadiness(o.rows || [], cap, o.business);
  const reasons = [];
  if (readiness.ready !== true) reasons.push('readiness-not-ready');
  if (readiness.reviewFailedIds && readiness.reviewFailedIds.length) reasons.push('review-failed');
  if (readiness.alreadyPlannedIds && readiness.alreadyPlannedIds.length) reasons.push('already-planned');
  if (!(Number.isInteger(o.stableReads) && o.stableReads >= 2)) reasons.push('rows-not-stable');
  if (o.settingsRequired === true) {
    const s = o.settings || {};
    if (s.accountId == null || String(s.accountId) !== String((o.business || BUSINESS).accountId)) reasons.push('settings-account-unknown');
    if (s.commissionChecked !== true) reasons.push('commission-not-confirmed');
    if (s.optionalDirectPayChecked !== false) reasons.push('direct-pay-not-off');
    if (o.roi != null && Number(s.roi) !== Number(o.roi)) reasons.push('roi-mismatch');
    if (o.dailyBudget != null && Number(s.budget) !== Number(o.dailyBudget)) reasons.push('budget-mismatch');
  }
  return { ready: reasons.length === 0, reasons, readiness };
}

// ── add-confirmation dialog classification (req 8) ──────────────────────────
function classifyAddDialog(text, business) {
  const biz = bizOf(business);
  const t = String(text || '');
  if (!t.trim()) return { kind: 'empty', action: 'none', productIds: [] };
  if (t.includes(AUTO_PULL_MARK)) {
    const ids = [];
    const re = /ID[:：\s]*(\d{15,20})/g;
    let m;
    while ((m = re.exec(t))) ids.push(m[1]);
    // The dialog shows a product column AND an account column; the千川 account id
    // (16 digits) is NOT a product to skip. Drop it so the skip/backfill set is
    // accurate to product ids only.
    const uniq = [...new Set(ids)].filter(id => id !== String(biz.accountId));
    // Must CANCEL this dialog, deselect the identified product ids, and skip +
    // backfill them; never confirm (which would disable an existing plan's
    // auto-pull). If the ids cannot be determined, stop.
    if (uniq.length === 0) return { kind: 'auto-pull', action: 'stop', productIds: [], reason: 'auto-pull-ids-unknown' };
    return { kind: 'auto-pull', action: 'cancel', productIds: uniq };
  }
  if (/确定|确认/.test(t)) return { kind: 'unknown-confirm', action: 'stop', productIds: [] };
  return { kind: 'other', action: 'none', productIds: [] };
}

// ── final mutual-exclusion dialog + semantic button (req 12) ────────────────
function normalizeSpace(s) { return String(s || '').replace(/\s+/g, ''); }
function matchFinalExclusionDialog(text) {
  const norm = normalizeSpace(text);
  const exact = [FINAL_EXCLUSION_TEXT, FINAL_EXCLUSION_TEXT_V2].some(copy => norm === normalizeSpace(copy));
  return { known: exact, exact };
}
// getByText('确认发布') returns a SPAN today; its closest BUTTON is the real
// semantic button. Resolve the button, never the span, so a span-guard failure
// is not mis-recorded as "already clicked".
function resolveFinalPublishButton(getByTextResult) {
  const r = getByTextResult || {};
  if (r.tag === 'BUTTON') return { ok: true, target: 'button', via: 'direct-button' };
  if (r.closestButton === true) return { ok: true, target: 'button', via: 'span-closest-button' };
  return { ok: false, reason: 'semantic-button-not-resolved' };
}

// ── confirmation freeze / nonce / manifest hash (req 10/11) ─────────────────
function canonicalManifest(plan) {
  return JSON.stringify({
    planNumber: plan.planNumber,
    runId: String(plan.runId),
    businessDate: plan.businessDate,
    accountId: String(plan.accountId),
    planName: String(plan.planName || ''),
    roi: plan.roi,
    ...(plan.roiSource != null ? {roiSource: plan.roiSource} : {}),
    dailyBudget: plan.dailyBudget,
    commissionIncluded: plan.commissionIncluded === true,
    directPay: plan.directPay === true,
    boundAccounts: [...(plan.boundAccounts || [])].map(String).slice().sort(),
    productIds: (plan.productIds || []).map(String), // exact frozen order
    disclosures: {
      migration: [...((plan.disclosures && plan.disclosures.migration) || [])].map(String).sort(),
      precheck: [...((plan.disclosures && plan.disclosures.precheck) || [])].map(String).sort(),
      reviewFailed: [...((plan.disclosures && plan.disclosures.reviewFailed) || [])].map(String).sort(),
    },
  });
}
function manifestHash(plan) {
  return crypto.createHash('sha256').update(canonicalManifest(plan)).digest('hex');
}
function makeNonce() { return crypto.randomBytes(16).toString('hex'); }

// ── S17 手动原生 UI preflight receipt：纯校验 + 证据 hash ─────────────────────
// receipt 是 Root 操作者在原生页面现场核对出的完整前置事实：店/账户/业务日/本 run
// /第一份/计划名/30 个唯一商品（每项手动绑定账号数 >=1）/ROI/预算/含佣金/直投 Off。
// 这里只做**纯**结构对齐（口径与既有 profile 一致），不读页面、不写文件。
function canonicalManualUiReceipt(receipt) {
  const r = receipt || {};
  const goods = (r.goods || []).map(g => ({ id: String((g && g.id) == null ? '' : g.id), manualAccounts: Number(g && g.manualAccounts) }));
  return JSON.stringify({
    shop: String(r.shop || ''),
    accountId: String(r.accountId == null ? '' : r.accountId),
    businessDate: String(r.businessDate || ''),
    runId: String(r.runId || ''),
    planNumber: Number(r.planNumber),
    planName: String(r.planName || ''),
    roi: Number(r.roi),
    dailyBudget: Number(r.dailyBudget),
    commissionIncluded: r.commissionIncluded === true,
    directPay: r.directPay === true,
    goods,
  });
}
function manualUiReceiptHash(receipt) {
  return crypto.createHash('sha256').update(canonicalManualUiReceipt(receipt)).digest('hex');
}
// 严格合同校验：任何缺失/漂移都返回 { ok:false, reason }，调用方据此保持原 preparing、
// 零未来点击、零记录消费、零导入。
function validateManualUiReceipt(receipt, business) {
  const biz = bizOf(business);
  const r = receipt || {};
  const deny = reason => ({ ok: false, reason });
  if (!r || typeof r !== 'object' || Array.isArray(r)) return deny('receipt-missing');
  if (String(r.shop || '') !== String(biz.shop)) return deny('shop-mismatch');
  if (r.accountId == null || String(r.accountId) !== String(biz.accountId)) return deny('account-mismatch');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.businessDate || ''))) return deny('business-date-invalid');
  const runMatch = MANUAL_RUN_ORIGIN_RE.exec(String(r.runId || ''));
  if (!runMatch) return deny('run-id-not-manual-origin');
  if (runMatch[1] !== String(r.businessDate)) return deny('run-id-date-mismatch');
  if (Number(r.planNumber) !== 1) return deny('plan-number-not-1');
  if (!r.planName || typeof r.planName !== 'string') return deny('plan-name-missing');
  if (!Array.isArray(r.goods)) return deny('goods-missing');
  const perPlan = Number.isInteger(biz.productsPerPlan) ? biz.productsPerPlan : 30;
  if (r.goods.length !== perPlan) return deny('goods-count-not-' + perPlan);
  const ids = [];
  for (const g of r.goods) {
    if (!g || typeof g !== 'object') return deny('goods-entry-invalid');
    const id = String(g.id == null ? '' : g.id);
    if (!/^\d{15,20}$/.test(id)) return deny('goods-id-invalid');
    if (!Number.isInteger(Number(g.manualAccounts)) || Number(g.manualAccounts) < 1) return deny('goods-manual-accounts-below-1');
    ids.push(id);
  }
  if (new Set(ids).size !== ids.length) return deny('goods-ids-not-unique');
  if (r.productIds != null) {
    const pids = (Array.isArray(r.productIds) ? r.productIds : []).map(String);
    if (pids.length !== perPlan || new Set(pids).size !== perPlan) return deny('product-ids-not-' + perPlan + '-unique');
    if (JSON.stringify([...pids].sort()) !== JSON.stringify([...ids].sort())) return deny('product-ids-goods-mismatch');
  }
  if (!(Number(r.roi) > 0) || Number(r.roi) !== Number(biz.roi)) return deny('roi-mismatch');
  if (Number(r.dailyBudget) !== Number(biz.dailyBudget)) return deny('daily-budget-mismatch');
  if (r.commissionIncluded !== true) return deny('commission-not-included');
  if (r.directPay !== false) return deny('direct-pay-not-off');
  return { ok: true, reason: null, productIds: ids, perPlan };
}
// 由已验证 receipt + 现场观察到的 planId 构造一条独立事实（不含任何伪造的
// manifestHash / nonce / 消费痕迹），保留原 preparing 相位的 reason / runId 证据。
function buildManualUiPublicationFact(input) {
  const i = input || {};
  return {
    status: 'published-success',
    source: MANUAL_UI_SOURCE,
    planNumber: 1,
    planId: String(i.planId),
    planName: String(i.planName || ''),
    businessDate: String(i.businessDate),
    runId: String(i.runId),
    accountId: String(i.accountId),
    receiptHash: String(i.receiptHash),
    authorizationSource: String(i.authorizationSource || ''),
    productIds: (i.productIds || []).map(String),
    originalPhase: 'preparing',
    originalReason: i.originalReason == null ? null : String(i.originalReason),
    observedAt: new Date(i.nowMs === undefined ? Date.now() : i.nowMs).toISOString(),
  };
}

// Freeze a prepared plan into the confirmation artifact shown to the human. The
// frozen manifest hash binds the exact 30 ids + params + plan number + run + date.
function freezePlan(prepared, opts) {
  const o = opts || {};
  const biz = bizOf(o.business);
  const businessDate = prepared.businessDate || shanghaiDate(o.nowMs);
  const productIds = (prepared.productIds || []).map(String);
  const plan = {
    planNumber: prepared.planNumber,
    runId: prepared.runId,
    businessDate,
    accountId: String(prepared.accountId || biz.accountId),
    roi: prepared.roi != null ? prepared.roi : biz.roi,
    ...(prepared.roiSource === 'platform-24h' ? {roiSource: prepared.roiSource} : {}),
    dailyBudget: prepared.dailyBudget != null ? prepared.dailyBudget : biz.dailyBudget,
    commissionIncluded: prepared.commissionIncluded == null ? biz.commissionIncluded !== false : prepared.commissionIncluded !== false,
    directPay: prepared.directPay == null ? biz.directPay === true : prepared.directPay === true,
    boundAccounts: prepared.boundAccounts || biz.boundAccounts,
    productIds,
    planName: prepared.planName || null,
    disclosures: prepared.disclosures || { migration: [], precheck: [], reviewFailed: [] },
  };
  const hash = manifestHash(plan);
  const productsPerPlan = Number.isInteger(prepared.productsPerPlan)
    ? prepared.productsPerPlan
    : productIds.length;
  return {
    ...plan,
    // 目录耗尽部分发布：容量可为 1..biz.productsPerPlan；不进 hash，靠 productIds 自洽。
    productsPerPlan,
    catalogExhaustedPartial: prepared.catalogExhaustedPartial === true,
    manifestHash: hash,
    nonce: o.nonce || makeNonce(),
    confirmationId: o.confirmationId || ('conf-' + hash.slice(0, 16) + '-' + (o.nonce ? String(o.nonce).slice(0, 8) : makeNonce().slice(0, 8))),
    disclosures: prepared.disclosures || { migration: [], precheck: [], reviewFailed: [] },
    frozenAt: new Date(o.nowMs === undefined ? Date.now() : o.nowMs).toISOString(),
  };
}

// Validate a human confirmation request against the frozen artifact. ONLY an
// explicit POST carrying the exact action text + matching nonce + matching plan
// number + matching business date (still today) + matching manifest hash +
// accepted disclosures authorizes publication. GET/refresh, repeat POST (already
// consumed), wrong nonce, another plan, an old date, or a drifted manifest all
// produce ZERO clicks. There is no unattended auto-confirm path.
function validateConfirmation(frozen, request, opts) {
  const o = opts || {};
  const biz = bizOf(o.business);
  const req = request || {};
  const expectedBound = approvedTargets(biz);
  const deny = reason => ({ authorized: false, reason });
  if (String(req.method || '').toUpperCase() !== 'POST') return deny('not-a-post');
  if (req.action !== '确认发布本计划') return deny('action-text-mismatch');
  if (!frozen || !frozen.nonce || req.nonce !== frozen.nonce) return deny('nonce-mismatch');
  if (!Number.isInteger(frozen.planNumber) || frozen.planNumber < 1 || frozen.planNumber > effectivePlanLimit(biz)) return deny('plan-number-invalid');
  if (!frozen.runId || !frozen.planName || !frozen.confirmationId) return deny('frozen-identity-incomplete');
  const frozenCount = (frozen.productIds || []).length;
  const frozenUnique = new Set((frozen.productIds || []).map(String)).size;
  const expectedCount = Number.isInteger(frozen.productsPerPlan) ? frozen.productsPerPlan : biz.productsPerPlan;
  // 目录耗尽部分发布：允许 1..productsPerPlan；常态仍必须正好满额。
  const countOk = frozen.catalogExhaustedPartial === true
    ? (frozenCount >= 1 && frozenCount <= biz.productsPerPlan && frozenCount === frozenUnique && frozenCount === expectedCount)
    : (frozenCount === biz.productsPerPlan && frozenUnique === biz.productsPerPlan && expectedCount === biz.productsPerPlan);
  if (String(frozen.accountId) !== String(biz.accountId)
    || !(Number(frozen.roi) > 0) || Number(frozen.roi) !== Number(biz.roi) || Number(frozen.dailyBudget) !== Number(biz.dailyBudget)
    || frozen.commissionIncluded !== true || frozen.directPay !== false
    || !Array.isArray(frozen.boundAccounts) || frozen.boundAccounts.length < 1
    || (expectedBound && JSON.stringify([...(frozen.boundAccounts || [])].map(String).sort()) !== JSON.stringify(expectedBound.map(String).sort()))
    || !countOk) return deny('frozen-manifest-invalid');
  if (Number(req.planNumber) !== Number(frozen.planNumber)) return deny('plan-number-mismatch');
  if (req.manifestHash !== frozen.manifestHash || manifestHash(frozen) !== frozen.manifestHash) return deny('manifest-drift');
  if (req.businessDate !== frozen.businessDate) return deny('business-date-mismatch');
  const today = shanghaiDate(o.nowMs);
  if (frozen.businessDate !== today) return deny('stale-date-not-today');
  if (req.acceptedDisclosures !== true) return deny('disclosures-not-accepted');
  const consumed = o.consumed instanceof Set ? o.consumed : new Set(o.consumed || []);
  if (consumed.has(frozen.confirmationId)) return deny('confirmation-already-consumed');
  return {
    authorized: true, reason: null,
    authorization: {
      runId: frozen.runId,
      accountId: frozen.accountId,
      planName: frozen.planName,
      confirmationId: frozen.confirmationId,
      manifestHash: frozen.manifestHash,
      businessDate: frozen.businessDate,
      planNumber: frozen.planNumber,
      productIds: frozen.productIds.slice(),
      boundAccounts: frozen.boundAccounts.slice(),
      roi: frozen.roi, dailyBudget: frozen.dailyBudget, commissionIncluded: true,
      directPay: frozen.directPay,
    },
  };
}

// ── publish result readback (req 13) ────────────────────────────────────────
// A publish CLICK is never business success. Wait for the management page under
// the exact account, switch to 商品自选, find the unique row by the exact plan
// name, and read back the real plan id / 30 products / 1-2 manual accounts / ROI15 /
// budget300 / commission / status. A timeout ALONE is 'unknown' (the redirect can
// take several seconds), never 'failed'; unknown is read-only, no auto re-submit.
function classifyPublishOutcome(readback, expected) {
  const rb = readback || {};
  const exp = expected || {};
  if (rb.found !== true) {
    return { outcome: 'unknown', reason: rb.reason || 'plan-row-not-found-yet', planId: null };
  }
  if (exp.planName && rb.planName !== exp.planName) {
    return { outcome: 'unknown', reason: 'plan-name-mismatch', planId: rb.planId || null };
  }
  if (rb.uniqueRow !== true) return { outcome: 'unknown', reason: 'plan-row-not-unique', planId: rb.planId || null };
  if (exp.accountId && String(rb.accountId || '') !== String(exp.accountId)) return { outcome: 'unknown', reason: 'account-identity-mismatch', planId: String(rb.planId) };
  if ((exp.existingPlanIds || []).map(String).includes(String(rb.planId))) return { outcome: 'unknown', reason: 'plan-id-not-new', planId: String(rb.planId) };
  const expProductCount = exp.productsPerPlan != null ? Number(exp.productsPerPlan) : 30;
  const expRoi = exp.roi != null ? Number(exp.roi) : 15;
  const expBudget = exp.dailyBudget != null ? Number(exp.dailyBudget) : 300;
  const failures = [];
  if (rb.productCount !== expProductCount) failures.push('productCount=' + rb.productCount);
  // R32: a plan row carries at least one of the approved manual targets;
  // 0 / >2 / non-integer readback is a field mismatch, never a success.
  if (!(rb.accountCount === 1 || rb.accountCount === 2)) failures.push('accountCount=' + rb.accountCount);
  if (Number(rb.roi) !== expRoi) failures.push('roi=' + rb.roi);
  if (Number(rb.dailyBudget) !== expBudget) failures.push('budget=' + rb.dailyBudget);
  if (rb.commissionIncluded !== true) failures.push('commission=' + rb.commissionIncluded);
  const FAILED_STATUS = ['已拒绝', '已终止', '已删除', '创建失败', '发布失败'];
  // 发布结果与投放状态独立：字段一致的已暂停计划依然有可核验的发布凭据。
  const PUBLISHED_STATUS = ['投放中', '审核中', '预算不足', '已暂停'];
  if (rb.status && FAILED_STATUS.includes(rb.status)) {
    return { outcome: 'failed', reason: 'status=' + rb.status, planId: rb.planId || null };
  }
  if (!/^\d{12,20}$/.test(String(rb.planId || ''))) return { outcome: 'unknown', reason: 'plan-id-missing-or-invalid', planId: null };
  if (failures.length > 0) {
    return { outcome: 'unknown', reason: 'field-mismatch:' + failures.join(','), planId: rb.planId || null };
  }
  if (!rb.status || !PUBLISHED_STATUS.includes(rb.status)) {
    return { outcome: 'unknown', reason: 'status-unrecognized:' + (rb.status || 'none'), planId: rb.planId || null };
  }
  return { outcome: 'success', reason: null, planId: rb.planId ? String(rb.planId) : null, status: rb.status };
}

// ── post-publish enable check (req 14) ──────────────────────────────────────
// Read the shop's real current state first. If already enabled => ZERO action. If
// genuinely paused, reuse the EXISTING locked daily-enable capability via an
// injected hook whose lock contract is explicit; if no verified same-shop locked
// entry is available, STOP at 'needs-existing-enable-capability' and report the
// gap. Never bypass the monitor in-flight lock, never rewrite the enable
// algorithm / locking / forced / cost-ratio rules, never clear the daily dedup,
// and never claim already_done_today means "enabled".
function planPostPublishEnable(currentState, deps) {
  const cs = currentState || {};
  const d = deps || {};
  if (cs.enabled === true) return { action: 'none', status: 'already-enabled' };
  if (cs.enabled === null || cs.enabled === undefined || cs.readOk !== true) {
    return { action: 'stop', status: 'unknown-current-state', reason: cs.reason || 'read-current-state-failed' };
  }
  // cs.enabled === false => genuinely paused
  const hook = d.enableHook;
  if (hook && hook.lockContractVerified === true && typeof hook.run === 'function') {
    return { action: 'delegate', status: 'delegated-to-existing-locked-enable', via: hook.name || 'locked-enable-hook' };
  }
  return {
    action: 'stop',
    status: 'needs-existing-enable-capability',
    gap: '未验证的同店受锁正常开启入口：不绕过监控在途锁、不改锁定/forced/费比规则、不清每日去重、不声称自动开启全闭环',
  };
}

// ── S65 preparation diagnostics: whitelist sanitizers (fail-closed to null; unknown fields dropped) ──
// These helpers never invent values; they only copy through what the real driver already returned,
// after field-level whitelisting. Any unexpected / secret-shaped field is dropped to null. The full
// driver object, row text, accounts, IDs, URLs, cookies and paths are never propagated.
const SETTINGS_NUMBER_RE = /^\d+(?:\.\d{1,4})?$/;
const SETTINGS_PLAN_NAME_RE = /^[\u3400-\u4DBF\u4E00-\u9FFF0-9_:.\-]{1,48}$/;
function sanitizeSettingsScalar(value, kind) {
  if (value === null || value === undefined) return null;
  if (kind === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.length <= 16 && SETTINGS_NUMBER_RE.test(value)) return value;
    return null;
  }
  if (kind === 'bool') return value === true || value === false ? value : null;
  if (kind === 'planName') {
    if (typeof value !== 'string' || value.length === 0 || value.length > 48) return null;
    return SETTINGS_PLAN_NAME_RE.test(value) ? value : null;
  }
  return null;
}
function sanitizeSettingsSide(side) {
  if (!side || typeof side !== 'object') return null;
  return {
    roi: sanitizeSettingsScalar(side.roi, 'number'),
    budget: sanitizeSettingsScalar(side.budget, 'number'),
    commissionChecked: sanitizeSettingsScalar(side.commissionChecked, 'bool'),
    optionalDirectPayChecked: sanitizeSettingsScalar(side.optionalDirectPayChecked, 'bool'),
    planName: sanitizeSettingsScalar(side.planName, 'planName'),
  };
}
function sanitizeSettingsDiagnostic(expected, observed) {
  const e = sanitizeSettingsSide(expected), o = sanitizeSettingsSide(observed);
  if (!e && !o) return null;
  return { expected: e, observed: o };
}
const BINDING_DIAG_PHASE_ENUM = new Set([
  'initial-auto-drawer', 'reopened-anchor', 'panel-candidate', 'pre-header',
  'panel-navigation', 'before-header',
]);
function sanitizeBindingDiagnostic(diag) {
  if (!diag || typeof diag !== 'object') return null;
  const numOr = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const phase = typeof diag.phase === 'string' && BINDING_DIAG_PHASE_ENUM.has(diag.phase) ? diag.phase : null;
  return {
    phase,
    rowCount: numOr(diag.rowCount),
    knownCheckedCount: numOr(diag.knownCheckedCount),
    unknownStateCount: numOr(diag.unknownStateCount),
    selectedCount: numOr(diag.selectedCount),
    totalCount: numOr(diag.totalCount),
  };
}
function readinessSummary(readiness, phase, round) {
  if (!readiness || typeof readiness !== 'object') return null;
  const numOr = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const arrLen = v => (Array.isArray(v) ? v.length : null);
  return {
    phase: typeof phase === 'string' ? phase.slice(0, 24) : null,
    round: numOr(round),
    rowCount: numOr(readiness.rowCount),
    uniqueCount: numOr(readiness.uniqueCount),
    deficientCount: arrLen(readiness.deficientIds),
    unknownManualCount: arrLen(readiness.unknownManualIds),
    reviewFailedCount: arrLen(readiness.reviewFailedIds),
    ambiguousCount: numOr(readiness.ambiguousCount),
    capacity: numOr(readiness.capacity),
    ready: readiness.ready === true,
  };
}
// Callback errors are CAUGHT here — a diagnostic callback must never alter business behavior.
// Hard cap 31 per plan (existing round cap 30 → initial + 30 emissions max).
function makePreparationEmitter(cb) {
  if (typeof cb !== 'function') return () => {};
  let count = 0;
  return (readiness, phase, round) => {
    if (count >= 31) return;
    const summary = readinessSummary(readiness, phase, round);
    if (!summary) return;
    count++;
    try { cb(summary); } catch (_) { /* swallow: diagnostics must never leak failure into flow */ }
  };
}

// ── high-level orchestration (DI; prepared => ready-awaiting-confirmation) ──
// preparePlan NEVER publishes. It assembles the frozen manifest and stops at
// 'ready-awaiting-confirmation'. publishConfirmedPlan requires a validated
// one-shot confirmation and delegates the real click + durable consumption to the
// R9 guard's runPublishPlan (persist-before-click), then handles the final
// mutual-exclusion dialog and the management-page readback.
async function preparePlan(deps) {
  const d = deps || {};
  const biz = bizOf(d.business);
  const businessDate = d.businessDate || shanghaiDate(d.nowMs);
  const dayState = d.dayState || newDayState(businessDate);
  if (d.requireRealDrivers === true) {
    const required = ['openCreationPage', 'browseProducts', 'bindAccountsToAll', 'readMainTable', 'repairDraft', 'configurePlan', 'persistState'];
    const missing = required.filter(k => typeof d[k] !== 'function');
    if (missing.length) return { status: 'stopped', stage: 'driver-contract', reason: 'missing-real-driver:' + missing.join(','), businessDate };
    if (hasUnresolvedPlan(dayState)) return { status: 'stopped', stage: 'state-recovery', reason: 'pending-or-unknown-plan-requires-read-only-recovery', businessDate };
  }
  const publishedSet = d.publishedSet instanceof Set ? d.publishedSet : new Set((d.publishedIds || []).map(String));
  const attemptedSet = new Set((dayState.attempted || []).map(String));
  const emitReadiness = makePreparationEmitter(d.onPreparationDiagnostic);
  let workingState = { ...dayState, attempted: [...(dayState.attempted || [])], lastSelected: [...(dayState.lastSelected || [])], hints: { ...(dayState.hints || {}) } };
  const persistState = typeof d.persistState === 'function' ? d.persistState : async () => {};
  workingState.active = { status: 'preparing', planNumber: d.planNumber || null, runId: d.runId || null, businessDate };
  await persistState(workingState);
  const saveProgress = async patch => {
    workingState = { ...workingState, ...patch };
    await persistState(workingState);
  };

  // 1) open a fresh page in the verified context at the known creation URL and
  //    prove the real header account + the commission option before selecting.
  const creation = await d.openCreationPage({ url: biz.creationUrl });
  const header = verifyCreationHeader(creation.header, biz);
  if (!header.ok) {
    // Keep the current page, report, and stop; do not guess a switch or drop a draft.
    return { status: 'stopped', stage: 'creation-header', reason: header.reason, businessDate };
  }

  // 2) deterministic selection across category tabs / pages up to 30 unique valid
  //    products, honoring today’s publications, attempts and cursor.
  // 目录耗尽且已选 ≥1：提交剩余 N 并继续发布（用户 2026-11-22）。
  let catalogExhaustedPartial = false;
  let effectiveCapacity = biz.productsPerPlan;
  let selected = [...(workingState.lastSelected || [])];
  let hints = { ...(workingState.hints || {}) };
  let browse = null;
  const categories = d.categoryOrder || CATEGORY_TAB_ORDER;
  const adoptBrowseSelection = async (browseResult) => {
    selected = (browseResult.selectedIds || []).map(String);
    hints = browseResult.hints || hints;
    workingState = {
      ...workingState, lastSelected: selected, hints,
      attempted: [...new Set([...(workingState.attempted || []), ...((browseResult && browseResult.attempted) || [])])],
      cursor: (browseResult && browseResult.cursor) || workingState.cursor,
    };
    await persistState(workingState);
    if (browseResult.catalogExhaustedPartial === true && browseResult.lastPageReached === true
      && selected.length > 0 && selected.length < biz.productsPerPlan) {
      catalogExhaustedPartial = true;
      catalogLastPageReached = true;
    }
  };
  let catalogLastPageReached = false;
  const commitCatalogExhaustPartial = async (browseResult) => {
    await adoptBrowseSelection(browseResult);
    if (typeof d.commitPicker !== 'function') {
      return { status: 'stopped', stage: 'selection', reason: 'catalog-exhausted-partial-commit-driver-missing', selected, businessDate };
    }
    const committed = await d.commitPicker({
      baseSelectedCount: 0, expectedCapacity: selected.length, allowPartial: true,
    });
    if (!committed || committed.submitted !== true) {
      return {
        status: 'stopped', stage: 'selection',
        reason: 'catalog-exhausted-partial-commit-failed:' + ((committed && committed.reason) || 'not-submitted'),
        selected, businessDate,
      };
    }
    catalogExhaustedPartial = true;
    catalogLastPageReached = browseResult.lastPageReached === true;
    effectiveCapacity = selected.length;
    return null;
  };
  const browseFrom = async request => {
    try {
      return await d.browseProducts(request);
    } catch (error) {
      // A broken native cursor cannot prove the next native list. Switching to the
      // independently verified numeric list is allowed only with an empty picker.
      if (error?.message !== 'native-catalog-anomaly:catalog-cursor-chain-broken'
        || request.categories.length === 1 || request.selectedIds.length !== 0 || workingState.lastSelected.length !== 0) throw error;
      await saveProgress({ catalogFallbackToAll: true });
      return d.browseProducts({ ...request, categories: ['全部'], resetCursor: true, allowAttemptedReuse: true });
    }
  };
  if (typeof d.browseProducts === 'function') {
    const rescan = d.restartExhaustedCatalog === true && selected.length === 0;
    browse = await browseFrom({
      selectedIds: selected, hints, publishedSet, attemptedSet,
      cursor: workingState.cursor || { category: workingState.category || CATEGORY_TAB_ORDER[0], page: workingState.page || 1 },
      needed: biz.productsPerPlan - selected.length,
      categories,
      onProgress: saveProgress,
      ...(rescan || d.reuseClosedDraftCandidates === true ? { allowAttemptedReuse: true } : {}),
      ...(rescan ? { resetCursor: true } : {}),
    });
    if (!browse || browse.ok !== true) {
      let reason = String((browse && browse.reason) || 'real-selection-not-confirmed');
      let partial = ((browse && browse.selectedIds) || selected || []).map(String);
      // 目录耗尽且本轮 0 选中：不清空 attempted，从头复扫并允许勾选已 attempted 未发布商品。
      // 避免上次未提交勾选被记入 attempted 后下轮永远选不满、也无法偏提交。
      if (!rescan && partial.length === 0 && /catalog-exhausted|^below-20-last-page-not-reached$/.test(reason)) {
        browse = await browseFrom({
          selectedIds: [], hints, publishedSet, attemptedSet,
          cursor: { category: categories[0], page: 1 },
          needed: biz.productsPerPlan,
          categories,
          onProgress: saveProgress,
          allowAttemptedReuse: true,
          resetCursor: true,
        });
        if (browse && browse.ok === true) {
          await adoptBrowseSelection(browse);
        } else {
          reason = String((browse && browse.reason) || reason);
          partial = ((browse && browse.selectedIds) || []).map(String);
          if (/catalog-exhausted/.test(reason) && partial.length >= 1 && partial.length < biz.productsPerPlan
            && (partial.length > 20 || (browse && browse.lastPageReached === true))) {
            const stopped = await commitCatalogExhaustPartial(browse);
            if (stopped) return stopped;
          } else if (partial.length < 20 && !(browse && browse.lastPageReached === true)) {
            return { status: 'stopped', stage: 'selection', reason: 'below-20-last-page-not-reached', selected: partial, businessDate };
          } else {
            return { status: 'stopped', stage: 'selection', reason, selected: partial, businessDate };
          }
        }
      } else if (/catalog-exhausted/.test(reason) && partial.length >= 1 && partial.length < biz.productsPerPlan
        && (partial.length > 20 || (browse && browse.lastPageReached === true))) {
        const stopped = await commitCatalogExhaustPartial(browse);
        if (stopped) return stopped;
      } else if (partial.length > 0 && partial.length < 20 && !(browse && browse.lastPageReached === true)) {
        return { status: 'stopped', stage: 'selection', reason: 'below-20-last-page-not-reached', selected: partial, businessDate };
      } else {
        return { status: 'stopped', stage: 'selection', reason, selected: partial, businessDate };
      }
    } else {
      await adoptBrowseSelection(browse);
    }
  } else {
    let capacity = biz.productsPerPlan - selected.length;
    const categories = d.categoryOrder || CATEGORY_TAB_ORDER;
    outer:
    for (const category of categories) {
      let page = dayState.page || 1;
      for (;;) {
        const cards = await d.readPageCards({ category, page });
        const step = selectFromPage(
          { selectedIds: selected, hints, publishedSet, attemptedSet, capacity: biz.productsPerPlan },
          cards,
        );
        selected = step.selectedIds; hints = step.hints;
        capacity = biz.productsPerPlan - selected.length;
        if (step.full) break outer;
        const adv = await d.goNextPage({ category, page });
        if (!adv || adv.confirmed !== true) break;
        if (adv.observedPage != null && adv.observedPage <= page) break;
        page = adv.observedPage;
      }
    }
  }
  if (selected.length < 1) {
    return { status: 'stopped', stage: 'selection-incomplete', reason: 'catalog-exhausted-no-products', selected, businessDate };
  }
  if (selected.length < biz.productsPerPlan && !catalogExhaustedPartial) {
    return { status: 'stopped', stage: 'selection-incomplete', reason: 'catalog-exhausted', selected, businessDate };
  }
  if (catalogExhaustedPartial) effectiveCapacity = selected.length;

  // 3) bind the approved target accounts to every product (header select-all once
  //    + batch apply), then read the main table and remove/backfill until 30 valid,
  //    each with at least 1 manually bound target account (R32; 2 is also fine).
  const binding = await d.bindAccountsToAll({ productIds: selected, ...(catalogExhaustedPartial ? { catalogExhaustedPartial } : {}) });
  let latestBinding = binding && binding.ok === true ? binding : null;
  // Account binding and plan configuration are both followed by a bounded PASSIVE read
  // of the CURRENT 30 rows: the platform can raise 广告审核不通过 a few seconds after the
  // first ready read. When the real driver exposes awaitMainTableStable the contract
  // uses its stable rows ONLY when the read itself proved stability (ok===true); a
  // timed-out / unproven read never donates its partial rows as ready. Otherwise the
  // plain read is used exactly as before.
  const readRows = async () => {
    if (typeof d.awaitMainTableStable === 'function') {
      const stable = await d.awaitMainTableStable({ capacity: effectiveCapacity });
      if (!stable || stable.ok !== true) {
        return { ok: false, reason: (stable && stable.reason) || 'main-table-not-stable', rows: [], stableReads: stable && stable.stableReads };
      }
      return { ok: true, rows: Array.isArray(stable.rows) ? stable.rows : [], stableReads: stable.stableReads };
    }
    return { ok: true, rows: await d.readMainTable(), stableReads: null };
  };
  let bindingFailedIds = (binding && Array.isArray(binding.failedIds)) ? binding.failedIds.map(String) : [];
  let bindingRows = (binding && Array.isArray(binding.rows)) ? binding.rows : null;
  // Explicit per-product proofs that are allowed to survive into repair: only alreadyPlanned
  // flags (explicit platform copy / settled hover tooltip) for the CURRENT batch's ids.
  const rememberDuplicates = async rows => {
    const ids = [...new Set((Array.isArray(rows) ? rows : [])
      .filter(r => r?.productId && r.alreadyPlanned === true)
      .map(r => String(r.productId)))];
    if (ids.length) {
      for (const id of ids) publishedSet.add(id);
      await saveProgress({alreadyPlannedIds:[...new Set([...(workingState.alreadyPlannedIds || []), ...ids])]});
    }
    return ids;
  };
  let provenDuplicateIds = [];
  let mainRows;
  const normalizeReplacementRows = rows => rows.map(r => {
    if (r && r.unbindableExhausted === true) {
      return { ...r, autoPullOnly: true, manualAccounts: 0, manualEvidence: false, manualCountKnown: true };
    }
    if (r && r.productId != null && Number.isInteger(r.manualAccounts)
      && (r.manualEvidence === true || r.autoPullOnly === true || r.alreadyPlanned === true || r.reviewFailed === true)) return r;
    const parsed = parseMainTableRow(String(r?.text || ''));
    return {
      ...r, ...parsed, productId: r?.productId ?? parsed.productId,
      alreadyPlanned: r?.alreadyPlanned === true || parsed.alreadyPlanned === true,
      reviewFailed: r?.reviewFailed === true || parsed.reviewFailed === true,
      autoPullOnly: r?.autoPullOnly === true || parsed.autoPullOnly === true,
      manualAccounts: Number.isInteger(r?.manualAccounts) ? r.manualAccounts : parsed.manualAccounts,
      manualEvidence: r?.manualEvidence === true || parsed.manualEvidence,
      manualCountKnown: r?.manualCountKnown === true || parsed.manualCountKnown,
    };
  });
  if (d.requireRealDrivers === true && (!binding || binding.ok !== true)) {
    // A failed bind is NOT automatically a stop any more: when the binder itself returns
    // the REAL current rows, or the main table can be read, a WHOLE batch whose every row
    // carries explicit platform evidence (already planned / review failed / definite zero
    // manual) is exactly the incident's whole-batch repair case. Anything less than a fully
    // proven batch (a missing row, an unknown manual state, a gray checkbox, a partial set)
    // keeps the original zero-removal stop.
    let candidates = null;
    // 2026-11-22：binder 已穷举整批不可绑并带回证据行时，优先用这些行做轮转证明；
    // 此时账号抽屉往往还开着，强行 awaitMainTableStable 会读空主表并中断轮转。
    const binderExhaustedRows = binding && binding.batchUnbindableExhausted === true
      && bindingRows && bindingRows.length === effectiveCapacity
      && selected.every(id => bindingRows.some(r => String(r.productId) === String(id)))
      ? bindingRows
      : null;
    if (binderExhaustedRows) {
      candidates = binderExhaustedRows;
    } else if (typeof d.awaitMainTableStable === 'function') {
      const rr = await readRows();
      if (!rr.ok) {
        return { status: 'stopped', stage: 'stable-read', reason: 'binding-failure-' + rr.reason, businessDate };
      }
      candidates = rr.rows;
    } else {
      candidates = bindingRows && bindingRows.length ? bindingRows : (await readRows()).rows;
    }
    // A stable fresh read must not silently DROP the binder's explicit per-product proof
    // (that is how a hover-proven duplicate batch used to fall back to "unknown"). Merge
    // only the explicit flags, keyed by the exact id, and only for this batch's selection.
    if (candidates && bindingRows && bindingRows.length) {
      const batchIds = new Set(selected.map(String));
      candidates = mergeSettledPanelEvidence(candidates, bindingRows.filter(r => r && batchIds.has(String(r.productId))));
    }
    // 2026-11-22 整批轮转修复：新鲜主表行必须先过解析器（autoPullOnly/已知零绑定），
    // 否则 allProven 的 every() 在未解析行上全 false → 轮转永不触发（用户 2026-11-21 指令：
    // 30 个全部无法绑定就翻目录下一页换一批，翻完最后一页才正常终止）。
    // 2026-11-22 续（用户纠正）：乘方 bug——曾发布商品可选但绑不上；reader 可能留下
    // autoPullOnly:false + manualAccounts:null，必须允许再解析。binder 穷举置灰后的
    // unbindableExhausted 也算整批可换证据（不必等待联盟/已存在计划文案）。
    // 已有明确 manualAccounts/manualEvidence 的行绝不能被 parse 覆盖冲掉。
    candidates = normalizeReplacementRows(candidates);
    const readback = candidates && candidates.length ? evaluateReadiness(candidates, effectiveCapacity, biz) : null;
    const proof = candidates && candidates.length
      ? planRemovalAndBackfill({ rows: candidates, capacity: effectiveCapacity, attemptedSet, publishedSet, catalogRemainingIds: d.catalogRemainingIds || [] })
      : null;
    const batchUnbindableExhausted = binding && binding.batchUnbindableExhausted === true
      && Array.isArray(binding.failedIds) && binding.failedIds.map(String).length === effectiveCapacity
      && selected.every(id => binding.failedIds.map(String).includes(String(id)));
    const allProven = !!proof
      && candidates.length === effectiveCapacity
      && readback.uniqueCount === effectiveCapacity
      && readback.unknownManualIds.length === 0
      && readback.ambiguousCount === 0
      && proof.blockedUnknownIds.length === 0
      && proof.removeIds.length === effectiveCapacity
      // Replaceable: explicit platform copy OR binder-exhausted unbindable batch (乘方可选不可绑).
      && (batchUnbindableExhausted || candidates.every(r => r.alreadyPlanned === true || r.reviewFailed === true || r.autoPullOnly === true || r.unbindableExhausted === true));
    const reconciled = binding?.reason === 'manual-account-bind-readback-does-not-match-recorded-outcome'
      && readback && bindingReadbackReconciled(readback, selected);
    if (!allProven && !reconciled) {
      const bindingDiag = sanitizeBindingDiagnostic(binding && binding.diag);
      return {
        status: 'stopped', stage: 'account-binding',
        reason: (binding && binding.reason) || 'native-binding-not-confirmed',
        bindingDiag, bindingEvidence: { proven: false, rowCount: candidates ? candidates.length : 0, removable: proof ? proof.removeIds.length : 0, unknown: readback ? readback.unknownManualIds.length : null },
        businessDate,
      };
    }
    bindingFailedIds = proof.removeIds.slice();
    mainRows = candidates;
  } else {
    const rr = await readRows();
    if (!rr.ok) {
      return { status: 'stopped', stage: 'stable-read', reason: 'pre-configuration-' + rr.reason, businessDate };
    }
    mainRows = mergeSettledPanelEvidence(rr.rows, bindingRows);
  }
  provenDuplicateIds = await rememberDuplicates(mainRows);
  hints = mergeCardHints(hints, mainRows.map(r => ({
    productId: r.productId, text: r.text || '', migrationWarning: r.migrationWarning,
    precheckRisk: r.precheckRisk || r.precheck, reviewFailed: r.reviewFailed,
  })));
  workingState = { ...workingState, hints };
  await persistState(workingState);
  let readiness = evaluateReadiness(mainRows, effectiveCapacity);
  emitReadiness(readiness, 'initial', 0);
  let finalRows = mainRows;
  // 2026-11-22：乘方可选不可绑密度高时，每轮 repair 往往只多绑 0~1 个；
  // 原 productsPerPlan(30) 轮上限会在仍差十几时 still-not-30-valid 停死。
  // 放宽到 90，仍有界；连续无进展由下方 repair-made-no-progress / readiness 门收住。
  const maxRepairRounds = Math.max(biz.productsPerPlan * 3, 90);
  // 超过 20 且不可绑数量连续两轮不降：删掉绑不上的，直接发布，不再补品。
  let bindStall = 0;
  let lastUnboundCount = null;
  for (let round = 0; !readiness.ready && round < maxRepairRounds; round++) {
    if (readiness.unknownManualIds.length) {
      // 2026-11-21 诊断：未知绑定证据的主表行原文（本地 stdout，便于人工判断解析缺口）
      try { const unknownRows = mainRows.filter(r => readiness.unknownManualIds.includes(r.productId)); console.log(JSON.stringify({ op: 'diag-unknown-binding-rows', rows: unknownRows.map(r => ({ productId: r.productId, manualAccounts: r.manualAccounts, text: String(r.text || '').replace(/s+/g, ' ').slice(0, 160) })) }, null, 1)); } catch (_) {}
      return { status: 'stopped', stage: 'readiness', reason: 'manual-binding-evidence-unknown-no-removal', readiness, businessDate };
    }
    const plan = planRemovalAndBackfill({
      rows: mainRows, capacity: effectiveCapacity,
      attemptedSet, publishedSet, catalogRemainingIds: d.catalogRemainingIds || [],
    });
    if (!plan.removeIds.length) {
      return { status: 'stopped', stage: 'readiness', reason: plan.catalogExhausted ? 'catalog-exhausted-no-safe-repair' : 'no-current-row-evidence-for-removal', readiness, plan, businessDate };
    }
    // 目录已耗尽且本批全部不可绑：没有下一页可换，直接停（不再整批轮转）。
    if (catalogExhaustedPartial && plan.mode === 'whole-batch-removal') {
      return { status: 'stopped', stage: 'readiness', reason: 'catalog-exhausted-all-unbindable', readiness, plan, businessDate };
    }
    const boundCount = Math.max(0, effectiveCapacity - plan.need);
    if (lastUnboundCount != null && plan.removeIds.length >= lastUnboundCount) bindStall += 1;
    else bindStall = 0;
    lastUnboundCount = plan.removeIds.length;
    // 不足 20：不允许因绑不上提前发布，继续补到「全部」最后一页。
    const publishBoundNow = boundCount > 20 && bindStall >= 2
      && plan.mode === 'partial-removal' && plan.blockedUnknownIds.length === 0;
    const removeWithoutBackfill = publishBoundNow || (catalogExhaustedPartial
      && (catalogLastPageReached || boundCount > 20)
      && boundCount > 0 && plan.mode === 'partial-removal' && plan.blockedUnknownIds.length === 0);
    let repaired;
    try {
      repaired = await d.repairDraft({
        removeIds: plan.removeIds,
        backfillIds: removeWithoutBackfill ? [] : plan.backfillIds,
        backfillCount: removeWithoutBackfill ? 0 : plan.need,
        rows: mainRows,
        state: workingState,
        publishedSet,
        attemptedSet,
        hints,
        failedIds: bindingFailedIds,
        bindingRows: bindingRows || mainRows,
        provenDuplicateIds,
        repairMode: removeWithoutBackfill ? 'remove-only-publish' : plan.mode,
        requireNextPage: removeWithoutBackfill ? false : plan.requireNextPage,
        onProgress: saveProgress,
      });
    } catch (error) {
      const msg = String((error && error.message) || error);
      // 已绑 >20：补品滚动/引导失败不再整单停死，改走只删不补发布。
      if (boundCount > 20 && /native-advance-guide-state-not-persisted|native-catalog-no-progress|catalog-exhausted/.test(msg)) {
        repaired = { ok: false, reason: msg, publishBound: true };
      } else {
        throw error;
      }
    }
    if (removeWithoutBackfill && repaired && repaired.ok === true) {
      finalRows = Array.isArray(repaired.mainRows) ? repaired.mainRows : [];
      const removedIds = new Set(plan.removeIds.map(String));
      const expectedIds = new Set(mainRows.map(row => String(row.productId)).filter(id => !removedIds.has(id)));
      const actualIds = new Set(finalRows.map(row => String(row.productId)));
      if (finalRows.length !== boundCount || actualIds.size !== expectedIds.size || [...actualIds].some(id => !expectedIds.has(id))) {
        return { status: 'stopped', stage: 'readiness-after-repair', reason: 'remove-only-remaining-products-mismatch', readiness, plan, businessDate };
      }
      effectiveCapacity = finalRows.length;
      readiness = evaluateReadiness(finalRows, effectiveCapacity);
      emitReadiness(readiness, 'bind-stall-publish-remaining', round + 1);
      if (!readiness.ready) {
        return { status: 'stopped', stage: 'readiness-after-repair', reason: 'bind-stall-remaining-not-ready', readiness, plan, businessDate };
      }
      catalogExhaustedPartial = true;
      mainRows = finalRows;
      break;
    }
    // 2026-11-22 用户：可选目录耗尽就直接发布，不需要重新来过。
    // 注意：plan.catalogExhausted 在 catalogRemainingIds 未注入时会假阳性，不能作前置捷径；
    // 必须以真实 browse/picker 回报的 catalog-exhausted* 为准。repairDraft 先删后补，
    // 失败时坏行往往已删，剩余已绑可直接按 N 容量发布。
    if (!repaired || repaired.ok === false) {
      const repairReason = String((repaired && repaired.reason) || 'repair-not-confirmed');
      const catalogGone = /catalog-exhausted|native-catalog-no-progress/.test(repairReason);
      const remainingValid = effectiveCapacity - plan.need;
      const lastPage = catalogLastPageReached || (repaired && repaired.lastPageReached === true);
      if (remainingValid < 20 && !lastPage && /catalog-exhausted|below-20-last-page|native-catalog-no-progress/.test(repairReason)) {
        return { status: 'stopped', stage: 'repair', reason: 'below-20-last-page-not-reached', readiness, plan, businessDate };
      }
      if ((catalogGone || publishBoundNow || (repaired && repaired.publishBound) || (remainingValid > 20 && /native-catalog-no-progress|native-advance-guide/.test(repairReason))) && plan.mode === 'partial-removal' && remainingValid >= 1 && remainingValid < effectiveCapacity && (remainingValid > 20 || lastPage || (repaired && repaired.publishBound) || publishBoundNow)) {
        let keptRows = Array.isArray(repaired && repaired.mainRows) ? repaired.mainRows : null;
        if (!keptRows || keptRows.length < 1) {
          // 剩余容量已是 remainingValid，绝不能再用满额 30 做稳定读（会永远 main-table-not-stable）。
          if (typeof d.awaitMainTableStable === 'function') {
            const stableKeep = await d.awaitMainTableStable({ capacity: remainingValid });
            if (!stableKeep || stableKeep.ok !== true) {
              return { status: 'stopped', stage: 'stable-read', reason: 'catalog-exhausted-remaining-unreadable:' + ((stableKeep && stableKeep.reason) || 'main-table-not-stable'), businessDate };
            }
            keptRows = Array.isArray(stableKeep.rows) ? stableKeep.rows : [];
          } else {
            keptRows = await d.readMainTable();
          }
        }
        // 若坏行仍在（browse 失败发生在删除前的极端路径），再走只删不补。
        const stillBad = plan.removeIds.filter(id => keptRows.some(r => String(r.productId) === String(id)));
        if (stillBad.length) {
          const removeOnly = await d.repairDraft({
            removeIds: stillBad,
            backfillIds: [],
            backfillCount: 0,
            rows: keptRows,
            state: workingState,
            publishedSet,
            attemptedSet,
            hints,
            failedIds: bindingFailedIds,
            bindingRows: bindingRows || keptRows,
            provenDuplicateIds,
            repairMode: 'remove-only-publish',
            requireNextPage: false,
            onProgress: saveProgress,
          });
          if (!removeOnly || removeOnly.ok === false) {
            return { status: 'stopped', stage: 'repair', reason: (removeOnly && removeOnly.reason) || repairReason, readiness, plan, businessDate };
          }
          keptRows = Array.isArray(removeOnly.mainRows) ? removeOnly.mainRows : keptRows;
        }
        finalRows = keptRows;
        hints = mergeCardHints(hints, finalRows.map(r => ({
          productId: r.productId, text: r.text || '', migrationWarning: r.migrationWarning,
          precheckRisk: r.precheckRisk || r.precheck, reviewFailed: r.reviewFailed,
        })));
        workingState = { ...workingState, hints };
        await persistState(workingState);
        effectiveCapacity = finalRows.length;
        readiness = evaluateReadiness(finalRows, effectiveCapacity);
        emitReadiness(readiness, 'catalog-exhausted-publish-remaining', round + 1);
        if (!readiness.ready) {
          return { status: 'stopped', stage: 'readiness-after-repair', reason: 'catalog-exhausted-remaining-not-ready', readiness, plan, businessDate };
        }
        catalogExhaustedPartial = true;
        catalogLastPageReached = lastPage === true;
        mainRows = finalRows;
        break;
      }
      return { status: 'stopped', stage: 'repair', reason: repairReason, readiness, plan, businessDate };
    }
    if (Array.isArray(repaired.mainRows)) finalRows = repaired.mainRows;
    else {
      const rr = await readRows();
      if (!rr.ok) return { status: 'stopped', stage: 'stable-read', reason: 'after-repair-' + rr.reason, businessDate };
      finalRows = rr.rows;
    }
    hints = mergeCardHints(hints, finalRows.map(r => ({
      productId: r.productId, text: r.text || '', migrationWarning: r.migrationWarning,
      precheckRisk: r.precheckRisk || r.precheck, reviewFailed: r.reviewFailed,
    })));
    workingState = { ...workingState, hints };
    await persistState(workingState);
    if (repaired.catalogExhaustedPartial === true && repaired.lastPageReached === true
      && finalRows.length > 0 && finalRows.length < biz.productsPerPlan) {
      effectiveCapacity = finalRows.length;
      catalogExhaustedPartial = true;
      catalogLastPageReached = true;
    }
    const afterRepair = evaluateReadiness(finalRows, effectiveCapacity);
    if (repaired.selectedCount === 0 || repaired.progress === false) {
      return { status: 'stopped', stage: 'readiness-after-repair', reason: 'repair-made-no-progress', readiness: afterRepair, businessDate };
    }
    const rebound = await d.bindAccountsToAll({ productIds: afterRepair.uniqueIds, repairRound: round + 1,
      ...(catalogExhaustedPartial ? { catalogExhaustedPartial } : {}) });
    // 2026-11-22：partial 绑定成功时也要刷新 failedIds/rows，否则下一轮 repair 仍拿首轮失败集。
    if (rebound && rebound.ok === true) {
      latestBinding = rebound;
      bindingFailedIds = Array.isArray(rebound.failedIds) ? rebound.failedIds.map(String) : [];
      if (Array.isArray(rebound.rows) && rebound.rows.length) bindingRows = rebound.rows;
    }
    if (d.requireRealDrivers === true && (!rebound || rebound.ok !== true)) {
      // 2026-11-22：换批后新 30 仍可能整批不可绑。与首轮相同——带着 binder 证据继续
      // 下一轮 repair/轮转，不要在 account-rebinding 直接停死。
      const rebindRows = Array.isArray(rebound && rebound.rows) ? rebound.rows : null;
      const rebindExhausted = rebound && rebound.batchUnbindableExhausted === true
        && rebindRows && rebindRows.length === effectiveCapacity
        && afterRepair.uniqueIds.every(id => rebindRows.some(r => String(r.productId) === String(id)));
      let replacementRows = rebindExhausted ? normalizeReplacementRows(rebindRows) : null;
      if (!replacementRows && rebound?.reason === 'manual-account-bind-readback-does-not-match-recorded-outcome'
        && typeof d.awaitMainTableStable === 'function') {
        // The batch response can disagree with the settled current draft. Keep
        // positive rows and repair confirmed zero rows only if every exact ID is known.
        const stable = await readRows();
        if (stable.ok) {
          const candidates = normalizeReplacementRows(stable.rows);
          const current = evaluateReadiness(candidates, effectiveCapacity, biz);
          if (bindingReadbackReconciled(current, afterRepair.uniqueIds)) replacementRows = candidates;
        }
      }
      if (replacementRows) {
        mainRows = replacementRows;
        bindingFailedIds = rebindExhausted && Array.isArray(rebound.failedIds)
          ? rebound.failedIds.map(String) : evaluateReadiness(replacementRows, effectiveCapacity).deficientIds;
        bindingRows = replacementRows;
        provenDuplicateIds = await rememberDuplicates(mainRows);
        readiness = evaluateReadiness(mainRows, effectiveCapacity);
        emitReadiness(readiness, 'rebind-unbindable-exhausted', round + 1);
        finalRows = mainRows;
        continue;
      }
      const rebindDiag = sanitizeBindingDiagnostic(rebound && rebound.diag);
      const rebindReason = (rebound && rebound.closeError)
        ? String(rebound.reason || 'repair-rebinding-not-confirmed') + ':' + String(rebound.closeError).slice(0, 180)
        : ((rebound && rebound.reason) || 'repair-rebinding-not-confirmed');
      return { status: 'stopped', stage: 'account-rebinding', reason: rebindReason, bindingDiag: rebindDiag, businessDate };
    }
    const rrAfter = await readRows();
    if (!rrAfter.ok) return { status: 'stopped', stage: 'stable-read', reason: 'after-rebind-' + rrAfter.reason, businessDate };
    mainRows = mergeSettledPanelEvidence(rrAfter.rows, bindingRows);
    provenDuplicateIds = await rememberDuplicates(mainRows);
    hints = mergeCardHints(hints, mainRows.map(r => ({
      productId: r.productId, text: r.text || '', migrationWarning: r.migrationWarning,
      precheckRisk: r.precheckRisk || r.precheck, reviewFailed: r.reviewFailed,
    })));
    workingState = { ...workingState, hints };
    await persistState(workingState);
    readiness = evaluateReadiness(mainRows, effectiveCapacity);
    emitReadiness(readiness, 'after-rebind', round + 1);
    finalRows = mainRows;
    if (readiness.ready) break;
  }
  if (!readiness.ready) return { status: 'stopped', stage: 'readiness-after-repair', reason: 'still-not-30-valid', readiness, businessDate };

  let configured = null;
  if (typeof d.configurePlan === 'function') {
    configured = await d.configurePlan({ planNumber: d.planNumber, businessDate, mainRows: finalRows });
    if (!configured || configured.ok !== true || !configured.planName) {
      const reason = (configured && configured.reason) || 'settings-not-confirmed';
      const settingsDiag = reason === 'plan-settings-readback-mismatch'
        ? sanitizeSettingsDiagnostic(configured && configured.expected, configured && configured.observed)
        : null;
      return { status: 'stopped', stage: 'plan-settings', reason, settingsDiag, businessDate };
    }
  } else if (d.requireRealDrivers === true) {
    return { status: 'stopped', stage: 'plan-settings', reason: 'real-plan-settings-driver-missing', businessDate };
  }
  // Configuration is followed by a bounded, PASSIVE stability read of the SAME 30 rows.
  // A late 广告审核不通过 / newly duplicated row that appears after the settings were written
  // is NOT a passive stop when its evidence is explicit: the exact deficient rows are
  // replaced (continue from the durable forward cursor), the batch is rebound and the
  // trusted parameters are configured again, then the stable gate is re-proven. The loop is
  // bounded (at most 2 post-configuration repair rounds) and every unknown/ambiguous row
  // still stops with ZERO removal. Only the real driver (which can prove two consecutive
  // stable reads) participates; legacy offline drivers keep their exact previous behavior.
  if (typeof d.awaitMainTableStable === 'function') {
    let postRepairs = 0;
    for (;;) {
      const post = await d.awaitMainTableStable({ capacity: effectiveCapacity });
      if (!post || post.ok !== true) {
        return { status: 'stopped', stage: 'stable-read', reason: 'post-configuration-' + ((post && post.reason) || 'main-table-not-stable'), businessDate };
      }
      const postRows = Array.isArray(post.rows) ? post.rows : [];
      const gate = reviewStabilityContract({ rows: postRows, capacity: effectiveCapacity, business: biz, stableReads: post && post.stableReads });
      if (gate.ready) { finalRows = postRows; break; }
      const postReadiness = gate.readiness || evaluateReadiness(postRows, effectiveCapacity, biz);
      if (postReadiness.unknownManualIds.length || postReadiness.ambiguousCount > 0) {
        return { status: 'stopped', stage: 'readiness-after-configuration', reason: 'review-or-rows-not-stable-after-configuration', gateReasons: gate.reasons, readiness: postReadiness, businessDate };
      }
      // 目录耗尽的部分计划：配置后若再出坏行，只删不补，继续用更少剩余发布。
      const latePlan = planRemovalAndBackfill({
        rows: postRows, capacity: effectiveCapacity,
        attemptedSet, publishedSet, catalogRemainingIds: d.catalogRemainingIds || [],
      });
      if (!latePlan.removeIds.length) {
        return { status: 'stopped', stage: 'readiness-after-configuration', reason: 'review-or-rows-not-stable-after-configuration', gateReasons: gate.reasons, readiness: postReadiness, businessDate };
      }
      if (postRepairs >= 2) {
        return { status: 'stopped', stage: 'readiness-after-configuration', reason: 'configuration-repair-round-limit', gateReasons: gate.reasons, readiness: postReadiness, businessDate };
      }
      postRepairs++;
      const lateRemaining = effectiveCapacity - latePlan.need;
      // 已是目录耗尽部分计划：配置后再出坏行只删不补。否则先走正常回填；
      // 仅当 browse 真回报 catalog-exhausted 时才降容量发布。
      if (catalogExhaustedPartial === true && lateRemaining >= 1 && lateRemaining < effectiveCapacity) {
        if (lateRemaining <= 20 && !catalogLastPageReached) {
          return { status: 'stopped', stage: 'repair', reason: 'below-20-last-page-not-reached', readiness: postReadiness, businessDate };
        }
        const repaired = await d.repairDraft({
          removeIds: latePlan.removeIds,
          backfillIds: [],
          backfillCount: 0,
          rows: postRows,
          state: workingState,
          publishedSet,
          attemptedSet,
          hints,
          failedIds: bindingFailedIds,
          bindingRows: postRows,
          provenDuplicateIds: await rememberDuplicates(postRows),
          repairMode: 'remove-only-publish',
          requireNextPage: false,
          onProgress: saveProgress,
        });
        if (!repaired || repaired.ok === false) {
          return { status: 'stopped', stage: 'repair', reason: (repaired && repaired.reason) || 'remove-only-publish-not-confirmed', readiness: postReadiness, plan: latePlan, businessDate };
        }
        let repairedRows = Array.isArray(repaired.mainRows) ? repaired.mainRows : null;
        if (!repairedRows) {
          const rr = await readRows();
          if (!rr.ok) return { status: 'stopped', stage: 'stable-read', reason: 'after-configuration-remove-only-' + rr.reason, businessDate };
          repairedRows = rr.rows;
        }
        effectiveCapacity = repairedRows.length;
        finalRows = repairedRows;
        mainRows = repairedRows;
        const reconfigured = await d.configurePlan({ planNumber: d.planNumber, businessDate, mainRows: finalRows });
        if (!reconfigured || reconfigured.ok !== true || !reconfigured.planName) {
          const reason = (reconfigured && reconfigured.reason) || 'settings-not-confirmed';
          return { status: 'stopped', stage: 'plan-settings', reason, businessDate };
        }
        configured = reconfigured;
        continue;
      }
      const repaired = await d.repairDraft({
        removeIds: latePlan.removeIds,
        backfillIds: latePlan.backfillIds,
        backfillCount: latePlan.need,
        rows: postRows,
        state: workingState,
        publishedSet,
        attemptedSet,
        hints,
        failedIds: bindingFailedIds,
        bindingRows: postRows,
        provenDuplicateIds: await rememberDuplicates(postRows),
        repairMode: latePlan.mode,
        requireNextPage: latePlan.requireNextPage,
        onProgress: saveProgress,
      });
      if (!repaired || repaired.ok === false) {
        const lateReason = String((repaired && repaired.reason) || 'repair-not-confirmed');
        const lateLastPage = repaired?.lastPageReached === true;
        if (/catalog-exhausted/.test(lateReason) && lateRemaining >= 1 && lateRemaining < effectiveCapacity
          && (lateLastPage || lateRemaining > 20)) {
          let keptRows = Array.isArray(repaired.mainRows) ? repaired.mainRows : null;
          if (!keptRows) {
            const rr = await readRows();
            if (!rr.ok) return { status: 'stopped', stage: 'stable-read', reason: 'after-configuration-catalog-exhaust-' + rr.reason, businessDate };
            keptRows = rr.rows;
          }
          effectiveCapacity = keptRows.length;
          catalogExhaustedPartial = true;
          catalogLastPageReached = lateLastPage;
          finalRows = keptRows;
          mainRows = keptRows;
          const reconfigured = await d.configurePlan({ planNumber: d.planNumber, businessDate, mainRows: finalRows });
          if (!reconfigured || reconfigured.ok !== true || !reconfigured.planName) {
            const reason = (reconfigured && reconfigured.reason) || 'settings-not-confirmed';
            return { status: 'stopped', stage: 'plan-settings', reason, businessDate };
          }
          configured = reconfigured;
          continue;
        }
        return { status: 'stopped', stage: 'repair', reason: lateReason, readiness: postReadiness, plan: latePlan, businessDate };
      }
      let repairedRows = Array.isArray(repaired.mainRows) ? repaired.mainRows : null;
      if (!repairedRows) {
        const rr = await readRows();
        if (!rr.ok) return { status: 'stopped', stage: 'stable-read', reason: 'after-configuration-repair-' + rr.reason, businessDate };
        repairedRows = rr.rows;
      }
      if (repaired.catalogExhaustedPartial === true && repaired.lastPageReached === true
        && repairedRows.length > 0 && repairedRows.length < biz.productsPerPlan) {
        effectiveCapacity = repairedRows.length;
        catalogExhaustedPartial = true;
        catalogLastPageReached = true;
      }
      const afterRepair = evaluateReadiness(repairedRows, effectiveCapacity, biz);
      hints = mergeCardHints(hints, repairedRows.map(r => ({
        productId: r.productId, text: r.text || '', migrationWarning: r.migrationWarning,
        precheckRisk: r.precheckRisk || r.precheck, reviewFailed: r.reviewFailed,
      })));
      workingState = { ...workingState, hints };
      await persistState(workingState);
      const rebound = await d.bindAccountsToAll({ productIds: afterRepair.uniqueIds, repairRound: 'post-configuration',
        ...(catalogExhaustedPartial ? { catalogExhaustedPartial } : {}) });
      if (d.requireRealDrivers === true && (!rebound || rebound.ok !== true)) {
        const rebindDiag = sanitizeBindingDiagnostic(rebound && rebound.diag);
        return { status: 'stopped', stage: 'account-rebinding', reason: (rebound && rebound.reason) || 'post-configuration-rebinding-not-confirmed', bindingDiag: rebindDiag, businessDate };
      }
      if (rebound && rebound.ok === true) latestBinding = rebound;
      const rrStable = await readRows();
      if (!rrStable.ok) return { status: 'stopped', stage: 'stable-read', reason: 'post-configuration-rebind-' + rrStable.reason, businessDate };
      mainRows = rrStable.rows;
      finalRows = mainRows;
      const reconfigured = await d.configurePlan({ planNumber: d.planNumber, businessDate, mainRows: finalRows });
      if (!reconfigured || reconfigured.ok !== true || !reconfigured.planName) {
        const reason = (reconfigured && reconfigured.reason) || 'settings-not-confirmed';
        return { status: 'stopped', stage: 'plan-settings', reason, businessDate };
      }
      configured = reconfigured;
    }
  }
  const finalIds = evaluateReadiness(finalRows, effectiveCapacity).uniqueIds;
  // The frozen target set: live-discovered binding first, then an explicitly
  // injected set, then the profile's own configured targets (the legacy default
  // resolves to its frozen two). A generic shop that resolves to NONE must stop
  // here (fail-closed) instead of freezing an unauthorizable plan or silently
  // inheriting the legacy default.
  const driverTargets = typeof d.getResolvedBoundAccounts === 'function' ? d.getResolvedBoundAccounts() : null;
  const bindingTargets = latestBinding && latestBinding.accountIds;
  const boundAccounts = [driverTargets, bindingTargets, d.boundAccounts, approvedTargets(biz)]
    .find(targets => Array.isArray(targets) && targets.length > 0)?.map(String) || null;
  if (d.requireRealDrivers === true && (!boundAccounts || boundAccounts.length < 1)) {
    return { status: 'stopped', stage: 'account-binding', reason: 'no-approved-bind-targets', businessDate };
  }
  if (d.useSuggestedRoi && !(Number.isFinite(configured?.suggestedRoi) && configured.suggestedRoi > 0)) {
    return {status:'stopped', stage:'plan-settings', reason:'platform-suggested-roi-unavailable', businessDate};
  }
  const frozen = await freezeReady(deps, finalIds, finalRows, businessDate, hints, configured && configured.planName, boundAccounts, {
    ...(d.useSuggestedRoi ? {suggestedRoi:configured.suggestedRoi} : {}),
    productsPerPlan: effectiveCapacity,
    catalogExhaustedPartial,
  });
  return { status: 'ready-awaiting-confirmation', businessDate, binding, readiness, frozen, catalogExhaustedPartial, productsPerPlan: effectiveCapacity };
}

async function freezeReady(deps, selectedIds, mainRows, businessDate, cardHints, configuredPlanName, boundAccounts, extras) {
  const d = deps || {};
  const biz = bizOf(d.business);
  const x = extras || {};
  const hints = mergeCardHints(d.hints || {}, Object.entries(cardHints || {}).map(([productId, h]) => ({ productId, ...h })));
  const parsed = (mainRows || []).map(r => (r.productId !== undefined ? r : parseMainTableRow(r.text || r)));
  const migration = parsed.filter(r => r.productId && ((hints[String(r.productId)] && hints[String(r.productId)].migrationWarning) || r.migrationWarning)).map(r => String(r.productId));
  const precheck = parsed.filter(r => r.productId && ((hints[String(r.productId)] && hints[String(r.productId)].precheckRisk) || r.precheck)).map(r => String(r.productId));
  return freezePlan({
    planNumber: d.planNumber,
    runId: d.runId,
    businessDate,
    accountId: biz.accountId,
    planName: configuredPlanName || d.planName || null,
    ...(x.suggestedRoi != null ? {roi:x.suggestedRoi, roiSource:'platform-24h'} : {}),
    productIds: selectedIds,
    boundAccounts: boundAccounts && boundAccounts.length ? boundAccounts : undefined,
    disclosures: { migration, precheck, reviewFailed: [] },
    productsPerPlan: Number.isInteger(x.productsPerPlan) ? x.productsPerPlan : selectedIds.length,
    catalogExhaustedPartial: x.catalogExhaustedPartial === true,
  }, { nowMs: d.nowMs, business: biz });
}

// Publish only after an explicit, validated, one-shot human confirmation. The real
// click + durable persist-before-click consumption is delegated to the R9 guard.
async function publishConfirmedPlan(frozen, request, deps) {
  const d = deps || {};
  const biz = bizOf(d.business);
  const verdict = validateConfirmation(frozen, request, {
    consumed: d.consumed,
    nowMs: typeof d.nowMs === 'function' ? d.nowMs() : d.nowMs,
    business: biz,
  });
  if (!verdict.authorized) return { status: 'refused', reason: verdict.reason };

  // Re-observe and re-check against the frozen info before consuming/clicking.
  const obs = await d.observe();
  if (!obs || !obs.observation) return { status: 'refused', reason: 'fresh-observation-missing' };
  if (obs.creation?.visibleDialogCount > 0) return { status: 'refused', reason: 'blocking-dialog-before-initial' };
  const authorization = { ...verdict.authorization, observation: obs.observation };
  const cmd = { op: 'publish-plan', planNumber: frozen.planNumber, authorization };
  let clickResult;
  try {
    clickResult = await d.runPublishPlan(cmd, {
      ...(d.publishDeps || {}),
      latest: obs,
      runId: frozen.runId,
      configuredAccountId: frozen.accountId,
      approvedFirstPlan: d.approvedFirstPlan || { account_id: frozen.accountId, product_ids: frozen.productIds },
    });
  } catch (error) {
    // Only the explicit scheduled opt-in turns the private pre-consume typed error into
    // a distinguishable refusal. Manual and other callers keep the original return.
    if (d.preConsumeRefusalOptIn === true
      && error && error.publicationPreConsume === true
      && typeof error.publicationStage === 'string' && error.publicationStage !== '') {
      return {
        status: 'pre-consume-refused', stage: 'pre-consume',
        reason: 'pre-consume-refused:' + (error.message || 'authorization-before-consume'),
        clickResult: null,
      };
    }
    return { status: 'unknown', stage: 'initial-publish', reason: 'dispatch-or-ledger-unknown:' + (error && error.message), clickResult: null };
  }
  if (!clickResult || clickResult.clicked !== true) return { status: 'unknown', stage: 'initial-publish', reason: 'publish-click-not-confirmed', clickResult };

  // Handle the known final mutual-exclusion dialog: only the whitespace-equal
  // known copy, already shown/accepted by the human, is confirmed exactly once.
  // 客户 2026-10-11 阻断修复：初始发布后最终弹窗**晚挂载**，立即 readFinalDialog 会误判 unknown
  // 而停。优先复用执行器已有的**有界等待** awaitFinalDialog（绝不重复点初始发布）；无该能力时
  // 退化为单次只读 readFinalDialog（保持旧语义，不新增点击）。
  let dialog;
  if (typeof d.awaitFinalDialog === 'function') {
    dialog = await d.awaitFinalDialog({ planNumber: frozen.planNumber });
  } else {
    dialog = await d.readFinalDialog();
  }
  const expectedText = dialog && dialog.text;
  const match = matchFinalExclusionDialog(expectedText);
  if (!dialog || dialog.visible !== true || !match.known || request.acceptedDisclosures !== true) {
    return { status: 'stopped', stage: 'final-dialog-unknown', reason: 'unknown-or-new-final-dialog', clickResult };
  }
  const btn = resolveFinalPublishButton(dialog && dialog.confirmTarget);
  if (!btn.ok) return { status: 'stopped', stage: 'final-button', reason: btn.reason, clickResult };
  if (typeof d.consumeFinalConfirmation !== 'function') {
    return { status: 'stopped', stage: 'final-confirm-consumption', reason: 'durable-final-confirm-consumer-missing', clickResult };
  }
  try {
    await d.consumeFinalConfirmation(frozen, authorization);
  } catch (error) {
    return { status: 'unknown', stage: 'final-confirm-consumption', reason: 'final-confirm-consume-failed:' + (error && error.message), clickResult };
  }
  let finalClick;
  try { finalClick = await d.clickFinalConfirm({ expectedText, confirmationId: frozen.confirmationId, manifestHash: frozen.manifestHash }); }
  catch (error) { finalClick = { clicked: false, reason: 'dispatch-unknown:' + (error && error.message) }; }
  if (!finalClick || finalClick.clicked !== true) return { status: 'unknown', stage: 'final-confirm', reason: (finalClick && finalClick.reason) || 'final-confirm-not-confirmed', clickResult, finalClick };
  if (typeof d.recordFinalConfirmationOutcome === 'function') {
    try {
      const recorded = await d.recordFinalConfirmationOutcome(frozen, 'clicked');
      if (recorded === false) return { status: 'unknown', stage: 'final-confirm-ledger', reason: 'final-confirm-clicked-but-outcome-not-durable', clickResult, finalClick };
    } catch (error) {
      return { status: 'unknown', stage: 'final-confirm-ledger', reason: 'final-confirm-outcome-persist-failed:' + (error && error.message), clickResult, finalClick };
    }
  }

  // Readback on the management page (bounded; a timeout alone stays 'unknown').
  const readback = await d.readManagementRow({ planName: frozen.planName, accountId: biz.accountId });
  const outcome = classifyPublishOutcome(readback, {
    planName: frozen.planName,
    accountId: biz.accountId,
    existingPlanIds: d.existingPlanIds || [],
    productsPerPlan: Number.isInteger(frozen.productsPerPlan) ? frozen.productsPerPlan : (frozen.productIds || []).length || biz.productsPerPlan,
    roi: biz.roi,
    dailyBudget: biz.dailyBudget,
  });
  return { status: outcome.outcome, planId: outcome.planId, reason: outcome.reason, clickResult, finalClick, readback };
}

// ── in-page collectors (self-contained; serialized by Playwright) ───────────
// Card collection MUST use the visible .card-container outer layer: the migration
// / precheck warning is a SIBLING of .card-product-item, so reading only the inner
// item would drop the warning. Each row binds one unique product id and keeps the
// full drawer text.
function collectProductCardsInPage() {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const text = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const out = [];
  const containers = [...document.querySelectorAll('.card-container')].filter(visible);
  for (const c of containers) {
    const full = text(c);
    const idm = /ID[:：]\s*(\d{15,20})/.exec(full);
    const disabled = !!c.querySelector('.card-product-item--disabled, [class*="disabled"]')
      || /已创建「全店托管」计划/.test(full) && !!c.querySelector('[aria-disabled="true"]');
    out.push({ id: idm ? idm[1] : null, text: full.slice(0, 1200), disabled: c.getAttribute('aria-disabled') === 'true' || disabled });
  }
  return out;
}

// Resolve the real semantic 确认发布 BUTTON (today getByText returns a SPAN whose
// closest BUTTON is the actual control); never click the span-guard failure path.
function resolveFinalConfirmButtonInPage() {
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const text = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  const nodes = [...document.querySelectorAll('button,span,a,[role="button"]')].filter(visible).filter(e => text(e) === '确认发布');
  if (nodes.length === 0) return { ok: false, reason: 'confirm-publish-not-found' };
  const btns = [...new Set(nodes.map(n => (n.tagName === 'BUTTON' ? n : n.closest('button'))).filter(Boolean))];
  if (btns.length !== 1) return { ok: false, reason: 'confirm-publish-button-not-unique:' + btns.length };
  return { ok: true, tag: btns[0].tagName };
}

module.exports = {
  BUSINESS, CATEGORY_TAB_ORDER, FINAL_EXCLUSION_TEXT, FINAL_EXCLUSION_TEXT_V2,
  bizOf, configuredTargets, isLegacyBusiness, approvedTargets,
  effectivePlanLimit,
  AUTO_PULL_MARK, MIGRATION_MARK, PRECHECK_MARK, REVIEW_FAILED_MARK,
  MANUAL_UI_SOURCE, MANUAL_RUN_ORIGIN_RE,
  canonicalManualUiReceipt, manualUiReceiptHash, validateManualUiReceipt, buildManualUiPublicationFact,
  shanghaiDate, atomicWriteJson,
  readPublishedSeed, loadPublishedStore, appendPublished, persistPublished, selectionIdsForDay,
  newDayState, loadDayState, persistDayState,
  parseProductId, parseProductCard, mergeCardHints, selectFromPage,
  verifyCreationHeader, parseAccountDrawer, verifyAccountBinding, chooseAnchorProduct,
  parseMainTableRow, evaluateReadiness, planRemovalAndBackfill,
  classifyAddDialog, normalizeSpace, matchFinalExclusionDialog, resolveFinalPublishButton,
  classifyAvailabilityEvidence, advanceCatalogCursor, reviewStabilityContract,
  ALREADY_PLANNED_MARK,
  canonicalManifest, manifestHash, makeNonce, freezePlan, validateConfirmation,
  classifyPublishOutcome, planPostPublishEnable,
  hasUnresolvedPlan,
  preparePlan, publishConfirmedPlan,
  sanitizeSettingsDiagnostic, sanitizeBindingDiagnostic, readinessSummary, makePreparationEmitter,
  collectProductCardsInPage, resolveFinalConfirmButtonInPage,
};

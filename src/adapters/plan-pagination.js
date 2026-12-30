'use strict';

const { DataGuardError } = require('../lib/errors');
const PAGE_SIZE = 100;
const isHundred = size => /^100(?:条\/页)?$/.test(String(size).replace(/\s/g, ''));

// A page number can change before the table body. Only inspect the local DOM
// while waiting; never click again on an unconfirmed transition.
function createPlanPager({ read, first, next, resize, sleep, timeoutMs = 10000 }) {
  const history = new WeakMap();
  async function stable(page, expected, total, excluded = new Set(), capture = false) {
    const deadline = Date.now() + timeoutMs;
    let last, metrics;
    do {
      const snapshot = await read(page);
      const { pagination: p, rows } = snapshot;
      const ids = rows?.map(r => String(r.id ?? ''));
      const n = Number(p?.activePage);
      const offset = (n - 1) * PAGE_SIZE;
      metrics = { total: p?.total, active: n, hasNext: p?.hasNext, planRows: ids?.length, uniqueIds: new Set(ids).size };
      const valid = Number.isSafeInteger(n) && n > 0 && (expected == null || n === expected)
        && Number.isSafeInteger(p.total) && p.total >= 0 && (total == null || p.total === total)
        && (isHundred(p.pageSize) || (p.total === 0 && p.pageSize == null))
        && (offset < p.total || (n === 1 && p.total === 0))
        && p.hasNext === (offset + PAGE_SIZE < p.total)
        && ids?.length === Math.min(PAGE_SIZE, p.total - offset)
        && new Set(ids).size === ids.length && ids.every(id => id && !excluded.has(id));
      const key = valid ? JSON.stringify([n, p.total, ids]) : null;
      if (key && key === last) return capture ? snapshot : { ...p, ids };
      last = key;
      await sleep(160);
    } while (Date.now() < deadline);
    const error = new DataGuardError(`计划分页核验失败：第 ${expected ?? '当前'} 页，每页 100 条、总数、行数或计划 ID 未稳定，停止本次操作`);
    error.paginationMetrics = metrics;
    throw error;
  }
  async function start(page, tab) {
    history.delete(page);
    // The pager can mount after the table. Never mistake an absent control
    // for a confirmed empty list or click a selector before it exists.
    const deadline = Date.now() + timeoutMs;
    let p, previous;
    for (;;) {
      const snapshot = await read(page);
      p = snapshot.pagination;
      if (p?.pageSize != null) break;
      const rows = snapshot.rows;
      const empty = p?.total === 0 && rows?.length === 0;
      const managed = tab === '全店托管' && rows?.length <= 1 &&
        (p?.total == null || p.total === rows.length);
      // Managed views without totals still require their own identity and
      // empty-state checks downstream.
      const key = p && !p.hasNext && (empty || managed)
        ? JSON.stringify([p.total, p.activePage, rows.map(r => r.id)]) : null;
      if (key && key === previous) return p;
      if (Date.now() >= deadline) throw new DataGuardError('计划分页控件未就绪，无法确认每页条数');
      previous = key;
      await sleep(160);
    }
    if (!isHundred(p?.pageSize)) await resize(page);
    let current = await stable(page);
    if (Number(current.activePage) !== 1) {
      const moved = await first(page);
      if (!moved?.clicked) throw new DataGuardError('未能返回计划首页');
      current = await stable(page, 1, current.total, new Set(current.ids));
    }
    history.set(page, { seen: new Set(), total: current.total, page: 1, ids: current.ids });
    return current;
  }
  async function advance(page) {
    const prev = history.get(page);
    const from = await stable(page, prev?.page, prev?.total, prev?.seen);
    const n = Number(from.activePage);
    if (prev && JSON.stringify(prev.ids) !== JSON.stringify(from.ids)) {
      throw new DataGuardError('翻页前计划 ID 或排序发生变化，停止本次扫描');
    }
    if (!from.hasNext) return { clicked: false, atEnd: true };
    const seen = new Set([...(prev?.seen || []), ...from.ids]);
    const moved = await next(page);
    if (!moved?.clicked) throw new DataGuardError('未能点击计划下一页');
    const to = await stable(page, n + 1, from.total, seen);
    history.set(page, { seen, total: from.total, page: n + 1, ids: to.ids });
    return { clicked: true };
  }
  // A submit can briefly unmount pagination after start/advance returned.
  // Recheck the same page without clicking or inferring an end of list.
  async function current(page) {
    const prev = history.get(page);
    if (!prev) return null;
    return stable(page, prev.page, prev.total, prev.seen, true);
  }
  return { start, advance, current };
}

module.exports = { createPlanPager, isHundred, PAGE_SIZE };

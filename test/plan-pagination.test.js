'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlanPager } = require('../src/adapters/plan-pagination');

function snapshot(activePage, pageSize = 100) {
  const offset = (activePage - 1) * pageSize;
  return {
    pagination: { total: 200, activePage, pageSize, hasNext: offset + pageSize < 200 },
    rows: Array.from({ length: pageSize }, (_, i) => ({ id: String(offset + i) })),
  };
}

test('计划分页：等待控件挂载，已为 100 条时不再点击，末页不重复翻页', async () => {
  const page = {};
  let current = 1, changes = 0, clicks = 0, loading = true, stale = 0;
  const pager = createPlanPager({
    sleep: async () => {},
    read: async () => {
      if (loading) {
        loading = false;
        return { pagination: { pageSize: null, total: null }, rows: [] };
      }
      const result = snapshot(current, changes ? 100 : 10);
      if (current === 2 && stale++ < 3) result.rows = snapshot(1).rows;
      return result;
    },
    resize: async () => { changes++; },
    next: async () => { clicks++; current++; return { clicked: true }; },
  });
  await pager.start(page, '商品自选');
  await pager.start(page, '商品自选');
  assert.equal(changes, 1);
  assert.equal((await pager.advance(page)).clicked, true);
  assert.equal((await pager.advance(page)).atEnd, true);
  assert.equal(clicks, 1);
});

test('计划分页：选择 100 条没有生效时停止，不能按原来的 10 条继续', async () => {
  let changes = 0;
  const pager = createPlanPager({
    timeoutMs: 20,
    sleep: () => new Promise(resolve => setTimeout(resolve, 5)),
    read: async () => snapshot(1, 10),
    resize: async () => { changes++; },
  });
  await assert.rejects(pager.start({}, '商品自选'), /分页核验失败/);
  assert.equal(changes, 1);
});

test('计划分页：翻页之前行顺序改变时停止，避免漏计划', async () => {
  const page = {}, view = snapshot(1);
  const pager = createPlanPager({ sleep: async () => {}, read: async () => view });
  await pager.start(page, '商品自选');
  view.rows.reverse();
  await assert.rejects(pager.advance(page), /排序发生变化/);
});

test('批量后分页标志暂时消失，只等同一页重新稳定，不点击', async () => {
  let missing=0,reads=0;
  const page={};
  const pager=createPlanPager({sleep:async()=>{},read:async()=>{
    reads++;
    const v=snapshot(1);
    if(missing>0){missing--;v.pagination.hasNext=null;}
    return v;
  }});
  await pager.start(page,'商品自选');
  reads=0;missing=3;
  assert.equal((await pager.current(page)).pagination.hasNext,true);
  assert.equal(reads,5);
});

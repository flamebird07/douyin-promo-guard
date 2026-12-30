'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { Monitor } = require('../src/engine/monitor');

for (const mode of ['有行', '明确零条', '持续缺失', '换号', '导航', '取消', '未选中', '总数冲突',
  '有下一页', '漏行', '末帧换号', '整页伪零', '复读漂移', '重复ID', '未刷新', '其他店', '商品自选', '首读正总数']) {
  test('敏姐托管复读：' + mode, async () => {
    const id = mode === '其他店' ? '其他店' : '敏姐女装定制';
    const tab = mode === '商品自选' ? mode : '全店托管';
    let waits = 0, navigate, closed = 0, checks = 0;
    const token = {};
    const page = {
      url: () => 'https://qianchuan.jinritemai.com/overall-prom',
      on: (_, fn) => { navigate = fn; }, off: () => { navigate = null; },
      async waitForTimeout(ms) {
        assert.equal(ms, 500);
        waits++;
        if (mode === '导航') navigate();
        if (mode === '取消') token.cancelled = true;
      },
      async evaluate(fn, expected) {
        if (fn.name !== 'minjieManagedTotalInPage') return null;
        const el = { getBoundingClientRect: () => ({ width: 80, height: 20 }) };
        const total = mode === '重复ID' ? 2 : ['明确零条', '整页伪零'].includes(mode) ? 0 : 1;
        const document = { querySelectorAll(sel) {
          if (sel.includes('radio-group')) return [{ ...el, textContent: tab, closest: () => null,
            getAttribute: () => String(mode !== '未选中') }];
          if (sel === '.aurora-qc-table') return [el];
          if (sel.includes('tbody')) return Array.from({ length: total + Number(mode === '漏行') }, () => ({
            ...el, classList: { contains: () => false }, getAttribute: () => '12345678901234',
            querySelectorAll: () => [{ getAttribute: () => String(!(mode === '复读漂移' && waits === 2)) }],
          }));
          if (sel === '.aurora-qc-pagination-total-text' && mode !== '整页伪零') return [{ ...el, textContent: '共 ' + total + ' 条记录' }];
          return [];
        } };
        return vm.runInNewContext('(' + fn + ')(expected)', { expected, document, getComputedStyle: () => ({}) });
      },
    };
    const controller = {
      verifyIdentity: async () => ({ ok: true, pageShopId: id,
        pageAccountId: (++checks === 4 && mode === '末帧换号') || (waits && mode === '换号') ? '12345678' : '123456789' }),
      refreshView: async () => mode === '未刷新' ? { reason: 'legacy-ui' } : { refreshed: true },
      switchView: async () => {},
      async readView() {
        const pending = !waits || mode === '持续缺失';
        const row = { id: '12345678901234', switchChecked: !(mode === '复读漂移' && waits === 2) };
        const rows = pending || ['明确零条', '整页伪零'].includes(mode) ? [] : mode === '重复ID' ? [row, row] : [row];
        const total = mode === '首读正总数' ? 1 : pending ? null : mode === '总数冲突' ? 2 : rows.length;
        return { tab, rows: { rows }, pagination: { activePage: '1', total, hasNext: pending ? null : mode === '有下一页' } };
      },
    };
    const monitor = Object.assign(Object.create(Monitor.prototype), {
      config: { monitor: { chengfang: { scope: [tab] } } }, nowFn: Date.now,
      _authRecoveryWiring: () => ({}), _failureClassWithError: () => null,
      _chengfangOpener: async () => ({ page, controller }),
      _closeSessionBounded: async () => { closed++; return { closed: true }; },
    });
    const result = await monitor._readChengfangAdState({ id, name: id }, { cancelToken: token, closeWaitMs: 100 });
    assert.equal(closed, 1);
    assert.ok(!navigate);
    if (mode === '有行' || mode === '明确零条') {
      assert.equal(result.state, mode === '有行' ? 'on' : 'off');
      assert.equal(waits, 2);
    } else {
      assert.equal(result.state, 'unknown');
      assert.equal(result.error.status, 'blocked');
      if (mode === '持续缺失') {
        assert.equal(waits, 6);
        assert.match(result.error.reason, /分页 total=缺失/);
      }
      if (['未刷新', '其他店', '商品自选', '首读正总数'].includes(mode)) assert.equal(waits, 0);
      if (mode === '重复ID') assert.match(result.error.reason, /重复/);
    }
  });
}

test('unknown overlay permits only exact transient inventory failure, never auth or compound text', () => {
  const m = Monitor.prototype;
  const reason = '浮窗阻断（乘方管理页-子标签等待）：unknown-overlay:1，停止自动操作';
  const retry = (blocked, text) => m._isTransientReadError({status:'blocked', blocked, reason:text});
  assert.equal(retry('inventory',reason),true);
  assert.equal(retry('auth',reason),false);
  assert.equal(retry('inventory',reason+'；人工检查'),false);
  assert.equal(retry('inventory',reason.replace(':1',':2')),false);
  assert.equal(retry('inventory',reason.replace(':1',':3')),true);
  assert.equal(retry('auth',reason.replace(':1',':3')),false);
  assert.equal(retry('inventory',reason.replace(':1',':3')+'；人工检查'),false);
});

test('分页不稳定只允许重新读取，不匹配复合错误、身份或登录错误',()=>{
 const reason='计划分页核验失败：第 2 页，每页 100 条、总数、行数或计划 ID 未稳定，停止本次操作';
 const retry=(blocked,msg=reason)=>Monitor.prototype._isTransientReadError({status:'blocked',blocked,reason:msg});
 assert.equal(retry('inventory'),true);
 assert.equal(retry('identity'),false);
 assert.equal(retry('auth'),false);
 assert.equal(retry('inventory',reason+'；其他错误'),false);
});

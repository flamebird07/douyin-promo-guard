'use strict';

/**
 * DOM 回归测试：用真实浏览器加载基于实测结构构造的 fixture，
 * 运行生产提取函数 extractOrderValueInPage（与页面读取调用的是同一个函数）。
 *
 * 覆盖场景（Codex 第三/四轮指出的风险）：
 * - 正常读取当前值（不误取昨日/同行基准）
 * - 当前值节点缺失但昨日数字存在 → 阻止，不回退
 * - 加载中（空）/占位符/隐藏节点/万级展示 → 阻止
 * - uuid 缺失 / label 不匹配 → 阻止
 * - 售卖类型=全店 与 日期=实时 双口径状态读取
 *
 * 运行：npm test（需要本机 Edge，仅本地 fixture，无网络访问）
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { launchTestBrowser } = require('./helpers/browser'); // MAC-2：测试浏览器统一解析（env 覆盖/平台默认）
const { extractOrderValueInPage, collectOrderPageFactsInPage } = require('../src/adapters/compass-order-reader');

/** 基于实测 DOM 证据（2026-09-13）构造经营概况指标卡 fixture。 */
function buildPage({ orderCard, tabsHtml }) {
  return `<!DOCTYPE html><html><body>
  <div class="page">
    <div class="section-header"><div>经营概况</div><div>AI帮我分析退款</div></div>
    ${tabsHtml || ''}
    <div class="aurora-data-card">
      ${orderCard}
    </div>
  </div>
  </body></html>`;
}

function buildCard({ uuid = 'pay_cnt', label = '成交订单数', withValue = true, valueText = '26', valueStyle = '', withYesterday = true }) {
  const title = `<div class="aurora-data-card-title"><div class="aurora-data-card-title-left"><div class="aurora-data-card-title-text aurora-data-card-title-text-checked aurora-data-card-title-text-tab"><span data-index-uuid="${uuid}" data-index-name=""><div style="display:inline-block;position:relative;cursor:pointer;">${label}</div></span></div></div></div>`;
  const value = withValue
    ? `<div class="aurora-data-card-data"><div class="aurora-data-card-data-left"><div class="aurora-data-card-data-content"><div class="aurora-data-card-value"><div class="aurora-data-card-value-core"><div class="aurora-data-card-value-main"${valueStyle ? ` style="${valueStyle}"` : ''}>${valueText}</div></div></div></div></div></div>`
    : '';
  const right = withYesterday ? '<div class="aurora-data-card-main-right"><div>昨日 145</div><div>同行基准 114</div></div>' : '';
  return `<div class="aurora-data-card-card-item"><div class="aurora-data-card-row-content"><div class="aurora-data-card-main-left">${title}${value}</div>${right}</div></div>`;
}

const TABS_BOTH_ACTIVE = `
<div class="aurora-tabs-row"><div class="aurora-tabs-tab aurora-tabs-tab-active"><div class="aurora-tabs-tab-btn"><span>实时</span></div></div><div class="aurora-tabs-tab"><div class="aurora-tabs-tab-btn"><span>近1天</span></div></div><div class="aurora-tabs-tab"><div class="aurora-tabs-tab-btn"><span>近7天</span></div></div></div>
<div class="aurora-tabs-row"><div class="aurora-tabs-tab aurora-tabs-tab-active"><div class="aurora-tabs-tab-btn"><span>全店</span></div></div><div class="aurora-tabs-tab"><div class="aurora-tabs-tab-btn"><span>自营</span></div></div><div class="aurora-tabs-tab"><div class="aurora-tabs-tab-btn"><span>合作</span></div></div></div>`;

const TABS_SALE_NOT_ALL = `
<div class="aurora-tabs-row"><div class="aurora-tabs-tab aurora-tabs-tab-active"><div class="aurora-tabs-tab-btn"><span>实时</span></div></div><div class="aurora-tabs-tab"><div class="aurora-tabs-tab-btn"><span>近1天</span></div></div></div>
<div class="aurora-tabs-row"><div class="aurora-tabs-tab"><div class="aurora-tabs-tab-btn"><span>全店</span></div></div><div class="aurora-tabs-tab aurora-tabs-tab-active"><div class="aurora-tabs-tab-btn"><span>自营</span></div></div><div class="aurora-tabs-tab"><div class="aurora-tabs-tab-btn"><span>合作</span></div></div></div>`;

let browser;
let page;

before(async () => {
  browser = await launchTestBrowser({ args: ['--window-size=1200,800'] });
  page = await browser.newPage();
});

after(async () => {
  if (browser) await browser.close().catch(() => {});
});

const PROBE_ARGS = { uuid: 'pay_cnt', label: '成交订单数', overview: '经营概况' };

async function probe(html) {
  await page.setContent(html, { waitUntil: 'load' });
  return page.evaluate(extractOrderValueInPage, PROBE_ARGS);
}

test('正常：锁定当前值节点（26），不误取昨日145/同行基准114，双口径选中', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ valueText: '26' }), tabsHtml: TABS_BOTH_ACTIVE }));
  assert.strictEqual(r.code, 'ok');
  assert.strictEqual(r.valueText, '26', '必须是当前值，不是昨日 145');
  assert.strictEqual(r.saleScope.realtimeActive, true);
  assert.strictEqual(r.saleScope.saleAllActive, true);
});

test('回归：当前值节点缺失但昨日数字存在 → 阻止，不回退读取 145', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ withValue: false, withYesterday: true }), tabsHtml: TABS_BOTH_ACTIVE }));
  assert.strictEqual(r.code, 'value_node_missing');
  assert.strictEqual(r.hasYesterday, true, '场景确认：昨日数字确实存在于卡片中');
  assert.strictEqual(r.valueText, undefined, '绝不返回昨日值');
});

test('回归：加载中（当前值节点为空）→ value_loading 阻止', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ valueText: '' }), tabsHtml: TABS_BOTH_ACTIVE }));
  assert.strictEqual(r.code, 'value_loading');
  assert.strictEqual(r.valueText, undefined);
});

test('回归：占位符（—）视为 0 并继续双口径核验 → code ok、valueText 0', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ valueText: '—' }), tabsHtml: TABS_BOTH_ACTIVE }));
  assert.strictEqual(r.code, 'ok');
  assert.strictEqual(r.valueText, '0', '横杠即 0，视为正常值');
  assert.strictEqual(r.saleScope.realtimeActive, true);
  assert.strictEqual(r.saleScope.saleAllActive, true);
});

test('回归：当前值节点隐藏（display:none）→ value_hidden 阻止', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ valueText: '26', valueStyle: 'display:none' }), tabsHtml: TABS_BOTH_ACTIVE }));
  assert.strictEqual(r.code, 'value_hidden');
});

test('回归：万级展示值（1.84万）→ value_not_plain_number 阻止（不用于订单数）', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ valueText: '1.84万' }), tabsHtml: TABS_BOTH_ACTIVE }));
  assert.strictEqual(r.code, 'value_not_plain_number');
});

test('回归：uuid 节点缺失 → no_uuid_element 阻止', async () => {
  const html = buildPage({ orderCard: buildCard({ uuid: 'other_uuid' }), tabsHtml: TABS_BOTH_ACTIVE });
  const r = await probe(html);
  assert.strictEqual(r.code, 'no_uuid_element');
});

test('回归：uuid 节点存在但标签文本不符 → label_mismatch 阻止', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ label: '成交金额' }), tabsHtml: TABS_BOTH_ACTIVE }));
  assert.strictEqual(r.code, 'label_mismatch');
});

test('口径：实时选中但售卖类型为"自营" → 提取返回状态，读取器据此阻止（saleAllActive=false）', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ valueText: '17' }), tabsHtml: TABS_SALE_NOT_ALL }));
  assert.strictEqual(r.code, 'ok');
  assert.strictEqual(r.saleScope.realtimeActive, true);
  assert.strictEqual(r.saleScope.saleAllActive, false, '全店未选中必须暴露给读取器');
});

test('口径：页面无 tabs（未渲染）→ 两个口径均为未确认', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ valueText: '17' }), tabsHtml: '' }));
  assert.strictEqual(r.code, 'ok');
  assert.strictEqual(r.saleScope.realtimeActive, false);
  assert.strictEqual(r.saleScope.saleAllActive, false);
});

test('更新时间归属：经营概况容器内的时间戳才被采集', async () => {
  const html = buildPage({ orderCard: buildCard({ valueText: '17' }), tabsHtml: TABS_BOTH_ACTIVE })
    .replace('<div class="section-header"><div>经营概况</div><div>AI帮我分析退款</div></div>',
      '<div class="section-header"><div>经营概况</div><div>AI帮我分析退款</div><span>2026/09/13 10:01:02</span></div>');
  const r = await probe(html);
  assert.strictEqual(r.code, 'ok');
  assert.strictEqual(r.overviewTimestamp, '2026/09/13 10:01:02');
});

test('更新时间归属：容器内无时间戳 → null（不用其他区块时间戳冒充）', async () => {
  const r = await probe(buildPage({ orderCard: buildCard({ valueText: '17' }), tabsHtml: TABS_BOTH_ACTIVE })
    .replace('</body>', '<div class="other-block">看流量 2026/09/13 09:39:29</div></body>'));
  assert.strictEqual(r.code, 'ok');
  assert.strictEqual(r.overviewTimestamp, null, '其他区块的时间戳不得采集');
});

// ── 卡点现场事实采集（2026-11-27）：与生产卡点诊断调用同一个页面函数 ───────

async function facts(html, extra = {}) {
  await page.setContent(html, { waitUntil: 'load' });
  return page.evaluate(collectOrderPageFactsInPage, { ...PROBE_ARGS, ...extra });
}

test('卡点事实：正常页面（deep=false，成功路径基线）→ 节点集含 pay_cnt、双口径选中、不采集正文', async () => {
  const f = await facts(buildPage({ orderCard: buildCard({ valueText: '26' }), tabsHtml: TABS_BOTH_ACTIVE }), { deep: false });
  assert.deepStrictEqual(f.errors, [], '任何单项都不得抛出');
  assert.deepStrictEqual(f.indexNodes.map((n) => n.uuid), ['pay_cnt']);
  assert.strictEqual(f.indexNodes[0].label, '成交订单数');
  assert.strictEqual(f.indexNodes[0].visible, true);
  assert.strictEqual(f.tabs.realtime.found, true);
  assert.strictEqual(f.tabs.realtime.active, true, 'span → tab-btn → tab(-active) 祖先链同提取函数口径');
  assert.strictEqual(f.tabs.saleAll.found, true);
  assert.strictEqual(f.tabs.saleAll.active, true);
  assert.strictEqual(f.bodyTextHead, undefined, 'deep=false 不采集页面正文');
  assert.strictEqual(f.stateMarkers, undefined);
});

test('卡点事实：uuid 属性被改名 → 节点集不含 pay_cnt、属性名清单暴露改名、经营概况祖先文本留痕', async () => {
  const html = buildPage({
    orderCard: buildCard({ valueText: '26' }).replace('data-index-uuid="pay_cnt"', 'data-index-id="pay_cnt"'),
    tabsHtml: TABS_BOTH_ACTIVE,
  });
  assert.strictEqual((await probe(html)).code, 'no_uuid_element', '场景确认：提取函数确实找不到 pay_cnt');
  const f = await facts(html);
  assert.deepStrictEqual(f.errors, []);
  assert.strictEqual(f.indexNodeCount, 0);
  assert.ok(f.attrNames.includes('data-index-id'), `属性名清单须暴露改名：${JSON.stringify(f.attrNames)}`);
  assert.ok(!f.attrNames.includes('data-index-uuid'));
  assert.strictEqual(f.overviewTitleFound, true);
  assert.ok(f.overviewAncestors.some((a) => /成交订单数/.test(a.textHead)), '祖先文本须留下卡片区实际内容');
  assert.ok(f.bodyTextHead.includes('经营概况'));
});

test('卡点事实：指标卡片加载态（可见骨架块、无指标节点）→ class 状态标记命中、指标卡数为 0', async () => {
  const f = await facts(buildPage({ orderCard: '<div class="aurora-skeleton aurora-skeleton-item" style="width:120px;height:16px"></div>', tabsHtml: TABS_BOTH_ACTIVE }));
  assert.deepStrictEqual(f.errors, []);
  assert.strictEqual(f.indexNodeCount, 0);
  assert.deepStrictEqual(f.dataCards, []);
  assert.ok(f.stateMarkers.some((m) => /skeleton/.test(m.cls)), `骨架类名须被记为状态标记：${JSON.stringify(f.stateMarkers)}`);
  assert.ok(f.overviewAncestors.some((a) => /经营概况/.test(a.textHead) && a.textLen > 4), '标题以外还有内容的祖先须留痕');
});

test('卡点事实：卡片区失败态文案 → 状态标记留下原文', async () => {
  const f = await facts(buildPage({
    orderCard: '<div class="aurora-data-card-card-item"><div class="aurora-data-card-title">成交订单数</div><div class="empty-text">加载失败，请重试</div></div>',
    tabsHtml: TABS_BOTH_ACTIVE,
  }));
  assert.deepStrictEqual(f.errors, []);
  assert.ok(f.stateMarkers.some((m) => /加载失败，请重试/.test(m.text)), `失败态文案须被记为状态标记：${JSON.stringify(f.stateMarkers)}`);
  assert.ok(f.overviewAncestors.some((a) => /加载失败，请重试/.test(a.textHead)), '卡片容器文本须留下失败态原文');
  assert.strictEqual(f.dataCards.length, 1);
  assert.strictEqual(f.dataCards[0].uuid, null, '无 uuid 节点时如实为 null');
  assert.strictEqual(f.dataCards[0].valueMain, '', '无当前值节点时不编造数值');
});

test('卡点事实：可见浮层/店名被记录，隐藏浮层不计；口径未选中如实暴露', async () => {
  const html = buildPage({ orderCard: buildCard({ valueText: '17' }), tabsHtml: TABS_SALE_NOT_ALL })
    .replace('</body>', '<div class="index_userName-abc">测试店铺</div><div class="aurora-modal-wrap" role="dialog">引导浮层</div><div class="aurora-modal-wrap" style="display:none">隐藏弹窗</div></body>');
  const f = await facts(html);
  assert.deepStrictEqual(f.errors, []);
  assert.deepStrictEqual(f.userNames, ['测试店铺']);
  assert.deepStrictEqual(f.dialogs.map((d) => d.text), ['引导浮层'], '隐藏弹窗不得计入');
  assert.strictEqual(f.loginVisible, false);
  assert.strictEqual(f.tabs.realtime.active, true);
  assert.strictEqual(f.tabs.saleAll.found, true);
  assert.strictEqual(f.tabs.saleAll.active, false, '全店未选中须如实暴露');
});

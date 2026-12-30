'use strict';

/**
 * 多店铺紧凑控制台（node:http，无额外依赖）。
 *
 * 店铺扫码登录（2026-11-17）：工具栏「扫码登录店铺」→ /api/shop/qr-login 启动无头会话，
 * 抖店登录二维码直接显示在网页弹窗（/api/shop/qr-login/status 持续透出最新二维码），
 * 手机扫码成功后 Cookie 落盘并自动发现建店。服务仅监听 127.0.0.1，无控制台账号门禁
 * （用户 2026-11-17 明确不需要界面登录账号）。
 *
 * 主信息（每店一行）：店铺名称 · 广告状态 · Cookie · 上次更新 · 广告费 · 订单数 · 阈值 · 操作。
 * 操作：立即更新（只读）· 修改（默认隐藏输入框）· 删除（确认后软删）。
 * 批量：开始监控 / 停止监控 作用于全部未删除店铺。
 * 安全：不展示 Cookie/令牌/密钥；立即更新零广告动作；删除后调度与手动接口再次校验活动列表。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { scrubDeep } = require('../lib/log');

// ── 店铺扫码登录（2026-11-17，网页内嵌二维码）────────────────────────
// 服务仅监听 127.0.0.1，本机使用，无控制台账号门禁（用户 2026-11-17 明确不需要）。
// 复用 src/login/qr-login.js 的 WebQrLoginSession：无头浏览器取抖店登录二维码 →
// 网页弹窗直接展示（用户手机扫码，无需弹出浏览器）→ 登录成功后 Cookie 写入项目
// cookies/<店铺名>.json → 立即调 monitor.requestShopDiscovery({force:true})
// （"登录成功后接管新店"的官方入口），新店铺自动进入 config.shops 与页面列表。
// 同一时刻只允许一个扫码会话；多店铺 = 逐店重复扫码（同名店铺重复扫会覆盖刷新其 Cookie）。
// 绝不自动改阈值/开关；发现关闭（cookieSourceDir 未配置）时如实透出提示。
const { WebQrLoginSession } = require('../login/qr-login');
let qrLoginJob = null; // { phase:'running'|'success'|'failed', session, startedAt, finishedAt, shopName, addedShops, discoveryHint, reason }
const qrLoginRunId = { value: 0 };

function qrLoginJobView() {
  if (!qrLoginJob) return { active: false, phase: 'idle', qrDataUrl: null };
  return {
    active: qrLoginJob.phase === 'running',
    phase: qrLoginJob.phase,
    stage: qrLoginJob.session?.stage || null,
    copyPending: !!qrLoginJob.copyPending,
    startedAt: qrLoginJob.startedAt,
    finishedAt: qrLoginJob.finishedAt || null,
    shopName: qrLoginJob.shopName || null,
    addedShops: qrLoginJob.addedShops || null,
    analysisCopy: qrLoginJob.analysisCopy || null,
    discoveryHint: qrLoginJob.discoveryHint || null,
    reason: qrLoginJob.reason || null,
    // 最新二维码（data:image/png;base64,...；scrubDeep 不影响 base64 数据）
    qrDataUrl: qrLoginJob.phase === 'running' ? qrLoginJob.session?.qrDataUrl || null : null,
  };
}

// A poll that began before login may still be using the old session.
// Coalesce busy refreshes per store. Only the read-only refresh is retried.
const pendingLoginRefresh = new Map();
async function refreshAfterLogin(monitor, name, signedIn) {
  const token = { monitor, signedIn, savedAt: Date.now() };
  pendingLoginRefresh.set(name, token);
  try {
    const deadline = Date.now() + 600000;
    while (Date.now() < deadline && pendingLoginRefresh.get(name) === token) {
      const result = await monitor.refreshShopData(name);
      if (result?.blocked !== 'shop_busy') break;
      await new Promise(resolve => setTimeout(resolve, 1000).unref());
    }
  } finally {
    if (pendingLoginRefresh.get(name) === token) pendingLoginRefresh.delete(name);
  }
}

function startWebQrLogin(monitor, factory, replaceStartedAt) {
  if (replaceStartedAt && qrLoginJob?.phase === 'running' && qrLoginJob.startedAt === replaceStartedAt &&
      qrLoginJob.session.stage === 'ready' && qrLoginJob.session.qrDataUrl) {
    qrLoginJob.phase = 'cancelled';
    qrLoginJob.session.close().catch(()=>{});
  }
  if (qrLoginJob && qrLoginJob.phase === 'running') {
    return { ok: false, reason: '已有扫码登录会话进行中（扫码或 10 分钟超时后结束），请稍候', job: qrLoginJobView() };
  }
  const session = factory((monitor.config && monitor.config.login) || {});
  const job = { phase: 'running', session, startedAt: new Date().toISOString(), finishedAt: null, shopName: null, addedShops: null, discoveryHint: null, reason: null };
  qrLoginJob = job;
  const runId = ++qrLoginRunId.value;
  function saved(r) {
    if (runId !== qrLoginRunId.value || job.phase !== 'running') return;
    job.shopName = (r && r.shopName) || null;
    job.analysisCopy = r?.analysisCopy;
    job.phase = 'success';
    job.finishedAt = new Date().toISOString();
    try {
      const disc = monitor.requestShopDiscovery({ force: true });
      job.addedShops = (disc && Array.isArray(disc.added)) ? disc.added : null;
      if (disc && Array.isArray(disc.scannedDirs) && disc.scannedDirs.length === 0) {
        job.discoveryHint = '未扫描任何 Cookie 目录（login.cookieSourceDir 未配置且项目 cookies/ 不存在）——Cookie 文件已保存，但新店铺不会自动加入列表，请检查配置';
      }
      // 登录成功即自动拉取一次只读数据（2026-11-19）：与「立即更新」同一链路
      // （零广告动作），新店入列后约 1–2 分钟数据自动出现，无需手动点更新。
    } catch (e) {
      job.discoveryHint = `自动发现新店失败（Cookie 已保存，可稍后点"扫描已有 Cookie"重试）: ${e.message}`;
    }
    // Only the shop whose own QR session was saved may supersede a stale login hint.
    const shops = monitor.config?.shops || [];
    const matches = shops.filter(s => !s.deleted && job.shopName &&
      (s.cookieFile || s.name || s.id) === job.shopName);
    const signedId = matches.length === 1 ? matches[0].id : !shops.length ? job.shopName : null;
    const names = new Set((job.addedShops || []).map(n => n === job.shopName ? signedId : n));
    if (signedId) names.add(signedId);
    for (const name of names) {
      if (name) refreshAfterLogin(monitor, String(name), name === signedId).catch(() => {});
    }
  }
  (async () => {
    try {
      const result = await session.start(local => {
        job.copyPending = true;
        saved(local);
      });
      saved(result);
      job.analysisCopy = result?.analysisCopy;
    } catch (e) {
      if (runId !== qrLoginRunId.value || job.phase === 'success') return;
      job.phase = 'failed';
      job.finishedAt = new Date().toISOString();
      job.reason = e.message || String(e);
    } finally {
      job.copyPending = false;
      await session.close().catch(() => {});
      job.session = null;
    }
  })();
  return { ok: true, started: true, job: qrLoginJobView() };
}

const HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>抖店推广值守 · 多店铺控制台</title>
<style>
  body { font-family: "Microsoft YaHei", sans-serif; margin: 20px; background: #f5f6f8; color: #222; }
  h1 { font-size: 18px; margin: 0 0 12px; }
  .badge { display:inline-block; padding:2px 10px; border-radius:10px; font-size:12px; margin-right:6px; }
  .on { background:#e6f4ea; color:#1a7f37; }
  .off { background:#eee; color:#666; }
  .mixed { background:#fff3cd; color:#8a6d3b; }
  .unknown { background:#fde8e8; color:#b42318; }
  .dry { background:#e6f4ea; color:#1a7f37; }
  .real { background:#fde8e8; color:#b42318; }
  .warn { background:#fff3cd; color:#8a6d3b; }
  table { border-collapse: collapse; width: 100%; background:#fff; font-size: 13px; }
  th, td { border: 1px solid #e2e2e2; padding: 6px 8px; text-align: left; vertical-align: middle; }
  th { background: #fafafa; font-weight: 600; }
  button { padding: 4px 10px; margin: 0 2px; cursor: pointer; font-size: 12px; border: 1px solid #ccc; background:#fff; border-radius: 4px; }
  button.primary { background: #1a7f37; color: #fff; border: none; }
  button.danger { background: #b42318; color: #fff; border: none; }
  button.ghost { background:#f7f7f7; }
  .muted { color: #596578; font-size: 12px; }
  .ok { color:#1a7f37; font-weight:bold; }
  .bad { color:#b42318; }
  #msg { margin: 8px 0; min-height: 18px; font-size: 13px; }
  .toolbar { margin-bottom: 10px; }
  .edit-box { display:none; background:#f8fafc; border-top:1px dashed #ddd; padding:8px; }
  .edit-box.open { display:block; }
  .edit-box label { font-size: 12px; color:#555; margin-right: 6px; }
  .edit-box input { padding: 3px 6px; font-size: 12px; width: 110px; margin-right: 8px; }
  .ops-wrap { position: relative; display: inline-block; }
  .ops-menu { display:none; position:absolute; right:0; top:100%; z-index:10; background:#fff; border:1px solid #ccc; border-radius:6px; min-width:100px; box-shadow:0 2px 8px rgba(0,0,0,.08); }
  .ops-menu.open { display:block; }
  .ops-menu button { display:block; width:100%; margin:0; border:none; border-radius:0; text-align:left; padding:8px 12px; }
  .ops-menu button:hover { background:#f5f5f5; }
  details { margin-top: 16px; }
  summary { cursor:pointer; font-size:13px; color:#555; }
  pre { background:#fff; padding:8px; border:1px solid #ddd; white-space:pre-wrap; font-size:12px; max-height:200px; overflow:auto; }
.pending-time { color:#875600; font-weight:600 }
  td { line-height:1.55; font-variant-numeric:tabular-nums; }
  th { white-space:nowrap; }
  td:nth-child(2), td:nth-child(4) { min-width:126px; }
  td:first-child, td:nth-child(13) { min-width:96px; overflow-wrap:anywhere; }
  td:last-child { min-width:78px; }
  td details { margin:4px 0; overflow-wrap:anywhere; max-width:210px; }
  td summary { font-size:12px; }
  .muted.bad { color:#b42318; }
  #sched { line-height:1.6; }
  @media(max-width:1450px) {
    body { margin:12px; }
    #shops, #shopBody { display:block; background:transparent; }
    #shops thead { position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden; }
    #shopBody tr { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); background:white;
      border:1px solid #dce3ec; border-radius:10px; margin-bottom:14px; }
    #shopBody td { min-width:0; padding:10px 12px; border:0; border-top:1px solid #edf0f5; overflow-wrap:anywhere; }
    #shopBody td::before { display:block; content:attr(data-label); color:#596578; font-size:12px; margin-bottom:4px; }
    #shopBody td:first-child { font-size:16px; grid-column:span 2; }
    #shopBody td:nth-child(12) { order:-1; }
    #shopBody td:first-child, #shopBody td:nth-child(2), #shopBody td:nth-child(12) { order:-2; background:#f1f6fa; border:0; }
    #shopBody td:nth-child(n+5):nth-child(-n+8) { order:-1; font-weight:600; font-size:15px; }
    #shopBody td div { font-weight:400; }
    #shopBody td:nth-child(4) { grid-column:span 2; }
    #shopBody td:last-child { grid-column:1/-1; }
    #shopBody td details { max-width:none; }
    #shopBody .ops-menu { right:auto; left:0; }
  }
  @media(max-width:660px) {
    #shopBody tr { grid-template-columns:repeat(2,minmax(0,1fr)); }
    #shopBody td:nth-child(3) { order:1; }
    #shopBody td:nth-child(13) { grid-column:1/-1; }
    #shopBody td:last-child { order:2; }
  }
  .brief, .compact .full, .compact .toolbar span.muted { display:none }
  .compact .brief { display:block }
  .compact #shops :is(th,td):is(:nth-child(3),:nth-child(10),:nth-child(11),:nth-child(12)){ display:none }
  .compact #shopBody td { min-width:0; padding:11px 8px; line-height:1.5 }
  .compact #shops th { background:#eef3f7; color:#39475c; width:auto!important }
  .compact #shops td,.compact #shops th { border-color:#e2e8ef }
  .compact #shops .muted { font-weight:400; font-size:12px }
  .compact #msg:empty { display:none }
  .compact #shopBody tr:hover { background:#f8fbfd }
  .compact #shopBody .badge.off { background:#fff0d6;color:#85520b }
  .compact #shopBody .badge.old { background:#edf1f6;color:#40536b }
  .compact #shopBody .badge { font-size:13px; white-space:nowrap }
  .compact #shopBody td:nth-child(13) { font-weight:600 }
  .compact #shopBody td:nth-child(8):empty:after { content:'—' }
  #viewToggle { margin-left:10px; color:#21536f; border-color:#bbced9 }
  @media(min-width:1060px) {
    .compact #shops { display:table; background:white }
    .compact #shops thead { position:static; display:table-header-group; clip-path:none; width:auto; height:auto; overflow:visible }
    .compact #shopBody { display:table-row-group }
    .compact #shopBody tr { display:table-row }
    .compact #shopBody td { display:table-cell; border:1px solid #e2e8ef; font-size:13px; background:transparent; font-weight:400;overflow-wrap:normal }
    .compact #shopBody td::before { display:none }
    .compact #shopBody td:last-child { width:145px }
    .compact #shopBody .ops-menu {right:0;left:auto}
  }
  @media(max-width:1059px) {
    .compact #shopBody td:first-child { grid-column:span 2 }
    .compact #shopBody td:nth-child(4) { grid-column:span 1; order:-2; background:#f1f6fa }
    .compact #shopBody td:nth-child(13) { grid-column:span 2 }
    .compact #shopBody td:last-child { grid-column:span 1 }
    .compact #shopBody td:last-child::before,.compact #shopBody td:first-child::before { display:none }
  }
  @media(max-width:660px) {
    .compact #shopBody td:nth-child(13) { grid-column:span 1 }
    .compact #shopBody td:last-child { grid-column:1/-1 }
  }
</style>
</head>
<body class="compact">
<h1>抖店推广值守 · 多店铺控制台
  <span id="mode" class="badge off">加载中…</span>
  <span id="run" class="badge off"></span>
</h1>
<div class="toolbar">
  <button id="btn-start" class="primary">开始监控</button>
  <button id="btn-stop" class="danger">停止监控</button>
  <button id="btn-qrlogin" title="用抖店 App 扫码，登录成功后可继续下一家">扫码登录店铺</button>
  <button id="btn-rediscover" class="ghost" title="重新扫描 Cookie 目录（项目 cookies/ 与 login.cookieSourceDir），把已有 Cookie 文件补录为店铺">扫描已有 Cookie</button>
  <span class="muted">批量作用于下方全部未删除店铺的超额巡查；<b>不影响</b>独立的每日 <span id="firstCheck"></span> 首查开启任务 · 立即更新只读，不触发广告开关 · 推广广告控制仅抖店</span>
</div>
<div id="sched" class="muted" style="margin:8px 0;"></div>
<div id="msg" class="muted"></div>

<h2 style="font-size:15px;border-left:4px solid #4a7;padding-left:8px;">店铺列表 <button id="viewToggle" aria-pressed="false">显示详情</button></h2>
<table id="shops">
  <thead>
    <tr>
      <th>店铺名称</th>
      <th>广告状态</th>
      <th title="本项目 cookies/ 或 login.cookieSourceDir 里的 Cookie 登录文件">Cookie</th>
      <th>取数状态</th>
      <th>广告费</th>
      <th>订单数</th>
      <th title="广告费 ÷ 订单数">费比</th>
      <th title="账户级数据，仅展示、不参与自动开关判定">千川可用余额</th>
      <th>当前阈值</th>
      <th title="新计划采用平台建议出价。当日消耗超过 1 元后，仅将低于目标的 ROI 上调至此值。">跑动后目标 ROI</th>
      <th title="操作→修改里保存的每店每日计划条数（整数 1..10，缺省回落全局默认 3）">每日计划</th>
      <th title="该店此刻的真实在途状态：值守巡查处理中 / 读取数据中 / 每日开启广告处理中 / 登录接管处理中；无在途即空闲">当前动作</th>
      <th title="计划发布（账本真实投影）：已成功/目标份数 + 最近一份状态与卡点原因。未配置发布则显示未启用">计划发布</th>
      <th style="width:220px;">操作</th>
    </tr>
  </thead>
  <tbody id="shopBody"><tr><td colspan="14" class="muted">加载中…</td></tr></tbody>
</table>

<details>
  <summary>巡查历史与异常记录</summary>
  <div id="errors" class="muted"></div>
</details>

<div id="qr-mask" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,.35); z-index:100;">
  <div style="position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); background:#fff; border-radius:8px; padding:20px 24px; width:420px; max-width:92vw; box-shadow:0 4px 20px rgba(0,0,0,.2);">
    <h3 style="margin:0 0 8px; font-size:15px;">扫码登录抖店</h3>
    <div style="text-align:center; margin:6px 0;">
      <img id="qr-img" style="width:220px; height:220px; display:none; border:1px solid #e2e2e2; border-radius:6px;" alt="抖店登录二维码">
      <div id="qr-loading" class="muted" style="width:220px; height:220px; line-height:220px; margin:0 auto; border:1px dashed #ccc; border-radius:6px; font-size:13px;">正在获取二维码…</div>
    </div>
    <div id="qr-body" class="muted" style="min-height:40px; font-size:13px; line-height:1.6; text-align:center;">打开手机「抖店App」扫上方二维码；二维码过期会自动刷新。</div>
    <div style="text-align:right; margin-top:10px;"><button id="qr-next" style="display:none">扫码登录下一家</button> <button id="qr-close" class="ghost">关闭</button></div>
  </div>
</div>

<script>
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function fmtTime(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}
// Cookie 到期时间（epoch ms）：只返回「文件内最晚到期时间」这一事实值，无有效日期返回 null；
// 不推断登录是否有效、不把历史时间标成未来。缺日期既可能是会话型，也可能是缺少抖站域，
// 因此不在此断言会话型，由调用方按「无固定到期时间」中性呈现。
function fmtCookieExpire(ms) {
  if (ms == null || !isFinite(Number(ms)) || Number(ms) <= 0) return null;
  var d = new Date(Number(ms));
  if (isNaN(d.getTime())) return null;
  return '文件内最晚到期时间：' + d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}
function adBadge(st) {
  var map = { on: ['开启', 'on'], off: ['暂停', 'off'], mixed: ['混合', 'mixed'], unknown: ['未知', 'unknown'] };
  var m = map[st] || map.unknown;
  return '<span class="badge ' + m[1] + '">' + m[0] + '</span>';
}
function yuan(cents) {
  if (cents == null) return '—';
  return (cents / 100).toFixed(2) + ' 元';
}
function feeRatio(costCents, orders) {
  if (!Number.isSafeInteger(costCents) || costCents < 0 || !Number.isSafeInteger(orders) || orders <= 0) return '—';
  return (costCents / orders / 100).toFixed(2) + ' 元/单';
}
async function api(p, method, body) {
  var o = { method: method || 'GET', headers: { 'Content-Type': 'application/json' } };
  if (body) o.body = JSON.stringify(body);
  if (method == null || method === 'GET') o.cache = 'no-store';
  if (p === '/api/status' && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) o.signal = AbortSignal.timeout(12000);
  var r = await fetch(p, o);
  if (p === '/api/status' && r.ok === false) throw new Error('HTTP ' + r.status);
  return r.json();
}
var messageTimer;
function showMsg(m, cls) {
  clearTimeout(messageTimer);
  var el = document.getElementById('msg');
  el.textContent = m || '';
  if (cls === 'ok') messageTimer = setTimeout(function(){ el.textContent = ''; }, 12000);
  el.className = 'muted' + (cls ? ' ' + cls : '');
}

var openMenuId = null;
function toggleOps(id) {
  var m = document.getElementById('ops-' + id);
  var wasOpen = openMenuId === id;
  document.querySelectorAll('.ops-menu.open').forEach(function(x){ x.classList.remove('open'); });
  if (!wasOpen && m) { m.classList.add('open'); openMenuId = id; }
  else openMenuId = null;
}
function closeOps() {
  document.querySelectorAll('.ops-menu.open').forEach(function(x){ x.classList.remove('open'); });
  openMenuId = null;
}
document.addEventListener('click', function(e) {
  if (!e.target.closest || !e.target.closest('.ops-wrap')) closeOps();
});

function openEdit(id) {
  closeOps();
  var box = document.getElementById('edit-' + id);
  if (box) box.classList.add('open');
}
function closeEdit(id) {
  var box = document.getElementById('edit-' + id);
  if (box) box.classList.remove('open');
}

async function saveEdit(id) {
  var box = document.getElementById('edit-' + id);
  if (!box) return;
  var thrEl = box.querySelector('.ethr');
  var thrYuan = thrEl ? parseFloat(thrEl.value) : NaN;
  var roiEl = box.querySelector('.eroi');
  var roiVal = roiEl ? parseFloat(roiEl.value) : NaN;
  var planEl = box.querySelector('.eplans');
  var planVal = planEl ? parseInt(planEl.value, 10) : NaN;
  var body = { shopId: id };
  if (!isNaN(thrYuan) && thrYuan > 0) body.thresholdCents = Math.round(thrYuan * 100);
  if (!isNaN(roiVal) && roiVal > 0) body.targetRoi = roiVal;
  if (!isNaN(planVal) && planVal >= 1 && planVal <= 10) body.plansPerShopPerDay = planVal;
  var r = await api('/api/shop/update', 'POST', body);
  if (r.ok) {
    var parts = ['已保存：' + (r.displayName || id), '阈值 ' + ((r.thresholdCents || 0) / 100).toFixed(2) + ' 元/单',
      '跑动后目标 ROI ' + r.targetRoi, '每日计划 ' + r.plansPerShopPerDay + ' 条'];
    showMsg(parts.join('，') + '（已落盘）', 'ok');
    closeEdit(id);
    refresh();
  } else {
    showMsg('保存失败：' + (r.reason || '未知') + (r.rolledBack ? '（内存已回滚）' : ''), 'bad');
  }
}

async function doRefreshShop(id) {
  closeOps();
  showMsg('正在更新 ' + id + '（只读）…');
  try {
    var r = await api('/api/shop/refresh', 'POST', { shopId: id });
    if (!r.ok || r.blocked || r.adState === 'unknown') {
      showMsg(id + ' 未完整更新 · ' + (r.reason || '广告状态待核实'), 'bad');
    } else {
      showMsg('已更新 ' + id + '（只读，零广告动作）', 'ok');
    }
  } catch (_) { showMsg(id + ' 更新请求异常，请核对最近采集时间', 'bad'); }
  refresh();
}

async function doDeleteShop(id, name) {
  closeOps();
  var label = name || id;
  if (!confirm('确定删除店铺「' + label + '」？\\n删除后停止值守/轮询/自动启停/手动操作；历史状态与 Cookie 文件保留。\\n不影响其他店铺的在途任务。')) return;
  var r = await api('/api/shop/delete', 'POST', { shopId: id });
  if (r.ok) {
    showMsg('已删除 ' + label + '（历史与 Cookie 已保留）', 'ok');
  } else {
    showMsg('删除失败：' + (r.reason || '未知') + (r.rolledBack ? '（内存已回滚）' : ''), 'bad');
  }
  refresh();
}

function shortTime(at) {
  var d = new Date(at);
  if (!at || !Number.isFinite(d.getTime())) return '未知';
  return new Date(d.getTime() + 28800000).toISOString().slice(5,19).replace('T',' ');
}
function stamp(cell, label, at, stale, source) {
  var note = document.createElement('div');
  note.className = !at || stale ? 'pending-time' : 'muted';
  note.style.cssText = 'font-size:11px;min-width:98px;margin-top:4px';
  note.textContent = (!at ? '待更新 · ' : stale ? '待更新 · ' : '') + label + (at ? shortTime(at) : '未知');
  cell.appendChild(note);
  if (source !== undefined) {
    var platform = document.createElement('div');
    platform.className = 'muted';
    platform.style.fontSize = '11px';
    platform.textContent = source ? '源更新 ' + String(source).split('（')[0].slice(5) : '平台未提供更新时间';
    cell.appendChild(platform);
  }
}
document.getElementById('viewToggle').onclick = function() {
  var compact = document.body.classList.toggle('compact');
  this.textContent = compact ? '显示详情' : '收起详情';
  this.setAttribute('aria-pressed', String(!compact));
};
function lineIn(cell, text, cls) {
  var el = document.createElement('div');
  el.className = 'brief ' + (cls || 'muted');
  el.textContent = text;
  cell.appendChild(el);
}
function renderShops(rows, patrol) {
  var body = document.getElementById('shopBody');
  var labels = Array.from(document.querySelectorAll('#shops th')).map(function(th){ return th.textContent; });
  var opened = new Set(Array.from(document.querySelectorAll('#shopBody details[open]')).map(function(el){ return el.dataset.key; }));
  // 刷新前记录正在填写的编辑框（避免清空用户输入）
  var editState = {};
  document.querySelectorAll('.edit-box.open').forEach(function(box) {
    var id = box.getAttribute('data-shop-id');
    if (!id) return;
    var thrEl = box.querySelector('.ethr');
    var roiEl = box.querySelector('.eroi');
    var planEl = box.querySelector('.eplans');
    editState[id] = {
      open: true,
      focusIndex:[thrEl,roiEl,planEl].indexOf(document.activeElement),
      thresholdYuan: thrEl ? thrEl.value : '',
      targetRoi: roiEl ? roiEl.value : '',
      plansPerShopPerDay: planEl ? planEl.value : '',
    };
  });
  if (!rows || rows.length === 0) {
    body.innerHTML = '<tr><td colspan="14" class="muted">暂无活动店铺</td></tr>';
    return;
  }
  // 用 DOM 构建 + data-id / data-name，不用字符串拼 onclick（防引号注入）
  body.innerHTML = '';
  rows.forEach(function(s) {
    var tr = document.createElement('tr');
    var thr = s.thresholdCents != null ? (s.thresholdCents / 100).toFixed(2) + ' 元/单' : '—';
    var td1 = document.createElement('td');
    var b = document.createElement('b');
    b.textContent = s.displayName || s.name || s.id;
    td1.appendChild(b);
    // 店铺 ID 仅在与名称不同时才显示（2026-11-19：自动发现店 id=店名，重复展示没有信息量）
    if (s.id && s.id !== (s.displayName || s.name || s.id)) {
      var div = document.createElement('div');
      div.className = 'muted';
      div.textContent = s.id;
      td1.appendChild(div);
    }
    var td2 = document.createElement('td');
    var evidenceAt = s.adStateObservedAt || s.adStateConfirmedAt;
    var last = s.latestRun;
    var partial = last && last.outcome === 'partial';
    var uncertain = s.adStale || !Number.isFinite(Date.parse(evidenceAt)) || (partial && !(Date.parse(evidenceAt) > Date.parse(last.at)));
    td2.innerHTML = adBadge(uncertain ? 'unknown' : s.adState);
    var flight = s.enableFlight || {};
    var enabling = !s.requiresLogin && /^开启广告中/.test(s.activity || '') && !flight.error && !flight.conflict && !flight.held;
    if (flight.pending || flight.held || flight.error) {
      var guard = document.createElement('div');
      guard.className = enabling ? 'muted' : flight.pending || flight.error || !flight.confirmed ? 'bad' : 'muted';
      guard.textContent = flight.error || (flight.pending ? (flight.conflict && flight.confirmed ? '核对暂停前的开启指令' : '开启待核验') :
        flight.confirmed ? '已暂停 · 费比低于阈值后复核恢复' : '暂停待核验 · 禁止开启');
      td2.appendChild(guard);
    }
    if (last && last.allPausedConfirmed === true) {
      var historyLine = document.createElement('div');
      historyLine.className = 'muted';
      var n = last.counts && last.counts.confirmed;
      historyLine.textContent = '上次暂停已确认' + (n > 0 ? ' ' + n + ' 条' : '') + ' · ' + shortTime(last.at);
      td2.appendChild(historyLine);
    }
    if (partial) {
      var warning = document.createElement('div');
      warning.className = flight.pending ? 'full' : uncertain ? 'bad' : 'muted';
      warning.textContent = (uncertain || flight.pending ? '' : '历史记录 · ') + (last.allEnabledConfirmed === undefined ? '暂停' : '开启') + '未确认 · ' + shortTime(last.at);
      warning.title = last.reason || '';
      td2.appendChild(warning);
    }
    var kind = !evidenceAt ? '状态时间' : s.adState === 'unknown' ? '回读未确认' : s.adStateObservedAt ? '观测' : '确认';
    var state = ({on:'开启',off:'暂停',mixed:'混合'}[s.adState] || '未知');
    var prev = s.previousReading && s.previousReading.observed;
    // During startup a completed switch can be newer than the last manual data read.
    if (!evidenceAt && !s.requiresLogin && !flight.held && last && Number.isFinite(Date.parse(last.at)) &&
        (!prev || Date.parse(last.at) > Date.parse(prev.at)) &&
        (last.allEnabledConfirmed === true && last.outcome === 'all_enabled_confirmed' ||
         last.allPausedConfirmed === true && last.outcome === 'all_paused_confirmed')) {
      prev = {state:last.allEnabledConfirmed ? 'on' : 'off', at:last.at};
    }
    if (!evidenceAt && prev) {
      if (!partial && !s.displayError && !s.readError && !flight.error && !flight.pending && !flight.conflict &&
          s.readHistory && s.readHistory.lastOutcome === 'success') {
        td2.querySelector('.badge').textContent = prev.state === 'off' ? '上次暂停' : '上次开启';
        stamp(td2, '观测 ', prev.at, true);
      } else stamp(td2, '上次观测' + (prev.state === 'off' ? '暂停' : '开启') + ' ', prev.at, true);
    } else stamp(td2, uncertain && evidenceAt && s.adState !== 'unknown' ? '上次' + kind + state + ' ' : kind + ' ', evidenceAt, s.adStale && s.adState !== 'unknown');
    if (!enabling && s.planStatesByView) Object.keys(s.planStatesByView).forEach(function(tab) {
      var counts = s.planStatesByView[tab];
      var line = document.createElement('div');
      line.className = 'muted';
      line.textContent = tab + ' · 开 ' + counts.on + ' / 关 ' + counts.off + (counts.unknown ? ' / 未知 ' + counts.unknown : '');
      td2.appendChild(line);
    });
    // Cookie 登录文件状态（只读元信息：是否找到/是否过期；绝不展示 Cookie 内容）
    var tdCookie = document.createElement('td');
    var ci = s.cookieInfo || null;
    if (s.requiresLogin) {
      // 2026-11-27：平台已不认本店登录会话（读取时停在登录页）。文件时间戳未过期不等于能登录，
      // 此时不得再显示绿色「有效」。
      var cDead = document.createElement('span');
      cDead.className = 'badge unknown';
      cDead.title = s.readHint || '登录已失效，请重新登录';
      cDead.textContent = '会话失效';
      tdCookie.appendChild(cDead);
    } else if (ci && ci.found) {
      // 2026-11-28：文案只描述「文件到期状态」这一只读事实，按三态区分：
      // 文件已过期 / 文件未到期 / 无固定到期时间（无可显示日期）；不据此推断平台登录
      // 是否有效（登录态以 requiresLogin 徽标为最高优先级），也不断言一定是会话型
      //（缺少抖站域时同样取不到日期，故只如实报「无固定到期时间」）。
      var expText = fmtCookieExpire(ci.maxExpires);
      var cBadge = document.createElement('span');
      cBadge.className = 'badge ' + (expText ? (ci.expired ? 'unknown' : 'on') : 'off');
      cBadge.textContent = expText ? (ci.expired ? '文件已过期' : '文件未到期') : '无固定到期时间';
      cBadge.title = expText
        ? (ci.expired
          ? 'Cookie 文件内最晚到期时间已过；不代表平台登录态'
          : 'Cookie 文件内最晚到期时间未过；不代表平台登录态一定有效')
        : 'Cookie 文件内无可用固定到期时间；不代表平台登录态一定有效';
      tdCookie.appendChild(cBadge);
      // 到期时间（只读元信息）：仅在取到有效日期时追加，避免与「无固定到期时间」徽标重复；
      // 明确标注为「文件内最晚到期时间」。
      if (expText) {
        var cExp = document.createElement('div');
        cExp.className = 'muted';
        cExp.style.fontSize = '11px';
        cExp.textContent = expText;
        tdCookie.appendChild(cExp);
      }
      if (ci.readOnly === true) {
        var cRo = document.createElement('div');
        cRo.className = 'muted';
        cRo.style.fontSize = '11px';
        cRo.textContent = '只读来源';
        tdCookie.appendChild(cRo);
      }
    } else {
      var cMiss = document.createElement('span');
      cMiss.className = 'badge off';
      cMiss.textContent = '缺失';
      tdCookie.appendChild(cMiss);
    }
    var td3 = document.createElement('td');
    var rh = s.readHistory || {};
    if (s.readError && rh.lastOutcome !== 'failure') {
      var errLine = document.createElement('div');
      errLine.className = 'bad';
      errLine.textContent = '最近核验异常 · ' + String(s.readError).slice(0, 64);
      errLine.title = String(s.readError);
      td2.appendChild(errLine);
    }
    var success = document.createElement('div');
    success.textContent = rh.lastSuccessAt ? (s.legacyReadTime ? '历史成功审计时间 ' : '上次巡查或手动读取完成 ') + fmtTime(rh.lastSuccessAt) : '暂无成功记录';
    if (Date.parse(s.ratioAsOf) > (Date.parse(rh.lastSuccessAt) || 0)) {
      var pairTime = document.createElement('div');
      pairTime.textContent = '费用及订单已读至 ' + shortTime(s.ratioAsOf);
      td3.appendChild(pairTime);
    }
    td3.appendChild(success);
    if (s.review) {
      var review = document.createElement('div');
      review.className = 'pending-time';
      review.textContent = s.review;
      td3.appendChild(review);
    }
    if (patrol && (s.costExpired || s.ordersExpired || s.adStale || s.displayError || patrol.cycleRunning)) {
      var stage = document.createElement('div');
      stage.className = 'muted';
      stage.textContent = patrol.cycleRunning && s.activity === '空闲' && (s.costExpired || s.ordersExpired || s.adStale) ? '巡查进行中，本店有旧读数' : patrol.label;
      td3.appendChild(stage);
    }
    var old = s.previousReading;
    if (s.refreshing || s.displayError || !s.businessDay) {
      var notice = document.createElement('div');
      notice.className = s.displayError ? 'bad' : 'pending-time';
      notice.textContent = [s.refreshing ? '采集中' : '', old ? '重启后待复核，显示上次读数' : !s.businessDay ? '今日暂无可用读数' : '', s.displayError].filter(Boolean).join(' · ');
      td3.appendChild(notice);
    }
    var failure = rh.lastFailure;
    var recovered = readRecovered(rh);
    if (failure && !recovered) {
      var detail = document.createElement('details');
      var title = document.createElement('summary');
      title.className = 'bad';
      var reason = String(failure.reason || '原因未知');
      var brief = /首页/.test(reason) ? '首页未就绪' : /浮窗|遮罩/.test(reason) ? '页面被遮挡' : '读取失败';
      title.textContent = brief + ' ' + shortTime(failure.at);
      detail.appendChild(title);
      var info = document.createElement('div');
      info.textContent = reason;
      detail.appendChild(info);
      detail.dataset.key = s.id + ':' + failure.at;
      detail.open = opened.has(detail.dataset.key);
      td3.appendChild(detail);
    }
    var scan = document.createElement('div');
    scan.className = s.requiresLogin ? 'bad' : 'muted';
    if (s.loginRefreshing) {
      scan.textContent = '登录正常 · 正在更新';
    } else if (s.requiresLogin) {
      scan.textContent = s.readHint || '登录已失效，请重新登录';
    } else if (failure && !recovered) {
      scan.textContent = failure.requiresLogin ? '上次确认登录失效，等待本次复核' : '暂未确认需要扫码';
    } else if (rh.lastSuccessAt) {
      scan.textContent = s.businessDay && rh.lastOutcome === 'success' && !s.legacyReadTime ? '登录正常' : '暂无扫码要求';
    } else {
      scan.textContent = '登录状态待取数核验';
    }
    td3.appendChild(scan);
    var td4 = document.createElement('td');
    td4.textContent = s.costText || yuan(s.costCents);
    if (s.spendProtected && s.spendFloorCents > 0) {
      var floorHint = document.createElement('div');
      floorHint.className = 'muted';
      floorHint.textContent = '不足 ' + (s.spendFloorCents / 100) + ' 元，不自动暂停';
      td4.appendChild(floorHint);
    }
    var td5 = document.createElement('td');
    td5.textContent = s.orders == null ? '—' : (s.orders + ' 单');
    var td6 = document.createElement('td');
    td6.textContent = s.orders === 0 && s.costCents > 0 ? '有消耗，零订单' : feeRatio(s.costCents, s.orders);
    if (s.pauseEligible === true) {
      var risk = document.createElement('div');
      var paused = !enabling && !uncertain && s.adState === 'off' && !flight.pending && !flight.error && !flight.conflict;
      risk.className = s.ratioStale || paused ? 'muted' : 'bad';
      risk.textContent = (s.ratioStale ? '上次读数超标' : paused ? '超标，已暂停' : '超标，达到暂停条件') +
        (Number.isSafeInteger(s.thresholdCents) && Number.isSafeInteger(s.orders)
          ? ' · ' + yuan(s.costCents) + ' > ' + yuan(s.thresholdCents * s.orders) : '');
      td6.appendChild(risk);
    }
    if (old) {
      td4.textContent = '上次 ' + yuan(old.costCents);
      td5.textContent = '上次 ' + old.orders + ' 单';
      stamp(td4, '采集 ', old.costFetchedAt, true);
      stamp(td5, '采集 ', old.ordersFetchedAt, true);
      td6.textContent = '待复核';
    } else {
      stamp(td4, '采集 ', s.costFetchedAt, s.costExpired, s.costUpdatedAt || null);
      stamp(td5, '采集 ', s.ordersFetchedAt, s.ordersExpired, s.ordersUpdatedAt || null);
      stamp(td6, '采集截至 ', s.ratioAsOf, s.costExpired || s.ordersExpired);
    }
    if (s.costPreview) {
      var preview = document.createElement('div');
      preview.className = 'pending-time';
      preview.textContent = '本轮 ' + yuan(s.costPreview.costCents) + ' · ' + shortTime(s.costPreview.fetchedAt) + '，等待订单';
      td4.textContent = '';
      td4.appendChild(preview);
      if (s.orders != null) td5.textContent = '上次 ' + s.orders + ' 单 · ' + shortTime(s.ordersFetchedAt);
      td6.textContent = '等待本轮订单';
    }
    td6.title = '按同组费用和订单计算，时间取两者较早的采集时间';
    var tdBal = document.createElement('td');
    tdBal.textContent = s.balanceCents != null ? (s.balanceCents / 100).toFixed(2) + ' 元' : '未知';
    // balanceAt 为 UTC ISO；上海 = UTC+8（无夏令时），行内可见小字显示本机读取时间
    if (s.balanceCents != null && s.balanceAt) {
      var balD = new Date(String(s.balanceAt));
      if (!isNaN(balD.getTime())) {
        var balSh = new Date(balD.getTime() + 8 * 3600 * 1000);
        var balP = function (x) { return ('0' + x).slice(-2); };
        var balSmall = document.createElement('div');
        balSmall.style.fontSize = '11px';
        balSmall.style.color = s.balanceExpired ? '#875600' : '#596578';
        balSmall.textContent = (s.balanceExpired ? '旧余额 · ' : '') + balP(balSh.getUTCMonth() + 1) + '-' + balP(balSh.getUTCDate()) + ' ' + balP(balSh.getUTCHours()) + ':' + balP(balSh.getUTCMinutes()) + ' 读取';
        tdBal.appendChild(balSmall);
      }
    }
    var td7 = document.createElement('td');
    td7.textContent = thr;
    // 目标 ROI / 每日计划条数列（2026-11-20）：操作→修改保存的两值直接在行内展示
    var tdRoi = document.createElement('td');
    tdRoi.textContent = (s.targetRoi != null ? String(s.targetRoi) : '—');
    var tdPlans = document.createElement('td');
    tdPlans.textContent = (s.plansPerShopPerDay != null ? (s.plansPerShopPerDay + ' 条') : '—');
    if (s.plansPerShopPerDaySaved == null && s.plansPerShopPerDay != null) {
      var pSmall = document.createElement('div');
      pSmall.className = 'muted';
      pSmall.style.fontSize = '11px';
      pSmall.textContent = '默认';
      tdPlans.appendChild(pSmall);
    }
    // 当前动作列（2026-11-20）：引擎租约在途文本（巡查/读取/开启/登录接管），无在途即「空闲」；
    // 登录失效（2026-11-27）：红色具体文案 + 原因提示，不以「空闲」掩盖需要重新登录
    var tdAct = document.createElement('td');
    var actBusy = s.activity && s.activity !== '空闲' && !s.requiresLogin;
    tdAct.textContent = s.requiresLogin ? '需要登录' : s.activity || '空闲';
    if (s.requiresLogin) {
      tdAct.style.color = '#b42318';
      tdAct.title = s.readHint || '登录已失效，请重新登录';
    } else if (actBusy) {
      tdAct.style.color = '#1a7f37';
      tdAct.style.fontWeight = 'bold';
    }
    // 计划发布列（2026-11-21）：账本投影 已成功/目标 + 最近一份状态与卡点原因
    var tdPub = document.createElement('td');
    var pp = s.planPublish || null;
    if (!pp || pp.readError || pp.configured === false) {
      tdPub.textContent = '发布记录暂不可用';
      tdPub.className = 'bad';
    } else if (pp.publishPaused) {
      tdPub.textContent = '暂停发布（已发 ' + pp.success + '/' + pp.target + '）';
    } else if (!pp || pp.enabled !== true) {
      tdPub.textContent = '未启用';
      tdPub.className = 'muted';
    } else {
      var pubMain = document.createElement('div');
      var okN = Number(pp.success) || 0;
      var tgt = pp.target != null ? pp.target : '—';
      pubMain.textContent = pp.restToday ? '今日停发' : '今日已确认发布 ' + okN + '/' + tgt + ' 份';
      if (!pp.restToday && pp.target != null && okN >= pp.target) pubMain.className = 'ok';
      tdPub.appendChild(pubMain);
      if (pp.restToday) {
        var restTodayLine = document.createElement('div');
        restTodayLine.textContent = '停发原因：上次商品目录扫描到末页（第 ' + pp.restToday.page + ' 页）';
        tdPub.appendChild(restTodayLine);
      }
      if (pp.readError) {
        var errorLine = document.createElement('div');
        errorLine.textContent = '发布数据读取异常：' + pp.readError;
        tdPub.appendChild(errorLine);
      }
      if (pp.lastPlanId) {
        var idLine = document.createElement('div');
        idLine.textContent = '成功计划 ID：' + pp.lastPlanId;
        tdPub.appendChild(idLine);
      }
      if (pp.lastStatus) {
        var stWord = { success: '成功', unknown: '发布结果待核验（不自动重发）', failed: '失败', 'failed-permanent': '失败（封存）', unsubmitted: '待重试', 'in-progress': '进行中', in_progress: '进行中', 'preparation-stopped': '已收口', preparation_stopped: '已收口' }[pp.lastStatus] || pp.lastStatus;
        var pubLine = document.createElement('div');
        pubLine.style.fontSize = '11px';
        if (pp.lastStatus === 'success') pubLine.className = 'ok';
        else if (pp.lastStatus === 'unknown' || pp.lastStatus === 'failed' || pp.lastStatus === 'failed-permanent') pubLine.className = 'bad';
        else pubLine.className = 'muted';
        var when = '';
        if (pp.lastAt) {
          var d = new Date(String(pp.lastAt));
          if (!isNaN(d.getTime())) when = new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
        }
        pubLine.textContent = ('今日最近一份：' + stWord) + (when ? ' · ' + when : '');
        tdPub.appendChild(pubLine);
        if (pp.reason && !['success','in-progress','in_progress'].includes(pp.lastStatus)) {
          var reasonMap = {
            'unknown-or-new-final-dialog': '上次发布停在最终确认，结果待核验',
            'account-discovery:discovery-open-failed': '账户识别失败，未确认店铺身份',
            'read-only-recovery-required': '前一日遗留未决，需只读恢复（当日不重试）',
            'catalog-response-json-unparseable': '商品目录接口响应异常',
            'catalog-http-status-not-200': '商品目录接口状态异常',
            'scheduled-shop-missing': '发布配置缺该店',
            'management-row-or-required-fields-timeout': '发布后管理页回读超时，未能确认计划或必填字段',
            'catalog-exhausted-all-unbindable': '已到商品目录末页，本轮未找到可绑定商品',
            'catalog-exhausted-or-safe-pagination-boundary': '选品已到目录末页或无法安全继续翻页',
            'below-20-last-page-not-reached': '已选商品不足 20 件，尚未确认翻到目录末页',
          };
          var friendly = /导航.*乘方.*未到达管理页|未找到唯一可见的乘方导航/.test(pp.reason)
            ? '未能进入乘方管理页' : reasonMap[String(pp.reason)] || null;
          if (!friendly) {
            for (var k in reasonMap) { if (String(pp.reason).indexOf(k) >= 0) { friendly = reasonMap[k] + '（' + k.slice(0, 24) + '…）'; break; } }
          }
          var pubReason = document.createElement('div');
          pubReason.className = 'muted';
          pubReason.style.fontSize = '11px';
          pubReason.textContent = friendly || String(pp.reason).replace(/^scheduled-run-exception:/, '').split('http')[0].slice(0, 100) || '请查看发布记录';
          tdPub.appendChild(pubReason);
        }
      }
      if (pp.restTomorrow) {
        var restTomorrowLine = document.createElement('div');
        restTomorrowLine.textContent = '明日停发（' + pp.restTomorrow.restDate + '）：商品目录已扫描到末页（第 ' + pp.restTomorrow.page + ' 页）';
        tdPub.appendChild(restTomorrowLine);
      }
    }
    var td8 = document.createElement('td');

    var btnRefresh = document.createElement('button');
    btnRefresh.className = 'ghost';
    btnRefresh.textContent = '立即更新';
    btnRefresh.setAttribute('data-act', 'refresh');
    btnRefresh.setAttribute('data-id', s.id);

    var opsWrap = document.createElement('div');
    opsWrap.className = 'ops-wrap';
    var btnOps = document.createElement('button');
    btnOps.className = 'ghost';
    btnOps.textContent = '操作';
    btnOps.setAttribute('data-act', 'toggle-ops');
    btnOps.setAttribute('data-id', s.id);
    var opsMenu = document.createElement('div');
    opsMenu.className = 'ops-menu';
    opsMenu.id = 'ops-' + s.id;
    var btnEdit = document.createElement('button');
    btnEdit.textContent = '修改';
    btnEdit.setAttribute('data-act', 'edit');
    btnEdit.setAttribute('data-id', s.id);
    var btnDel = document.createElement('button');
    btnDel.textContent = '删除';
    btnDel.setAttribute('data-act', 'delete');
    btnDel.setAttribute('data-id', s.id);
    btnDel.setAttribute('data-name', s.displayName || s.name || s.id);
    opsMenu.appendChild(btnEdit);
    opsMenu.appendChild(btnDel);
    opsWrap.appendChild(btnOps);
    opsWrap.appendChild(opsMenu);

    var editBox = document.createElement('div');
    editBox.className = 'edit-box';
    editBox.id = 'edit-' + s.id;
    editBox.setAttribute('data-shop-id', s.id);
    var l2 = document.createElement('label');
    l2.textContent = '阈值(元/单)';
    var in2 = document.createElement('input');
    in2.className = 'ethr';
    in2.type = 'number';
    in2.step = '0.01';
    in2.min = '0.01';
    in2.value = (editState[s.id] && editState[s.id].thresholdYuan) != null
      ? editState[s.id].thresholdYuan
      : (s.thresholdCents != null ? String(s.thresholdCents / 100) : '');
    var btnSave = document.createElement('button');
    btnSave.className = 'primary';
    btnSave.textContent = '保存';
    btnSave.setAttribute('data-act', 'save');
    btnSave.setAttribute('data-id', s.id);
    var btnCancel = document.createElement('button');
    btnCancel.className = 'ghost';
    btnCancel.textContent = '取消';
    btnCancel.setAttribute('data-act', 'cancel-edit');
    btnCancel.setAttribute('data-id', s.id);
    var d2 = document.createElement('div');
    d2.style.marginTop = '6px';
    d2.appendChild(l2); d2.appendChild(in2);
    var roiHelp = document.createElement('div');
    roiHelp.className = 'muted';
    roiHelp.textContent = '新计划采用平台建议出价。当日消耗超过 1 元后，巡查时仅上调低于目标的 ROI。';
    d2.appendChild(roiHelp);
    // 目标 ROI（正数，支持小数；缺省合同默认 15）
    var lRoi = document.createElement('label');
    lRoi.textContent = '跑动后目标 ROI';
    var inRoi = document.createElement('input');
    inRoi.className = 'eroi';
    inRoi.type = 'number';
    inRoi.step = '0.1';
    inRoi.min = '0.1';
    inRoi.placeholder = String(s.targetRoi != null ? s.targetRoi : 15);
    inRoi.value = (editState[s.id] && editState[s.id].targetRoi) != null ? editState[s.id].targetRoi : '';
    // 每店每日计划条数（整数 1..10；缺省回落全局默认 3）
    var lPlans = document.createElement('label');
    lPlans.textContent = '每日计划条数(1-10)';
    var inPlans = document.createElement('input');
    inPlans.className = 'eplans';
    inPlans.type = 'number';
    inPlans.step = '1';
    inPlans.min = '1';
    inPlans.max = '10';
    inPlans.placeholder = String(s.plansPerShopPerDay != null ? s.plansPerShopPerDay : 3);
    inPlans.value = (editState[s.id] && editState[s.id].plansPerShopPerDay) != null ? editState[s.id].plansPerShopPerDay : '';
    d2.appendChild(lRoi); d2.appendChild(inRoi);
    d2.appendChild(lPlans); d2.appendChild(inPlans);
    d2.appendChild(btnSave); d2.appendChild(btnCancel);
    editBox.appendChild(d2);
    if (editState[s.id] && editState[s.id].open) editBox.classList.add('open');

    // Keep the original full rendering and expose a concise summary by default.
    function more(el) { if (el) el.classList.add('full'); }
    [td3,tdPub].forEach(function(cell) {
      Array.from(cell.children).forEach(more);
    });
    [td4,td5,td6,tdBal,td2].forEach(function(cell){
      Array.from(cell.children).forEach(function(el){
        if (el.className.split(' ').some(function(c){return c==='badge'||c==='bad';}) || el === preview || el === risk && !s.ratioStale ||
            el === historyLine && !enabling && s.adState !== 'off' && !s.adStale) return;
        more(el);
      });
    });
    var badge = td2.querySelector('.badge');
    if (enabling) {
      badge.textContent = '开启中';
      badge.className = 'badge old';
    } else if (s.adState === 'off' && evidenceAt && !partial && !flight.pending && !flight.error && !flight.conflict &&
        /^开启前复核/.test(s.activity || '')) {
      badge.textContent = '上次暂停';
      badge.className = 'badge off';
      badge.title = '上次核验 ' + shortTime(evidenceAt);
    } else if (uncertain && (!partial || Date.parse(evidenceAt)>Date.parse(last.at)) && !flight.error && !flight.pending && !flight.conflict &&
        evidenceAt && (s.adState === 'on' || s.adState === 'off' || s.adState === 'mixed')) {
      badge.textContent = '上次' + state;
      badge.className = 'badge ' + (s.adState === 'off' ? 'off' : 'old');
      badge.title = '上次核验 ' + shortTime(evidenceAt);
    } else if (badge && badge.textContent === '未知' && !partial) {
      badge.textContent = s.requiresLogin ? '待登录' : s.readError || s.displayError ? '待核验' : actBusy ? '读取中' : '待更新';
    }
    if (s.costPreview) {
      more(preview);
      lineIn(td4, '本轮 ' + yuan(s.costPreview.costCents),'pending-time');
      if (s.orders != null) {
        var previousOrder = document.createElement('span');
        previousOrder.textContent = td5.textContent;
        more(previousOrder);
        td5.textContent = '';
        td5.appendChild(previousOrder);
        lineIn(td5,'上次 ' + s.orders + ' 单');
      }
    }
    if (s.balanceCents == null) { tdBal.textContent = ''; var noBal = document.createElement('span'); noBal.className='full'; noBal.textContent='余额未知'; tdBal.appendChild(noBal); lineIn(tdBal,'—'); }
    else if (s.balanceExpired) { tdBal.title = '上次余额 · ' + shortTime(s.balanceAt); lineIn(tdBal,'上次余额'); }
    if (s.loginRefreshing) lineIn(td1,'登录正常','ok');
    else if (s.requiresLogin || actBusy && !enabling) lineIn(td1,tdAct.textContent.split('（')[0],s.requiresLogin?'bad':'ok');
    else if (recovered && failure.requiresLogin && !s.displayError && !s.readError && !s.legacyReadTime &&
        Math.floor((Date.parse(failure.at) + 28800000) / 86400000) === Math.floor((Date.now() + 28800000) / 86400000))
      lineIn(td1,'登录正常','ok');
    if (s.review) lineIn(td1,s.review,'bad');
    if (!enabling && !uncertain && s.adState === 'mixed' && s.planStatesByView) {
      var totals = Object.values(s.planStatesByView).reduce(function(a,c) {return [a[0]+c.on,a[1]+c.off,a[2]+c.unknown];},[0,0,0]);
      lineIn(td2,totals[0]+' 开 / '+totals[1]+' 关'+(totals[2]?' / '+totals[2]+' 待核验':''));
    }
    if (!s.costPreview && (s.over || s.orders===0) && s.costCents>0 && s.spendProtected && s.spendFloorCents > 0) lineIn(td4,'未达暂停门槛');
    var stampAt = s.ratioAsOf || old && old.costFetchedAt || rh.lastSuccessAt;
    var whenRead = stampAt ? shortTime(stampAt).slice(6,11) : '';
    var oldLoginError = s.loginRefreshing && failure && failure.requiresLogin;
    var readProblem = s.displayError || s.readError || (rh.lastOutcome === 'failure' && !oldLoginError);
    lineIn(td3, readProblem ? '读取失败' : s.loginRefreshing ?
      (s.loginPairReady ? whenRead + ' · 核对开关' : s.costPreview ? '等订单' : '更新中') :
      s.refreshing || s.costPreview ? '更新中' :
      (old || s.ratioStale || s.costExpired || s.ordersExpired ? '上次 ' : '') + (whenRead || '待采集'),
      readProblem ? 'bad' : 'muted');
    if (readProblem) { td3.prepend(td3.lastChild); if (whenRead) lineIn(td3,'上次 ' + whenRead); }
    if (s.ratioStale && s.pauseEligible && !s.costPreview && !old) lineIn(td6,'上次超标');
    if (pp && pp.enabled && !pp.publishPaused && !pp.readError && pp.configured !== false) {
      lineIn(tdPub,okN + '/' + tgt + ' 份',okN>=tgt?'ok':'count');
      if (pp.lastStatus === 'unknown') lineIn(tdPub,'发布结果待核验','bad');
      if (pp.restToday) lineIn(tdPub,'今日停发 · 昨日末页（第 ' + pp.restToday.page + ' 页）');
      else if (pp.lastStatus === 'in-progress' || pp.lastStatus === 'in_progress') lineIn(tdPub,'发布中','ok');
      else if (pp.lastStatus === 'failed-permanent') lineIn(tdPub,'已封存','bad');
      else if (pp.lastStatus === 'unsubmitted' || pp.overall === 'unsubmitted' && okN < tgt) lineIn(tdPub,flight.pending ? '等待开启核验' : '待重试');
      else if (okN<tgt && pp.lastStatus !== 'unknown' && pp.lastStatus !== 'failed') {
        if (flight.pending) lineIn(tdPub,'等待开启核验');
        else if (pp.overall === 'blocked') lineIn(tdPub,s.requiresLogin?'需重新登录':/登录失效/.test(pp.reason||'') && !readProblem && whenRead ? '上次登录失败，待重试' : '发布受阻','bad');
        else if (pp.lastStatus === 'preparation-stopped') lineIn(tdPub,'未提交，待重试');
        else if (pp.overall === 'pending' && !okN) lineIn(tdPub,'排队中');
      }
      if (pp.lastStatus === 'failed') lineIn(tdPub, friendly || '发布失败','bad');
    }
    td8.appendChild(btnRefresh);
    td8.appendChild(opsWrap);
    td8.appendChild(editBox);
    [td1, td2, tdCookie, td3, td4, td5, td6, tdBal, td7, tdRoi, tdPlans, tdAct, tdPub, td8].forEach(function(td, i) { td.setAttribute("data-label", labels[i] || ""); tr.appendChild(td); });
    body.appendChild(tr);
    if (editState[s.id] && editState[s.id].focusIndex >= 0) [in2,inRoi,inPlans][editState[s.id].focusIndex].focus({preventScroll:true});
  });
}

// 事件委托：data-act / data-id，避免内联 onclick 与引号注入
document.getElementById('shopBody').addEventListener('click', function(e) {
  var t = e.target.closest ? e.target.closest('[data-act]') : null;
  if (!t) return;
  var act = t.getAttribute('data-act');
  var id = t.getAttribute('data-id') || '';
  var name = t.getAttribute('data-name') || '';
  if (act === 'refresh') doRefreshShop(id);
  else if (act === 'toggle-ops') toggleOps(id);
  else if (act === 'edit') openEdit(id);
  else if (act === 'delete') doDeleteShop(id, name);
  else if (act === 'save') saveEdit(id);
  else if (act === 'cancel-edit') closeEdit(id);
});

var lastRendered = null;
var refreshId = 0;
var appliedId = 0;
function readRecovered(rh) {
  return rh.lastOutcome === 'success' && rh.lastFailure && Date.parse(rh.lastSuccessAt) > Date.parse(rh.lastFailure.at);
}
function renderHistory(rows, events) {
  var recovered = rows.filter(function(row){ return readRecovered(row.readHistory || {}); });
  var lines = events.filter(function(e){
    return !recovered.some(function(row){
      var f = row.readHistory.lastFailure;
      return e.scope === 'shop:' + row.id && e.error === f.reason &&
        Math.abs(Date.parse(e.ts) - Date.parse(f.at)) < 1000 && Date.parse(e.ts) < Date.parse(row.readHistory.lastSuccessAt);
    });
  }).map(function(e){ return '[' + shortTime(e.ts) + '] ' + e.scope + ' · ' + e.error; });
  recovered.forEach(function(row){
    var rh = row.readHistory;
    lines.push('读取已恢复 · ' + (row.name || row.id) + ' · ' + shortTime(rh.lastFailure.at) +
      ' · ' + rh.lastFailure.reason + ' · 最近成功 ' + shortTime(rh.lastSuccessAt));
  });
  var box = document.getElementById('errors');
  box.style.whiteSpace = 'pre-wrap';
  box.style.overflowWrap = 'anywhere';
  box.textContent = lines.join('\\n') || '暂无记录';
}
var snapshotEpoch = 0;
var snapshotSequence = 0;
async function refresh() {
  var id = ++refreshId;
  try {
    var s = await api('/api/status');
    if (id < appliedId) return;
    if (Number.isFinite(s.snapshotEpoch) && s.snapshotEpoch > 0 && Number.isSafeInteger(s.snapshotSequence) && s.snapshotSequence > 0) {
      if (s.snapshotEpoch < snapshotEpoch ||
          (s.snapshotEpoch === snapshotEpoch && (s.snapshotSequence < snapshotSequence || (s.snapshotSequence === snapshotSequence && id < appliedId)))) return;
      snapshotEpoch = s.snapshotEpoch;
      snapshotSequence = s.snapshotSequence;
    } else if (snapshotSequence || id < appliedId) return;
    appliedId = Math.max(id, appliedId);
    var modeEl = document.getElementById('mode');
    modeEl.textContent = s.mode;
    modeEl.className = 'badge ' + (s.realMode ? 'real' : 'dry');
    var runEl = document.getElementById('run');
    runEl.textContent = s.monitor.running ? '监控运行中' : '监控已停止';
    runEl.className = 'badge ' + (s.monitor.running ? 'dry' : 'off');
    document.getElementById('firstCheck').textContent = s.monitor.firstCheckTime || '';
    var next = s.monitor.nextRunAt;
    var nextMs = typeof next === 'string' && /(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(next) ? Date.parse(next) : NaN;
    var label = !s.monitor.running ? '巡查已停止' : s.monitor.cycleRunning ? '巡查运行中'
      : !Number.isFinite(nextMs) || !Number.isFinite(Date.parse(s.snapshotAt)) ? '排期未知' : nextMs <= Date.parse(s.snapshotAt) ? '已超轮，等待巡查' : '等待下轮巡查';
    var shops = new Map((s.shops || []).map(function(shop){return [shop.id,shop];}));
    (s.shopRows || []).forEach(function(row) {
      var shop = shops.get(row.id);
      var runs = shop && shop.batchToday && shop.batchToday.lastRuns;
      row.latestRun = runs && runs[runs.length-1];
      row.readError = row.loginRefreshing && shop && shop.lastReadError && shop.lastReadError.requiresLogin ? null : shop && shop.lastError;
    });
    var renderKey = JSON.stringify([s.shopRows, label, s.monitor.cycleRunning]);
    if (renderKey !== lastRendered) {
      renderShops(s.shopRows || [], {label:label, cycleRunning:s.monitor.cycleRunning});
      lastRendered = renderKey;
    }
    document.getElementById('sched').className = 'muted';
    var scheduleText =
      '面板同步 ' + shortTime(s.snapshotAt) + '（每 2 秒，店铺数据以采集时间为准） · 北京时间 · 每日首查 ' + (s.monitor.firstCheckTime || '—') + ' · 整轮结束后等待 ' + s.monitor.intervalMinutes + ' 分钟'
      + ' ｜ 最近巡查 ' + fmtTime(s.monitor.lastCycleAt)
      + ' ｜ 全局下轮巡查（各店依次读取） ' + (!s.monitor.running ? '已停止' : s.monitor.cycleRunning
        ? '本轮结束后 ' + s.monitor.intervalMinutes + ' 分钟' : label + (Number.isFinite(nextMs) ? ' ' + fmtTime(next) : ''))
      + (s.ready ? '' : ' ｜ 待配置：' + (s.pending || []).join('；'));
    var sched = document.getElementById('sched');
    sched.textContent = '';
    var fullSchedule = document.createElement('div');
    fullSchedule.className = 'full';
    fullSchedule.textContent = scheduleText;
    sched.appendChild(fullSchedule);
    lineIn(sched,'面板同步 ' + shortTime(s.snapshotAt).slice(6) + ' · ' +
      (!s.monitor.running ? '巡查已停止' : s.monitor.cycleRunning ? '巡查中' : Number.isFinite(nextMs) ? '下轮巡查 ' + shortTime(next).slice(6,11) : '等待巡查') +
      ' · 立即更新只读取数据，不开关广告');
    renderHistory(s.shopRows || [], s.recentErrors || []);
  } catch (e) {
    if (id < appliedId) return;
    appliedId = id;
    e = e || {};
    var reason = /^HTTP [45][0-9]{2}$/.test(e.message) ? e.message :
      e.name === 'TimeoutError' || e.name === 'AbortError' ? '请求超时或取消' :
      e.name === 'SyntaxError' ? '响应格式错误' : '连接或状态数据异常';
    document.getElementById('run').textContent = '监控状态未知';
    document.getElementById('run').className = 'badge unknown';
    var scheduleText = '状态刷新失败（' + reason + '），页面数据可能已过期';
    document.getElementById('sched').className = 'bad';
  }
}

document.getElementById('btn-start').onclick = async function() {
  var r = await api('/api/monitor/start', 'POST');
  if (r.ok) {
    var n = (r.activeShopCount != null) ? ('（活动店铺 ' + r.activeShopCount + ' 家）') : '';
    showMsg('监控已启动' + n + (r.alreadyRunning ? '（已在运行）' : ''), 'ok');
  } else {
    showMsg('启动失败：' + r.reason, 'bad');
  }
  refresh();
};
document.getElementById('btn-stop').onclick = async function() {
  var r = await api('/api/monitor/stop', 'POST');
  showMsg('监控已停止（已发出的关闭请求将继续回读确认）', r && r.ok ? '' : 'bad');
  refresh();
};

// ── 店铺扫码登录（二维码直显网页；多店铺 = 逐店重复扫码）────────────
function setQrBody(html) { document.getElementById('qr-body').innerHTML = html; }
function showQrImage(dataUrl) {
  var img = document.getElementById('qr-img');
  var loading = document.getElementById('qr-loading');
  if (dataUrl) {
    if (img.src !== dataUrl) img.src = dataUrl;
    img.style.display = 'inline-block';
    loading.style.display = 'none';
  } else {
    img.removeAttribute('src');
    img.style.display = 'none';
    loading.style.display = 'block';
  }
}
var qrEpoch = 0, qrTimer = null, qrCurrent = null;
var qrNext = document.getElementById('qr-next');
function stopQrPoll() {
  qrEpoch++;
  clearTimeout(qrTimer);
}
function renderQr(j) {
  qrCurrent = j;
  var running = j.phase === 'running';
  showQrImage(running ? j.qrDataUrl : null);
  var loading = document.getElementById('qr-loading');
  loading.style.display = running && !j.qrDataUrl ? 'block' : 'none';
  loading.textContent = j.stage === 'saving' ? '正在保存登录信息…' :
    j.stage === 'confirming' ? '请在手机上确认登录' : '正在获取二维码…';
  qrNext.style.display = !running || (j.qrDataUrl && j.stage === 'ready') ? 'inline-block' : 'none';
  qrNext.textContent = running ? '换一张二维码' : j.phase === 'success' ? '扫码登录下一家' : '重新扫码';
  if (running) {
    setQrBody(j.qrDataUrl ? '用手机「抖店 App」扫码，二维码过期后会自动更新。' : '请稍候，登录成功后可继续扫码登录下一家。');
  } else if (j.phase === 'success') {
    var copy = j.copyPending ? '商品分析登录验证在后台继续，不影响下一家扫码。' :
      j.analysisCopy ? (j.analysisCopy.ok ? '商品分析登录已同步。' : '商品分析未同步，' + esc(j.analysisCopy.reason)) : '';
    setQrBody('<span class="ok">✔ 登录成功 · ' + esc(j.shopName || '未知店铺') + '</span><br>'
      + (j.addedShops && j.addedShops.length ? '已加入列表 · ' + esc(j.addedShops.join('、')) + '<br>' : '')
      + '店铺数据将在后台刷新。' + copy
      + (j.discoveryHint ? '<br><span class="bad">' + esc(j.discoveryHint) + '</span>' : ''));
  } else {
    setQrBody('<span class="bad">' + esc(j.reason || '请重新扫码') + '</span>');
  }
}
async function openQr(replace) {
  var prior = qrCurrent;
  stopQrPoll();
  var epoch = qrEpoch;
  document.getElementById('qr-mask').style.display = 'block';
  renderQr({phase:'running'});
  var successShown = false;
  async function poll(start) {
    try {
      var r = start ? await api('/api/shop/qr-login','POST',replace && prior ? {replaceStartedAt:prior.startedAt} : {})
        : await api('/api/shop/qr-login/status');
      if (epoch !== qrEpoch) return;
      var j = r && r.job;
      if (!j) throw Error('无法连接扫码服务');
      renderQr(j);
      if (j.phase === 'success' && !successShown) { successShown = true; refresh(); }
      if (j.active || j.copyPending) {
        qrTimer = setTimeout(function(){poll(false);}, j.active ? 300 : 900);
      }
    } catch (e) {
      if (epoch !== qrEpoch) return;
      if (start) renderQr({phase:'failed',reason:'扫码服务未连接，请重试'});
      else qrTimer = setTimeout(function(){poll(false);},1200);
    }
  }
  await poll(true);
}
document.getElementById('qr-close').onclick = function() {
  stopQrPoll();
  document.getElementById('qr-mask').style.display = 'none';
  showQrImage(null);
  qrCurrent = null;
};
qrNext.onclick = function() { openQr(qrCurrent && qrCurrent.phase === 'running'); };
document.getElementById('btn-qrlogin').onclick = function() { openQr(false); };
document.getElementById('btn-rediscover').onclick = async function() {
  var r = await api('/api/shops/rediscover', 'POST');
  if (r && r.ok) {
    var n = (r.added && r.added.length) ? ('新增 ' + r.added.length + ' 家：' + r.added.join('、')) : '无新增店铺';
    showMsg('扫描完成（' + n + '）' + (r.persisted === false ? '；配置落盘失败，进程内稍后自动重试' : ''), (r.added && r.added.length) ? 'ok' : '');
  } else {
    showMsg('扫描失败：' + ((r && r.reason) || '未知'), 'bad');
  }
  refresh();
};

refresh();
setInterval(refresh, 2000);
document.addEventListener('visibilitychange', function(){ if (!document.hidden) refresh(); });
</script>
</body>
</html>`;


// ── 计划发布状态投影（2026-11-21 主控制页「计划发布」列）──────────────
// 数据源 = plan-publisher 真实账本 + 发布策略配置（每店当日已成功份数/目标/最近一份
// 状态与卡点原因）。只读展示，绝不推断、绝不把 unknown 说成成功。
const PUBLISHER_DIR = path.join(__dirname, '..', '..', 'plan-publisher');

function shanghaiTodayStr(nowMs) {
  return new Date((nowMs == null ? Date.now() : nowMs) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

const publisher = require('../../plan-publisher/run-plans.cjs');

function dailyReceipts(paths, date) {
  function read(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  }
  const state = read(paths.stateFile);
  if (state.businessDate !== date) return [];
  const attempts = read(paths.attemptsFile);
  const published = new Set((read(paths.publishedFile).plans || []).filter(p => p.date === date).map(p => p.planId));
  const receipts = [];
  for (const plan of state.plans || []) {
    if (plan.status !== 'success' || !plan.planId || !published.has(plan.planId)) continue;
    for (const [id, first] of Object.entries(attempts.consumed || {})) {
      const final = attempts.finalConsumed?.[id];
      if (first.runId && first.runId === final?.runId && plan.manifestHash &&
          [first, final].every(r => r.status === 'success' && r.businessDate === date &&
            r.manifestHash === plan.manifestHash && r.planNumber === plan.planNumber)) {
        receipts.push({ planNumber: plan.planNumber, planId: plan.planId, at: first.at });
        break;
      }
    }
  }
  return receipts.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function readPlanPublishStatus(nowMs, publisherDir = PUBLISHER_DIR) {
  const empty = { configured: false, autoConfirm: false, byShop: {} };
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(publisherDir, 'daily-plan-config.json'), 'utf-8'));
  } catch (_) {
    return empty; // 未配置发布（fail-closed 不触发）→ 列显示「未启用」
  }
  const today = shanghaiTodayStr(nowMs);
  let dayShops = {}, ledgerUnavailable = false;
  try {
    const led = JSON.parse(fs.readFileSync(path.join(publisherDir, 'daily-plan-data', 'ledger.json'), 'utf-8'));
    dayShops = (led.days && led.days[today] && led.days[today].shops) || {};
  } catch (error) { ledgerUnavailable = error.code !== 'ENOENT'; }
  const byShop = {};
  for (const s of (Array.isArray(cfg.shops) ? cfg.shops : [])) {
    if (!s || s.deleted === true) continue;
    const name = String(s.name || s.id);
    const d = dayShops[s.id] || dayShops[name] || null;
    const entries = d && d.entries ? Object.values(d.entries) : [];
    const last = entries.sort((a, b) => (Date.parse(b.at || b.startedAt) || 0) - (Date.parse(a.at || a.startedAt) || 0))[0];
    const target = Number.isInteger(s.plansPerShopPerDay) ? s.plansPerShopPerDay
      : (Number.isInteger(cfg.plansPerShopPerDay) ? cfg.plansPerShopPerDay : 3);
    byShop[name] = {
      enabled: cfg.enabled === true,
      autoConfirm: cfg.autoConfirm === true,
      target,
      success: d && Number.isInteger(d.plans) ? d.plans : 0,
      overall: d ? d.status : '未运行',
      lastStatus: last ? last.status : null,
      reason: (last && last.reason) || (d && d.error) || null,
      lastAt: (last && last.at) || (d && d.lastAt) || null,
    };
    const status = byShop[name];
    if (ledgerUnavailable) status.readError = "账本不可读";
    const stateRoot = cfg.stateRoot || publisherDir;
    try {
      const scoped = publisher.resolvePublisherStatePaths(s, stateRoot);
      if (!scoped.ok) throw new Error(scoped.reason);
      const receipts = scoped.paths ? dailyReceipts(scoped.paths, today) : [];
      const latest = receipts.at(-1);
      if (latest) {
        const count = new Set(receipts.map(r => r.planNumber)).size;
        status.success = Math.max(count, status.success);
        status.lastPlanId = latest.planId;
        if (count >= target || !last || Date.parse(latest.at) >= Date.parse(last.at || last.startedAt)) {
          Object.assign(status, { overall: count >= target ? 'success' : 'partial', lastStatus: 'success', reason: null, lastAt: latest.at });
        }
      }
      status.restToday = publisher.readCatalogRest(s, today, stateRoot);
      status.restTomorrow = publisher.readCatalogRest(s, publisher.nextBusinessDate(today), stateRoot);
      if (status.restToday) status.overall = 'catalog-rest-day';
    } catch (error) {
      status.readError = String(error.message);
    }
    if (cfg.pausedPublishShopIds?.includes(String(s.id ?? name))) {
      status.publishPaused = true;
      status.enabled = false;
      if (last?.planId) status.lastPlanId = last.planId;
    }
    if (s.id) byShop[s.id] = status;
  }
  return { configured: true, enabled: cfg.enabled === true, autoConfirm: cfg.autoConfirm === true, byShop };
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    req.on('end', () => {
      try { resolve(buf ? JSON.parse(buf) : {}); } catch (_) { resolve({}); }
    });
  });
}

function createUiServer(monitor, port, opts) {
  // 扫码登录会话工厂可注入（测试用假会话，不起真实浏览器）
  const qrSessionFactory = (opts && typeof opts.qrSessionFactory === 'function')
    ? opts.qrSessionFactory
    : (loginCfg) => new WebQrLoginSession(loginCfg);
  const previous = require('./previous-readings').previousReadings(monitor.dataDir);
  const server = http.createServer(async (req, res) => {
    const send = (code, body, type) => {
      res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8' });
      res.end(body);
    };
    // 出站统一脱敏（2026-09-24）：状态/原因文本可能携带上游错误里的疑似凭证，
    // 展示边界整包递归脱敏（值级 *** 标记，保留业务文案），原值不得出站。
    const sendJson = (code, obj) => send(code, JSON.stringify(scrubDeep(obj)));
    const url = (req.url || '').split('?')[0];

    res.setHeader('Cache-Control', 'no-store');
    if (url === '/api/shop/qr-login' && req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(200, startWebQrLogin(monitor, qrSessionFactory, body?.replaceStartedAt));
    }
    if (url === '/api/shop/qr-login/status' && req.method === 'GET') {
      return sendJson(200, { ok: true, job: qrLoginJobView() });
    }
    if (url === '/api/shops/rediscover' && req.method === 'POST') {
      if (typeof monitor.requestShopDiscovery !== 'function') {
        return sendJson(200, { ok: false, reason: '当前 monitor 不支持 Cookie 店铺发现' });
      }
      return sendJson(200, monitor.requestShopDiscovery({ force: true }));
    }
    if (url === '/' && req.method === 'GET') {
      return send(200, HTML, 'text/html; charset=utf-8');
    }
    if (url === '/api/status' && req.method === 'GET') {
      const st = monitor.getStatus();
      // Project the saved session only while its read is queued/in progress. The
      // monitor retains its history and every subsequent authentication verdict.
      for (const row of st.shopRows || []) {
        const job = pendingLoginRefresh.get(row.id);
        if (job?.monitor !== monitor || !job.signedIn) continue;
        row.loginRefreshing = true;
        row.loginPairReady = Date.parse(row.costFetchedAt) >= job.savedAt &&
          Date.parse(row.ordersFetchedAt) >= job.savedAt;
        if (row.requiresLogin) {
          row.requiresLogin = false;
          row.readHint = null;
          if (/登录/.test(row.activity)) row.activity = '读取数据中（只读）';
        }
      }
      previous.attach(st.shopRows || []);
      // 计划发布状态（2026-11-21）：账本真实投影按店合并进 shopRows（planPublish 字段）
      try {
        const pub = readPlanPublishStatus();
        st.planPublishByShop = pub;
        for (const row of (st.shopRows || [])) {
          row.planPublish = pub.byShop[row.id] || pub.byShop[row.name] || pub.byShop[row.displayName] || { configured: pub.configured, enabled: false, autoConfirm: pub.autoConfirm, target: null, success: 0, overall: '未运行', lastStatus: null, reason: null, lastAt: null };
        }
      } catch (_) { /* 投影失败不阻塞状态 */ }
      return sendJson(200, st);
    }
    if (url === '/api/monitor/start' && req.method === 'POST') {
      const r = monitor.start();
      // 批量语义：作用于全部未删除店铺；如实报告活动店铺数
      try { r.activeShopCount = (monitor._activeShops ? monitor._activeShops() : (monitor.config.shops || [])).length; } catch (_) { /* 忽略 */ }
      return sendJson(200, r);
    }
    if (url === '/api/monitor/stop' && req.method === 'POST') {
      const r = monitor.stop();
      return sendJson(200, r);
    }
    if (url === '/api/poll' && req.method === 'POST') {
      // 保留兼容：全量只读巡查入口仍可用；真实关闭语义不变
      monitor.pollOnce('manual-ui').then((r) => sendJson(200, r));
      return;
    }
    if (url === '/api/shop/refresh' && req.method === 'POST') {
      const body = await readBody(req);
      const shopId = body && body.shopId;
      if (!shopId) return sendJson(200, { ok: false, reason: '缺少 shopId' });
      const r = await monitor.refreshShopData(String(shopId));
      return sendJson(200, r);
    }
    if (url === '/api/shop/update' && req.method === 'POST') {
      const body = await readBody(req);
      const shopId = body && body.shopId;
      if (!shopId) return sendJson(200, { ok: false, reason: '缺少 shopId' });
      const r = monitor.updateShop(String(shopId), {
        displayName: body.displayName,
        name: body.name,
        thresholdCents: body.thresholdCents,
        targetRoi: body.targetRoi,
        plansPerShopPerDay: body.plansPerShopPerDay,
      });
      return sendJson(200, r);
    }
    if (url === '/api/shop/delete' && req.method === 'POST') {
      const body = await readBody(req);
      const shopId = body && body.shopId;
      if (!shopId) return sendJson(200, { ok: false, reason: '缺少 shopId' });
      const r = monitor.deleteShop(String(shopId));
      return sendJson(200, r);
    }
    sendJson(404, { error: 'not found' });
  });
  if (monitor.dataDir) server.once('close', () => {
    try { previous.save(monitor.getStatus().shopRows || []); }
    catch { console.warn('未能保存控制台历史读数'); }
  });
  return { server, port };
}

module.exports = { createUiServer, readPlanPublishStatus };

'use strict';

/**
 * 扫码登录（人工参与，交互式脚本）。
 *
 * 复用电商助手 bill-manager/login-shop.js 的已验证逻辑：
 * Edge + Playwright 打开抖店首页 -> 等待抖音 App 扫码（URL 变为 /ffa/mshop/homepage）->
 * 登录写入本项目 cookies/。已验证可复用的扫码登录还会保存一份独立副本到抖店商品分析。
 *
 * 运行：node src/index.js login
 * 注意：需要人工扫码；已登录的浏览器会直接复用其登录态导出 Cookie。
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const log = require('../lib/log');
const { launchExecutableOption } = require('./browser-launch'); // MAC-1：edgePath 可选解析
const { atomicWriteSerialized, finalPreservesCandidateAuth, fingerprintFile, validateCookieSet } = require('./cookie-writeback');

// 项目根 cookies/（2026-11-19 修正：原先误指 src/cookies/，自动发现扫描的是根目录，
// 导致 CLI/网页扫码登录的 Cookie 永远不会被店铺发现机制看到）。
const PROJECT_COOKIES_DIR = path.join(__dirname, '..', '..', 'cookies');
const ANALYSIS_ROOT = path.resolve(__dirname, '..', '..', '..', '..', 'douyin-shop-analysis');
const LOGIN_URL = 'https://fxg.jinritemai.com/ffa/mshop/homepage/index';
const LOGGED_IN_URL_PART = 'fxg.jinritemai.com/ffa/mshop/homepage';

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 从抖店首页提取店铺名（仅作为 Cookie 文件名/店铺标识建议）。
 * 2026-11-19 修正：旧启发式按"右上角矩形区域"抓文本，实测抓到「添加小二」按钮。
 * 新逻辑优先取右上角账户区稳定类名（css-modules 前缀，哈希后缀不固定）：
 *  - [class*="userName"]（实测 index_userName__16Isl，登录后头像旁即店铺名）；
 *  - [class*="shopName"]（首页店铺卡片，实测 shopName-NWhKZd）；
 *  两者都失败再回退旧启发式。取元素**直接文本**（不取 innerText，避免抓到子按钮文字）。
 */
async function detectShopName(page) {
  const fromSelector = await page.evaluate(() => {
    const directText = (el) => {
      if (!el) return '';
      return Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => (n.textContent || '').trim())
        .join('')
        .trim();
    };
    for (const sel of ['[class*="userName"]', '[class*="shopName"]']) {
      for (const el of document.querySelectorAll(sel)) {
        const t = directText(el);
        if (t && t.length >= 2 && t.length <= 30) return t;
      }
    }
    return '';
  });
  if (fromSelector) return fromSelector;
  return page.evaluate(() => {
    const excludeKeywords = ['退出', '登录', '消息', '首页', '近7天', '近30天', '近90天',
      '筛选', '导出', '下载', '刷新', '搜索', '设置', '帮助', '反馈',
      '大促', '活动', '优惠', '促销', '折扣', '满减', '券',
      '待发货', '待付款', '已完成', '已取消', '退款', '添加小二', '小二', '子账号',
      '订单', '商品', '客服', '财务', '营销', '直播', '短视频', '达人', '联盟', '数据中心'];
    for (const el of document.querySelectorAll('*')) {
      const text = el.innerText && el.innerText.trim();
      const rect = el.getBoundingClientRect();
      if (text && text.length >= 2 && text.length <= 20 &&
          rect.left > 1200 && rect.top > 100 && rect.top < 250 &&
          rect.width > 50 && rect.height > 20 && rect.height < 60) {
        if (!excludeKeywords.some((kw) => text.includes(kw))) {
          return text.split('\n')[0].trim();
        }
      }
    }
    return '';
  });
}

async function saveQrLogin({ browser, context, page, viewport, identity, onLocalSaved }) {
  const detectedName = identity || await detectShopName(page);
  const shopName = detectedName || '未知店铺';
  const safeName = shopName.replace(/[\\/:*?"<>|]/g, '_');
  const cookiePath = path.join(PROJECT_COOKIES_DIR, `${safeName}.json`);
  const initial = fs.lstatSync(cookiePath, { throwIfNoEntry: false });
  if (initial && (!initial.isFile() || initial.nlink !== 1)) throw new Error('店铺 Cookie 不是独立文件');
  const baseline = fingerprintFile(cookiePath);
  let cookies = await context.cookies();
  function saveLocal() {
    const validation = validateCookieSet(cookies);
    if (!validation.ok) throw new Error('店铺 Cookie 无效，未保存文件');
    const existing = fs.lstatSync(cookiePath, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error('店铺 Cookie 不是独立文件');
    if (!baseline.exists && existing) throw new Error('店铺 Cookie 已由另一次登录更新');
    const local = atomicWriteSerialized(cookiePath, JSON.stringify(cookies, null, 2), baseline.sha256);
    if (!local.ok) throw new Error(local.conflict ? '店铺 Cookie 已由其他进程更新' : '无法保存本项目的店铺 Cookie');
    log.info(`SHOP_NAME:${safeName}`);
    log.info(`Cookie 已保存: ${cookiePath}`);
  }
  // The web console may accept the next store once this store is durable.
  // Peer verification uses an isolated context and never writes back locally.
  if (onLocalSaved) {
    saveLocal();
    onLocalSaved({shopName: safeName, cookiePath});
  }
  let analysisCopy = { ok: false, reason: '未确认店铺身份' };
  let prepared;
  if (detectedName) {
    try {
      const { prepareLoginCookieCopy, verifyShopLogin } = require(path.join(ANALYSIS_ROOT, 'shop-cookie-sharing.js'));
      prepared = prepareLoginCookieCopy(ANALYSIS_ROOT, PROJECT_COOKIES_DIR, detectedName);
      if (!prepared.ok) {
        analysisCopy = prepared;
      } else {
        const verified = await verifyShopLogin({ browser, context, shopName: detectedName, viewport });
        if (verified.ok && validateCookieSet(verified.cookies).ok && finalPreservesCandidateAuth(verified.cookies, cookies).ok) cookies = verified.cookies;
        else {
          analysisCopy = { ok: false, reason: '新会话未通过同店复用校验' };
          prepared = undefined;
        }
      }
    } catch {
      prepared = undefined;
      analysisCopy = { ok: false, reason: '无法使用抖店商品分析的 Cookie 共享入口' };
    }
  }

  if (!onLocalSaved) saveLocal();
  if (prepared?.ok) analysisCopy = prepared.save(cookies);
  if (analysisCopy.ok) log.info('已保存抖店商品分析的 Cookie 副本');
  else log.warn('抖店商品分析的 Cookie 副本未保存：' + analysisCopy.reason);

  return { shopName: safeName, cookiePath, analysisCopy };
}

async function runQrLogin(loginCfg) {
  if (!fs.existsSync(PROJECT_COOKIES_DIR)) fs.mkdirSync(PROJECT_COOKIES_DIR, { recursive: true });
  log.info('启动浏览器，准备扫码登录（Cookie 将保存到本项目 cookies/）');
  const browser = await chromium.launch({
    headless: false,
    ...launchExecutableOption(loginCfg),
    args: ['--start-maximized', '--window-size=1920,1080'],
  });
  const viewport = { width: 1920, height: 1080 };
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();

  try {
    log.info('访问抖店登录页...');
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await sleep(5000);

    let loggedIn = await page.evaluate((part) => window.location.href.includes(part), LOGGED_IN_URL_PART);
    if (!loggedIn) {
      log.info('请使用抖音 App 扫码登录（10 分钟超时）...');
      await page.waitForFunction(
        (part) => window.location.href.includes(part),
        LOGGED_IN_URL_PART,
        { timeout: 600000 }
      );
      log.info('登录成功');
    } else {
      log.info('已检测到登录状态');
    }
    await sleep(5000);

    return await saveQrLogin({ browser, context, page, viewport });
  } finally {
    await browser.close().catch(() => {});
  }
}

// The login route can briefly be the homepage before the anonymous redirect.
// Require visible shop identity before accepting a login, even on a fresh page.
async function readLoginView(page) {
  return page.evaluate(() => {
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    if (location.origin !== 'https://fxg.jinritemai.com') return {stage:'loading'};
    if (location.pathname.startsWith('/ffa/mshop/homepage')) {
      if ([...document.querySelectorAll('.login-switcher--cell, .login-code')].some(visible)) return {stage:'loading'};
      for (const el of document.querySelectorAll('[class*="userName"],[class*="shopName"]')) {
        if (!visible(el)) continue;
        const name = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join('').trim();
        if (name.length >= 2 && name.length <= 30) return {stage:'saving', name};
      }
      return {stage:'loading'};
    }
    const cards = [...document.querySelectorAll('.login-code, [class*="qrcode"]')];
    const card = cards.find(el => {
      const r = el.getBoundingClientRect();
      return visible(el) && r.width >= 140 && r.width <= 320 && r.height >= 140 && r.top < 600;
    });
    if (card) {
      if (/过期|失效/.test(card.innerText)) return {stage:'expired'};
      if (/已扫码|扫码成功|请在手机|等待确认/.test(card.innerText)) return {stage:'confirming'};
      // The QR is a CSS background. The only <img> may be the app logo.
      for (const selector of ['.account-center-qrcode-image-container','img','canvas']) {
        const target = card.querySelector(selector);
        if (!target || !visible(target) || target.offsetWidth < 140 || target.offsetHeight < 140) continue;
        if (selector === 'img' && (!target.complete || target.naturalWidth < 100)) continue;
        if (selector.startsWith('.')) {
          const content = target.querySelector('.account-center-image-content') || target;
          if (getComputedStyle(content).backgroundImage === 'none') continue;
        }
        return {stage:'ready', selector, index:[...document.querySelectorAll(selector)].indexOf(target)};
      }
      return {stage:'loading'};
    }
    return {stage:[...document.querySelectorAll('.login-switcher--cell')].some(visible) ? 'switch' : 'loading'};
  });
}

class WebQrLoginSession {
  constructor(loginCfg) {
    this.loginCfg = loginCfg || {};
    this.qrDataUrl = null;
    this.stage = 'loading';
    this.stopped = false;
  }

  async start(onLocalSaved) {
    const started = Date.now();
    const viewport = { width: 1440, height: 900 };
    try {
      this.browser = await chromium.launch({headless:true, ...launchExecutableOption(this.loginCfg)});
      if (this.stopped) throw new Error('扫码已取消');
      this.context = await this.browser.newContext({viewport});
      this.page = await this.context.newPage();
      await this.page.goto(LOGIN_URL, {waitUntil:'commit', timeout:30000});
      const name = await this.waitForLogin(started);
      if (this.stopped) throw new Error('扫码已取消');
      fs.mkdirSync(PROJECT_COOKIES_DIR, {recursive:true});
      return await saveQrLogin({browser:this.browser,context:this.context,page:this.page,viewport,identity:name,onLocalSaved});
    } finally {
      await this.close();
    }
  }

  async waitForLogin(started) {
    let switched = false, lastName, lastShot = 0, waitingSince = Date.now(), refreshes = 0;
    while (!this.stopped && Date.now() - started < 600000) {
      const view = await readLoginView(this.page).catch(err => {
        if (/context was destroyed|navigation/i.test(err.message)) return {stage:'loading'};
        throw err;
      });
      if (this.stopped) break;
      this.stage = view.stage;
      if (view.stage !== 'ready') this.qrDataUrl = null;
      if (view.stage === 'saving' && lastName === view.name) return view.name;
      lastName = view.name;
      if (view.stage === 'switch' && !switched) {
        await this.page.locator('.login-switcher--cell:visible').first().click({timeout:5000});
        switched = true;
      } else if (view.stage === 'expired') {
        if (++refreshes > 10) throw new Error('二维码多次过期，请重新获取');
        await this.page.reload({waitUntil:'commit', timeout:30000});
        switched = false;
        waitingSince = Date.now();
      } else if (view.stage === 'confirming') {
        waitingSince = Date.now();
      } else if (view.stage === 'ready') {
        if (!this.qrDataUrl || Date.now()-lastShot >= 1500) {
          const el = this.page.locator(view.selector).nth(view.index);
          const shot = await el.screenshot({timeout:2000}).catch(()=>null);
          if (shot && !this.stopped) {
            if (!lastShot) log.info('抖店扫码二维码已就绪，耗时 ' + (Date.now()-started) + 'ms');
            this.qrDataUrl = 'data:image/png;base64,' + shot.toString('base64');
            lastShot = Date.now();
            waitingSince = lastShot;
          } else {
            this.qrDataUrl = null;
          }
        }
      }
      if (Date.now()-waitingSince > 45000) {
        throw new Error('登录页面等待超时，请重新获取二维码');
      }
      await sleep(this.qrDataUrl || lastName ? 400 : 150);
    }
    throw new Error(this.stopped ? '扫码已取消' : '扫码超时，请重新获取二维码');
  }

  async close() {
    this.stopped = true;
    this.qrDataUrl = null;
    if (this.browser) {
      const browser = this.browser;
      this.browser = null;
      await browser.close().catch(()=>{});
    }
  }
}

module.exports = { runQrLogin, WebQrLoginSession, detectShopName };

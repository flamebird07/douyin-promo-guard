'use strict';
const cf = require('../src/adapters/chengfang-reader');
const { loadConfig } = require('../src/config');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tab = '商品自选';
const name = process.env.ROI_SHOP_NAME;
const id = process.env.ROI_ACCOUNT_ID;
function resolveShop(config, name, id, root = path.resolve(__dirname,'../plan-publisher/shop-state')) {
  assert(/^\d{12,20}$/.test(id) && name && path.basename(name)===name, '店铺标识无效');
  const matches = config.shops.filter(s=>s.name===name || s.id===name);
  assert.equal(matches.length,1,'名称或店铺ID不唯一');
  const s = matches[0];
  assert(s.name===name && s.id===name && s.enabled===true && !s.deleted && (!s.platform || s.platform==='douyin'));
  assert.equal(s.cookieFile,name,'登录档案不匹配');
  if (s.accountId) assert.equal(String(s.accountId),id,'配置账户不匹配');
  else {
    const files=fs.readdirSync(root).filter(f=>f.startsWith(name+'__') && /^\d+$/.test(f.slice(name.length+2)));
    assert.deepEqual(files,[name+'__'+id],'发布账户缺失或不唯一');
    const identity=JSON.parse(fs.readFileSync(path.join(root,files[0],'shop-identity.json'),'utf8'));
    assert(identity.shop===name && identity.accountId===id && Number.isFinite(Date.parse(identity.verifiedAt)), '店铺身份未核实');
  }
  return {...s,accountId:id};
}
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
const is100 = p => /^100(?:条\/页)?$/.test(String(p?.pageSize).replace(/\s/g, ''));
function shop() {
  const {config,ready} = loadConfig();
  assert(ready,'配置未就绪');
  return {loginCfg:config.login,shopCfg:resolveShop(config,name,id)};
}
function emptyPage(p) {
  return p?.ui==='aurora' && p.total===0 && p.pageSize===null && String(p.activePage)==='1' &&
    !p.hasNext && /^共\s*0\s*条(?:记录|计划)$/.test(p.totalText);
}
async function open() {
  const session = await cf.openChengfangShop({...shop(),headless:true,readOnlyStatus:true});
  const page = session.target, c = cf.createChengfangController({});
  page.setDefaultTimeout(12000);
  const close = () => cf.closeBrowser(session.browser);
  async function check() {
    const a = await page.evaluate(cf.readChengfangAccountInPage);
    assert(cf.isTrustedChengfangUrl(page.url()) && a.accountId === id, '账户核验失败');
  }
  async function size() {
    const current=await page.evaluate(cf.collectChengfangPaginationInPage);
    if (emptyPage(current)) return;
    if (!is100(current)) {
      await c.switchPageSize({page,size:'100条/页'});
    }
    await c.ensureFirstPage({page});
    assert(is100(await page.evaluate(cf.collectChengfangPaginationInPage)), '每页100条未确认');
  }
  async function filter() {
    await check();
    await c.switchView({page,tab});
    const cost = page.locator('label.aurora-qc-radio-button-wrapper:visible').filter({hasText:/^控成本投放$/});
    if (!(await cost.evaluate(e=>e.classList.contains('aurora-qc-radio-button-wrapper-checked')))) {
      await cost.click(); await page.waitForTimeout(2500);
    }
    await size();
    if (!(await page.locator('body').innerText()).includes('消耗情况：有消耗')) {
      await page.getByText('更多筛选',{exact:true}).click();
      const panel = page.locator('.aurora-qc-promotion-more-filter-pop-body:visible');
      await panel.locator('[data-item-key="costStatus"] .aurora-qc-select:visible').click();
      await page.getByText('有消耗',{exact:true}).click();
      assert((await panel.innerText()).includes('有消耗'));
      await panel.locator('..').getByRole('button',{name:'确定'}).click({timeout:30000});
      await page.waitForTimeout(3500);
    }
    await size();
  }
  async function read(day) {
    // 筛选标签可能先于表格更新。仅等候本地 DOM，不重新请求或点击。
    for (let i=0;;i++) {
      try {
        const first=await snapshot(day);
        await page.waitForTimeout(650);
        const second=await snapshot(day);
        if (JSON.stringify(first)===JSON.stringify(second)) return second;
        throw Error('列表仍在刷新');
      } catch(e) {
        if (i>=14 || today()!==day || /账户核验失败/.test(e.message)) throw e;
        await page.waitForTimeout(1500);
      }
    }
  }
  async function snapshot(day) {
    await check();
    assert.equal(today(),day);
    const p = await page.evaluate(cf.collectChengfangPaginationInPage);
    assert((is100(p) || emptyPage(p)) && Number.isInteger(p.total) && p.total >= 0 && Number(p.activePage) >= 1);
    const rows = await page.evaluate(({date,empty})=>{
      const visible = e => e.getClientRects().length;
      const tabs = [...document.querySelectorAll('label.aurora-qc-radio-button-wrapper-checked')].filter(visible).map(e=>e.innerText.trim());
      const dates = ['开始日期','结束日期'].map(t=>[...document.querySelectorAll('input')].filter(e=>e.placeholder===t && visible(e)));
      if (!tabs.includes('控成本投放') || !tabs.includes('商品自选') ||
          !document.body.innerText.includes('消耗情况：有消耗') || dates.some(es=>es.length!==1 || es[0].value!==date)) throw Error('试跑范围或日期未确认');
      if (empty && !document.body.innerText.includes('暂无数据')) throw Error('空列表尚未确认');
      const heads = [...document.querySelectorAll('thead th')].filter(visible).map(e=>e.innerText.trim());
      const amount = heads.indexOf('整体消耗(元)'), setting = heads.indexOf('投放设置');
      if (amount<0 || setting<0 || heads[1]!=='计划' || heads[2]!=='投放状态') throw Error('缺少整体消耗或投放设置列');
      return [...document.querySelectorAll('tr[data-row-key]')].filter(e=>visible(e)&&/^\d{12,20}$/.test(e.dataset.rowKey)).map(e=>{
        const planId=e.dataset.rowKey, text=e.cells[setting].innerText;
        const roi=text.match(/综合营销ROI目标\s*([0-9]+(?:\.[0-9]+)?)(?=\s|$)/);
        const cost=e.cells[amount].innerText.trim().split('\n')[0].replace(/,/g,'');
        if (!e.cells[1].innerText.includes('ID：'+planId) || !/^\d+(?:\.\d{1,2})?$/.test(cost)) throw Error('计划或消耗无法核验');
        return {planId, cost:Number(cost), roi:roi?Number(roi[1]):null,
          period:text.match(/(1|24)小时净成交/)?.[1], budget:text.match(/每日预算\s*([\d,.]+)元/)?.[1],
          controlled:text.includes('控成本投放')};
      });
    },{date:day,empty:emptyPage(p)});
    assert.equal(rows.length, Math.min(100,p.total-(Number(p.activePage)-1)*100));
    assert(rows.every(r=>r.cost>0),'有消耗筛选尚未生效');
    return {p,rows};
  }
  return {page,c,check,close,filter,read};
}
module.exports={open,today,name,id,shop,resolveShop,emptyPage};

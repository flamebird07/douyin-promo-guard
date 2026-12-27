'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { openChengfangShop } = require('../src/adapters/chengfang-reader');
const { managementUrlFor } = require('../plan-publisher/shop-profile.cjs');

test('离线千川首页缺少乘方入口时，同页进入已绑定账号的管理页，零发布',async t=>{
  const browser = await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const context = await browser.newContext({serviceWorkers:'block'});
  const page = await context.newPage();
  const accountId = '1234567890123456';
  const manager = managementUrlFor({accountId});
  const home = 'https://qianchuan.jinritemai.com/home';
  const requests = [];
  await context.route('**/*', route=>{
    const req=route.request(),url=req.url();
    requests.push([req.method(),url]);
    if (![home,manager].includes(url)) return route.abort();
    const body='<meta charset="utf-8"><div class="qc-page-navigator-container"><span class="shop-name">模拟店 ID：'+accountId+'</span></div>'+
      (url===home?'<button>投放管理</button>':'<div role="tab">商品自选</div><div role="tab">全店托管</div>');
    return route.fulfill({status:200,contentType:'text/html',body});
  });
  await page.goto(home);
  const result=await openChengfangShop({
    shopCfg:{id:'test',accountId},readOnlyStatus:true,
    openHome:async()=>({browser,context,target:page}),
    sessionCheckpoint:async()=>({saved:false}),publisherManagementUrl:()=>manager,
  });
  assert.equal(result.target,page);
  assert.equal(result.account.accountId,accountId);
  assert.equal(result.account.hasSubTabs,true);
  assert.deepEqual(requests,[['GET',home],['GET',manager]]);
});

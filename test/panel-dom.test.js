'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {createUiServer} = require('../src/ui/server');
test('窄屏不溢出，旧开启不能覆盖未确认暂停，忙碌不冒充更新成功',async t=>{
  const {server}=createUiServer({},0);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const url='http://127.0.0.1:'+server.address().port;
  const state={
    snapshotEpoch:1,snapshotSequence:1,snapshotAt:'2026-12-25T05:00:00Z',
    mode:'测试',ready:true,monitor:{running:true,intervalMinutes:30},
    shops:[{id:'a',batchToday:{lastRuns:[{outcome:'partial',at:'2026-12-25T04:55:00Z'}]}}],
    shopRows:[{id:'a',name:'店铺',adState:'on',adStateObservedAt:'2026-12-25T04:50:00Z',costCents:null,orders:null,readHistory:{lastOutcome:'success',lastSuccessAt:'2026-12-25T04:53:00Z',lastFailure:{at:'2026-12-25T03:00:00Z',reason:'旧异常'}}}]
  };
  await page.route('**/*',r=>{
    const path=new URL(r.request().url()).pathname;
    if(r.request().url()===url+'/') return r.continue();
    if(path==='/api/status')return r.fulfill({json:state});
    if(path==='/api/shop/refresh')return r.fulfill({json:{ok:true,blocked:'shop_busy',reason:'已在读取'}});
    return r.abort();
  });
  await page.goto(url);
  await page.waitForSelector('#shopBody .badge',{timeout:3000});
  const status=page.locator('#shopBody td:nth-child(2)');
  assert.equal(await status.locator('.badge').innerText(),'未知');
  assert.match(await status.innerText(),/暂停未确认/);
  assert.doesNotMatch(await page.locator('#shopBody').innerText(),/旧异常/);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.getByRole('button',{name:'立即更新'}).click();
  await page.getByText(/未完整更新/).waitFor({timeout:2000});
  state.snapshotSequence++; state.shops[0].batchToday.lastRuns=[{at:state.snapshotAt,allPausedConfirmed:true,counts:{confirmed:98}}];
  Object.assign(state.shopRows[0],{costCents:3396,orders:8,thresholdCents:190,pauseEligible:true});
  await page.reload();
  await status.getByText(/上次暂停已确认 98 条/).waitFor({timeout:2000});
  assert.match(await page.locator('#shopBody').innerText(),/超标，达到暂停条件.*33.96.*15.20/);
  const row=state.shopRows[0];
  state.snapshotSequence++;
  state.recentErrors=[{scope:'shop:a',ts:row.readHistory.lastFailure.at,error:'旧异常'},
    {scope:'shop:a',ts:row.readHistory.lastFailure.at,error:'其他异常'}];
  Object.assign(row,{adState:'off',adStateObservedAt:state.snapshotAt,enableFlight:{held:true,confirmed:true},
    planPublish:{enabled:true,target:4,success:1,lastStatus:'failed',lastAt:state.snapshotAt,
      reason:'scheduled-run-exception:导航"乘方"未到达管理页（当前 https://qianchuan.jinritemai.com/）'}});
  await page.reload();
  await page.getByText('1/4 份',{exact:true}).waitFor({timeout:2500});
  assert.doesNotMatch(await page.locator('#shopBody').innerText(),/暂停保护|暂不补发/);
  const content=await page.locator('#shopBody').innerText();
  assert.match(content,/超标，已暂停/);
  assert.match(content,/1\/4 份/);
  assert.match(content,/未能进入乘方管理页/);
  assert.doesNotMatch(content,/qianchuan|scheduled-run|历史错误/);
  const history=await page.locator('#errors').textContent();
  assert.equal(history.split('旧异常').length,2);
  assert.match(history,/其他异常/);
  state.snapshotSequence++;
  row.readHistory.lastOutcome='failure';
  row.planPublish.lastStatus='unknown';
  row.costExpired=true;
  row.adStale=true;
  await page.reload();
  await page.getByText(/读取失败/).first().waitFor({timeout:2500});
  assert.match(await page.locator('#shopBody .bad').allInnerTexts().then(x=>x.join(' ')),/发布结果待核验/);
  assert.doesNotMatch(await page.locator('#shopBody').innerText(),/超标，已暂停/);
  state.snapshotSequence++;
  row.adState='unknown';
  row.adStateObservedAt=null;
  row.readHistory.lastOutcome='success';
  row.previousReading={costCents:3396,orders:8,costFetchedAt:state.snapshotAt,ordersFetchedAt:state.snapshotAt,observed:{state:'off',at:state.snapshotAt}};
  Object.assign(row,{costCents:null,orders:null,pauseEligible:null});
  await page.reload();
  await page.getByText('上次暂停',{exact:true}).waitFor({timeout:2500});
  assert.match(await page.locator('#shopBody').innerText(),/上次 33.96 元/);
  state.snapshotSequence++;
  state.shops[0].batchToday.lastRuns=[{outcome:'partial',at:'2026-12-25T04:55:00Z',allEnabledConfirmed:false}];
  Object.assign(row,{adState:'mixed',adStale:false,adStateObservedAt:state.snapshotAt,previousReading:null,enableFlight:{pending:true},
    planStatesByView:{'全店托管':{on:1,off:0,unknown:0},'商品自选':{on:0,off:62,unknown:0}},
    planPublish:{enabled:true,target:4,success:0,overall:'blocked',reason:'登录失效'}});
  await page.reload();
  await page.getByText('1 开 / 62 关',{exact:true}).waitFor({timeout:3000});
  const compact=await page.locator('#shopBody').innerText();
  assert.match(compact,/等待开启核验/);
  state.snapshotSequence++;
  Object.assign(row,{adState:'off',enableFlight:{pending:true,confirmed:true,held:true,conflict:true},
    planPublish:{enabled:true,target:5,success:0,overall:'unsubmitted',lastStatus:'preparation-stopped'}});
  await page.reload();
  await page.getByText('核对暂停前的开启指令',{exact:true}).waitFor({timeout:3000});
  assert.match(await page.locator('#shopBody').innerText(),/等待开启核验/);
  assert.doesNotMatch(compact,/开启未确认|登录失效|在途未决/);
  state.snapshotSequence++;
  row.readHistory.lastOutcome='failure';
  row.readHistory.lastFailure.requiresLogin=true;
  Object.assign(row,{loginRefreshing:true,activity:'读取数据中（只读）',enableFlight:{},
    planPublish:{enabled:true,target:5,success:0,restToday:{page:50}}});
  await page.reload();
  await page.getByText('登录正常',{exact:true}).first().waitFor({timeout:3000});
  const body=await page.locator('#shopBody').innerText();
  assert.match(body,/更新中/);
  assert.match(body,/今日停发.*50/);
  assert.doesNotMatch(body,/需要登录|读取失败/);
  state.snapshotSequence++;
  state.shops[0].batchToday.lastRuns=[{at:state.snapshotAt,outcome:'all_enabled_confirmed',allEnabledConfirmed:true}];
  Object.assign(row,{loginRefreshing:false,activity:'空闲',adState:'unknown',adStateObservedAt:null,enableFlight:{}});
  row.readHistory.lastOutcome='success';
  await page.reload();
  await page.getByText('上次开启',{exact:true}).waitFor({timeout:3000});
  state.snapshotSequence++;
  row.readHistory.lastFailure.at=new Date(Date.now()-500).toISOString();
  row.readHistory.lastSuccessAt=new Date().toISOString();
  await page.reload();
  await page.locator('#shopBody').getByText('登录正常',{exact:true}).first().waitFor({timeout:3000});
  state.snapshotSequence++;
  Object.assign(row,{adState:'off',adStateObservedAt:state.snapshotAt,activity:'开启广告中（乘方开启）',enableFlight:{pending:true}});
  await page.reload();
  await page.getByText('开启中',{exact:true}).waitFor({timeout:3000});
  assert.equal(await status.locator('.badge').innerText(),'开启中');
  assert.deepEqual(errors,[]);
});

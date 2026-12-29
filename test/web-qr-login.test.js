'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {launchTestBrowser} = require('./helpers/browser');
const {WebQrLoginSession} = require('../src/login/qr-login');
const {createUiServer} = require('../src/ui/server');

test('登录页先经过首页，正确选取背景二维码，并在出现稳定店名后结束', async t => {
  const browser = await launchTestBrowser();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  let signedIn=false;
  await page.route('**/*', route => route.fulfill({contentType:'text/html; charset=utf-8',body:
    signedIn ? '<div class="index_userName">测试门店</div>' :
    '<button class="login-switcher--cell" onclick="document.querySelector(\'section\').hidden=false">扫码</button>'+
    '<section class="login-code" hidden style="width:202px;height:228px">'+
    '<div class="account-center-qrcode-image-container" style="width:202px;height:202px">'+
    '<div class="account-center-image-content" style="background-image:linear-gradient(blue,white);height:200px"><img width="50" height="50"></div></div></section>'}));
  const home='https://fxg.jinritemai.com/ffa/mshop/homepage/index';
  await page.goto(home);
  const s=new WebQrLoginSession({});
  s.page=page;
  t.after(()=>s.close());
  const login=s.waitForLogin(Date.now());
  await page.goto('https://fxg.jinritemai.com/login/common');
  for(let i=0;i<60&&!s.qrDataUrl;i++) await page.waitForTimeout(50);
  assert.ok(s.qrDataUrl);
  const shot=Buffer.from(s.qrDataUrl.split(',')[1],'base64');
  assert.equal(shot.readUInt32BE(16),202);
  await page.locator('section').evaluate(el=>el.innerText='请在手机上确认登录');
  await page.waitForTimeout(650);
  assert.equal(s.stage,'confirming');
  assert.equal(s.qrDataUrl,null);
  signedIn=true;
  await page.goto(home);
  assert.equal(await login,'测试门店');
});

test('弹窗内连续登录两家，下一家取码期间不再展示上一家的码', async t=>{
  const sessions=[];
  const {server}=createUiServer({
    getStatus:()=>({shops:[],shopRows:[],monitor:{running:false}}),
    requestShopDiscovery:()=>({added:[]}),refreshShopData:async()=>({ok:true}),
  },0,{qrSessionFactory:()=>{
    const finish=Promise.withResolvers();
    const session={stage:'loading',qrDataUrl:null,finish,async start(saved){session.saved=saved;return finish.promise;},async close(){}};
    sessions.push(session);
    return session;
  }});
  server.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const browser=await launchTestBrowser();
  t.after(async()=>{await browser.close();server.close();});
  const p=await browser.newPage();
  p.setDefaultTimeout(5000);
  await p.goto('http://127.0.0.1:'+server.address().port);
  await p.click('#btn-qrlogin');
  for(let i=0;i<2;i++){
    await p.waitForSelector('#qr-loading:visible');
    assert.equal(await p.getAttribute('#qr-img','src'),null);
    for(let n=0;n<30&&!sessions[i];n++) await p.waitForTimeout(30);
    const s=sessions[i];
    s.stage='ready';
    s.qrDataUrl='data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    await p.waitForSelector('#qr-img:visible');
    if(i===1) sessions[0].finish.resolve({shopName:'门店0'});
    s.saved({shopName:'门店'+i});
    await p.getByText('扫码登录下一家',{exact:true}).waitFor();
    assert.ok((await p.innerText('#qr-body')).includes('门店'+i));
    if(!i) await p.click('#qr-next');
    else s.finish.resolve({shopName:'门店1'});
  }
  assert.equal(sessions.length,2);
});

test('扫码落盘立即更新对应店，旧请求忙时不回退，复核若真失效重新提示',async t=>{
  const done=Promise.withResolvers(), copy=Promise.withResolvers();
  let calls=0, save;
  const shops=[{id:'a',cookieFile:'扫码店'},{id:'b',cookieFile:'另一店'}];
  const {server}=createUiServer({
    config:{shops},requestShopDiscovery:()=>({added:[]}),
    getStatus:()=>({shops:[],monitor:{},shopRows:shops.map(({id})=>({
      id,requiresLogin:true,readHint:'需登录',activity:'等待重新扫码登录'
    }))}),
    async refreshShopData(id){
      assert.equal(id,'a');
      if(++calls===1)return {blocked:'shop_busy'};
      return done.promise;
    }
  },0,{qrSessionFactory:()=>({start(cb){save=cb;return copy.promise;},async close(){}})});
  server.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(()=>{done.resolve({});copy.resolve({});server.close();});
  const url='http://127.0.0.1:'+server.address().port;
  const rows=async()=> (await (await fetch(url+'/api/status')).json()).shopRows;
  await fetch(url+'/api/shop/qr-login',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  save({shopName:'扫码店'});
  const [a,b]=await rows();
  assert.equal(a.loginRefreshing,true);
  assert.equal(a.requiresLogin,false);
  assert.equal(a.readHint,null);
  assert.equal(b.requiresLogin,true);
  await new Promise(r=>setTimeout(r,1150));
  assert.equal(calls,2);
  assert.equal((await rows())[0].requiresLogin,false);
  done.resolve({ok:false});
  assert.equal((await rows())[0].requiresLogin,true);
});

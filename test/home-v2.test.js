'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shopNamesOf } = require('../src/login/session');
const { waitForDoudianHomepageSettled } = require('../src/lib/settle-policy');
const { probeDoudianShopIdentityInPage, decideDoudianIdentity } = require('../src/login/session-cookie-checkpoint');
const name = '模拟店';
const { HOME_URL: url } = require('../src/lib/doudian-navigation');
const primary = '[class*="index_userName"]';
const header = '[class*="index_headerShopName"]';
function el(text, selector = primary, css = {}) {
  return { textContent: text, innerText: text, childNodes: [{ nodeType: 3, textContent: text }],
    matches: s => s === selector, css, getBoundingClientRect: () => ({ width: css.zero ? 0 : 50, height: 10 }) };
}
async function check(nodes, opt = {}) {
  let ms = 0;
  const events = [];
  const expectedNames = shopNamesOf({ name: opt.noName ? '' : name, compassShopName: opt.alias || '' });
  const doc = { querySelectorAll(s) {
    if (s.includes('password')) return opt.login ? [el('登录')] : [];
    if (s === opt.selector) return [el(opt.text || '安全验证')];
    if (ms < (opt.delay || 0)) return [];
    return nodes.filter(node => s.split(', ').some(key => node.matches(key)));
  }};
  const previous = [global.document, global.getComputedStyle];
  global.document = doc;
  global.getComputedStyle = node => node.css;
  try {
    const r = await waitForDoudianHomepageSettled({
      url: () => url, evaluate: async (fn, arg) => fn(arg)
    }, { expectedShopNames: expectedNames, settleNowFn: () => ms,
      settleSleep: async n => { ms += n + (ms ? 0 : 1); }, audit: e => events.push(e) });
    assert.doesNotMatch(JSON.stringify(events), /模拟店|他店|私密|https:/);
    if (!r.ok || r.diagnostic.blocker !== 'none' || r.diagnostic.opacityZero ||
        ['multiple','mismatch'].includes(r.diagnostic.identity)) {
      assert.equal(events.length, 1);
      assert.deepEqual(events[0].diagnostic, r.diagnostic);
    }
    const downstream = decideDoudianIdentity({url, expectedNames, observed: probeDoudianShopIdentityInPage()});
    const actual = [r.ok, r.diagnostic.identity, downstream.ok, r.attempts];
    console.log(JSON.stringify({actual, ms, hint:r.hint, blocker:r.diagnostic.blocker}));
    return {actual, r, ms};
  } finally {
    [global.document, global.getComputedStyle] = previous;
  }
}
test('v2 六组：就绪与独立语义核验分开', async () => {
  for (const [nodes, opt, status, accepted] of [
    [[el(name)], {}, 'match', true],
    [[el(name+'\n管理',header)], {}, 'match', true],
    [[el('他店'),el(name,header)], {}, 'mismatch', false],
    [[el(name),el('他店')], {}, 'multiple', false],
    [[el(name)], {delay:45000}, 'match', true],
    [[el(name+'旗舰店')], {}, 'mismatch', false],
  ]) {
    const {actual, ms} = await check(nodes, opt);
    assert.deepEqual(actual,[true,status,accepted,opt.delay ? 16 : 1]);
    assert.equal(ms,opt.delay || 0);
  }
});
test('v2 可见性、缺节点、登录和透明度', async () => {
  for (const [nodes,status] of [[[],'absent'],[[el('')],'empty'],
    [[el(name,primary,{zero:true})],'zero-size'],[[el(name,primary,{display:'none'})],'display-none'],
    [[el(name,primary,{visibility:'hidden'})],'visibility-hidden']]) {
    assert.deepEqual((await check(nodes)).actual,[false,status,false,16]);
  }
  const login = await check([el('他店')],{login:true});
  assert.equal(login.r.diagnostic.loginVisible,true);
  assert.equal(login.r.ok,false);
  const transparent = await check([el(name,primary,{opacity:'0'})]);
  assert.equal(transparent.r.diagnostic.opacityZero,true);
  assert.equal(transparent.r.ok,true);
});
test('v2 双候选、嵌套/兄弟、空候选两路径', async () => {
  for (const value of [name,'别名']) assert.deepEqual((await check([el(value)],{alias:'别名'})).actual,[true,'match',true,1]);
  const leaf=el(name), parent=el(name+'\n私密',header);
  parent.childNodes=[leaf];
  assert.deepEqual((await check([parent,leaf])).actual,[true,'match',true,1]);
  assert.deepEqual((await check([leaf,el('他店',header)])).actual,[true,'match',true,1]);
  assert.deepEqual((await check([leaf],{noName:true})).actual,[true,'unchecked',false,1]);
  assert.deepEqual((await check([],{noName:true})).actual,[false,'absent',false,16]);
});
test('v2 blocker 只记录，普通弹窗无告警，末探异常不沿用旧观察', async () => {
  for (const [selector,code] of [['[class*="captcha"]','captcha-class'],['iframe[src*="captcha"]','captcha-frame'],
    ['[class*="verify-wrap"]','verify-wrap'],['[role="dialog"]','dialog'],['[aria-modal="true"]','modal']]) {
    const {r} = await check([el(name)],{selector});
    assert.equal(r.diagnostic.blocker,code);
    assert.equal(r.ok,true);
  }
  assert.equal((await check([el(name)],{selector:'[role="dialog"]',text:'普通通知'})).r.diagnostic.blocker,'none');
  let calls=0;
  const r=await waitForDoudianHomepageSettled({url:()=>url,evaluate:async()=>{
    if (++calls===16) throw Error('私密');
    return {ready:false,identity:'absent',blocker:'私密'};
  }},{settleNowFn:()=>0,settleSleep:async()=>{}});
  assert.equal(r.diagnostic.identity,'unknown');
  assert.doesNotMatch(JSON.stringify(r),/私密/);
});
test('新版顶栏精确匹配，错店、冲突、登录页和验证阻挡均不放行', async () => {
  const modern = '[class^="userName-"]';
  assert.deepEqual((await check([el(name, modern)])).actual, [true, 'match', true, 1]);
  for (const [nodes, opts] of [
    [[el('他店',modern)], {}], [[el(name,modern),el('他店')],{}],
    [[el(name,modern)],{login:true}], [[el(name,modern)],{noName:true}],
    [[el(name,modern)],{selector:'[class*="captcha"]'}],
  ]) assert.equal((await check(nodes,opts)).r.ok,false);
});

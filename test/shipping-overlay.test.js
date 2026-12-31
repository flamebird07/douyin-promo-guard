const test=require('node:test'),assert=require('node:assert/strict');
const {handleArrivalOverlayInPage,DANGER_WORDS}=require('../src/adapters/doudian-arrival-overlay');
test('只关闭已核实的发货提醒，真实退款提示仍零点击',t=>{
  const clicked=[];
  function element(textContent) {
    return {textContent,getBoundingClientRect:()=>({width:10,height:10}),click:()=>clicked.push(textContent)};
  }
  const root=element('同行已抢先发货！1月2日前及时完成打包发货，减少发货前退款，留住更多订单，成交额至高翻2倍！立即发货我知道了 2s');
  root.querySelectorAll=s=>s.includes('button')?[element('立即发货'),element('我知道了 2s')]:[element('关闭')];
  global.document={querySelectorAll:()=>[root]};
  t.after(()=>delete global.document);
  const run=()=>handleArrivalOverlayInPage({mode:'dismiss',checkUrl:false,dismissText:'我知道了',dangerWords:DANGER_WORDS});
  assert.equal(run().status,'clicked');
  root.textContent+='确认退款';
  assert.equal(run().status,'danger_content');
  assert.deepEqual(clicked,['关闭']);
});

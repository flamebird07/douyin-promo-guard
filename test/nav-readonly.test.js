'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {findOverallNavigationInPage:find}=require('../src/adapters/chengfang-reader');
test('只读导航等待可见唯一入口，拒绝错域、遮挡样式、同名冲突与其他菜单',()=>{
  let clicks=0;
  const el={innerText:'乘方',getBoundingClientRect:()=>({width:28,height:22}),click(){clicks++}};
  let rows=[el];
  global.location={origin:'https://qianchuan.jinritemai.com',pathname:'/home'};
  global.document={querySelectorAll:()=>rows};
  global.getComputedStyle=e=>e;
  try{
    assert.equal(find(false),true);
    assert.equal(clicks,0);
    assert.equal(find(true),true);
    for(rows of [[],[el,el],[{...el,innerText:'全域投放'}],[{...el,opacity:'0'}]])assert.equal(find(true),false);
    rows=[el];global.location.origin+='.';assert.equal(find(true),false);
    assert.equal(clicks,1);
  }finally{delete global.location;delete global.document;delete global.getComputedStyle}
});

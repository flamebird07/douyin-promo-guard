'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {shanghaiDate} = require('../src/lib/time');
const {select, previousReadings} = require('../src/ui/previous-readings');
test('重启只保留同日同店已成功的读数，历史不替代本轮字段', t=>{
  const tmp = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'previous-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const now=Date.now(), at=new Date(now).toISOString();
  const row={id:'a',name:'甲',businessDay:shanghaiDate(now),costCents:0,orders:2,
    costFetchedAt:at,ordersFetchedAt:at,readHistory:{lastSuccessAt:at},adState:'on',cookie:'secret'};
  previousReadings(tmp).save([row]);
  const current={id:'a',name:'甲',readHistory:row.readHistory};
  const others=[{...current,name:'乙'},{...current,id:'b'},{...current,orders:0},{...current,readHistory:null}];
  previousReadings(tmp).attach([current,...others]);
  assert.equal(current.previousReading.orders,2);
  assert.equal(current.costCents,undefined);
  assert.equal(current.previousReading.adState,undefined);
  assert.equal(current.previousReading.cookie,undefined);
  assert(others.every(r=>!r.previousReading));
  const earlier = new Date(now-1).toISOString();
  if(shanghaiDate(now-1)===row.businessDay) assert.equal(select({...row,adStateObservedAt:earlier},now).observed.at,earlier);
  assert.equal(select({...row,adStateObservedAt:new Date(now+1).toISOString()},now).observed,null);
  assert.equal(select(row,now+86400000),null);
  assert.equal(select(row,now-1),null);
  assert.equal(select({...row,displayError:'异常'},now),null);
});

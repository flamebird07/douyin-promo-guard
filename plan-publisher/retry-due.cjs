'use strict';
// 每分钟由 launchd 唤起。预检仅访问本地文件，仅对到期的当日未提交记录启动发布器。
const path = require('node:path');
const runner = require('./daily-plan-runner.cjs');
const scheduler = require('../integrations/bill-manager/promo-plan-scheduler.js');

function dueShops(now, config, ledger) {
  if (!config.enabled || !config.autoConfirm || ledger.corrupt) return [];
  const date = scheduler.shanghaiParts(now).date;
  const records = ledger.days?.[date]?.shops;
  return config.shops.filter(s => s.deleted !== true && scheduler.isDueRetry(
    records?.[s.id ?? s.name],scheduler.resolveShopPlansPerDay(s,config.plansPerShopPerDay),now
  )).map(s=>s.id ?? s.name);
}

async function retryDue(options = {}) {
  const { configFile=runner.DEFAULT_CONFIG_FILE, dataDir=runner.DEFAULT_DATA_DIR,
    nowMs=Date.now, retryGuardFile=path.join(__dirname,'../config/config.json') } = options;
  const config = runner.readDailyConfig(configFile);
  if (!config.ok) throw Error('invalid-daily-plan-config');
  const ledger = scheduler.loadLedger(path.join(dataDir,'ledger.json'));
  if (ledger.corrupt) throw Error('invalid-ledger');
  const shops = dueShops(nowMs(),config.value,ledger);
  if (!shops.length) return { skipped:'no-due-retry' };
  return runner.createDailyRunner({
    ...options, configFile, dataDir, nowMs, retryGuardFile,
    leaseDir:options.leaseDir || path.join(__dirname,'shop-day-leases'),
    schedulerModule:scheduler, retryOnly:true,
  }).tick();
}

if (require.main===module) {
  retryDue().then(r=>{
    console.log(JSON.stringify({at:new Date().toISOString(),skipped:r.skipped,
      results:r.results?.map(({shopId,status,plans,stopped})=>({shopId,status,plans,stopped}))}));
  }).catch(e=>{
    console.error(JSON.stringify({at:new Date().toISOString(),error:e.message.slice(0,180)}));
    process.exitCode=1;
  });
}
module.exports={retryDue,dueShops};

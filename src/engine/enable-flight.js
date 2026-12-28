'use strict';

// Independent of state.json. Every operation opens the same local SQLite file.
// BEGIN IMMEDIATE serializes competing serve/poll processes, not just promises.
const {DatabaseSync} = require('node:sqlite');
const {randomUUID} = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const {shanghaiDate} = require('../lib/time');
function check(value, message) { if (!value) throw new Error(message); }
const permits = new WeakSet();
function isPermit(p) { return permits.has(p); }

class EnableFlight {
  constructor(dir, now = Date.now) {
    this.now = now;
    this.file = path.join(dir,'enable-flight.sqlite');
    this.marker = this.file+'.initialized';
  }
  transaction(fn, init=false) {
    const existed = fs.existsSync(this.file);
    const marked = fs.existsSync(this.marker);
    check(existed || (init && !marked), '在途登记文件缺失，禁止开启');
    if (existed) check(fs.lstatSync(this.file).isFile() && fs.statSync(this.file).size>0,'在途登记文件异常');
    const db = new DatabaseSync(this.file,{timeout:2000});
    try {
      db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
      if (init && !marked) db.exec(`
        CREATE TABLE IF NOT EXISTS fence(shop TEXT PRIMARY KEY, generation INTEGER NOT NULL, day TEXT NOT NULL, confirmed INTEGER NOT NULL,released INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS flight(id TEXT PRIMARY KEY, shop TEXT NOT NULL, day TEXT NOT NULL, generation INTEGER NOT NULL,
          account TEXT NOT NULL,status TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS inflight ON flight(shop) WHERE status='pending';
        CREATE TABLE IF NOT EXISTS dispatch(id TEXT NOT NULL, view TEXT NOT NULL, plan TEXT NOT NULL, stage TEXT NOT NULL,
          at INTEGER NOT NULL, PRIMARY KEY(id,view,plan,stage));`);
      const result = fn(db);
      db.exec('COMMIT');
      if (init && !marked) {
        try {fs.writeFileSync(this.marker,'1',{flag:'wx',mode:0o600,flush:true});}
        catch(e) { if(e.code!=='EEXIST') throw e; }
      }
      return result;
    } finally { db.close(); }
  }
  init(state={}) {
    fs.mkdirSync(path.dirname(this.file),{recursive:true});
    this.transaction(db=>{
      db.exec('CREATE TABLE IF NOT EXISTS publish_review (shop TEXT PRIMARY KEY, token TEXT NOT NULL)');
      // Import once, including unresolved pre-upgrade actions. Never reset a newer fence.
      for (const [shop,days] of Object.entries(state.batches||{})) {
        const day = shanghaiDate(this.now());
        const last = days[day]?.runs?.at(-1);
        if (last && (last.allPausedConfirmed || (last.outcome==='partial' && last.allEnabledConfirmed===undefined)))
          db.prepare('INSERT OR IGNORE INTO fence VALUES(?,1,?,?,0)').run(shop,day,last.allPausedConfirmed?1:0);
      }
      // 仅首次迁移旧进程的开启动作。迁移后业务点击必须先写入 flight，
      // 不能在每次重启时把未进入派发阶段的分页失败重新登记为已派发。
      if (fs.existsSync(this.marker)) return;
      for (const slot of state.switchSlots?.slots||[]) {
        if (slot.settled || slot.action!=='enable') continue;
        db.prepare("INSERT OR IGNORE INTO flight VALUES(?,?,?,0,'','pending',?)")
          .run(slot.actionId,slot.shopId,shanghaiDate(this.now()),this.now());
      }
    },true);
  }
  read(db,shop) {
    const fence=db.prepare('SELECT * FROM fence WHERE shop=?').get(shop);
    const pending=db.prepare("SELECT id,at,generation FROM flight WHERE shop=? AND status='pending'").get(shop);
    return { generation:fence?.generation||0, day:fence?.day||null, confirmed:!!fence?.confirmed,
      conflict:!!pending && !!fence && pending.generation<fence.generation,
      pending:!!pending, since:pending?.at??null, held:!!fence && !fence.released && (!fence.confirmed || fence.day>=shanghaiDate(this.now())) };
  }
  status(shop) {
    check(fs.existsSync(this.marker) && fs.lstatSync(this.file).isFile(),'在途登记未初始化或已丢失');
    const db = new DatabaseSync(this.file,{readOnly:true,timeout:2000});
    try {
      db.exec('BEGIN');
      return this.read(db,shop);
    } finally { db.close(); }
  }
  // Publishing is distinct from enabling existing ads. A newer receipt must
  // survive completion of a review that began before that receipt arrived.
  published(shop) {
    this.transaction(db=>{
      if (this.read(db,shop).held) db.prepare('INSERT OR REPLACE INTO publish_review VALUES(?,?)').run(shop,randomUUID());
    });
  }
  reviews() {
    const db=new DatabaseSync(this.file,{readOnly:true,timeout:2000});
    try { return db.prepare('SELECT shop,token FROM publish_review').all(); }
    finally { db.close(); }
  }
  reviewed(shop,token) {
    this.transaction(db=>db.prepare('DELETE FROM publish_review WHERE shop=? AND token=?').run(shop,token));
  }
  pause(shop) {
    return this.transaction(db=>{
      const day=shanghaiDate(this.now());
      db.prepare(`INSERT INTO fence VALUES(?,1,?,0,0) ON CONFLICT(shop) DO UPDATE SET
        generation=generation+1,day=excluded.day,confirmed=0,released=0`).run(shop,day);
      return this.read(db,shop).generation;
    });
  }
  confirmPause(shop,generation) {
    return this.transaction(db=>db.prepare('UPDATE fence SET confirmed=1 WHERE shop=? AND generation=?')
      .run(shop,generation).changes===1);
  }
  permit(shop,account,day,active,proof={}) {
    check(typeof shop==='string' && shop.trim() && day===shanghaiDate(this.now()),'开启许可店铺或日期无效');
    const first=this.status(shop);
    // Recovery is a new decision. Bind it to the pause generation observed
    // BEFORE the fresh fee/order read, never to a later pause.
    const recovery = first.confirmed && proof.source==='threshold_recovery' &&
      proof.generation===first.generation && proof.day===day &&
      [proof.cost,proof.orders,proof.threshold].every(v=>Number.isSafeInteger(v)&&v>=0) &&
      Number.isSafeInteger(proof.orders*proof.threshold) && proof.cost<proof.orders*proof.threshold;
    check(proof.generation===undefined || proof.generation===first.generation,'复核期间暂停状态已变化');
    check(!first.pending && (!first.held || recovery),'暂停保护或旧开启未决');
    const id=randomUUID();
    let closed=false, started=false, bound=null;
    const current=db=>{
      const state=this.read(db,shop);
      check(!closed && active() && day===shanghaiDate(this.now()) && (!state.held || recovery) &&
        state.generation===first.generation,'开启许可已撤销或跨日');
    };
    const permit={
      dispatch:(identity,view,plans,stage,retryAttempt=0)=>this.transaction(db=>{
        current(db);
        const found=String(identity?.pageAccountId||'');
        check(identity?.ok && found && (!account || String(account)===found) && (!bound || found===bound),'开启账户不一致或缺失');
        check(['全店托管','商品自选'].includes(view) && Array.isArray(plans) && plans.length &&
          plans.every(x=>typeof x==='string' && x.trim()) && ['click','confirm'].includes(stage),'派发目标不完整');
        if(!started) db.prepare("INSERT INTO flight VALUES(?,?,?,?,?,'pending',?)").run(id,shop,day,first.generation,found,this.now());
        else check(db.prepare("SELECT 1 FROM flight WHERE id=? AND status='pending'").get(id),'在途登记失效');
        // The executor only marks its existing, freshly rechecked second attempt.
        // Keep the original evidence. Never allow duplicate dispatch within either attempt.
        check(retryAttempt===0 || (retryAttempt===1 && view==='商品自选'),'无效开启重试');
        const prefix=retryAttempt ? 'retry-' : '';
        const recorded=db.prepare('SELECT 1 FROM dispatch WHERE id=? AND view=? AND plan=? AND stage=?');
        for(const plan of plans) {
          if(retryAttempt) check(recorded.get(id,view,plan,'click'),'缺少首次开启登记');
          if(stage==='confirm') check(recorded.get(id,view,plan,prefix+'click'),'缺少派发登记');
          check(!recorded.get(id,view,plan,prefix+stage),'该次开启已登记，禁止重复派发');
          db.prepare('INSERT INTO dispatch VALUES(?,?,?,?,?)').run(id,view,plan,prefix+stage,this.now());
        }
        bound=found;
        started=true;
      }),
      finish:result=>{
        if(closed) return false;
        try {
          if(!started) return !result?.targets?.length;
          if(!result?.allEnabledConfirmed || !result.finalVerify || !Array.isArray(result.finalVerify.confirmed)) return false;
          return this.transaction(db=>{
            current(db);
            const final=result.finalVerify;
            check(!final.scanError && !final.missing?.length && !final.unknown?.length && !final.stillClosed?.length,
              '终态清单存在缺失或未确认项');
            const seen=new Set(final.confirmed);
            const sent=db.prepare("SELECT view,plan FROM dispatch WHERE id=? AND stage='click'").all(id);
            check(sent.length>0 && sent.every(r=>seen.has(r.view+':'+r.plan)), '全量回读未覆盖全部派发目标');
            check(db.prepare("UPDATE flight SET status='observed_on' WHERE id=? AND status='pending'").run(id).changes===1,'登记已变化');
            db.prepare(`INSERT INTO fence VALUES(?,1,?,1,1) ON CONFLICT(shop) DO UPDATE SET
              generation=generation+1,released=1`).run(shop,day);
            return true;
          });
        } finally {closed=true;}
      }
    };
    permits.add(permit);
    return Object.freeze(permit);
  }
}
module.exports={EnableFlight,isPermit};

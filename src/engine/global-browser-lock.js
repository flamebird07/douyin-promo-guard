'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');

const directory = path.resolve(__dirname, '../../data');
const globalName = 'global-browser-op.lock';
const prefix = 'browser-resource-';

// Shop identity, account and work-copy aliases are independent exclusion keys.
// File names never contain the identifiers. Unscoped users exclude every key.
function keys(shop) {
  if (!shop?.id) return [globalName];
  const fields = [['id', shop.id], ['account', shop.accountId]];
  const cookie = value => {
    if (typeof value === 'string') fields.push(['cookie', value.trim().replace(/\.json$/i, '')]);
  };
  cookie(shop.cookieFile);
  if (Array.isArray(shop.cookieFiles)) shop.cookieFiles.forEach(cookie);
  if (Array.isArray(shop.accounts)) {
    for (const account of shop.accounts) {
      if (typeof account === 'string') cookie(account);
      else if (account) {
        cookie(account.cookieFile);
        fields.push(['account', account.accountId]);
      }
    }
  }
  const names = fields.filter(([,v]) => v != null && v !== '').map(([kind,v]) => {
    const normalized = String(v).normalize('NFC').trim().toLowerCase();
    return prefix + createHash('sha256').update(kind + ':' + normalized).digest('hex') + '.lock';
  });
  return [...new Set(names)].sort();

}

function createGlobalBrowserLock({ memoryOnly = false } = {}) {
  const claims = new Map();
  const memory = new Map();
  const file = name => path.join(directory,name);
  const exists = name => {
    if (memoryOnly) return memory.has(name);
    try { fs.lstatSync(file(name)); return true; }
    catch (err) { if (err.code === 'ENOENT') return false; throw err; }
  };
  const read = name => memoryOnly ? memory.get(name) : fs.readFileSync(file(name),'utf8');
  function remove(names,token) {
    if (!names.every(name => read(name) === token)) return false;
    for (const name of names) {
      if (memoryOnly) memory.delete(name);
      else fs.unlinkSync(file(name));
    }
    return true;
  }
  return {
    coversReads: true,
    acquire(shop) {
      const names = keys(shop);
      const token = JSON.stringify({ pid:process.pid, at:new Date().toISOString(), nonce:randomUUID() });
      const held = [];
      try {
        if (!memoryOnly) fs.mkdirSync(directory,{ recursive:true, mode:0o700 });
        for (const name of names) {
          if (memoryOnly) {
            if (memory.has(name)) throw Object.assign(Error('busy'),{code:'EEXIST'});
            memory.set(name,token);
          } else fs.writeFileSync(file(name),token,{flag:'wx',mode:0o600});
          held.push(name);
        }
        // Publish claims before checking the other class. Concurrent contenders
        // may both yield, but cannot both enter. No lock theft by age or PID.
        const conflict = names[0] === globalName
          ? (memoryOnly ? [...memory.keys()] : fs.readdirSync(directory)).some(n => n.startsWith(prefix))
          : exists(globalName);
        if (conflict) { remove(held,token); return {held:false}; }
        claims.set(token,held);
        return {held:true,token};
      } catch (err) {
        try { remove(held,token); } catch (_) { /* unknown ownership remains quarantined */ }
        return {held:false,error:err.code !== 'EEXIST'};
      }
    },
    release(token) {
      const held = claims.get(token);
      if (!held || !remove(held,token)) return false;
      claims.delete(token);
      return true;
    },
  };
}
module.exports = { createGlobalBrowserLock };

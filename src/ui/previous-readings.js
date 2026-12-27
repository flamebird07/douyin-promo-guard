'use strict';
// Display only. Never restore these fields into the monitor or a switch decision.
const fs = require('node:fs');
const path = require('node:path');
const { shanghaiDate } = require('../lib/time');

function select(row, now) {
  const day = shanghaiDate(now);
  const { id, name, businessDay, costCents, orders, costFetchedAt, ordersFetchedAt } = row;
  const success = row.readHistory?.lastSuccessAt;
  if (!id || businessDay !== day || row.displayError ||
      ![costCents, orders].every(n => Number.isSafeInteger(n) && n >= 0) ||
      ![costFetchedAt, ordersFetchedAt, success].every(t => typeof t === 'string' &&
        Date.parse(t) <= now && Date.parse(t) <= Date.parse(success) && shanghaiDate(Date.parse(t)) === day)) return null;
  const observed = row.observed || {state:row.adState, at:row.adStateObservedAt};
  const verified = ['on','off'].includes(observed.state) && typeof observed.at === 'string' &&
    Date.parse(observed.at) <= Date.parse(success) && Date.parse(success) - Date.parse(observed.at) <= 1000 &&
    shanghaiDate(Date.parse(observed.at)) === day;
  return { id, name, businessDay, costCents, orders, costFetchedAt, ordersFetchedAt,
    observed:verified ? {state:observed.state, at:observed.at} : null, readHistory:{lastSuccessAt:success} };
}

function previousReadings(dir) {
  const file = dir && path.join(dir, 'panel-previous.json');
  const previous = new Map();
  if (file) {
    try {
      for (const row of JSON.parse(fs.readFileSync(file,'utf8'))) {
        const item = select(row, Date.now());
        if (item) previous.set(item.id, item);
      }
    } catch { /* Optional on first start. */ }
  }
  return {
    attach(rows) {
      for (const row of rows) {
        const old = previous.get(row.id);
        if (!old || row.businessDay || row.costCents != null || row.orders != null ||
            old.name !== row.name || old.readHistory.lastSuccessAt !== row.readHistory?.lastSuccessAt) continue;
        const valid = select(old, Date.now());
        if (valid) row.previousReading = valid;
      }
    },
    save(rows) {
      if (!file) return;
      const tmp = file + '.' + process.pid + '.tmp';
      const data = rows.map(r => select(r, Date.now())).filter(Boolean);
      fs.writeFileSync(tmp, JSON.stringify(data), {flag:'wx',mode:0o600});
      fs.renameSync(tmp, file);
    }
  };
}
module.exports = {previousReadings, select};

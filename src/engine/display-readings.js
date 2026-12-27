'use strict';

const { shanghaiDate } = require('../lib/time');
const { centsToYuan } = require('../lib/money');
const { perOrderDisplayText, SPEND_FLOOR_CENTS } = require('./rules');

// Both adapters annotate their local wall-clock timestamps with a Chinese note.
function sourceTime(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return NaN;
  const text = value.split('（')[0].trim().replaceAll('/', '-').replace(' ', 'T');
  const ms = Date.parse(text + '+08:00');
  if (!Number.isFinite(ms)) return NaN;
  return new Date(ms + 28800000).toISOString().slice(0, 19) === text ? ms : NaN;
}

// Store only complete verified pairs. This projection never feeds the switch engine.
function publish(rt, { cost, orders, evaluation }, now) {
  now = now instanceof Date ? now.getTime() : now;
  const previous = rt.displayPair?.businessDate === cost?.businessDate ? rt.displayPair : null;
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime()) || !cost || !orders || orders.businessDate !== cost.businessDate ||
      ![cost.valueCents, orders.valueCount].every(v => Number.isSafeInteger(v) && v >= 0)) {
    rt.displayError = '读数或业务日异常，保留上次数据';
    return false;
  }
  const times = [cost.fetchedAt, orders.fetchedAt];
  const sources = [cost.pageUpdatedAt, orders.pageUpdatedAt].map(sourceTime);
  if (sources.some(ms => Number.isNaN(ms) || ms > now || (ms != null && shanghaiDate(ms) !== cost.businessDate)) ||
    cost.businessDate !== shanghaiDate(now) ||
    (previous?.costUpdatedAt && (sources[0] == null || sources[0] < sourceTime(previous.costUpdatedAt))) ||
    (previous?.ordersUpdatedAt && (sources[1] == null || sources[1] < sourceTime(previous.ordersUpdatedAt))) ||
    times.some((at, i) =>
      typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      shanghaiDate(Date.parse(at)) !== cost.businessDate || Date.parse(at) > now ||
      (previous && Date.parse(at) < Date.parse(i ? previous.ordersFetchedAt : previous.costFetchedAt)))) {
    rt.displayError = '读数时间异常，保留上次数据';
    return false;
  }
  rt.displayPair = {
    businessDate: cost.businessDate, costCents: cost.valueCents, orders: orders.valueCount,
    fetchedAt: cost.fetchedAt, costFetchedAt: cost.fetchedAt, ordersFetchedAt: orders.fetchedAt,
    costUpdatedAt: cost.pageUpdatedAt || null, ordersUpdatedAt: orders.pageUpdatedAt || null,
    costText: centsToYuan(cost.valueCents) + ' 元', rawCostText: cost.rawText, source: cost.source, ordersSource: orders.source,
    perOrderText: perOrderDisplayText(cost.valueCents, orders.valueCount),
    ...(evaluation ? {over:evaluation.over, pauseEligible:evaluation.pauseEligible, roiTooLow:evaluation.roiTooLow} : {}),
    spendProtected: cost.valueCents < SPEND_FLOOR_CENTS,
  };
  rt.displayError = null;
  return true;
}

function project(rt, now, minutes) {
  now = now instanceof Date ? now.getTime() : now;
  const today = shanghaiDate(now);
  const current = rt.lastData?.businessDate === today;
  const t = current && !(rt.displayError && !rt.displayPair) ? rt.lastData : null;
  const pair = rt.displayPair?.businessDate === today ? rt.displayPair : null;
  const changed = pair && (!t || t.costCents !== pair.costCents || t.orders !== pair.orders ||
    t.businessDate !== pair.businessDate || t.fetchedAt !== pair.costFetchedAt ||
    t.ordersFetchedAt !== pair.ordersFetchedAt || t.source !== pair.source || t.ordersSource !== pair.ordersSource ||
    t.costUpdatedAt !== pair.costUpdatedAt || t.ordersUpdatedAt !== pair.ordersUpdatedAt);
  // Balance is separately timestamped. Never attach an earlier decision to a new pair.
  const data = changed ? { ...pair, pageUpdatedAt: pair.costUpdatedAt,
    balanceCents: t?.balanceCents ?? null, balanceAt: t?.balanceAt ?? null,
    balanceStatus: t?.balanceStatus, balanceReason: t?.balanceReason,
    over: pair.over ?? null, pauseEligible: pair.pauseEligible ?? null, roiTooLow: pair.roiTooLow ?? null } : pair ? { ...t, ...pair } : t || null;
  const costFetchedAt = data?.costFetchedAt || data?.fetchedAt || null;
  const ordersFetchedAt = data?.ordersFetchedAt || null;
  const adAt = rt.adStateObservedAt || rt.adStateConfirmedAt || null;
  const stale = at => typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || Date.parse(at) > now ||
    shanghaiDate(Date.parse(at)) !== shanghaiDate(now) || now - Date.parse(at) >= minutes * 60000;
  const error = rt.displayError || null;
  const sourceStale = value => Number.isNaN(sourceTime(value)) || Number.isFinite(sourceTime(value)) &&
    stale(new Date(sourceTime(value)).toISOString());
  const costExpired = stale(costFetchedAt) || sourceStale(data?.costUpdatedAt);
  const ordersExpired = stale(ordersFetchedAt) || sourceStale(data?.ordersUpdatedAt);
  const costStale = !!error || costExpired;
  const ordersStale = !!error || ordersExpired;
  const ratioAsOf = [costFetchedAt, ordersFetchedAt].every(at => Number.isFinite(Date.parse(at))) ?
    (Date.parse(costFetchedAt) <= Date.parse(ordersFetchedAt) ? costFetchedAt : ordersFetchedAt) : null;
  return { data, fields: {
    businessDay: data?.businessDate || null,
    costSource: data?.source || null, ordersSource: data?.ordersSource || null,
    costFetchedAt, ordersFetchedAt, ratioAsOf, lastDataAt: ratioAsOf,
    costUpdatedAt: data?.costUpdatedAt || null, ordersUpdatedAt: data?.ordersUpdatedAt || null,
    costExpired, ordersExpired,
    costStale, ordersStale, ratioStale: costStale || ordersStale,
    adStale: stale(adAt) || !rt.lastAdState || rt.lastAdState === 'unknown' || !!rt.unconfirmedSwitch,
    displayError: error, balanceExpired: stale(data?.balanceAt),
  } };
}

// Read-only preview. Do not let a partial pair or an older source replace verified data.
function preview(cost, fields, now) {
  if (!cost || cost.businessDate !== shanghaiDate(now) || !Number.isSafeInteger(cost.costCents) || cost.costCents < 0) return null;
  const at = Date.parse(cost.fetchedAt);
  const source = sourceTime(cost.pageUpdatedAt);
  if (!Number.isFinite(at) || at > now || shanghaiDate(at) !== cost.businessDate ||
      (fields.costFetchedAt && at <= Date.parse(fields.costFetchedAt)) ||
      (source !== null && (!Number.isFinite(source) || source > now || shanghaiDate(source) !== cost.businessDate)) ||
      (fields.costUpdatedAt && (source === null || source < sourceTime(fields.costUpdatedAt)))) return null;
  return {costCents:cost.costCents, fetchedAt:cost.fetchedAt};
}
module.exports = { publish, project, sourceTime, preview };

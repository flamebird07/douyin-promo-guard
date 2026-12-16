'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRealDrivers } = require('./run-plans.cjs');

test('scheduled draft stops at the next safe checkpoint after 30 minutes without touching the page', async () => {
  let now = 500, accesses = 0;
  const d = createRealDrivers({
    dayState: {}, publishedIds: new Set(), attemptedSet: new Set(), hints: {},
    monotonicNow: () => now, assertPreparationDay() {},
    page: { evaluate() { accesses++; throw new Error('unexpected page operation'); } },
  });
  now += 30 * 60 * 1000;
  for (const op of [d.browseProducts, d.bindAccountsToAll, d.configurePlan])
    await assert.rejects(op({}), /scheduled-preparation-time-limit/);
  assert.equal(accesses, 0);
});

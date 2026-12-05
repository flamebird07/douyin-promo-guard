'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const rp = require('./run-plans.cjs');
const wf = require('./plan-workflow.cjs');
const shopProfile = require('./shop-profile.cjs');
const { createDailyRunner } = require('./daily-plan-runner.cjs');
const schedulerModule = require('../integrations/bill-manager/promo-plan-scheduler');

const date = '2026-11-30';
const now = Date.parse(date + 'T10:00:00+08:00');
const name = '隔离发布验证店';
const accountId = '1888999900001234';
const productIds = Array.from({ length: 4 }, (_, i) => String(440011112220000 + i));
const boundAccounts = ['91910109'];
const policy = { enabled: true, autoConfirm: true, plansPerShopPerDay: 2, dailyBudget: 300 };
const shop = { id: 'offline', name, accountId, targetRoi: 15, boundAccounts, cookieFile: 'offline' };
const configured = { ready: true, config: { login: {}, shops: [shop] } };

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

async function run(mode, { ledger = 'two-tables' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-scheduled-closure-'));
  const projectRoot = path.resolve(__dirname, '..');
  const savedPrepare = wf.preparePlan;
  const readAccount = () => {};
  let returned;
  let preparationCalls = 0;
  let publishGateCalls = 0;
  let actualDispatches = 0;
  let stateAtGate = null;
  let failNextStateWrite = false;
  const originalRead = fs.readFileSync;
  const originalRename = fs.renameSync;
  const priorPlans = ledger === 'missing' ? 0 : 1;
  const planNumber = priorPlans + 1;
  try {
    const paths = shopProfile.shopStatePaths({ shop: name, accountId }, root, { legacy: false });
    const attemptsContents = () => fs.existsSync(paths.attemptsFile) ? fs.readFileSync(paths.attemptsFile, 'utf8') : null;
    const first = {
      planNumber: 1,
      businessDate: date,
      runId: 'plan-scheduler-' + date + '-0000000000000001',
      manifestHash: 'a'.repeat(64),
      status: 'success',
      at: new Date(now - 60_000).toISOString(),
    };
    if (priorPlans) {
      const attempts = { consumed: { 'synthetic-first': first } };
      if (ledger !== 'initial-only') attempts.finalConsumed = { 'synthetic-first': first };
      if (ledger === 'three-tables') attempts.reopenConsumed = {};
      writeJson(paths.attemptsFile, attempts);
    }
    writeJson(paths.stateFile, {
      ...wf.newDayState(date),
      plans: priorPlans ? [{ planNumber: 1, status: 'success', planId: '1888999900001235', manifestHash: first.manifestHash }] : [],
    });
    writeJson(paths.publishedFile, {
      publishedIds: [],
      plans: priorPlans ? [{ planId: '1888999900001235', date }] : [],
    });
    if (mode === 'historical-unknown') {
      const oldDate = '2026-11-28';
      const old = { ...wf.newDayState(oldDate), active: {
        status: 'publish-unknown', planNumber: 2, frozen: { businessDate: oldDate },
        reason: 'publication-consume-missing:dispatch-or-ledger-unknown:synthetic legacy state',
      } };
      writeJson(paths.stateFile, old);
    }
    const initialState = fs.readFileSync(paths.stateFile, 'utf8');
    const initialAttempts = attemptsContents();
    wf.preparePlan = async args => {
      preparationCalls++;
      assert.equal(args.planNumber, planNumber);
      const frozen = {
        planNumber: args.planNumber, accountId, businessDate: date, runId: args.runId,
        planName: date + '_离线_' + planNumber, confirmationId: 'synthetic-target', nonce: 'synthetic-nonce',
        productIds, productsPerPlan: productIds.length, roi: 15, dailyBudget: 300,
        commissionIncluded: true, directPay: false, boundAccounts,
      };
      frozen.manifestHash = wf.manifestHash(frozen);
      return { status: 'ready-awaiting-confirmation', frozen };
    };
    const prefix = 'scheduled-refusal: synthetic authorization gate';
    const driver = {
      readExistingPlanIds: async () => [],
      observe: async () => ({ observation: 'synthetic-observation', creation: { visibleDialogCount: 0 } }),
      evaluate: async () => { actualDispatches++; throw new Error('unexpected synthetic click'); },
      saveCookies: async () => ({ status: 'skipped' }),
    };
    async function invoke(business, opts) {
      returned = await rp.runScheduledPlan(
        { ...business, boundAccounts, productsPerPlan: productIds.length },
        {
          ...opts, loadConfig: () => configured, projectRoot, stateRoot: root, businessDate: date,
          nowMs: () => now, planNumber, plansPerShopPerDay: 2,
          autoConfirm: true, dailyBudget: 300, policy, policyProvider: () => policy,
          readAccountInPage: readAccount,
          readAccount,
          openShop: async () => ({
            browser: {}, context: { addInitScript: async () => {} },
            target: { evaluate: async fn => fn === readAccount ? { accountId } : { clicked: true } },
          }),
          readers: { readChengfangAccountInPage: readAccount, clickChengfangSubTab: () => () => {}, closeBrowser: async () => {} },
          driversFactory: () => driver,
          runPublishGate: async () => {
            publishGateCalls++;
            if (mode === 'target-key') {
              const record = readJson(paths.attemptsFile);
              record.reopenConsumed = { 'synthetic-target': null };
              writeJson(paths.attemptsFile, record);
            }
            if (mode === 'invalid-reopen-table' || mode === 'invalid-final-table') {
              const record = readJson(paths.attemptsFile);
              if (mode === 'invalid-reopen-table') record.reopenConsumed = [];
              else record.finalConsumed = null;
              writeJson(paths.attemptsFile, record);
            }
            if (mode === 'missing-required-table') {
              const record = readJson(paths.attemptsFile);
              delete record.consumed;
              writeJson(paths.attemptsFile, record);
            }
            if (mode === 'invalid-json') fs.writeFileSync(paths.attemptsFile, '{');
            if (mode === 'active-drift') {
              const record = readJson(paths.stateFile);
              record.active.frozen.confirmationId = 'different-frozen-identity';
              writeJson(paths.stateFile, record);
            }
            stateAtGate = fs.readFileSync(paths.stateFile, 'utf8');
            if (mode === 'unreadable-ledger') {
              fs.readFileSync = (file, ...args) => {
                if (file === paths.attemptsFile) throw Object.assign(new Error('synthetic ledger EIO'), { code: 'EIO' });
                return originalRead(file, ...args);
              };
            }
            if (mode === 'ledger-changed-before-close') {
              fs.readFileSync = (file, ...args) => {
                if (file === paths.stateFile) {
                  fs.readFileSync = originalRead;
                  const record = readJson(paths.attemptsFile);
                  record.reopenConsumed = { 'synthetic-target': { ...first, planNumber } };
                  writeJson(paths.attemptsFile, record);
                }
                return originalRead(file, ...args);
              };
            }
            if (mode === 'write-error') failNextStateWrite = true;
            if (mode === 'uncertain-dispatch') actualDispatches++;
            const error = new Error(prefix);
            if (mode !== 'uncertain-dispatch') {
              error.publicationPreConsume = true;
              error.publicationStage = 'synthetic-authorization-before-consume';
            }
            throw error;
          },
        },
      );
      return returned;
    }
    fs.renameSync = (source, dest) => {
      if (mode === 'write-error' && failNextStateWrite && dest === paths.stateFile) throw Object.assign(new Error('synthetic state EIO'), { code: 'EIO' });
      return originalRename(source, dest);
    };
    const configFile = path.join(root, 'runner.json');
    const dataDir = path.join(root, 'runner-data');
    writeJson(configFile, {
      ...policy, time: '08:00', timezone: 'Asia/Shanghai', adapterRoot: projectRoot, stateRoot: root,
      login: { cookieWorkDir: root, cookieSourceDir: root }, shops: [shop],
    });
    if (priorPlans) {
      writeJson(path.join(dataDir, 'ledger.json'), { version: 1, days: { [date]: { shops: { [shop.id]: {
        status: 'partial', plans: 1, entries: { '1': { planNumber: 1, status: 'success' } },
      } } } } });
    }
    const runner = createDailyRunner({
      configFile, dataDir, schedulerModule, nowMs: () => now,
      deps: { runPlan: invoke, readDaySuccess: () => priorPlans, discoverAccount: () => accountId },
    });
    await runner.tick();
    fs.readFileSync = originalRead;
    await runner.tick();
    const state = readJson(paths.stateFile);
    const entry = readJson(path.join(dataDir, 'ledger.json')).days[date].shops[shop.id];
    return {
      mode, publisherResult: returned?.status, reason: returned?.reason,
      activeStatus: state.active?.status, priorSuccess: state.plans?.[0]?.status,
      closureFacts: state.preparationClosureFacts?.length || 0,
      schedulerStatus: entry.status, schedulerEntry: entry.entries?.[String(planNumber)]?.status,
      retryAttempts: entry.retry?.attempts || 0, retryAt: entry.retry?.nextAt, publishGateCalls, actualDispatches,
      preparationCalls, gateStatePreserved: stateAtGate != null && fs.readFileSync(paths.stateFile, 'utf8') === stateAtGate, stateUnchanged: fs.readFileSync(paths.stateFile, 'utf8') === initialState, attemptsUnchanged: attemptsContents() === initialAttempts,
    };
  } finally {
    wf.preparePlan = savedPrepare;
    fs.readFileSync = originalRead;
    fs.renameSync = originalRename;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

for (const ledger of ['two-tables', 'missing', 'initial-only', 'three-tables']) {
  test(`known pre-consume refusal with ${ledger} ledger stops and backs off without consuming`, async () => {
    const got = await run('strict-no-consume', { ledger });
    assert.equal(got.publishGateCalls, 1);
    assert.equal(got.actualDispatches, 0);
    assert.equal(got.publisherResult, 'preparation-stopped', got.reason);
    assert.equal(got.activeStatus, 'preparation-stopped');
    assert.equal(got.closureFacts, 1);
    assert.equal(got.schedulerStatus, 'unsubmitted');
    assert.equal(got.schedulerEntry, 'preparation-stopped');
    assert.equal(got.retryAttempts, 1);
    assert.ok(Date.parse(got.retryAt) > now);
    assert.equal(got.priorSuccess, ledger === 'missing' ? undefined : 'success');
    assert.equal(got.attemptsUnchanged, true);
  });
}

for (const mode of ['invalid-reopen-table', 'invalid-final-table', 'missing-required-table', 'invalid-json', 'unreadable-ledger']) {
  test(`${mode} cannot prove zero consumption`, async () => {
    const got = await run(mode);
    assert.equal(got.publisherResult, 'unknown');
    assert.match(got.reason, /precondition-proof-unavailable/);
    assert.equal(got.closureFacts, 0);
    assert.equal(got.gateStatePreserved, true);
    assert.equal(got.publishGateCalls, 1);
    assert.equal(got.actualDispatches, 0);
  });
}

test('a consumption record found during the locked closure recheck preserves the ready state', async () => {
  const got = await run('ledger-changed-before-close');
  assert.equal(got.publisherResult, 'unknown');
  assert.match(got.reason, /policy-cancel-close-recheck-failed:reopenConsumed-consumption-for-confirmation/);
  assert.equal(got.activeStatus, 'ready-awaiting-confirmation');
  assert.equal(got.closureFacts, 0);
  assert.equal(got.gateStatePreserved, true);
  assert.equal(got.attemptsUnchanged, false);
  assert.equal(got.actualDispatches, 0);
});

test('existing target key including null preserves the original record', async () => {
  const got = await run('target-key');
  assert.equal(got.publisherResult, 'unknown');
  assert.equal(got.closureFacts, 0);
  assert.equal(got.schedulerStatus, 'unknown');
  assert.equal(got.retryAttempts, 0);
  assert.equal(got.priorSuccess, 'success');
  assert.equal(got.publishGateCalls, 1);
  assert.equal(got.actualDispatches, 0);
  assert.equal(got.gateStatePreserved, true);
});

test('active drift preserves disk and does not overwrite', async () => {
  const got = await run('active-drift');
  assert.equal(got.publisherResult, 'unknown');
  assert.match(got.reason, /policy-cancel-close-recheck-failed|policy-cancel-close-binding-mismatch/);
  assert.equal(got.closureFacts, 0);
  assert.equal(got.schedulerStatus, 'unknown');
  assert.equal(got.retryAttempts, 0);
  assert.equal(got.priorSuccess, 'success');
  assert.equal(got.publishGateCalls, 1);
  assert.equal(got.actualDispatches, 0);
  assert.equal(got.gateStatePreserved, true);
});

test('write EIO preserves the original record', async () => {
  const got = await run('write-error');
  assert.equal(got.publisherResult, 'unknown');
  assert.match(got.reason, /persist-error:synthetic state EIO/);
  assert.equal(got.closureFacts, 0);
  assert.equal(got.schedulerStatus, 'unknown');
  assert.equal(got.retryAttempts, 0);
  assert.equal(got.priorSuccess, 'success');
  assert.equal(got.publishGateCalls, 1);
  assert.equal(got.actualDispatches, 0);
  assert.equal(got.gateStatePreserved, true);
});

test('dispatch outcome unknown stays stopped and never replays', async () => {
  const got = await run('uncertain-dispatch');
  assert.equal(got.publisherResult, 'unknown');
  assert.equal(got.closureFacts, 0);
  assert.equal(got.schedulerStatus, 'unknown');
  assert.equal(got.retryAttempts, 0);
  assert.equal(got.publishGateCalls, 1);
  assert.equal(got.actualDispatches, 1);
});

test('historical publish-unknown does not auto-unlock', async () => {
  const got = await run('historical-unknown');
  assert.equal(got.publisherResult, 'blocked');
  assert.equal(got.reason, 'read-only-recovery-required');
  assert.equal(got.preparationCalls, 0);
  assert.equal(got.publishGateCalls, 0);
  assert.equal(got.stateUnchanged, true);
});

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

async function run(mode) {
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
  const originalRename = fs.renameSync;
  try {
    const paths = shopProfile.shopStatePaths({ shop: name, accountId }, root, { legacy: false });
    const first = {
      planNumber: 1,
      businessDate: date,
      runId: 'plan-scheduler-' + date + '-0000000000000001',
      manifestHash: 'a'.repeat(64),
      status: 'success',
      at: new Date(now - 60_000).toISOString(),
    };
    writeJson(paths.attemptsFile, {
      consumed: { 'synthetic-first': first },
      finalConsumed: { 'synthetic-first': first },
      reopenConsumed: {},
    });
    writeJson(paths.stateFile, {
      ...wf.newDayState(date),
      plans: [{ planNumber: 1, status: 'success', planId: '1888999900001235', manifestHash: first.manifestHash }],
    });
    writeJson(paths.publishedFile, {
      publishedIds: [],
      plans: [{ planId: '1888999900001235', date }],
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
    const initialAttempts = fs.readFileSync(paths.attemptsFile, 'utf8');
    wf.preparePlan = async args => {
      preparationCalls++;
      assert.equal(args.planNumber, 2);
      const frozen = {
        planNumber: args.planNumber, accountId, businessDate: date, runId: args.runId,
        planName: date + '_离线_2', confirmationId: 'synthetic-second', nonce: 'synthetic-nonce',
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
      assert.equal(business.productsPerPlan, productIds.length);
      if (mode === 'product-count-drift') {
        writeJson(configFile, { ...readJson(configFile), productsPerPlan: productIds.length + 1 });
      }
      returned = await rp.runScheduledPlan(
        { ...business, boundAccounts },
        {
          ...opts, loadConfig: () => configured, projectRoot, stateRoot: root, businessDate: date,
          nowMs: () => now, planNumber: 2, plansPerShopPerDay: 2,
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
              record.reopenConsumed['synthetic-second'] = null;
              writeJson(paths.attemptsFile, record);
            }
            if (mode === 'active-drift') {
              const record = readJson(paths.stateFile);
              record.active.frozen.confirmationId = 'different-frozen-identity';
              writeJson(paths.stateFile, record);
            }
            stateAtGate = fs.readFileSync(paths.stateFile, 'utf8');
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
      ...policy, productsPerPlan: productIds.length, time: '08:00', timezone: 'Asia/Shanghai', adapterRoot: projectRoot, stateRoot: root,
      login: { cookieWorkDir: root, cookieSourceDir: root }, shops: [shop],
    });
    writeJson(path.join(dataDir, 'ledger.json'), { version: 1, days: { [date]: { shops: { [shop.id]: {
      status: 'partial', plans: 1, entries: { '1': { planNumber: 1, status: 'success' } },
    } } } } });
    const runner = createDailyRunner({
      configFile, dataDir, schedulerModule, nowMs: () => now,
      deps: { runPlan: invoke, readDaySuccess: () => 1, discoverAccount: () => accountId },
    });
    await runner.tick();
    await runner.tick();
    const state = readJson(paths.stateFile);
    const entry = readJson(path.join(dataDir, 'ledger.json')).days[date].shops[shop.id];
    return {
      mode, publisherResult: returned?.status, reason: returned?.reason,
      activeStatus: state.active?.status, priorSuccess: state.plans?.[0]?.status,
      closureFacts: state.preparationClosureFacts?.length || 0,
      schedulerStatus: entry.status, schedulerEntry: entry.entries?.['2']?.status,
      retryAttempts: entry.retry?.attempts || 0, publishGateCalls, actualDispatches,
      preparationCalls, gateStatePreserved: stateAtGate != null && fs.readFileSync(paths.stateFile, 'utf8') === stateAtGate, stateUnchanged: fs.readFileSync(paths.stateFile, 'utf8') === initialState, attemptsUnchanged: fs.readFileSync(paths.attemptsFile, 'utf8') === initialAttempts,
    };
  } finally {
    wf.preparePlan = savedPrepare;
    fs.renameSync = originalRename;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('known pre-consume refusal: zero click, published first copy and ledger unchanged, new entry stops and backs off', async () => {
  const got = await run('strict-no-consume');
  assert.equal(got.publisherResult, 'preparation-stopped');
  assert.equal(got.activeStatus, 'preparation-stopped');
  assert.equal(got.closureFacts, 1);
  assert.equal(got.schedulerStatus, 'unsubmitted');
  assert.equal(got.retryAttempts, 1);
  assert.equal(got.priorSuccess, 'success');
  assert.equal(got.publishGateCalls, 1);
  assert.equal(got.actualDispatches, 0);
  assert.equal(got.attemptsUnchanged, true);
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

test('a product count change after dispatch stops before the publish gate', async () => {
  const got = await run('product-count-drift');
  assert.equal(got.publishGateCalls, 0);
  assert.equal(got.actualDispatches, 0);
  assert.equal(got.attemptsUnchanged, true);
  assert.equal(got.priorSuccess, 'success');
  assert.match(got.reason, /shop-products-per-plan-drift/);
});

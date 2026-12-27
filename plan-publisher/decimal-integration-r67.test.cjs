'use strict';
// R67 decimal-integration tests. Pure DI, no fs/network/browser.
// Exercises the ACTUAL rp.createRealDrivers().configurePlan against a fake page that
// dispatches on the REAL exported in-page function identities (guard.pageObserve,
// guard.actionApply, rp.creationPlanNameInPage, ...), plus the ACTUAL
// rp.buildScheduledPreparationDiagnostic sanitizer. Fake fills record only and never
// mutate observed state; the fake page has no UI and never receives a publish click.
const assert = require('assert');
const Module = require('module');
const path = require('path');
const stubPath = path.resolve(__dirname, 'confirmation-ui.cjs');
if (!Module._cache[stubPath]) {
  const m = new Module(stubPath, module);
  m.filename = stubPath;
  m.loaded = true;
  m.exports = { createConfirmationServer: () => ({ listen() {}, close() {} }) };
  Module._cache[stubPath] = m;
}
const rp = require('./run-plans.cjs');
const guard = require('./direct-draft-controller.cjs');

const ACCOUNT = '1710242295996424';
const BUSINESS_DATE = '2026-10-12';

function makeFakePage(stateOver) {
  const state = Object.assign({
    accountId: ACCOUNT, mainTableUnique: true,
    commissionChecked: true, optionalDirectPayChecked: false,
    roi: '15.00', budget: '300', planName: null,
    nameDrift: false,
  }, stateOver || {});
  const calls = { fills: [], commissionFix: 0, directPayFix: 0, guidance: 0, nameWrites: [], publishClicks: 0, observes: 0 };
  const page = {
    evaluate: async (fn, arg) => {
      if (fn === require('./suggested-roi.cjs').suggestedRoiInPage) return state.suggestion;
      if (fn === require('./roi-period.cjs').roiPeriodInPage) return '24h';
      if (fn === guard.pageObserve) {
        calls.observes++;
        return {
          observation: 'obs-' + calls.observes,
          creation: {
            accountId: state.accountId, mainTableUnique: state.mainTableUnique,
            roi: state.roi, budget: state.budget,
            commissionChecked: state.commissionChecked,
            optionalDirectPayChecked: state.optionalDirectPayChecked,
            planName: state.planName,
          },
          elements: [
            { index: 0, value: state.roi, fillField: { recognized: true, kind: 'roi' } },
            { index: 1, value: state.budget, fillField: { recognized: true, kind: 'budget' } },
          ],
        };
      }
      if (fn === rp.guidanceActionInPage) { calls.guidance++; return { present: false, unknown: null, roots: [] }; }
      if (fn === rp.ensureCommissionInPage) { calls.commissionFix++; return { fixed: true }; }
      if (fn === rp.ensureDirectPayOffInPage) { calls.directPayFix++; return { fixed: true }; }
      if (fn === rp.creationPlanNameInPage) {
        calls.nameWrites.push(arg);
        state.planName = state.nameDrift ? '创建计划2026-10-12_00:00' : arg;
        return { set: true };
      }
      if (fn === guard.actionApply) {
        if (arg && arg.op === 'publish-plan') { calls.publishClicks++; throw new Error('r67-fake-page-received-publish-click'); }
        if (state.apply && arg.kind === 'roi') state.roi = arg.value;
        calls.fills.push({ kind: arg.kind, value: arg.value, index: arg.index, observation: arg.observation });
        return { filled: true, field: arg.kind };
      }
      throw new Error('r67-unexpected-evaluate-target');
    },
  };
  return { page, state, calls };
}

function makeDriver(page, bizOver, settingsReadbackSettleMs = 20) {
  return rp.createRealDrivers({
    page, managerPage: page, context: {}, dayState: {}, persist: async () => {},
    publishedIds: new Set(), attemptedSet: new Set(), hints: {},
    accountId: ACCOUNT,
    business: Object.assign({ shop: 'R67TEST', accountId: ACCOUNT, roi: 15, dailyBudget: 300 }, bizOver || {}),
    boundAccounts: ['79863866', '9zmao_fushi'], productsPerPlan: 30,
    creationUrl: 'https://qianchuan.jinritemai.com/uni-creation/overall-product-multi?aavid=' + ACCOUNT,
    opened: {}, projectRoot: __dirname, planNumber: 1, runId: 'r67-offline',
    settingsReadbackSettleMs, useSuggestedRoi:bizOver?.useSuggestedRoi, suggestionTimeoutMs:1200,
  });
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('平台建议 ROI 独立于跑动目标，读取失败禁止填入目标价', async () => {
  for (const suggestion of [4.67, 6.8, 12.5, null]) {
    const {page,calls}=makeFakePage({roi:'',suggestion,apply:true});
    const result=await makeDriver(page,{roi:10.5,useSuggestedRoi:true}).configurePlan({businessDate:BUSINESS_DATE});
    assert.equal(result.ok, suggestion!==null);
    assert.deepEqual(calls.fills.map(f=>f.value),suggestion===null ? [] : [String(suggestion)]);
    if (suggestion===null) assert.equal(result.reason,'platform-suggested-roi-unavailable');
    else assert.equal(result.suggestedRoi,suggestion);
  }
});

// ── A: decimal-canonical fill-skip + settings match through the REAL helper ──
test('A1 roi 15.00 / budget 300 succeeds with ZERO extra fills (decimal canonical, not Number)', async () => {
  const { page, calls, state } = makeFakePage({ roi: '15.00', budget: '300' });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.deepStrictEqual(calls.fills, [], 'equivalent 15.00/300 must not trigger any fill');
  assert.match(result.planName, new RegExp('^' + BUSINESS_DATE + '_千川乘方_\\d{2}:\\d{2}:\\d{2}$'), 'name generated by the real shanghaiPlanName path');
  assert.strictEqual(state.planName, result.planName);
  assert.deepStrictEqual(calls.nameWrites, [result.planName]);
  assert.strictEqual(calls.publishClicks, 0);
});

test('A2 roi 15.00 / budget 300.00 succeeds with zero fills', async () => {
  const { page, calls } = makeFakePage({ roi: '15.00', budget: '300.00' });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.deepStrictEqual(calls.fills, []);
  assert.strictEqual(calls.publishClicks, 0);
});

test('A3 custom business 13.5/450 matches page 13.50/450.00 with zero fills', async () => {
  const { page, calls } = makeFakePage({ roi: '13.50', budget: '450.00' });
  const result = await makeDriver(page, { roi: 13.5, dailyBudget: 450 }).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.deepStrictEqual(calls.fills, []);
  assert.strictEqual(calls.publishClicks, 0);
});

// ── B: honest stops preserved for real differences and traps ─────────────────
test('B1 real different 14.99 still stops (fill attempted, readback mismatch, zero publish)', async () => {
  const { page, calls } = makeFakePage({ roi: '14.99' });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'plan-settings-readback-mismatch');
  assert.strictEqual(calls.fills.length, 1, 'a roi fill must have been attempted');
  assert.strictEqual(calls.fills[0].kind, 'roi');
  assert.strictEqual(result.observed.roi, '14.99');
  assert.strictEqual(calls.publishClicks, 0);
});

test('B2 rounding trap 15.00000000000000001 is NOT treated equal and still stops', async () => {
  const { page, calls } = makeFakePage({ roi: '15.00000000000000001' });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'plan-settings-readback-mismatch');
  assert.strictEqual(calls.fills.length, 1);
  assert.strictEqual(calls.publishClicks, 0);
});

test('B3 exponent junk roi 1E+2 still stops', async () => {
  const { page } = makeFakePage({ roi: '1E+2' });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'plan-settings-readback-mismatch');
});

test('B4 blank roi still stops (never equal to configured)', async () => {
  const { page } = makeFakePage({ roi: '' });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'plan-settings-readback-mismatch');
});

// ── C: identity / uniqueness / toggle guards unchanged ───────────────────────
test('C1 foreign account stops at first observation with zero fills and zero publish', async () => {
  const { page, calls } = makeFakePage({ accountId: '9999999999999999' });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'creation-settings-observation-incomplete');
  assert.deepStrictEqual(calls.fills, []);
  assert.strictEqual(calls.publishClicks, 0);
});

test('C2 mainTableUnique lost stops with zero publish', async () => {
  const { page, calls } = makeFakePage({ mainTableUnique: false });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'creation-settings-observation-incomplete');
  assert.strictEqual(calls.publishClicks, 0);
});

test('C3 commission left false (fix is a no-op fake) never reaches ready', async () => {
  const { page, calls } = makeFakePage({ commissionChecked: false });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'commission-or-direct-pay-state-unknown');
  assert.strictEqual(calls.commissionFix, 1);
  assert.deepStrictEqual(calls.fills, []);
  assert.strictEqual(calls.publishClicks, 0);
});

test('C4 direct-pay left true never reaches ready', async () => {
  const { page, calls } = makeFakePage({ optionalDirectPayChecked: true });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'commission-or-direct-pay-state-unknown');
  assert.strictEqual(calls.directPayFix, 1);
  assert.strictEqual(calls.publishClicks, 0);
});

test('settings remount settles in the same draft and persistent ambiguity stops before filling', async () => {
  for (const transient of [true, false]) {
    const { page, calls } = makeFakePage();
    const evaluate = page.evaluate;
    let ambiguousReads = 0;
    page.evaluate = async (fn, arg) => {
      const result = await evaluate(fn, arg);
      if (fn === guard.pageObserve && calls.observes >= 3 && (!transient || ambiguousReads === 0)) {
        result.elements.push({ ...result.elements[0], index: 2 });
        ambiguousReads++;
      }
      return result;
    };
    const result = await makeDriver(page, {}, transient ? 2000 : 20).configurePlan({ businessDate: BUSINESS_DATE });
    assert.strictEqual(result.ok, transient);
    if (!transient) assert.strictEqual(result.reason, 'roi-budget-fields-not-unique');
    assert.deepStrictEqual(calls.fills, []);
    assert.strictEqual(calls.nameWrites.length, transient ? 1 : 0);
  }
});

test('C5 wrong budget stops with budget-kind fill attempted', async () => {
  const { page, calls } = makeFakePage({ budget: '299' });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'plan-settings-readback-mismatch');
  assert.strictEqual(calls.fills.length, 1);
  assert.strictEqual(calls.fills[0].kind, 'budget');
  assert.strictEqual(calls.publishClicks, 0);
});

test('C6 plan-name drift on the page never matches settings', async () => {
  const { page, calls } = makeFakePage({ nameDrift: true });
  const result = await makeDriver(page).configurePlan({ businessDate: BUSINESS_DATE });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'plan-settings-readback-mismatch');
  assert.strictEqual(result.expected.planName, calls.nameWrites[0]);
  assert.strictEqual(result.observed.planName, '创建计划2026-10-12_00:00');
  assert.strictEqual(calls.publishClicks, 0);
});

// ── D: buildScheduledPreparationDiagnostic reason/stage whitelist ────────────
function freezePrep(overrides) {
  return Object.assign({ stage: 'plan-settings', reason: 'plan-settings-readback-mismatch' }, overrides || {});
}

test('D1 known reason codes are retained verbatim', () => {
  const p1 = rp.buildScheduledPreparationDiagnostic(freezePrep());
  assert.strictEqual(p1.reason, 'plan-settings-readback-mismatch');
  const p2 = rp.buildScheduledPreparationDiagnostic(freezePrep({ stage: 'account-binding', reason: 'account-drawer-footer-row-state-conflict' }));
  assert.strictEqual(p2.reason, 'account-drawer-footer-row-state-conflict');
});

test('D2 cookie-like reason string is sanitized, secret never crosses', () => {
  const packet = rp.buildScheduledPreparationDiagnostic(freezePrep({ reason: 'sessionid=FAKE_SECRET; passport=FAKE_TOKEN_ABC' }));
  assert.strictEqual(packet.reason, 'other-preparation-stop');
  const serialized = JSON.stringify(packet);
  assert.strictEqual(serialized.includes('FAKE_SECRET'), false);
  assert.strictEqual(serialized.includes('FAKE_TOKEN'), false);
});

test('D3 URL-with-token reason is sanitized regardless of length', () => {
  const packet = rp.buildScheduledPreparationDiagnostic(freezePrep({ reason: 'https://evil.example/x?token=FAKE' }));
  assert.strictEqual(packet.reason, 'other-preparation-stop');
  assert.strictEqual(JSON.stringify(packet).includes('evil.example'), false);
});

test('D4 96-char path-like reason is no longer copied', () => {
  const long = 'C:\\Users\\secret\\cookie-store-'.padEnd(96, 'x');
  const packet = rp.buildScheduledPreparationDiagnostic(freezePrep({ reason: long }));
  assert.strictEqual(packet.reason, 'other-preparation-stop');
  assert.strictEqual(JSON.stringify(packet).includes('secret'), false);
});

test('D5 non-string / empty reasons map to null', () => {
  assert.strictEqual(rp.buildScheduledPreparationDiagnostic(freezePrep({ reason: undefined })).reason, null);
  assert.strictEqual(rp.buildScheduledPreparationDiagnostic(freezePrep({ reason: 42 })).reason, null);
  assert.strictEqual(rp.buildScheduledPreparationDiagnostic(freezePrep({ reason: '' })).reason, null);
});

test('D6 stage is a closed enum; unknown or free-text stage maps to null, known stages pass', () => {
  assert.strictEqual(rp.buildScheduledPreparationDiagnostic(freezePrep({ stage: 'totally-made-up-stage' })).stage, null);
  assert.strictEqual(rp.buildScheduledPreparationDiagnostic(freezePrep({ stage: 'a-b'.repeat(20) })).stage, null);
  for (const s of ['driver-contract', 'state-recovery', 'creation-header', 'selection', 'selection-incomplete',
    'account-binding', 'account-rebinding', 'readiness', 'readiness-after-repair', 'plan-settings']) {
    assert.strictEqual(rp.buildScheduledPreparationDiagnostic(freezePrep({ stage: s })).stage, s);
  }
});

test('D7 settings diag whitelist carry-through is unchanged', () => {
  const packet = rp.buildScheduledPreparationDiagnostic(freezePrep({
    settingsDiag: {
      expected: { roi: 15, budget: 300, commissionChecked: true, optionalDirectPayChecked: false, planName: '创建计划2026-10-12_12:42' },
      observed: { roi: '15.00', budget: '300', commissionChecked: true, optionalDirectPayChecked: false, planName: '创建计划2026-10-12_12:42' },
    },
  }));
  assert.deepStrictEqual(packet.settings.expected, { roi: 15, budget: 300, commissionChecked: true, optionalDirectPayChecked: false, planName: '创建计划2026-10-12_12:42' });
  assert.deepStrictEqual(packet.settings.observed, { roi: '15.00', budget: '300', commissionChecked: true, optionalDirectPayChecked: false, planName: '创建计划2026-10-12_12:42' });
});

test('D8 the input prep object is never mutated', () => {
  const prep = freezePrep({ reason: 'sessionid=FAKE_SECRET', businessDate: '2026-10-12' });
  const before = JSON.parse(JSON.stringify(prep));
  rp.buildScheduledPreparationDiagnostic(prep);
  assert.deepStrictEqual(prep, before, 'public prep.reason and shape must stay verbatim');
});

// ── runner (synchronous assertions, no I/O) ──────────────────────────────────
(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); process.stdout.write('ok  ' + t.name + '\n'); }
    catch (error) { failed++; process.stdout.write('FAIL ' + t.name + '\n     ' + (error && error.message) + '\n'); }
  }
  process.stdout.write('\n' + (tests.length - failed) + '/' + tests.length + ' passed\n');
  process.exit(failed ? 1 : 0);
})();

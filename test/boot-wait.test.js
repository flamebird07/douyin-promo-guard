'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { DEFAULT_BOOT_WAIT_SECONDS, createBootWaiter } = require('../src/engine/boot-wait');

function createFakeClock(startUptimeSeconds = 0) {
  let nowMs = startUptimeSeconds * 1000;
  let nextId = 1;
  const timers = new Map();

  function fakeSetTimeout(fn, delayMs) {
    const id = nextId++;
    timers.set(id, { fn, at: nowMs + delayMs });
    return id;
  }

  function fakeClearTimeout(id) {
    timers.delete(id);
  }

  function fire(id) {
    const entry = timers.get(id);
    if (!entry) return;
    timers.delete(id);
    entry.fn();
  }

  function advance(deltaMs) {
    nowMs += deltaMs;
    const due = [...timers.entries()]
      .filter(([, timer]) => timer.at <= nowMs)
      .sort((a, b) => a[1].at - b[1].at)
      .map(([id]) => id);
    for (const id of due) fire(id);
  }

  return {
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    advance,
    fire,
    uptime: () => nowMs / 1000,
    setUptime: (seconds) => { nowMs = seconds * 1000; },
    pendingCount: () => timers.size,
    firstTimerId: () => (timers.size ? timers.keys().next().value : null),
  };
}

function makeWaiter(clock, onReady) {
  return createBootWaiter(onReady, {
    uptime: clock.uptime,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
}

test('开机起步：从 0 秒等满 300 秒才启动一次', () => {
  const clock = createFakeClock(0);
  let readyCount = 0;
  const waiter = makeWaiter(clock, () => { readyCount += 1; });

  assert.equal(waiter.start(), 300000);
  assert.equal(clock.pendingCount(), 1);

  clock.advance(299999);
  assert.equal(readyCount, 0);

  clock.advance(1);
  assert.equal(readyCount, 1);
  assert.equal(clock.pendingCount(), 0);

  waiter.start();
  assert.equal(readyCount, 1);
});

test('中途重启：开机已 120 秒只等剩余 180 秒', () => {
  const clock = createFakeClock(120);
  let readyCount = 0;
  const waiter = makeWaiter(clock, () => { readyCount += 1; });

  assert.equal(waiter.start(), 180000);
  clock.advance(179999);
  assert.equal(readyCount, 0);
  clock.advance(1);
  assert.equal(readyCount, 1);
});

test('系统已启动满 5 分钟：立即启动且不登记定时器', () => {
  const clock = createFakeClock(300);
  let readyCount = 0;
  const waiter = makeWaiter(clock, () => { readyCount += 1; });

  assert.equal(waiter.start(), 0);
  assert.equal(readyCount, 1);
  assert.equal(clock.pendingCount(), 0);
});

test('取消：清掉定时器后不再启动', () => {
  const clock = createFakeClock(0);
  let readyCount = 0;
  const waiter = makeWaiter(clock, () => { readyCount += 1; });

  waiter.start();
  const timerId = clock.firstTimerId();
  assert.notEqual(timerId, null);

  waiter.cancel();
  assert.equal(clock.pendingCount(), 0);

  clock.fire(timerId);
  clock.advance(300000);
  assert.equal(readyCount, 0);
});

test('定时器提前触发时用 uptime 重算剩余，且最终只启动一次', () => {
  const clock = createFakeClock(0);
  let readyCount = 0;
  const waiter = makeWaiter(clock, () => { readyCount += 1; });

  waiter.start();
  const firstId = clock.firstTimerId();

  clock.setUptime(100);
  clock.fire(firstId);
  assert.equal(readyCount, 0);
  assert.equal(clock.pendingCount(), 1);

  const secondId = clock.firstTimerId();
  clock.setUptime(300);
  clock.fire(secondId);
  assert.equal(readyCount, 1);

  waiter.start();
  assert.equal(readyCount, 1);
});

function loadCmdServe(clock, cfg) {
  const entry = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
  const start = entry.indexOf('async function cmdServe() {');
  const end = entry.indexOf('async function cmdPoll() {', start);
  assert.ok(start >= 0 && end > start);
  const source = entry.slice(start, end);
  const logs = { info: [], warn: [] };
  const calls = [];
  const monitors = [];
  const handlers = {};

  class SyntheticMonitor {
    constructor(monitorCfg) {
      this.cfg = monitorCfg;
      this._patrolWanted = monitorCfg && monitorCfg.__patrolWanted === true;
      monitors.push(this);
    }

    enableSchedulerShouldRun() {
      return this.cfg.config.monitor.chengfang.enableSchedulerEnabled;
    }

    startEnableScheduler() {
      calls.push('enableScheduler');
      return { ok: true };
    }

    start() {
      calls.push('patrol');
      return { ok: true, alreadyRunning: false, activeShopCount: 3 };
    }

    stop() {}
  }

  const server = {
    listened: false,
    listen(port, host, callback) {
      this.listened = true;
      this.port = port;
      this.host = host;
      if (callback) callback();
    },
    close(callback) {
      if (callback) callback();
    },
  };

  const bootWaitModule = {
    DEFAULT_BOOT_WAIT_SECONDS,
    DEFAULT_BOOT_WAIT_SECONDS,
    createBootWaiter: (onReady) => makeWaiter(clock, onReady),
  };

  const sandbox = {
    require: (id) => {
      if (id === './engine/boot-wait') return bootWaitModule;
      throw new Error(`unexpected require: ${id}`);
    },
    loadConfig: () => cfg,
    Monitor: SyntheticMonitor,
    createPlanRefillHook: () => ({}),
    createUiServer: () => ({ server }),
    log: {
      info: (message) => logs.info.push(message),
      warn: (message) => logs.warn.push(message),
    },
    PORT: 8787,
    PROJECT_ROOT: '/synthetic/project',
    process: {
      on: (signal, handler) => { handlers[signal] = handler; },
      exit: () => {},
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };

  const context = vm.createContext(sandbox);
  const cmdServe = vm.runInContext(`${source}\ncmdServe;`, context, { filename: 'src/index.js' });
  return { cmdServe, logs, calls, monitors, handlers, server };
}

test('接线：先 listen，5 分钟内不自动启动，到点按原顺序各启动一次', async () => {
  const clock = createFakeClock(0);
  const cfg = {
    ready: true,
    pending: [],
    config: { monitor: { chengfang: { enableSchedulerEnabled: true } } },
    __patrolWanted: true,
  };
  const harness = loadCmdServe(clock, cfg);

  await harness.cmdServe();

  assert.equal(harness.server.listened, true);
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.logs.info.some((message) => message.includes('自动启动将等待')), true);

  clock.advance(300000);
  assert.deepEqual(harness.calls, ['enableScheduler', 'patrol']);

  clock.advance(300000);
  assert.deepEqual(harness.calls, ['enableScheduler', 'patrol']);
});

test('接线：系统已满 5 分钟时立即按原顺序启动', async () => {
  const clock = createFakeClock(500);
  const cfg = {
    ready: true,
    pending: [],
    config: { monitor: { chengfang: { enableSchedulerEnabled: true } } },
    __patrolWanted: true,
  };
  const harness = loadCmdServe(clock, cfg);

  await harness.cmdServe();

  assert.equal(harness.server.listened, true);
  assert.deepEqual(harness.calls, ['enableScheduler', 'patrol']);
  assert.equal(harness.logs.info.some((message) => message.includes('自动启动将等待')), false);
});

test('接线：到点重新读取 _patrolWanted 再决定是否恢复值守', async () => {
  const clock = createFakeClock(0);
  const cfg = {
    ready: true,
    pending: [],
    config: { monitor: { chengfang: { enableSchedulerEnabled: true } } },
    __patrolWanted: false,
  };
  const harness = loadCmdServe(clock, cfg);

  await harness.cmdServe();
  assert.deepEqual(harness.calls, []);

  harness.monitors[0]._patrolWanted = true;
  clock.advance(300000);
  assert.deepEqual(harness.calls, ['enableScheduler', 'patrol']);
});

test('接线：shutdown 取消定时器，关机途中不再自动启动', async () => {
  const clock = createFakeClock(0);
  const cfg = {
    ready: true,
    pending: [],
    config: { monitor: { chengfang: { enableSchedulerEnabled: true } } },
    __patrolWanted: true,
  };
  const harness = loadCmdServe(clock, cfg);

  await harness.cmdServe();
  assert.deepEqual(harness.calls, []);

  harness.handlers.SIGTERM();
  assert.equal(clock.pendingCount(), 0);

  clock.advance(300000);
  assert.deepEqual(harness.calls, []);
});

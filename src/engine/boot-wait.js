'use strict';

const os = require('node:os');

const DEFAULT_BOOT_WAIT_SECONDS = 300;

function createBootWaiter(onReady, {
  uptime = os.uptime,
  setTimeout: scheduleTimeout = setTimeout,
  clearTimeout: cancelTimeout = clearTimeout,
} = {}) {
  let started = false;
  let cancelled = false;
  let timer;

  function wait() {
    timer = undefined;
    if (cancelled) return 0;
    const remainingMs = Math.ceil((DEFAULT_BOOT_WAIT_SECONDS - uptime()) * 1000);
    if (remainingMs > 0) {
      timer = scheduleTimeout(wait, remainingMs);
      return remainingMs;
    }
    onReady();
    return 0;
  }

  return {
    start() {
      if (started) return 0;
      started = true;
      return wait();
    },
    cancel() {
      cancelled = true;
      if (timer !== undefined) cancelTimeout(timer);
      timer = undefined;
    },
  };
}

module.exports = { DEFAULT_BOOT_WAIT_SECONDS, createBootWaiter };

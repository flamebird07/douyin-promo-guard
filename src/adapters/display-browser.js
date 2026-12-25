'use strict';

// Share the close promise between abort and normal teardown, including late launches.
const owners = new WeakMap();
function watchDisplayBrowser(browser, signal) {
  if (!signal || owners.has(browser)) return;
  const retain = require('../engine/cleanup-scope').currentOwner();
  let closing;
  const close = () => {
    signal.removeEventListener('abort', close);
    // Never infer shutdown from a failed close. Subscribe first so a late
    // disconnect can also unblock a close promise that never settles.
    return closing ||= new Promise(resolve => {
      const done = () => {
        browser.off?.('disconnected', done);
        resolve();
      };
      browser.once?.('disconnected', done);
      const disconnected = () => {
        try { return browser.isConnected?.() === false; } catch (_) { return false; }
      };
      if (disconnected()) return done();
      const work = Promise.resolve().then(() => browser.close());
      if (retain) retain(work.then(() => !browser.isConnected || disconnected()));
      work.then(() => {
        if (!browser.isConnected || disconnected()) done();
      }, () => {
        if (disconnected()) done();
      });
    });
  };
  owners.set(browser, close);
  signal.addEventListener('abort', close, { once: true });
  signal.throwIfAborted(); // caller's catch/finally awaits close even here
}
async function closeDisplayBrowser(browser, fallback) {
  const close = owners.get(browser);
  if (close) return close();
  if (fallback) return fallback(browser);
  await browser.close().catch(() => require('../engine/cleanup-scope').unproven());
}
module.exports = { watchDisplayBrowser, closeDisplayBrowser };

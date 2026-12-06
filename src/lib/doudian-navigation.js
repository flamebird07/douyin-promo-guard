'use strict';

const { HOME_HOST, HOME_PATH_PREFIX } = require('./settle-policy');

const HOME_URL = `https://${HOME_HOST}${HOME_PATH_PREFIX}/index`;
const NAVIGATION_TIMEOUT_MS = 60000;
const RETRY_DELAYS_MS = [3000, 8000];
const TRANSIENT_NETWORK_ERROR = /\bnet::ERR_(?:CONNECTION_(?:CLOSED|RESET|ABORTED|REFUSED)|INTERNET_DISCONNECTED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED|NAME_NOT_RESOLVED|PROXY_CONNECTION_FAILED|EMPTY_RESPONSE|TIMED_OUT)\b/;

// Retry only the initial GET, before login probes or any page actions.
async function openDoudianHomepage(page, { beforeAttempt = () => {}, now = () => performance.now() } = {}) {
  const deadline = now() + NAVIGATION_TIMEOUT_MS;
  let lastError;

  for (const delay of [0, ...RETRY_DELAYS_MS]) {
    if (delay > 0) {
      if (deadline - now() <= delay) throw lastError;
      await page.waitForTimeout(delay);
    }
    beforeAttempt();
    const remaining = Math.ceil(deadline - now());
    if (remaining <= 0 && lastError) throw lastError;
    try {
      return await page.goto(HOME_URL, {
        waitUntil: 'domcontentloaded',
        timeout: Math.max(1, remaining),
      });
    } catch (error) {
      if (!TRANSIENT_NETWORK_ERROR.test(String(error?.message))) throw error;
      lastError = error;
    }
  }

  throw lastError;
}

module.exports = { HOME_URL, openDoudianHomepage };

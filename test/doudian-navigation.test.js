'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { HOME_URL, openDoudianHomepage } = require('../src/lib/doudian-navigation');

function fixture(results) {
  let elapsed = 0;
  const delays = [];
  const requests = [];
  const page = {
    async goto(url, options) {
      requests.push({ url, ...options });
      const result = results.shift();
      elapsed += result.elapsed ?? 0;
      if (result.error) throw result.error;
      return result;
    },
    async waitForTimeout(ms) { delays.push(ms); elapsed += ms; },
  };
  return { page, now: () => elapsed, delays, requests };
}

test('抖店首页连接被关闭时同轮重试，成功后直接结束', async () => {
  const closed = new Error('page.goto: net::ERR_CONNECTION_CLOSED at ' + HOME_URL);
  const result = { ok: true };
  const { page, now, delays, requests } = fixture([{ error: closed }, { error: closed }, result]);
  assert.equal(await openDoudianHomepage(page, { now }), result);
  assert.deepEqual(delays, [3000, 8000]);
  assert.deepEqual(requests.map(request => request.timeout), [60000, 57000, 49000]);
  assert.ok(requests.every(request => request.url === HOME_URL && request.waitUntil === 'domcontentloaded'));
});

test('持久断网最多三次，保留原错误', async () => {
  const offline = new Error('page.goto: net::ERR_INTERNET_DISCONNECTED');
  const { page, now, requests } = fixture(Array.from({ length: 3 }, () => ({ error: offline })));
  await assert.rejects(openDoudianHomepage(page, { now }), error => error === offline);
  assert.equal(requests.length, 3);
});

test('证书错误或已用完导航预算时不新增请求', async () => {
  const certificate = new Error('page.goto: net::ERR_CERT_AUTHORITY_INVALID');
  const offline = new Error('page.goto: net::ERR_INTERNET_DISCONNECTED');
  for (const [error, elapsed] of [[certificate, 0], [offline, 58000]]) {
    const { page, now, delays, requests } = fixture([{ error, elapsed }]);
    await assert.rejects(openDoudianHomepage(page, { now }), thrown => thrown === error);
    assert.equal(requests.length, 1);
    assert.deepEqual(delays, []);
  }
});

test('正常打开首轮不延迟，允许调用方拦住下一次请求', async () => {
  const success = fixture([{ ok: true }]);
  assert.deepEqual(await openDoudianHomepage(success.page, { now: success.now }), { ok: true });
  assert.deepEqual(success.delays, []);

  const offline = new Error('page.goto: net::ERR_CONNECTION_CLOSED');
  const cancelled = new Error('cancelled');
  const retry = fixture([{ error: offline }]);
  const beforeAttempt = () => { if (retry.requests.length) throw cancelled; };
  await assert.rejects(openDoudianHomepage(retry.page, { now: retry.now, beforeAttempt }), error => error === cancelled);
  assert.equal(retry.requests.length, 1);
});

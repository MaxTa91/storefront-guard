import test from 'node:test';
import assert from 'node:assert/strict';
import { scan, normalizeDomain } from '../src/scanner.js';
import { publicAddress, startProxy } from '../src/proxy.js';
import { classify, dataLabels } from '../src/rules.js';
import { createApp } from '../src/server.js';
import { startStore, log } from './fixture.js';

const resolve = async h => { if (h.endsWith('.test')) return '127.0.0.1'; throw new Error('no network in tests'); };
const run = async hijack => {
  const store = await startStore({ hijack });
  try { return await scan('shop.test', { scheme: 'http', port: store.port, resolve }); } finally { store.close(); }
};

test('input and address guards', async () => {
  assert.equal(normalizeDomain('https://My-Store.com/products/x'), 'my-store.com');
  for (const bad of ['localhost', '127.0.0.1', 'http://[::1]', 'a b.com']) assert.throws(() => normalizeDomain(bad));
  for (const h of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '192.168.1.1', 'localhost']) await assert.rejects(publicAddress(h));
  const proxy = await startProxy();
  const port = new URL(proxy.url).port;
  const { request } = await import('node:http');
  const status = await new Promise(ok => request({ port, host: '127.0.0.1', path: 'http://127.0.0.1:1/' }, r => ok(r.statusCode)).end());
  assert.equal(status, 403);
  proxy.close();
});

test('domain rules', () => {
  assert.equal(classify('script.google.com', ['shop.com']), 'unknown');
  assert.equal(classify('google.evil.com', ['shop.com']), 'unknown');
  assert.equal(classify('cdn.shop.com', ['shop.com']), 'store');
  assert.equal(classify('evilshop.com', ['shop.com']), 'unknown');
  assert.deepEqual(dataLabels('https://x.io/?q=1', 'page_url=a&event=view', []), []);
});

test('finds the hijack and the data leak, stops at checkout', async () => {
  log.length = 0;
  const r = await run(true);
  assert.equal(r.verdict, 'high');
  assert.deepEqual(r.pages.map(p => p.url && new URL(p.url).pathname), ['/', '/collections/best', '/products/ring', '/pages/holiday-sale', '/blogs/news/guide']);
  const step = Object.fromEntries(r.steps.map(s => [s.step, s]));
  assert.equal(step.checkout.severity, 'ok', JSON.stringify(step.checkout));
  assert.equal(step.buy_now.redirectedTo, 'evil.test');
  const evil = r.domains.find(d => d.host === 'evil.test');
  assert.equal(evil.severity, 'high');
  assert.ok(evil.data.includes('email'), 'email');
  assert.ok(evil.data.includes('cart token'), 'cart token');
  assert.ok(!JSON.stringify(r).includes('tok123abc') && !JSON.stringify(r).includes('sg.check.'), 'no values in report');
  assert.ok(!log.some(l => l.path.startsWith('/checkouts') && l.method !== 'GET'), 'nothing posted at checkout');
});

test('clean store is reported fine', async () => {
  const r = await run(false);
  assert.equal(r.verdict, 'ok', JSON.stringify(r, null, 1));
});

test('server rejects a wrong access code', async () => {
  const app = createApp({ codes: ['abc'], runScan: async () => ({}) });
  const server = app.listen(0);
  const post = code => fetch(`http://127.0.0.1:${server.address().port}/api/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'a-store.com', code }) });
  assert.equal((await post('no')).status, 403);
  assert.equal((await post('abc')).status, 202);
  server.close();
});

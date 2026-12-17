import test from 'node:test';
import assert from 'node:assert/strict';
import { scan, normalizeDomain } from '../src/scanner.js';
import { publicAddress, startProxy } from '../src/proxy.js';
import { classify, dataLabels } from '../src/rules.js';
import { createApp } from '../src/server.js';
import { pickPages } from '../src/pages.js';
import { startStore, log } from './fixture.js';

const resolve = async h => { if (h.endsWith('.test')) return '127.0.0.1'; throw new Error('no network in tests'); };
const run = async (hijack, extra = {}) => {
  const store = await startStore({ hijack, ...extra });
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
  for (const h of ['google.com', 'www.google.com', 'apis.google.com', 'analytics.tiktok.com', 'newassets.hcaptcha.com', 'www.youtube.com', 'i.ytimg.com'])
    assert.notEqual(classify(h, ['shop.com']), 'unknown', h);
  for (const h of ['eviltiktok.com', 'tiktok.com.evil.io', 'docs.google.com']) assert.equal(classify(h, ['shop.com']), 'unknown', h);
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

test('adds through the cart API when the button opens a pop-up', async () => {
  const r = await run(false, { popup: true });
  const step = Object.fromEntries(r.steps.map(s => [s.step, s]));
  assert.equal(step.add_to_cart.status, 'passed', JSON.stringify(step.add_to_cart));
  assert.match(step.add_to_cart.reason, /through Shopify's cart/);
  assert.equal(step.checkout.severity, 'ok', JSON.stringify(step.checkout));
  assert.ok(r.pages.every(p => !p.url || p.reason), 'every checked page has a reason');
});

test('reads blog posts from the articles sitemap and falls back to a standard page', async () => {
  const o = 'https://s.com';
  const urlset = paths => ({ status: 200, text: `<urlset>${paths.map(p => `<url><loc>${o}${p}</loc></url>`).join('')}</urlset>` });
  const files = {
    '/sitemap.xml': { status: 200, text: `<sitemapindex>${['pages_1.xml?from=1&amp;to=2', 'blogs_1.xml', 'articles_1.xml'].map(k => `<sitemap><loc>${o}/sitemap_${k}</loc></sitemap>`).join('')}</sitemapindex>` },
    '/sitemap_pages_1.xml': urlset(['/pages/data-sharing-opt-out', '/pages/faqs', '/pages/about-us', '/pages/contact']),
    '/sitemap_blogs_1.xml': urlset(['/blogs/news']),
    '/sitemap_articles_1.xml': urlset(['/blogs/news/first-post'])
  };
  const pages = await pickPages(o, async u => files[new URL(u).pathname] || { status: 404, text: '' });
  const by = Object.fromEntries(pages.map(p => [p.type, p]));
  assert.equal(by.blog_post.url, o + '/blogs/news/first-post');
  assert.equal(by.landing.url, o + '/pages/contact');
  assert.ok(by.landing.note);
});

test('a protection app that blocks the visit is reported as blocked, not as not-Shopify', async () => {
  await assert.rejects(run(false, { guard: true }), /blocked our automated visit with Securify/);
});

test('server rejects a wrong access code', async () => {
  const app = createApp({ codes: ['abc'], runScan: async () => ({}) });
  const server = app.listen(0);
  const post = code => fetch(`http://127.0.0.1:${server.address().port}/api/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'a-store.com', code }) });
  assert.equal((await post('no')).status, 403);
  assert.equal((await post('abc')).status, 202);
  server.close();
});

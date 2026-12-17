import crypto from 'node:crypto';
import { chromium, devices } from 'playwright';
import { startProxy } from './proxy.js';
import { pickPages } from './pages.js';
import { classify, isUnknown, isAnalyticsHit, pixelId, dataLabels, fieldNames } from './rules.js';

const hostOf = u => new URL(u).hostname.toLowerCase();
const ADD = 'form[action*="/cart/add"] [type="submit"], form[action*="/cart/add"] button[name="add"]';
const BUY_NOW = '.shopify-payment-button__button--unbranded, .shopify-payment-button button:not(.shopify-payment-button__more-options)';
const CHECKOUT = 'button[name="checkout"], input[name="checkout"], a[href*="/checkout"], #checkout';

export function normalizeDomain(input) {
  const s = String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(s)) throw new Error('Enter a domain like yourstore.com');
  return s;
}

/** opts.scheme, opts.port and opts.resolve exist for tests only. */
export async function scan(domain, opts = {}, progress = () => {}) {
  const origin0 = `${opts.scheme || 'https'}://${domain}${opts.port ? ':' + opts.port : ''}`;
  const proxy = await startProxy(opts.resolve);
  // BROWSER_CHANNEL=chrome uses the installed Google Chrome, for machines Playwright's own Chromium does not support.
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || undefined,
    proxy: { server: proxy.url, bypass: '<-loopback>' },
  });
  const deadline = setTimeout(() => browser.close(), opts.timeoutMs || 240_000);
  try {
    const context = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block' });
    const requests = [];
    const pixels = new Set();
    let where = 'setup';
    let storeHosts = [domain.replace(/^www\./, '')];

    await context.route('**/*', route => {
      const r = route.request();
      if (!/^https?:/.test(r.url())) return route.continue();
      if (where !== 'setup') {
        requests.push({ url: r.url(), method: r.method(), body: r.postData()?.slice(0, 100_000) || '', type: r.resourceType(), nav: r.isNavigationRequest() && r.frame().parentFrame() === null, on: where, from: safe(() => r.frame().url()) });
        const id = pixelId(r.url());
        if (id) pixels.add(id);
        if (isAnalyticsHit(r.url())) return route.abort();
      }
      return route.continue();
    });
    await context.routeWebSocket(/.*/, ws => {
      requests.push({ url: ws.url().replace(/^ws/, 'http'), method: 'WS', body: '', type: 'websocket', nav: false, on: where, from: '' });
      ws.connectToServer();
    });

    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const get = async url => {
      const res = await page.goto(url, { waitUntil: 'commit', timeout: 20_000 });
      return { status: res.status(), text: (await res.body().catch(() => '')).toString() };
    };

    progress('Reading your store');
    const home = await page.goto(origin0 + '/', { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => null);
    if (!home) throw new Error('Could not open this domain.');
    if (new URL(page.url()).pathname.startsWith('/password')) throw new Error('This store is password protected, so it cannot be scanned.');
    const origin = new URL(page.url()).origin;
    const html = await page.content();
    if (!/cdn\.shopify\.com|Shopify\.theme|\/cdn\/shop\//.test(html)) throw new Error('This does not look like a Shopify store, or it blocked our visit.');
    storeHosts = [...new Set([...storeHosts, hostOf(origin).replace(/^www\./, '')])];

    progress('Choosing pages from your sitemap');
    const pages = await pickPages(origin, get);

    const secrets = [
      { label: 'email', value: `sg.check.${crypto.randomBytes(4).toString('hex')}@example.com` },
      { label: 'phone', value: `1555${String(crypto.randomInt(1e7)).padStart(7, '0')}` }
    ];

    for (const p of pages) {
      if (!p.url) { p.status = 'not_found'; continue; }
      progress(`Checking ${p.type.replace('_', ' ')}`);
      where = p.type;
      const t = Date.now();
      try {
        const res = await page.goto(p.url, { waitUntil: 'load', timeout: 30_000 });
        p.loadMs = Date.now() - t;
        p.status = res.status() < 400 ? 'checked' : 'blocked';
        const end = new URL(page.url());
        if (!isAllowed(end.hostname)) p.redirectedTo = end.hostname;
        await page.waitForTimeout(2500);
        await page.mouse.wheel(0, 4000);
        // Type fake details into storefront fields. Nothing is submitted.
        for (const [sel, s] of [['input[type="email"]', secrets[0]], ['input[type="tel"]', secrets[1]]]) {
          const field = page.locator(sel).locator('visible=true').first();
          if (await field.count()) await field.fill(s.value).then(() => field.blur()).catch(() => {});
        }
        await page.waitForTimeout(1500);
      } catch { p.status = 'blocked'; }
    }

    // ---- purchase flow: stops when the checkout page is reached ----
    const steps = [];
    const product = pages.find(p => p.type === 'product')?.url;
    function isAllowed(h) { return ['store', 'platform'].includes(classify(h, storeHosts, opts.badDomains)); }
    const step = async (name, label, action) => {
      progress(`Testing: ${label}`);
      where = name;
      const mark = requests.length;
      const t = Date.now();
      let status = 'passed', ms;
      try { await action(); ms = Date.now() - t; } catch { status = 'blocked'; ms = null; }
      await page.waitForTimeout(1500);
      // A full-page navigation to a foreign host counts even if it later bounced back.
      const away = requests.slice(mark).find(r => r.nav && !isAllowed(hostOf(r.url)));
      const finalHost = safe(() => hostOf(page.url())) || '';
      const redirectedTo = away ? hostOf(away.url) : (finalHost && !isAllowed(finalHost) ? finalHost : null);
      steps.push({ step: name, label, ms: redirectedTo ? Date.now() - t - 1500 : ms, redirectedTo, status: redirectedTo ? 'failed' : status });
    };
    const settle = () => page.waitForLoadState('load', { timeout: 15_000 }).catch(() => {});

    if (product) {
      await step('add_to_cart', 'Add to cart', async () => {
        await page.goto(product, { waitUntil: 'load' });
        await page.locator(ADD).locator('visible=true').first().click();
        await page.waitForTimeout(2000);
        const cart = await page.request.get(origin + '/cart.js').then(r => r.json()).catch(() => null);
        if (cart?.token) secrets.push({ label: 'cart token', value: cart.token.split('?')[0] });
        // page.request is not seen by the route rules above, so it only calls the store itself.
        if (cart && !cart.item_count && isAllowed(hostOf(page.url()))) throw new Error('nothing added');
      });
      await step('cart', 'Open cart page', async () => { await page.goto(origin + '/cart', { waitUntil: 'load' }); });
      await step('checkout', 'Go to checkout', async () => {
        await Promise.all([page.waitForURL(u => u.pathname !== '/cart', { timeout: 20_000 }), page.locator(CHECKOUT).locator('visible=true').first().click()]);
        await settle();
        if (isAllowed(hostOf(page.url())) && !/checkout/i.test(page.url())) throw new Error('no checkout');
      });
      where = 'setup';
      await page.goto(product, { waitUntil: 'load' }).catch(() => {});
      if (await page.locator(BUY_NOW).locator('visible=true').first().waitFor({ timeout: 6000 }).then(() => true, () => false)) {
        await step('buy_now', 'Buy now button', async () => {
          const before = page.url();
          await page.locator(BUY_NOW).locator('visible=true').first().click();
          await page.waitForURL(u => u.href !== before, { timeout: 20_000 });
          await settle();
        });
      }
    }

    return report({ domain, origin, pages, steps, requests, secrets, storeHosts, pixels: [...pixels], bad: opts.badDomains });
  } finally {
    clearTimeout(deadline);
    await browser.close().catch(() => {});
    proxy.close();
  }
}

const safe = f => { try { return f(); } catch { return ''; } };

function report({ domain, origin, pages, steps, requests, secrets, storeHosts, pixels, bad }) {
  const domains = new Map();
  for (const r of requests) {
    const host = hostOf(r.url);
    const kind = classify(host, storeHosts, bad);
    if (kind === 'store' || kind === 'platform') continue;
    const d = domains.get(host) || { host, kind, pages: new Set(), data: new Set(), fields: new Set(), script: false, requests: 0 };
    d.requests++; d.pages.add(r.on); d.script ||= r.type === 'script';
    if (isUnknown(kind)) {
      dataLabels(r.url, r.body, secrets).forEach(x => d.data.add(x));
      fieldNames(r.url, r.body).forEach(x => d.fields.add(x));
    }
    domains.set(host, d);
  }
  const list = [...domains.values()].map(d => ({
    ...d, pages: [...d.pages], data: [...d.data], fields: [...d.fields].slice(0, 20),
    severity: d.kind === 'bad' || d.data.size ? 'high' : d.kind === 'unknown' ? 'check' : 'ok'
  })).sort((a, b) => rank(b.severity) - rank(a.severity) || a.host.localeCompare(b.host));

  for (const p of pages) p.severity = p.redirectedTo || list.some(d => d.severity === 'high' && d.pages.includes(p.type)) ? 'high'
    : p.status !== 'checked' ? 'unknown' : list.some(d => d.severity === 'check' && d.pages.includes(p.type)) ? 'check' : 'ok';
  for (const s of steps) s.severity = s.redirectedTo ? 'high' : s.status === 'blocked' ? 'unknown' : s.ms > 5000 ? 'slow' : 'ok';

  const all = [...steps, ...list, ...pages];
  const complete = pages.some(p => p.status === 'checked') && steps.some(s => s.step === 'checkout' && s.status !== 'blocked') && !pages.some(p => p.status === 'blocked');
  // Never report "ok" for a scan that could not finish.
  const verdict = all.some(x => x.severity === 'high') ? 'high' : all.some(x => x.severity === 'check') ? 'check' : complete ? 'ok' : 'incomplete';
  return { domain, origin, scannedAt: new Date().toISOString(), verdict, steps, pages, domains: list, pixels };
}
const rank = s => ({ high: 2, check: 1, ok: 0 }[s] ?? 0);

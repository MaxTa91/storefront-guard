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
    // The server's own answer, before scripts on the page could replace it.
    const raw = (await home.text().catch(() => '')) || '';
    const shopify = re => re.test(html) || re.test(raw);
    const blocked = BLOCKED_STATUS.includes(home.status()) || BLOCKED_TITLE.test(await page.title().catch(() => ''));
    if (blocked) {
      const app = PROTECTION_APPS.find(([, re]) => re.test(html))?.[0];
      throw new Error(`This store blocked our automated visit${app ? ` with ${app}` : ''}, so it cannot be scanned. The store owner can allow our scanner in their bot protection settings.`);
    }
    if (!shopify(SHOPIFY_MARK)) throw new Error('This does not look like a Shopify store.');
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
    // An action may return a note (e.g. a fallback was used) or throw StepError with a reason for the visitor.
    const step = async (name, label, action) => {
      progress(`Testing: ${label}`);
      where = name;
      const mark = requests.length;
      let t = Date.now();
      paused = 0;
      // The clock can restart once the step's own page has loaded, so only the shopper's action is timed.
      const startClock = () => { t = Date.now(); paused = 0; };
      let status = 'passed', ms, note = null, reason = null;
      // Our own fixed waits are not the store's time. With a fallback the time says nothing about the store, so none is shown.
      try { note = await action(startClock) || null; ms = note ? null : Date.now() - t - paused; } catch (e) {
        status = 'blocked'; ms = null;
        reason = e instanceof StepError ? e.message : 'The page did not respond in time.';
      }
      await page.waitForTimeout(1500);
      const mine = requests.slice(mark);
      if (status === 'blocked' && mine.some(r => BOT_CHECK.test(hostOf(r.url)))) reason = 'A bot check stopped our visit. We do not try to get around it.';
      // A full-page navigation to a foreign host counts even if it later bounced back.
      const away = mine.find(r => r.nav && !isAllowed(hostOf(r.url)));
      const finalHost = safe(() => hostOf(page.url())) || '';
      const redirectedTo = away ? hostOf(away.url) : (finalHost && !isAllowed(finalHost) ? finalHost : null);
      steps.push({ step: name, label, ms: redirectedTo ? Date.now() - t - 1500 - paused : ms, redirectedTo, status: redirectedTo ? 'failed' : status, note, reason });
    };
    const settle = () => page.waitForLoadState('load', { timeout: 15_000 }).catch(() => {});
    let paused = 0;
    const pause = async ms => { paused += ms; await page.waitForTimeout(ms); };
    const open = async url => { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }); await pause(2500); };
    const cartCount = () => page.request.get(origin + '/cart.js').then(r => r.json()).catch(() => null);

    if (product) {
      // page.request is not seen by the route rules above, so it only calls the store itself.
      await step('add_to_cart', 'Add to cart', async startClock => {
        await open(product);
        const button = page.locator(ADD).locator('visible=true').first();
        let why = null;
        if (await button.count()) {
          startClock();
          await button.click();
          await pause(2500);
          if (!isAllowed(hostOf(page.url()))) return;
          if (!(await cartCount())?.item_count) why = 'The Add to cart button did not add the item (it may open a pop-up or be changed by an app)';
        } else why = 'We did not find a standard Add to cart button';
        if (why) {
          // Fallback: add the first available variant through Shopify's own cart API, so cart and checkout can still be tested.
          const prod = await page.request.get(product.split('?')[0] + '.js').then(r => r.json()).catch(() => null);
          const variant = prod?.variants?.find(v => v.available);
          if (variant) await page.request.post(origin + '/cart/add.js', { data: { items: [{ id: variant.id, quantity: 1 }] } }).catch(() => null);
        }
        const cart = await cartCount();
        if (cart?.token) secrets.push({ label: 'cart token', value: cart.token.split('?')[0] });
        if (cart && !cart.item_count) throw new StepError(`${why || 'The item did not reach the cart'}, and adding it through Shopify's cart also failed.`);
        if (why) return `${why}, so we added it through Shopify's cart instead.`;
      });
      await step('cart', 'Open cart page', async () => { await open(origin + '/cart'); });
      await step('checkout', 'Go to checkout', async () => {
        const button = page.locator(CHECKOUT).locator('visible=true').first();
        let note;
        if (await button.count()) {
          await Promise.all([page.waitForURL(u => u.pathname !== '/cart', { timeout: 20_000 }), button.click()]).catch(() => {
            throw new StepError('The checkout button did not open a new page.');
          });
        } else {
          if (!(await cartCount())?.item_count) throw new StepError('The cart was empty, so there was no checkout button.');
          // Shopify sends /checkout to the checkout of the current cart.
          await page.goto(origin + '/checkout', { waitUntil: 'commit', timeout: 20_000 });
          note = 'We did not find a checkout button on the cart page, so we opened /checkout directly.';
        }
        await settle();
        if (isAllowed(hostOf(page.url())) && !/checkout/i.test(page.url())) throw new StepError('We did not reach the checkout page.');
        return note;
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
class StepError extends Error {}
const SHOPIFY_MARK = /cdn\.shopify\.com|Shopify\.theme|\/cdn\/shop\//;
const BLOCKED_STATUS = [401, 403, 429, 503];
const BLOCKED_TITLE = /access denied|attention required|just a moment|forbidden|request blocked|are you a robot/i;
// Named in the message when found, so the owner knows where to look.
const PROTECTION_APPS = [['Securify', /securify/i], ['Cloudflare', /cf-chl|challenges\.cloudflare\.com/i]];
const BOT_CHECK = /(^|\.)(challenges\.cloudflare\.com|hcaptcha\.com|recaptcha\.net)$/;
const short = h => h.length > 34 ? h.slice(0, 31) + '…' : h;
const andMore = list => list.slice(0, 2).map(short).join(', ') + (list.length > 2 ? ` and ${list.length - 2} more` : '');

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

  // Each result carries a plain reason, so a rating is never mistaken for a speed score.
  for (const p of pages) {
    const high = list.filter(d => d.severity === 'high' && d.pages.includes(p.type));
    const check = list.filter(d => d.severity === 'check' && d.pages.includes(p.type));
    p.severity = p.redirectedTo || high.length ? 'high' : p.status !== 'checked' ? 'unknown' : check.length ? 'check' : 'ok';
    p.reason = p.redirectedTo ? `Sent visitors to ${p.redirectedTo}`
      : high.length ? `Sends ${high[0].data.join(', ') || 'data'} to ${short(high[0].host)}${high.length > 1 ? ` and ${high.length - 1} more` : ''}`
      : p.status === 'not_found' ? null : p.status !== 'checked' ? 'The page did not load'
      : check.length ? `Talks to ${check.length} address${check.length > 1 ? 'es' : ''} we do not know: ${andMore(check.map(d => d.host))}`
      : 'Only your store, Shopify and trusted services';
  }
  for (const s of steps) {
    s.severity = s.redirectedTo ? 'high' : s.status === 'blocked' ? 'unknown' : s.ms > 5000 ? 'slow' : 'ok';
    s.reason = s.redirectedTo ? `Left your store for ${s.redirectedTo}` : s.reason || s.note
      || (s.severity === 'slow' ? 'Took more than 5 seconds' : 'Stayed on your store');
  }

  const all = [...steps, ...list, ...pages];
  const complete = pages.some(p => p.status === 'checked') && steps.some(s => s.step === 'checkout' && s.status !== 'blocked') && !pages.some(p => p.status === 'blocked');
  // Never report "ok" for a scan that could not finish.
  const verdict = all.some(x => x.severity === 'high') ? 'high' : all.some(x => x.severity === 'check') ? 'check' : complete ? 'ok' : 'incomplete';
  return { domain, origin, scannedAt: new Date().toISOString(), verdict, steps, pages, domains: list, pixels };
}
const rank = s => ({ high: 2, check: 1, ok: 0 }[s] ?? 0);

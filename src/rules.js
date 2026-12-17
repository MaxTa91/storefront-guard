// Hard rules. Severity is decided here only, never by an AI model.
import crypto from 'node:crypto';

const under = (host, list) => list.some(d => host === d || host.endsWith('.' + d));

const PLATFORM = ['myshopify.com', 'shopify.com', 'shopifycdn.com', 'shopifycdn.net', 'shopifysvc.com', 'shopifyapps.com', 'shop.app', 'shopifyassets.com', 'shopifyinc.com', 'paypal.com', 'paypalobjects.com'];
// Anyone can publish a data collector on these google.com hosts, so they stay unknown.
const GOOGLE_USER_CONTENT = ['script.google.com', 'docs.google.com', 'drive.google.com', 'sites.google.com'];
const TIKTOK = ['tiktok.com'];
const HCAPTCHA = ['hcaptcha.com'];
const YOUTUBE = ['youtube.com', 'youtube-nocookie.com', 'youtu.be', 'ytimg.com'];
// Exact hosts where a wildcard would be unsafe (anyone can host files under googleapis.com).
const GOOGLE_EXACT = ['fonts.googleapis.com', 'ajax.googleapis.com', 'maps.googleapis.com', 'fonts.gstatic.com', 'www.gstatic.com', 'www.merchant-center-analytics.goog'];
const GOOGLE = ['google.com', 'google-analytics.com', 'googletagmanager.com', 'googleadservices.com', 'googlesyndication.com', 'doubleclick.net'];
const FACEBOOK = ['facebook.com', 'facebook.net'];

export function classify(host, storeHosts, bad = []) {
  host = host.toLowerCase();
  if (under(host, bad)) return 'bad';
  if (under(host, storeHosts)) return 'store';
  if (under(host, PLATFORM)) return 'platform';
  if (under(host, GOOGLE_USER_CONTENT)) return 'unknown';
  if (under(host, TIKTOK)) return 'tiktok';
  if (under(host, HCAPTCHA)) return 'hcaptcha';
  if (under(host, YOUTUBE)) return 'youtube';
  if (GOOGLE_EXACT.includes(host) || /^www\.google\.(com?\.)?[a-z]{2}$/.test(host) || under(host, GOOGLE)) return 'google';
  if (under(host, FACEBOOK)) return 'facebook';
  return 'unknown';
}
export const isUnknown = kind => kind === 'unknown' || kind === 'bad';

/** Requests recorded then dropped, so test visits do not pollute the shop's reports. */
export function isAnalyticsHit(url) {
  const u = new URL(url);
  return under(u.hostname, ['google-analytics.com', 'analytics.google.com', 'doubleclick.net', 'monorail-edge.shopifysvc.com'])
    || (under(u.hostname, ['facebook.com']) && u.pathname.startsWith('/tr'))
    || (under(u.hostname, ['analytics.tiktok.com']) && u.pathname.startsWith('/api/'))
    || /\/\.well-known\/shopify\/monorail|\/api\/collect/.test(u.pathname);
}

export function pixelId(url) {
  const u = new URL(url);
  if (under(u.hostname, ['facebook.com']) && u.pathname.startsWith('/tr')) return u.searchParams.get('id') && `Facebook ${u.searchParams.get('id')}`;
  if (under(u.hostname, ['google-analytics.com', 'analytics.google.com'])) return u.searchParams.get('tid') && `Google ${u.searchParams.get('tid')}`;
  if (under(u.hostname, ['analytics.tiktok.com'])) return u.searchParams.get('sdkid') && `TikTok ${u.searchParams.get('sdkid')}`;
  return null;
}

const hash = (a, v) => crypto.createHash(a).update(v).digest('hex');
export function variants(value) {
  const v = value.toLowerCase();
  return [v, encodeURIComponent(v).toLowerCase(), Buffer.from(value).toString('base64').replace(/=+$/, ''), hash('sha256', v), hash('sha1', v), hash('md5', v)];
}

const KEY_LABELS = [['email', /(^|[_\-.[])e?-?mail($|[_\-.\]])/i], ['phone', /(^|[_\-.[])(phone|mobile)/i], ['credit card', /card_?(number|num|no)|cvv|cvc|cc_?num/i],
  ['cart token', /cart_?token/i], ['order info', /order_?(id|number|name|total)|total_price|line_items/i], ['personal info', /first_?name|last_?name|address[12]?$|birthday/i]];

function pairs(url, body) {
  const out = [...new URL(url).searchParams];
  if (!body) return out;
  try {
    const walk = (o, k = '') => o && typeof o === 'object' ? Object.entries(o).forEach(([n, v]) => walk(v, n)) : out.push([k, String(o ?? '')]);
    walk(JSON.parse(body));
  } catch { if (body.includes('=')) out.push(...new URLSearchParams(body)); }
  return out;
}

/** Labels of customer data in one request. Values are never returned or stored. */
export function dataLabels(url, body, secrets) {
  const hay = `${url}\n${body || ''}`;
  const low = hay.toLowerCase();
  const found = new Set();
  for (const { label, value } of secrets) {
    const [plain, enc, b64, ...hashes] = variants(value);
    if ([plain, enc, ...hashes].some(x => low.includes(x)) || hay.includes(b64)) found.add(label);
  }
  for (const [k, v] of pairs(url, body)) if (v) for (const [label, re] of KEY_LABELS) if (re.test(k)) found.add(label);
  return [...found];
}

export const fieldNames = (url, body) => [...new Set(pairs(url, body).map(p => p[0]).filter(Boolean))].slice(0, 20);

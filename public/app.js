const $ = s => document.querySelector(s);
// Everything from a scanned site is inserted as text, never as HTML.
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids.filter(k => k !== null && k !== undefined));
  return n;
}
const LABEL = { high: 'High risk', check: 'Check this', ok: 'Looks fine', slow: 'Slow', unknown: 'Not checked', incomplete: 'Scan incomplete' };
const tag = s => el('span', { class: `tag ${s}` }, LABEL[s]);
// A rating always shows why, so it is not read as a speed score.
const result = (s, why) => el('div', {}, tag(s), why ? el('div', { class: 'why' }, why) : null);
const secs = ms => ms == null ? '—' : (ms / 1000).toFixed(1) + ' s';
const NAMES = { home: 'Home', collection: 'Collection', product: 'Product', landing: 'Landing page', blog_post: 'Blog post', add_to_cart: 'Add to cart', cart: 'Cart page', checkout: 'Checkout', buy_now: 'Buy now' };
const card = (title, ...kids) => el('section', { class: 'card' }, el('h2', {}, title), ...kids);
const table = (heads, rows) => el('div', { class: 'scroll' }, el('table', {},
  el('tr', {}, ...heads.map(h => el('th', {}, h))), ...rows.map(r => el('tr', {}, ...r.map(c => el('td', {}, c))))));

function render(r) {
  const summary = {
    high: 'Something on your store needs action now.',
    check: 'We found outside addresses you should confirm.',
    ok: 'We did not find a risk in this visit. One visit cannot catch everything.',
    incomplete: 'We could not finish every check, so we cannot say your store is fine.'
  }[r.verdict];
  $('#result').replaceChildren(
    card(r.domain, el('div', {}, tag(r.verdict)), el('p', {}, summary), el('div', { class: 'muted' }, `Scanned ${new Date(r.scannedAt).toLocaleString()} · mobile visit · times are from our server`)),
    card('Purchase flow', r.steps.length ? table(['Step', 'Time', 'Result'],
      r.steps.map(s => [NAMES[s.step], secs(s.ms), result(s.severity, s.reason)])) : el('div', {}, 'No product in stock was found, so the flow was not tested.')),
    card('Pages checked', el('p', { class: 'muted' }, 'Load time is for reference. The result is about where each page sends data, not its speed.'),
      table(['Page', 'Address', 'Load time', 'Result'],
        r.pages.map(p => [NAMES[p.type], p.url ? el('div', {}, new URL(p.url).pathname, p.note ? el('div', { class: 'why' }, p.note) : null) : 'Not in your sitemap', secs(p.loadMs), result(p.severity, p.reason)]))),
    card('Outside addresses your store talks to', r.domains.length ? table(['Address', 'Seen on', 'Customer data sent', 'Result'],
      r.domains.map(d => [d.host, d.pages.map(p => NAMES[p]).join(', '), d.data.join(', ') || (['google', 'facebook', 'tiktok', 'hcaptcha', 'youtube'].includes(d.kind) ? 'Not inspected (trusted)' : 'None seen'), tag(d.severity)])) : el('div', {}, 'None.')),
    r.pixels.length ? card('Google, Facebook and TikTok pixel IDs found', el('p', { class: 'muted' }, 'Confirm that each one is yours.'), el('ul', {}, ...r.pixels.map(p => el('li', {}, p)))) : ''
  );
}

$('#form').addEventListener('submit', async e => {
  e.preventDefault();
  const button = e.target.querySelector('button');
  button.disabled = true;
  $('#error').textContent = '';
  $('#result').replaceChildren();
  try {
    const res = await fetch('/api/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: $('#domain').value, code: $('#code').value }) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    for (;;) {
      const job = await (await fetch('/api/scan/' + body.id)).json();
      if (job.error) throw new Error(job.error);
      if (job.status === 'done') { render(job.result); break; }
      $('#status').textContent = job.step + '… This takes a few minutes.';
      await new Promise(ok => setTimeout(ok, 2000));
    }
  } catch (err) { $('#error').textContent = err.message; }
  $('#status').textContent = '';
  button.disabled = false;
});

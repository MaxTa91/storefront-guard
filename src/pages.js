// Pick the five pages to scan from the shop's sitemap.
const locs = xml => [...xml.matchAll(/<(url|sitemap)>([\s\S]*?)<\/\1>/g)].map(m => ({
  loc: m[2].match(/<loc>\s*([^<]+?)\s*<\/loc>/)?.[1].replace(/&amp;/g, '&'),
  lastmod: m[2].match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/)?.[1] || ''
})).filter(x => x.loc);

const BORING = /contact|about|faq|polic|privacy|terms|refund|shipping|return|track|size|wishlist|compare|search|data-sharing|accessib/i;
const PROMO = /sale|landing|promo|offer|deal|campaign|bfcm|black-?friday|holiday|launch|lp-/i;
// When a store has only standard pages, check one of these instead. Contact pages usually have a form, which the email test needs.
const FALLBACK = [/contact/i, /about/i, /faq/i];
const NEVER = /data-sharing|polic|privacy|terms|refund/i;

/** get(url) -> {status, text} */
export async function pickPages(origin, get) {
  const index = await get(origin + '/sitemap.xml');
  if (index.status !== 200) throw new Error('Could not read sitemap.xml on this store.');
  const maps = locs(index.text).map(x => x.loc);
  const read = async kind => {
    // First sitemap of each kind, default language only.
    const m = maps.find(u => new URL(u).pathname.startsWith(`/sitemap_${kind}_`));
    if (!m) return [];
    const r = await get(m);
    return r.status === 200 ? locs(r.text) : [];
  };
  // Shopify lists blog posts in sitemap_articles_*; sitemap_blogs_* holds only the blog index pages.
  const [products, collections, pages, blogs] = [await read('products'), await read('collections'), await read('pages'), [...await read('articles'), ...await read('blogs')]];
  const path = u => new URL(u).pathname;
  const newest = list => [...list].sort((a, b) => b.lastmod.localeCompare(a.lastmod));

  let product;
  for (const p of newest(products).filter(x => path(x.loc).startsWith('/products/')).slice(0, 8)) {
    const r = await get(p.loc.split('?')[0] + '.js');
    if (/"available"\s*:\s*true/.test(r.text)) { product = p.loc; break; }
  }
  const cols = collections.filter(x => path(x.loc).startsWith('/collections/'));
  const collection = (cols.find(x => !/\/(all|frontpage)$/.test(path(x.loc))) || cols[0])?.loc;
  const all = newest(pages.filter(x => path(x.loc).startsWith('/pages/')));
  const cms = all.filter(x => !BORING.test(path(x.loc)));
  let landing = (cms.find(x => PROMO.test(path(x.loc))) || cms[0])?.loc, landingNote = null;
  if (!landing) {
    const rest = all.filter(x => !NEVER.test(path(x.loc)));
    landing = FALLBACK.map(re => rest.find(x => re.test(path(x.loc)))).find(Boolean)?.loc || rest[0]?.loc;
    if (landing) landingNote = 'No landing page in your sitemap, so we checked this page instead.';
  }
  const post = newest(blogs.filter(x => /^\/blogs\/[^/]+\/[^/]+/.test(path(x.loc)) && !path(x.loc).includes('/tagged/')))[0]?.loc;

  return [['home', origin + '/'], ['collection', collection], ['product', product], ['landing', landing, landingNote], ['blog_post', post]]
    .map(([type, url, note]) => ({ type, url: url || null, ...(url && note ? { note } : {}) }));
}

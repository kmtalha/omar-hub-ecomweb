/*
  SEO + AI-search layer for the shop.

  The shop itself is a JavaScript app: products are loaded in the browser from Firebase.
  Google can run JavaScript, but most AI crawlers (ChatGPT, Claude, Perplexity ...) and
  link-preview bots (WhatsApp, Facebook) cannot. So this Worker reads the same Firebase catalog
  on the server and puts the important facts straight into the HTML:

    /                  title, description, canonical, Open Graph, JSON-LD (store + product list),
                       plus a plain product list for crawlers that do not run JavaScript
    /p/<product-id>    the same, for one product (JSON-LD Product with price + availability)
    /robots.txt        allows search engines and AI crawlers, points to the sitemap
    /sitemap.xml       home page + every product page, built from the live catalog
    /llms.txt          short plain-text summary of the store for AI assistants

  The domain is read from the incoming request, so nothing needs to be edited when you
  connect your custom domain.
*/

const DEFAULT_TITLE_SUFFIX = 'Order on WhatsApp';
const MAX_LISTED_PRODUCTS = 200;

const CURRENCY_CODES = {
  '\u09F3': 'BDT', 'Tk': 'BDT', 'BDT': 'BDT',
  '$': 'USD', '\u20AC': 'EUR', '\u00A3': 'GBP', '\u20B9': 'INR', 'Rs': 'PKR'
};

const AI_AND_SEARCH_BOTS = [
  'Googlebot', 'Bingbot',
  'OAI-SearchBot', 'ChatGPT-User', 'GPTBot',
  'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'anthropic-ai',
  'PerplexityBot', 'Perplexity-User',
  'Google-Extended', 'Applebot', 'Applebot-Extended', 'DuckAssistBot'
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method !== 'GET' && request.method !== 'HEAD') return env.ASSETS.fetch(request);

    if (path === '/robots.txt') return robotsTxt(url.origin);
    if (path === '/sitemap.xml') return sitemapXml(env, url.origin);
    if (path === '/llms.txt') return llmsTxt(env, url.origin);

    const match = path.match(/^\/p\/([^/]+)\/?$/);
    if (path === '/' || match) return renderPage(request, env, url, match ? safeDecode(match[1]) : null);

    return env.ASSETS.fetch(request);
  }
};

/* ------------------------------------------------------------------ pages */

async function renderPage(request, env, url, productId) {
  // Fetch the plain shop page (no conditional headers, so we always get a full body to rewrite)
  const headers = new Headers(request.headers);
  headers.delete('if-none-match');
  headers.delete('if-modified-since');
  const page = await env.ASSETS.fetch(new Request(url.origin + '/', { headers }));
  if (!page.ok) return page;

  let catalog;
  try { catalog = await loadCatalog(env, url.origin); } catch (err) { return page; }
  const { products, settings } = catalog;
  const storeName = settings.storeName || 'Online Store';

  let rewriter;
  let status = 200;

  if (productId) {
    const product = products.find(p => p.id === productId);
    if (!product) {
      // Unknown product link: the shop still opens for visitors, but search engines must not index it
      status = 404;
      rewriter = new HTMLRewriter().on('head', {
        element(el) { el.append('<meta name="robots" content="noindex, nofollow">', { html: true }); }
      });
    } else {
      const title = `${product.name} | ${storeName}`;
      const desc = productDescription(product, settings);
      rewriter = new HTMLRewriter()
        .on('title', { element(el) { el.setInnerContent(title); } })
        .on('meta[name="description"]', { element(el) { el.setAttribute('content', desc); } })
        .on('head', { element(el) { el.append(productHead(product, settings, url.origin, title, desc), { html: true }); } })
        .on('main', { element(el) { el.prepend(productNoscript(product, settings, url.origin), { html: true }); } });
    }
  } else {
    const title = `${storeName} | ${DEFAULT_TITLE_SUFFIX}`;
    const desc = homeDescription(settings, products);
    rewriter = new HTMLRewriter()
      .on('title', { element(el) { el.setInnerContent(title); } })
      .on('meta[name="description"]', { element(el) { el.setAttribute('content', desc); } })
      .on('#heroStoreTitle', { element(el) { el.setInnerContent(storeName); } })
      .on('#heroStoreTagline', { element(el) { if (settings.tagline) el.setInnerContent(settings.tagline); } })
      .on('head', { element(el) { el.append(homeHead(products, settings, url.origin, title, desc), { html: true }); } })
      .on('main', { element(el) { el.prepend(homeNoscript(products, settings, url.origin), { html: true }); } });
  }

  const out = new Response(rewriter.transform(page).body, { status, headers: page.headers });
  out.headers.set('content-type', 'text/html; charset=utf-8');
  out.headers.set('cache-control', 'public, max-age=120');
  out.headers.delete('etag');
  return out;
}

function homeHead(products, settings, origin, title, desc) {
  const image = homeImage(products, settings);
  const canonical = origin + '/';
  const tags = [
    `<link rel="canonical" href="${escapeAttr(canonical)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${escapeAttr(settings.storeName || '')}">`,
    `<meta property="og:title" content="${escapeAttr(title)}">`,
    `<meta property="og:description" content="${escapeAttr(desc)}">`,
    `<meta property="og:url" content="${escapeAttr(canonical)}">`,
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    `<meta name="twitter:title" content="${escapeAttr(title)}">`,
    `<meta name="twitter:description" content="${escapeAttr(desc)}">`
  ];
  if (image) tags.push(`<meta property="og:image" content="${escapeAttr(image)}">`, `<meta name="twitter:image" content="${escapeAttr(image)}">`);
  tags.push(jsonLdTag(homeSchema(products, settings, origin)));
  return tags.join('\n');
}

function productHead(product, settings, origin, title, desc) {
  const canonical = productUrl(origin, product);
  const image = previewImage(product, settings);
  const ogTitle = `${product.name} - ${money(product.price, settings)}`;
  const tags = [
    `<link rel="canonical" href="${escapeAttr(canonical)}">`,
    `<meta property="og:type" content="product">`,
    `<meta property="og:site_name" content="${escapeAttr(settings.storeName || '')}">`,
    `<meta property="og:title" content="${escapeAttr(ogTitle)}">`,
    `<meta property="og:description" content="${escapeAttr(desc)}">`,
    `<meta property="og:url" content="${escapeAttr(canonical)}">`,
    `<meta property="product:price:amount" content="${escapeAttr(String(Number(product.price) || 0))}">`,
    `<meta property="product:price:currency" content="${escapeAttr(currencyCode(settings))}">`,
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    `<meta name="twitter:title" content="${escapeAttr(ogTitle)}">`,
    `<meta name="twitter:description" content="${escapeAttr(desc)}">`
  ];
  if (image) tags.push(`<meta property="og:image" content="${escapeAttr(image)}">`, `<meta name="twitter:image" content="${escapeAttr(image)}">`);
  tags.push(jsonLdTag(productSchema(product, settings, origin)));
  return tags.join('\n');
}

/* A plain-HTML copy of the content, for crawlers that do not run JavaScript.
   Visitors with JavaScript never see it. */
function homeNoscript(products, settings, origin) {
  const items = products.slice(0, MAX_LISTED_PRODUCTS).map(p =>
    `<li><a href="${escapeAttr(productUrl(origin, p))}">${escapeHtml(p.name)}</a> - ${escapeHtml(money(p.price, settings))}` +
    `${p.category ? ` (${escapeHtml(p.category)})` : ''}` +
    `${p.description ? `: ${escapeHtml(truncate(p.description, 160))}` : ''}</li>`
  ).join('');
  return `<noscript><div style="padding:16px">` +
    `<h2>${escapeHtml(settings.storeName || 'Products')}</h2>` +
    (settings.tagline ? `<p>${escapeHtml(settings.tagline)}</p>` : '') +
    `<h2>Products</h2><ul>${items}</ul>` +
    `<p>${escapeHtml(deliverySentence(settings))}</p>` +
    `</div></noscript>`;
}

function productNoscript(product, settings, origin) {
  const images = productImages(product).slice(0, 4)
    .map((src, i) => `<img src="${escapeAttr(src)}" alt="${escapeAttr(product.name)} photo ${i + 1}" width="400">`).join('');
  const variants = Array.isArray(product.variants) && product.variants.length
    ? `<p>Options: ${escapeHtml(product.variants.join(', '))}</p>` : '';
  return `<noscript><div style="padding:16px">` +
    `<p><a href="${escapeAttr(origin + '/')}">${escapeHtml(settings.storeName || 'Home')}</a>` +
    `${product.category ? ` &rsaquo; ${escapeHtml(product.category)}` : ''}</p>` +
    `<h1>${escapeHtml(product.name)}</h1>${images}` +
    `<p>Price: ${escapeHtml(money(product.price, settings))}` +
    `${isSoldOut(product) ? ' (sold out)' : ' (in stock)'}</p>` +
    variants +
    (product.description ? `<p>${escapeHtml(product.description)}</p>` : '') +
    `<p>${escapeHtml(deliverySentence(settings))}</p>` +
    `</div></noscript>`;
}

/* -------------------------------------------------------------- structured data */

function homeSchema(products, settings, origin) {
  const name = settings.storeName || 'Online Store';
  const sameAs = ['facebook', 'instagram', 'tiktok', 'youtube']
    .map(k => String(settings[k] || '').trim()).filter(u => /^https?:\/\//i.test(u));
  const wa = digits(settings.whatsappNumber);

  const store = {
    '@type': 'OnlineStore',
    '@id': origin + '/#store',
    name,
    url: origin + '/',
    description: settings.tagline || undefined,
    logo: /^https?:\/\//i.test(settings.storeLogo || '') ? settings.storeLogo : undefined,
    sameAs: sameAs.length ? sameAs : undefined,
    currenciesAccepted: currencyCode(settings),
    paymentAccepted: 'Cash on Delivery',
    contactPoint: wa.length >= 8 ? {
      '@type': 'ContactPoint',
      contactType: 'customer service',
      telephone: '+' + wa,
      url: 'https://wa.me/' + wa
    } : undefined
  };

  return clean({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', '@id': origin + '/#website', url: origin + '/', name, inLanguage: 'en', publisher: { '@id': origin + '/#store' } },
      store,
      {
        '@type': 'ItemList',
        name: `${name} products`,
        itemListElement: products.slice(0, MAX_LISTED_PRODUCTS).map((p, i) => ({
          '@type': 'ListItem', position: i + 1, url: productUrl(origin, p), name: p.name
        }))
      }
    ]
  });
}

function productSchema(product, settings, origin) {
  const url = productUrl(origin, product);
  const images = productImages(product).slice(0, 6);
  return clean({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Product',
        '@id': url + '#product',
        name: product.name,
        description: productDescription(product, settings),
        image: images.length ? images : undefined,
        sku: product.id,
        category: product.category || undefined,
        url,
        offers: {
          '@type': 'Offer',
          url,
          priceCurrency: currencyCode(settings),
          price: String(Number(product.price) || 0),
          availability: isSoldOut(product) ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock',
          seller: { '@type': 'Organization', name: settings.storeName || undefined }
        }
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: settings.storeName || 'Home', item: origin + '/' },
          { '@type': 'ListItem', position: 2, name: product.name, item: url }
        ]
      }
    ]
  });
}

function jsonLdTag(obj) {
  // "<" is escaped so catalog text can never close the script tag
  const json = JSON.stringify(obj).replace(/</g, '\\u003c');
  return `<script type="application/ld+json">${json}</script>`;
}

/* ----------------------------------------------------------- robots / sitemap / llms */

function robotsTxt(origin) {
  const lines = [
    '# Search engines and AI assistants are welcome to read this shop.',
    'User-agent: *',
    'Allow: /',
    ''
  ];
  for (const bot of AI_AND_SEARCH_BOTS) lines.push(`User-agent: ${bot}`, 'Allow: /', '');
  lines.push(`Sitemap: ${origin}/sitemap.xml`, '');
  return textResponse(lines.join('\n'), 'text/plain; charset=utf-8', 3600);
}

async function sitemapXml(env, origin) {
  let products = [];
  try { products = (await loadCatalog(env, origin)).products; } catch (err) { /* list just the home page */ }
  const urls = [origin + '/', ...products.slice(0, 5000).map(p => productUrl(origin, p))];
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u, i) => `  <url><loc>${escapeHtml(u)}</loc><changefreq>${i === 0 ? 'daily' : 'weekly'}</changefreq><priority>${i === 0 ? '1.0' : '0.8'}</priority></url>`).join('\n') +
    '\n</urlset>\n';
  return textResponse(body, 'application/xml; charset=utf-8', 600);
}

async function llmsTxt(env, origin) {
  let catalog = { products: [], settings: {} };
  try { catalog = await loadCatalog(env, origin); } catch (err) { /* fall back to a short file */ }
  const { products, settings } = catalog;
  const name = settings.storeName || 'Online Store';
  const wa = digits(settings.whatsappNumber);

  const lines = [`# ${name}`, ''];
  if (settings.tagline) lines.push(`> ${settings.tagline}`, '');
  lines.push(
    `${name} is an online shop. Customers browse products on the website and place an order by sending a message on WhatsApp. No account is needed.`,
    '',
    '## How to order',
    `- Open a product on ${origin}/ and choose "Order on WhatsApp", or add items to the bag and send the order.`,
    wa ? `- WhatsApp: https://wa.me/${wa}` : '',
    `- ${deliverySentence(settings)}`,
    '- Payment: Cash on Delivery is available.',
    '',
    '## Products'
  );
  for (const p of products.slice(0, MAX_LISTED_PRODUCTS)) {
    const bits = [money(p.price, settings), p.category, isSoldOut(p) ? 'sold out' : 'in stock'].filter(Boolean).join(', ');
    lines.push(`- [${p.name}](${productUrl(origin, p)}): ${bits}${p.description ? '. ' + truncate(p.description, 140) : ''}`);
  }
  lines.push('', '## Optional', `- [Sitemap](${origin}/sitemap.xml)`, '');
  return textResponse(lines.filter(l => l !== undefined).join('\n'), 'text/plain; charset=utf-8', 600);
}

function textResponse(body, type, maxAge) {
  return new Response(body, { headers: { 'content-type': type, 'cache-control': `public, max-age=${maxAge}` } });
}

/* ----------------------------------------------------------------- catalog data */

async function loadCatalog(env, origin) {
  // Reuse the keys already in firebase-config.js so they only live in one place
  const cfgRes = await env.ASSETS.fetch(new Request(origin + '/firebase-config.js'));
  const cfgText = await cfgRes.text();
  const projectId = (cfgText.match(/projectId:\s*"([^"]+)"/) || [])[1];
  const apiKey = (cfgText.match(/apiKey:\s*"([^"]+)"/) || [])[1];
  if (!projectId) throw new Error('No Firebase project id');

  const api = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/store/catalog` +
    (apiKey ? `?key=${apiKey}` : '');
  const res = await fetch(api, { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!res.ok) throw new Error('Catalog not available');
  const data = decodeFields((await res.json()).fields || {});
  const products = (data.products || []).filter(p => p && typeof p.id === 'string' && p.id && p.name);
  return { products, settings: data.settings || {} };
}

// Firestore's REST format wraps every value, e.g. {"stringValue": "x"}. This unwraps it.
export function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return null;
}

export function decodeFields(fields) {
  const out = {};
  for (const key of Object.keys(fields)) out[key] = decodeValue(fields[key]);
  return out;
}

/* ---------------------------------------------------------------------- helpers */

function productUrl(origin, product) { return `${origin}/p/${encodeURIComponent(product.id)}`; }
function isSoldOut(product) { return product.stock === 'sold_out'; }
function digits(v) { return String(v || '').replace(/\D/g, ''); }
function truncate(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '\u2026' : s; }

function money(price, settings) {
  return `${settings.currency || ''}${(Number(price) || 0).toLocaleString('en-US')}`;
}

function currencyCode(settings) {
  const raw = String(settings.currencyCode || settings.currency || '').trim();
  if (/^[A-Z]{3}$/.test(raw)) return raw;
  return CURRENCY_CODES[raw] || 'BDT';
}

function deliverySentence(settings) {
  const inside = Number(settings.insideFee), outside = Number(settings.outsideFee);
  const parts = [];
  if (inside >= 0 && settings.insideFee !== undefined) parts.push(`inside the city ${money(inside, settings)}`);
  if (outside >= 0 && settings.outsideFee !== undefined) parts.push(`outside the city ${money(outside, settings)}`);
  return parts.length ? `Delivery charge: ${parts.join(', ')}. Cash on Delivery available.` : 'Cash on Delivery available.';
}

function homeDescription(settings, products) {
  const base = settings.tagline || `Browse our collection and order in one tap on WhatsApp.`;
  const cats = [];
  products.forEach(p => { if (p.category && !cats.includes(p.category)) cats.push(p.category); });
  const extra = cats.length ? ` Shop ${cats.slice(0, 4).join(', ')}.` : '';
  return truncate(`${base}${extra} Cash on Delivery available.`, 160);
}

function productDescription(product, settings) {
  const own = truncate(product.description, 160);
  if (own) return own;
  return truncate(`Buy ${product.name} for ${money(product.price, settings)} from ${settings.storeName || 'our shop'}. Order on WhatsApp, Cash on Delivery available.`, 160);
}

function productImages(product) {
  const list = Array.isArray(product.images) && product.images.length ? product.images : [product.image];
  return list.filter(u => /^https?:\/\//i.test(u || ''));
}

// A square, white-padded copy of the photo looks right inside a WhatsApp preview card
function previewImage(product, settings) {
  const first = productImages(product)[0] || (/^https?:\/\//i.test(settings.storeLogo || '') ? settings.storeLogo : '');
  if (!first) return '';
  if (first.includes('res.cloudinary.com') && first.includes('/image/upload/') && !/\/image\/upload\/[^/]*(w_|f_)/.test(first)) {
    return first.replace('/image/upload/', '/image/upload/f_jpg,q_auto,w_800,h_800,c_pad,b_white/');
  }
  return first;
}

function homeImage(products, settings) {
  if (/^https?:\/\//i.test(settings.storeLogo || '')) return settings.storeLogo;
  for (const p of products) { const img = previewImage(p, settings); if (img) return img; }
  return '';
}

// Drops empty values so the JSON-LD stays valid and compact
function clean(value) {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      const v = clean(value[k]);
      if (v !== undefined && v !== null && v !== '') out[k] = v;
    }
    return out;
  }
  return value;
}

function safeDecode(value) { try { return decodeURIComponent(value); } catch (e) { return value; } }

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

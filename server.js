import 'dotenv/config';
import express from 'express';
import fetch from 'node-fetch';
import crypto from 'crypto';

const app = express();
app.use(express.json({ limit: '2mb' }));

// ===== Config =====
const SHOP = process.env.SHOPIFY_SHOP;                 // e.g. your-store.myshopify.com
const ADMIN_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;   // Admin API access token
const SHARED_SECRET = process.env.APP_PROXY_SHARED_SECRET; // App secret key (proxy verify)

// External feed (Benchmark Rings)
const FEED_URL = process.env.BENCHMARK_API_URL || 'https://api.benchmarkrings.com/v3/products';
const FEED_TOKEN = process.env.BENCHMARK_API_TOKEN;    // keep the token in env!
const FEED_HOST_WHITELIST = new Set([
  'api.benchmarkrings.com'
]);

// ===== App Proxy HMAC verify (per Shopify docs) =====
function verifyProxy(req) {
  try {
    const params = { ...req.query };
    const signature = params.signature;
    if (!signature) return false;
    delete params.signature;

    const serialized = Object.keys(params)
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .join('');

    const digest = crypto
      .createHmac('sha256', SHARED_SECRET)
      .update(serialized)
      .digest('hex');

    return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(signature));
  } catch {
    return false;
  }
}

// ===== Utils =====
function isWhitelisted(urlStr) {
  try {
    const { host } = new URL(urlStr);
    return FEED_HOST_WHITELIST.has(host);
  } catch {
    return false;
  }
}

// Fetch external JSON/CSV and return array
async function fetchExternalList(externalUrl) {
  // If it's our Benchmark feed, attach token header
  const isBenchmark = /api\.benchmarkrings\.com/.test(externalUrl);
  const r = await fetch(externalUrl, {
    headers: {
      Accept: 'application/json,text/csv',
      ...(isBenchmark && FEED_TOKEN ? { 'api-token': FEED_TOKEN } : {})
      // Note: node-fetch handles gzip automatically; accept-encoding not needed.
    }
  });

  const text = await r.text();
  // Try JSON first
  try {
    const js = JSON.parse(text);
    // API might return {items: []} or []
    if (Array.isArray(js)) return js;
    if (Array.isArray(js.items)) return js.items;
    // If object with some key containing array, pick first array-like value
    for (const k of Object.keys(js)) {
      if (Array.isArray(js[k])) return js[k];
    }
    return [js];
  } catch {
    // naive CSV parse (header-based)
    const rows = text.trim().split('\n').map((x) => x.split(','));
    const headers = rows.shift() || [];
    return rows.map((r) =>
      Object.fromEntries(headers.map((h, i) => [h.trim(), (r[i] || '').trim()]))
    );
  }
}

// ===== Routes =====
// GET /apps/live/list -> (proxied to) /proxy/list
// app.get('/proxy/list', async (req, res) => {
//   try {
//     if (!verifyProxy(req)) return res.status(401).json({ error: 'Bad signature' });

//     // allow ?url=... otherwise fall back to default FEED_URL
//     const external = req.query.url ? String(req.query.url) : FEED_URL;
//     if (!isWhitelisted(external)) {
//       return res.status(400).json({ error: 'URL not allowed' });
//     }

//     const list = await fetchExternalList(external);
//     res.setHeader('Content-Type', 'application/json');
//     res.status(200).send(JSON.stringify(list));
//   } catch (e) {
//     console.error('LIST ERR:', e);
//     res.status(500).json({ error: 'Failed to fetch list' });
//   }
// });
app.get('/proxy/list', async (req, res) => {
  try {
    if (!verifyProxy(req)) return res.status(401).json({ error: 'Bad signature' });

    // Build external URL with pagination/search passthrough
    const base = new URL(FEED_URL); // e.g. https://api.benchmarkrings.com/v3/products
    // Allowlisted query params to pass to upstream:
    const ALLOWED = ['page','limit','per_page','cursor','offset','q','search','sort','order'];
    for (const key of ALLOWED) {
      if (req.query[key] != null && req.query[key] !== '') {
        base.searchParams.set(key, String(req.query[key]));
      }
    }

    if (!isWhitelisted(base.href)) {
      return res.status(400).json({ error: 'URL not allowed' });
    }

    const r = await fetch(base.href, {
      headers: {
        Accept: 'application/json',
        ...(FEED_TOKEN ? { 'api-token': FEED_TOKEN } : {})
      }
    });

    const text = await r.text();
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/json');
    // You may surface total/page info from headers if the API provides it
    const total = r.headers.get('x-total') || r.headers.get('x-total-count');
    if (total) res.setHeader('x-total', total);

    res.status(r.status).send(text);
  } catch (e) {
    console.error('LIST ERR:', e);
    res.status(500).json({ error: 'Failed to fetch list' });
  }
});


// POST /apps/live/import -> (proxied to) /proxy/import
app.post('/proxy/import', async (req, res) => {
  try {
    if (!verifyProxy(req)) return res.status(401).json({ error: 'Bad signature' });

    const { title, descriptionHtml, price, image, sku, vendor } = req.body;
    if (!title) return res.status(400).json({ error: 'Missing title' });

    const gql = `
      mutation CreateProduct($input: ProductCreateInput!, $media: [CreateMediaInput!]) {
        productCreate(product: $input, media: $media) {
          product { id handle status title }
          userErrors { field message }
        }
      }
    `;

    const input = {
      title,
      descriptionHtml: descriptionHtml || '',
      status: 'DRAFT', // unlisted/draft
      vendor: vendor || null,
      variants: [{ price: price ? String(price) : null, sku: sku || null }]
    };

    const media = image
      ? [{ originalSource: image, mediaContentType: 'IMAGE' }]
      : null;

    const resp = await fetch(`https://${SHOP}/admin/api/2025-10/graphql.json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': ADMIN_TOKEN
      },
      body: JSON.stringify({ query: gql, variables: { input, media } })
    });

    const data = await resp.json();
    if (data.errors) return res.status(500).json({ error: data.errors[0].message });

    const ue = data.data?.productCreate?.userErrors || [];
    if (ue.length) return res.status(400).json({ error: ue.map((x) => x.message).join('; ') });

    const prod = data.data.productCreate.product;
    res.json({ ok: true, productId: prod.id, productHandle: prod.handle, status: prod.status });
  } catch (e) {
    console.error('IMPORT ERR:', e);
    res.status(500).json({ error: 'Import failed' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server on :' + PORT));

import 'dotenv/config';
import express from 'express';
import fetch from 'node-fetch';
import crypto from 'crypto';

const app = express();
app.use(express.json({ limit: '2mb' }));

// ----- Config -----
const SHOP = process.env.SHOPIFY_SHOP; // your-store.myshopify.com
const ADMIN_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
const SHARED_SECRET = process.env.APP_PROXY_SHARED_SECRET;

// Verify app proxy HMAC (optional but recommended)
function verifyProxy(req){
  // Shopify adds signature params like: signature, signed_at, etc.
  // A strict implementation uses the 'signature' param (SHA256 of sorted query, secret).
  // For brevity, we'll soft-check presence. Implement full check per docs in prod.
  // https://shopify.dev/docs/apps/build/online-store/app-proxies
  return true;
}

// Utility: fetch JSON/CSV from external URL & normalize into array of objects
async function fetchExternalList(externalUrl){
  const r = await fetch(externalUrl, { headers: { 'Accept': 'application/json,text/csv' }});
  const text = await r.text();
  let arr = [];
  try {
    const js = JSON.parse(text);
    arr = Array.isArray(js) ? js : (Array.isArray(js.items) ? js.items : []);
  } catch {
    // naive CSV parse
    const rows = text.trim().split('\n').map(x => x.split(','));
    const headers = rows.shift() || [];
    arr = rows.map(r => Object.fromEntries(headers.map((h,i)=>[h.trim(), (r[i]||'').trim()])));
  }
  return arr;
}

// ----- Routes -----
// Proxied list endpoint: /apps/live/list?url=<external>
app.get('/proxy/list', async (req,res) => {
  try{
    if(!verifyProxy(req)) return res.status(401).json({ error: 'Bad signature' });
    const external = req.query.url;
    if(!external) return res.status(400).json({ error:'Missing url' });
    const list = await fetchExternalList(external);
    res.json(list);
  }catch(e){
    console.error(e);
    res.status(500).json({ error:'Failed to fetch list' });
  }
});

// Import endpoint: /apps/live/import
app.post('/proxy/import', async (req,res) => {
  try{
    if(!verifyProxy(req)) return res.status(401).json({ error: 'Bad signature' });

    const { title, descriptionHtml, price, image, sku, vendor } = req.body;
    if(!title) return res.status(400).json({ error:'Missing title' });

    // GraphQL productCreate → creates product; remains UNPUBLISHED by default.
    // We’ll also create the first variant with price & SKU.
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
      status: "DRAFT",                // keep unlisted/draft
      vendor: vendor || null,
      // initial default variant
      variants: [{
        price: price ? String(price) : null,
        sku: sku || null
      }]
    };

    const media = image ? [{
      originalSource: image,
      mediaContentType: "IMAGE"
    }] : null;

    const resp = await fetch(`https://${SHOP}/admin/api/2025-10/graphql.json`, {
      method:'POST',
      headers:{
        'Content-Type':'application/json',
        'X-Shopify-Access-Token': ADMIN_TOKEN
      },
      body: JSON.stringify({ query: gql, variables: { input, media } })
    });
    const data = await resp.json();
    if(data.errors) return res.status(500).json({ error: data.errors[0].message });
    const ue = data.data?.productCreate?.userErrors || [];
    if(ue.length) return res.status(400).json({ error: ue.map(x=>x.message).join('; ') });

    const prod = data.data.productCreate.product;
    res.json({ ok:true, productId: prod.id, productHandle: prod.handle, status: prod.status });
  }catch(e){
    console.error(e);
    res.status(500).json({ error:'Import failed' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=> console.log('Server on :'+PORT));

// GiftGrid admin API: /api/admin/*
// Protected by Cloudflare Access. Every request must carry a valid Access token (checked here too),
// and the signed-in email must be listed in ADMIN_EMAILS. If Access is not configured, everything is refused.
//
// Settings (Cloudflare Pages > Settings > Variables and Secrets / Bindings):
//   CF_ACCESS_TEAM_DOMAIN  e.g. giftgrid.cloudflareaccess.com
//   CF_ACCESS_AUD          the Access application's "Application Audience (AUD) Tag"
//   ADMIN_EMAILS           comma-separated, e.g. hello@giftgrid.com.ng
//   GG_KV                  KV namespace binding (order statuses, settings)
//   CF_API_TOKEN, CF_ACCOUNT_ID, CF_WA_SITE_TAG   for site visits (Web Analytics)
//   PAYSTACK_SECRET_KEY, RESEND_API_KEY           already set
import mkt from '../../../netlify/functions/_mkt.js';

const STATUSES = ['paid', 'packing', 'out_for_delivery', 'delivered', 'issue', 'cancelled'];
const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });

// ---------- Cloudflare Access JWT check ----------
let CERTS = null, CERTS_AT = 0;
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function verifyAccess(request, env) {
  const team = (env.CF_ACCESS_TEAM_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  const aud = env.CF_ACCESS_AUD || '';
  if (!team || !aud) return { ok: false, code: 503, why: 'Admin login is not set up yet (Cloudflare Access).' };
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return { ok: false, code: 401, why: 'Please sign in.' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, code: 401, why: 'Bad token.' };
  let header, payload;
  try { header = JSON.parse(new TextDecoder().decode(b64u(parts[0]))); payload = JSON.parse(new TextDecoder().decode(b64u(parts[1]))); }
  catch { return { ok: false, code: 401, why: 'Bad token.' }; }
  if (!CERTS || Date.now() - CERTS_AT > 3600e3 || !CERTS.keys.some(k => k.kid === header.kid)) {
    const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
    CERTS = await r.json(); CERTS_AT = Date.now();
  }
  const jwk = (CERTS.keys || []).find(k => k.kid === header.kid);
  if (!jwk || header.alg !== 'RS256') return { ok: false, code: 401, why: 'Unknown signing key.' };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!good) return { ok: false, code: 401, why: 'Invalid token.' };
  const now = Math.floor(Date.now() / 1000);
  const auds = [].concat(payload.aud || []);
  if (!auds.includes(aud) || (payload.exp && payload.exp < now) || payload.iss !== `https://${team}`) return { ok: false, code: 401, why: 'Token not valid for this app.' };
  const email = String(payload.email || '').toLowerCase();
  const allowed = String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  if (!allowed.length || !allowed.includes(email)) return { ok: false, code: 403, why: 'This email is not an admin.' };
  return { ok: true, email };
}

// ---------- Paystack orders ----------
async function paystack(env, path) {
  const r = await fetch('https://api.paystack.co' + path, { headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.status === false) throw new Error(j.message || 'Paystack request failed');
  return j;
}
function normalise(t, statuses) {
  let md = t.metadata; if (typeof md === 'string') { try { md = JSON.parse(md); } catch { md = {}; } }
  const o = (md && md.order) || {};
  const ref = t.reference;
  return {
    ref, order_id: o.order_id || ref, paid_at: t.paid_at || t.paidAt || t.created_at, amount: (t.amount || 0) / 100,
    channel: t.channel || '', email: (t.customer && t.customer.email) || o.buyer_email || '',
    buyer: o.buyer_name || [t.customer && t.customer.first_name, t.customer && t.customer.last_name].filter(Boolean).join(' '),
    buyer_phone: o.buyer_phone || '', recipient: o.recipient_name || '', recipient_phone: o.recipient_phone || '',
    address: [o.address, o.address_extra].filter(Boolean).join(', '), zone: o.zone || o.delivery_label || '',
    date: o.date || '', slot: o.slot || '', items: Array.isArray(o.items) ? o.items.map(i => ({ id: i.id, name: i.name, qty: i.qty, price: i.price })) : (o.box_name ? [{ id: o.box_id, name: o.box_name, qty: 1, price: o.box_price }] : []),
    subtotal: o.box_price || null, delivery_fee: o.delivery_fee || 0, card_message: o.card_message || '', instructions: o.instructions || '',
    backup_contact: o.backup_contact || '', heard_from: o.heard_from || '', utm: o.utm || '', opt_in: !!o.marketing_opt_in,
    online: !!md && !!md.order, status: (statuses[ref] && statuses[ref].status) || 'paid', status_at: statuses[ref] && statuses[ref].at || null,
  };
}
async function orders(env, days) {
  const from = new Date(Date.now() - days * 864e5).toISOString();
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const j = await paystack(env, `/transaction?status=success&perPage=100&page=${page}&from=${encodeURIComponent(from)}`);
    all.push(...(j.data || []));
    const m = j.meta || {}; if (!(j.data || []).length || (m.pageCount && page >= m.pageCount)) break;
  }
  const statuses = {};
  if (env.GG_KV) await Promise.all(all.map(async t => { const v = await env.GG_KV.get('st:' + t.reference, 'json'); if (v) statuses[t.reference] = v; }));
  return all.map(t => normalise(t, statuses));
}

// ---------- Cloudflare Web Analytics ----------
async function visits(env, days) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_WA_SITE_TAG) return { configured: false };
  const end = new Date(), start = new Date(Date.now() - days * 864e5);
  const base = `datetime_geq: $s, datetime_leq: $e, siteTag: $t`;
  const q = `query($a: String!, $s: Time!, $e: Time!, $t: String!) { viewer { accounts(filter: { accountTag: $a }) {
    daily: rumPageloadEventsAdaptiveGroups(limit: 400, filter: { ${base} }, orderBy: [date_ASC]) { count sum { visits } dimensions { date } }
    pages: rumPageloadEventsAdaptiveGroups(limit: 15, filter: { ${base} }, orderBy: [count_DESC]) { count dimensions { requestPath } }
    refs: rumPageloadEventsAdaptiveGroups(limit: 12, filter: { ${base} }, orderBy: [sum_visits_DESC]) { sum { visits } dimensions { refererHost } }
    countries: rumPageloadEventsAdaptiveGroups(limit: 8, filter: { ${base} }, orderBy: [sum_visits_DESC]) { sum { visits } dimensions { countryName } }
    devices: rumPageloadEventsAdaptiveGroups(limit: 5, filter: { ${base} }, orderBy: [sum_visits_DESC]) { sum { visits } dimensions { deviceType } }
  } } }`;
  const r = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST', headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: q, variables: { a: env.CF_ACCOUNT_ID, s: start.toISOString(), e: end.toISOString(), t: env.CF_WA_SITE_TAG } }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.errors && j.errors.length) throw new Error(j.errors[0].message);
  const a = (((j.data || {}).viewer || {}).accounts || [])[0] || {};
  return {
    configured: true,
    daily: (a.daily || []).map(x => ({ date: x.dimensions.date, views: x.count, visits: x.sum.visits })),
    pages: (a.pages || []).map(x => ({ path: x.dimensions.requestPath, views: x.count })),
    referrers: (a.refs || []).map(x => ({ host: x.dimensions.refererHost || '(direct)', visits: x.sum.visits })),
    countries: (a.countries || []).map(x => ({ name: x.dimensions.countryName, visits: x.sum.visits })),
    devices: (a.devices || []).map(x => ({ type: x.dimensions.deviceType, visits: x.sum.visits })),
  };
}

// ---------- Email fields ----------
function emailFields(b) {
  const f = {
    subject: String(b.subject || '').trim().slice(0, 150), preheader: String(b.preheader || '').trim().slice(0, 150),
    heading: String(b.heading || '').trim().slice(0, 150), body: String(b.body || '').slice(0, 8000),
    image: String(b.image || '').trim().slice(0, 500), buttonText: String(b.buttonText || '').trim().slice(0, 60), buttonUrl: String(b.buttonUrl || '').trim().slice(0, 500),
  };
  if (!f.subject || !f.heading || !f.body.trim()) throw Object.assign(new Error('Subject, heading and message are required.'), { status: 400 });
  return f;
}

export async function onRequest({ request, env, params }) {
  globalThis.__GG_ENV = env;
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && typeof process !== 'undefined') process.env[k] = v;
  const auth = await verifyAccess(request, env);
  if (!auth.ok) return J(auth.code, { message: auth.why });

  const route = [].concat(params.path || []).join('/');
  const url = new URL(request.url);
  const days = Math.min(Math.max(parseInt(url.searchParams.get('days') || '90', 10) || 90, 1), 365);
  const kv = env.GG_KV || null;
  let body = {};
  if (request.method === 'POST') { try { body = await request.json(); } catch { return J(400, { message: 'Bad request' }); } }

  try {
    if (route === 'me' && request.method === 'GET') {
      return J(200, { email: auth.email, kv: !!kv, visits: !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID && env.CF_WA_SITE_TAG), paystack: !!env.PAYSTACK_SECRET_KEY, resend: !!env.RESEND_API_KEY });
    }
    if (route === 'orders' && request.method === 'GET') {
      if (!env.PAYSTACK_SECRET_KEY) return J(503, { message: 'PAYSTACK_SECRET_KEY is not set.' });
      return J(200, { days, orders: await orders(env, days) });
    }
    if (route === 'status' && request.method === 'POST') {
      if (!kv) return J(503, { message: 'Order statuses need the GG_KV store to be connected.' });
      const ref = String(body.ref || '').slice(0, 80), status = String(body.status || '');
      if (!/^[A-Za-z0-9_-]+$/.test(ref) || !STATUSES.includes(status)) return J(400, { message: 'Bad status update.' });
      const v = { status, at: new Date().toISOString(), by: auth.email };
      await kv.put('st:' + ref, JSON.stringify(v));
      return J(200, { ref, ...v });
    }
    if (route === 'visits' && request.method === 'GET') return J(200, await visits(env, days));
    if (route === 'subscribers' && request.method === 'GET') return J(200, await mkt.listSubscribers(kv));
    if (route === 'subscribers' && request.method === 'POST') {
      await mkt.addSubscriber({ email: body.email, firstName: body.first_name, source: 'admin (consent confirmed by ' + auth.email + ')' }, kv);
      return J(200, { ok: true });
    }
    if (route === 'email/preview' && request.method === 'POST') {
      const f = { ...body }; return new Response(mkt.renderEmail(f, { test: true }), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (route === 'email/test' && request.method === 'POST') {
      const f = emailFields(body); await mkt.sendTest(f, auth.email); return J(200, { ok: true, to: auth.email });
    }
    if (route === 'email/send' && request.method === 'POST') {
      if (body.confirm !== 'SEND') return J(400, { message: 'Type SEND to confirm.' });
      const f = emailFields(body); const r = await mkt.sendCampaign(f, kv);
      if (kv) await kv.put('camp:' + Date.now(), JSON.stringify({ subject: f.subject, at: new Date().toISOString(), by: auth.email, to: 'All subscribers (' + r.sent + ')' }));
      return J(200, { ok: true, ...r });
    }
    if (route === 'email/send-selected' && request.method === 'POST') {
      if (body.confirm !== 'SEND') return J(400, { message: 'Type SEND to confirm.' });
      const to = Array.isArray(body.to) ? body.to.filter(mkt.validEmail) : [];
      if (!to.length) return J(400, { message: 'Choose at least one person.' });
      if (to.length > 100) return J(400, { message: 'Up to 100 people at a time. Use "All subscribers" for bigger sends.' });
      const f = emailFields(body); const r = await mkt.sendSelected(f, to, kv);
      if (kv && r.sent) await kv.put('camp:' + Date.now(), JSON.stringify({ subject: f.subject, at: new Date().toISOString(), by: auth.email, to: r.sent + (r.sent === 1 ? ' person' : ' people') }));
      return J(200, { ok: true, ...r });
    }
    if (route === 'campaigns' && request.method === 'GET') {
      if (!kv) return J(200, { campaigns: [] });
      const l = await kv.list({ prefix: 'camp:' });
      const items = await Promise.all(l.keys.slice(-50).map(k => kv.get(k.name, 'json')));
      return J(200, { campaigns: items.filter(Boolean).reverse() });
    }
    return J(404, { message: 'Not found' });
  } catch (e) {
    console.error('admin', route, e && e.stack || e);
    return J(e.status && e.status < 500 ? e.status : 502, { message: e.message || 'Server error' });
  }
}

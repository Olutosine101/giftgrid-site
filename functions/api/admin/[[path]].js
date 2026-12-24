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

const STATUSES = ['awaiting', 'paid', 'packing', 'out_for_delivery', 'delivered', 'issue', 'cancelled'];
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
    subtotal: o.box_price || null, delivery_fee: o.delivery_fee || 0, bulk_fee: o.bulk_fee || 0, slot_fee: o.slot_fee || 0, card_message: o.card_message || '', instructions: o.instructions || '',
    backup_contact: o.backup_contact || '', heard_from: o.heard_from || '', utm: o.utm || '', opt_in: !!o.marketing_opt_in,
    online: !!md && !!md.order, emailed: !!(statuses[ref] && statuses[ref].emailed), status: (statuses[ref] && statuses[ref].status) || 'paid', status_at: statuses[ref] && statuses[ref].at || null,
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
  if (env.GG_KV) await Promise.all(all.map(async t => { const [v, d] = await Promise.all([env.GG_KV.get('st:' + t.reference, 'json'), env.GG_KV.get('dlv:' + t.reference)]); if (v || d) statuses[t.reference] = { ...(v || { status: 'paid' }), emailed: !!d }; }));
  const list = all.map(t => normalise(t, statuses));
  return list.concat(await manualOrders(env.GG_KV, from));
}
// ---------- Manual orders (paid outside Paystack, e.g. bank transfer) ----------
async function manualOrders(kv, from) {
  if (!kv) return [];
  const out = []; let cursor;
  do {
    const l = await kv.list({ prefix: 'mo:', cursor }); cursor = l.list_complete ? null : l.cursor;
    for (const k of l.keys) {
      const ref = k.name.slice(3);
      const [o, st, d] = await Promise.all([kv.get(k.name, 'json'), kv.get('st:' + ref, 'json'), kv.get('dlv:' + ref)]);
      if (!o || (from && o.paid_at < from)) continue;
      out.push({ ...o, ref, online: false, manual: true, emailed: !!d, status: (st && st.status) || 'paid', status_at: (st && st.at) || null });
    }
  } while (cursor);
  return out;
}
function manualFields(b) {
  const t = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 20).map(i => ({ name: t(i.name, 120), qty: Math.max(1, parseInt(i.qty, 10) || 1), price: Math.max(0, Number(i.price) || 0) })).filter(i => i.name);
  const o = {
    paid_at: (b.paid_at && !isNaN(Date.parse(b.paid_at))) ? new Date(b.paid_at).toISOString() : new Date().toISOString(),
    amount: Math.max(0, Number(b.amount) || 0), channel: t(b.channel || 'bank transfer', 60), email: t(b.email, 200).toLowerCase(),
    buyer: t(b.buyer, 120), buyer_phone: t(b.buyer_phone, 40), recipient: t(b.recipient, 120), recipient_phone: t(b.recipient_phone, 40),
    address: t(b.address, 400), zone: t(b.zone, 80), date: t(b.date, 20), slot: t(b.slot, 40), items,
    subtotal: null, delivery_fee: Math.max(0, Number(b.delivery_fee) || 0), card_message: t(b.card_message, 1000), instructions: t(b.instructions, 1000),
    backup_contact: '', heard_from: t(b.heard_from, 80), utm: '', opt_in: false, notes: t(b.notes, 1000),
  };
  if (!o.buyer || !items.length) throw Object.assign(new Error('Customer name and at least one item are required.'), { status: 400 });
  if (o.email && !mkt.validEmail(o.email)) throw Object.assign(new Error('That email address looks wrong.'), { status: 400 });
  return o;
}

// ---------- Cloudflare Web Analytics ----------
// Cloudflare samples long time ranges (numbers come back rounded, e.g. 20, 30, 70), but answers exactly for a week.
// So the range is fetched one week at a time, in separate requests, and added up. Visits to /admin (our own) are left out.
const WA_FIELDS = (i, f) => `
    d${i}: rumPageloadEventsAdaptiveGroups(limit: 10, filter: ${f}, orderBy: [date_ASC]) { count sum { visits } dimensions { date } }
    p${i}: rumPageloadEventsAdaptiveGroups(limit: 50, filter: ${f}, orderBy: [count_DESC]) { count dimensions { requestPath } }
    r${i}: rumPageloadEventsAdaptiveGroups(limit: 30, filter: ${f}, orderBy: [sum_visits_DESC]) { sum { visits } dimensions { refererHost } }
    c${i}: rumPageloadEventsAdaptiveGroups(limit: 30, filter: ${f}, orderBy: [sum_visits_DESC]) { sum { visits } dimensions { countryName } }
    v${i}: rumPageloadEventsAdaptiveGroups(limit: 5, filter: ${f}, orderBy: [sum_visits_DESC]) { sum { visits } dimensions { deviceType } }`;
async function waQuery(env, windows) {
  const vars = { a: env.CF_ACCOUNT_ID, t: env.CF_WA_SITE_TAG };
  let defs = '$a: String!, $t: String!', body = '';
  windows.forEach((w, i) => {
    vars['s' + i] = w[0]; vars['e' + i] = w[1]; defs += `, $s${i}: Time!, $e${i}: Time!`;
    body += WA_FIELDS(i, `{ datetime_geq: $s${i}, datetime_lt: $e${i}, siteTag: $t, requestPath_notlike: "/admin%" }`);
  });
  const r = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST', headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `query(${defs}) { viewer { accounts(filter: { accountTag: $a }) { ${body} } } }`, variables: vars }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.errors && j.errors.length) throw new Error(j.errors[0].message);
  return (((j.data || {}).viewer || {}).accounts || [])[0] || {};
}
async function visits(env, days, kv) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_WA_SITE_TAG) return { configured: false };
  // Whole days, on the same (UTC) day boundaries Cloudflare uses for its daily totals.
  const DAY = 864e5, now = Date.now();
  const todayStart = Math.floor(now / DAY) * DAY;
  const start = todayStart - (days - 1) * DAY;
  // Cloudflare keeps exact counts for about 8 days; older data is a 1-in-10 sample (numbers rounded to 10).
  // Recent days are fetched in small 3-day requests (exact); older days in weekly/4-weekly requests.
  const exactFrom = Math.max(start, todayStart - 7 * DAY);
  const windows = [];
  const oldStep = (days > 182 ? 28 : 7) * DAY;
  for (let t = start; t < exactFrom; t += oldStep) windows.push([t, Math.min(t + oldStep, exactFrom)]);
  for (let t = exactFrom; t < now; t += 3 * DAY) windows.push([t, Math.min(t + 3 * DAY, now)]);
  const iso = t => new Date(t).toISOString();
  const results = await Promise.all(windows.map(w => waQuery(env, [[iso(w[0]), iso(w[1])]])));
  const daily = {}, pages = {}, refs = {}, countries = {}, devices = {};
  const add = (m, k, n) => { m[k] = (m[k] || 0) + n; };
  results.forEach(acc => {
    (acc.d0 || []).forEach(x => { const d = daily[x.dimensions.date] = daily[x.dimensions.date] || { views: 0, visits: 0 }; d.views += x.count; d.visits += x.sum.visits; });
    (acc.p0 || []).forEach(x => add(pages, x.dimensions.requestPath, x.count));
    (acc.r0 || []).forEach(x => { const h = x.dimensions.refererHost || ''; if (/(^|\.)giftgrid\.com\.ng$|cloudflareaccess\.com$/.test(h)) return; add(refs, h || 'Direct or unknown', x.sum.visits); });
    (acc.c0 || []).forEach(x => add(countries, x.dimensions.countryName, x.sum.visits));
    (acc.v0 || []).forEach(x => add(devices, x.dimensions.deviceType, x.sum.visits));
  });
  // Keep exact daily totals in KV so they stay exact after Cloudflare rounds them; use saved values for older days.
  const exactDay = iso(exactFrom).slice(0, 10), today = iso(now).slice(0, 10);
  if (kv) {
    await Promise.all(Object.entries(daily).filter(([d]) => d >= exactDay && d < today).map(([d, v]) => kv.put('wa:' + d, JSON.stringify(v))));
    const older = []; for (let t = start; t < exactFrom; t += DAY) older.push(iso(t).slice(0, 10));
    const saved = await Promise.all(older.map(d => kv.get('wa:' + d, 'json')));
    older.forEach((d, i) => { if (saved[i]) daily[d] = { ...saved[i], saved: true }; });
  }
  const top = (m, n, key, val) => Object.entries(m).filter(e => e[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ [key]: k, [val]: v }));
  const dates = Object.keys(daily).sort();
  return {
    configured: true, since: dates[0] || null, exactFrom: exactDay,
    daily: dates.map(d => ({ date: d, views: daily[d].views, visits: daily[d].visits, est: d < exactDay && !daily[d].saved })),
    pages: top(pages, 15, 'path', 'views'), referrers: top(refs, 12, 'host', 'visits'),
    countries: top(countries, 8, 'name', 'visits'), devices: top(devices, 5, 'type', 'visits'),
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

// ---------- Sent-email history ----------
// Every real send is logged as log:<ts>-<rand> (metadata) and eml:<same> (the email's HTML, kept 1 year).
async function logSend(kv, e, html, at) {
  if (!kv) return;
  const t = at ? Date.parse(at) : Date.now();
  const k = String(t).padStart(14, '0') + '-' + Math.random().toString(36).slice(2, 6);
  await kv.put('log:' + k, JSON.stringify({ ...e, at: new Date(t).toISOString() }));
  if (html) await kv.put('eml:' + k, html, { expirationTtl: 365 * 864e2 });
}
async function listAll(kv, prefix) {
  const keys = []; let cursor;
  do { const l = await kv.list({ prefix, cursor }); keys.push(...l.keys); cursor = l.list_complete ? null : l.cursor; } while (cursor);
  return keys;
}
async function history(kv) {
  if (!kv) return [];
  const [logs, camps, invs, dlvs] = await Promise.all(['log:', 'camp:', 'inv:', 'dlv:'].map(p => listAll(kv, p)));
  const out = [];
  await Promise.all(logs.slice(-300).map(async k => { const v = await kv.get(k.name, 'json'); if (v) out.push({ ...v, key: k.name.slice(4), view: v.hasHtml !== false }); }));
  await Promise.all(camps.map(async k => { const v = await kv.get(k.name, 'json'); if (v) out.push({ type: 'Marketing', subject: v.subject, to: v.to || 'All subscribers', by: v.by, at: v.at }); }));
  await Promise.all(invs.map(async k => { const v = await kv.get(k.name, 'json'); if (v) out.push({ type: 'Invoice', subject: v.subject, to: v.to, by: v.by, at: v.at, attachment: v.filename }); }));
  await Promise.all(dlvs.map(async k => { const v = await kv.get(k.name, 'json'); if (v && !v.logged) out.push({ type: 'Delivery photos', subject: 'Your GiftGrid gift has been delivered', to: v.to, by: v.by, at: v.at, ref: k.name.slice(4), photos: v.photos }); }));
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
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
    if (route === 'lookup' && request.method === 'GET') {
      // Any Paystack transaction by reference (incl. abandoned), with the checkout details.
      let ref = url.searchParams.get('ref') || '';
      const em = (url.searchParams.get('email') || '').trim().toLowerCase();
      if (!ref && em) {
        // Latest checkout by this customer email (any status).
        if (!mkt.validEmail(em)) return J(400, { message: 'Bad email.' });
        const c = await paystack(env, '/customer/' + encodeURIComponent(em));
        let list = (c.data && c.data.transactions) || [];
        if (!list.length && c.data && c.data.id) { const t = await paystack(env, '/transaction?perPage=20&customer=' + c.data.id); list = t.data || []; }
        const tx = list.sort((a, b) => String(b.createdAt || b.created_at).localeCompare(String(a.createdAt || a.created_at)));
        if (!tx.length) return J(404, { message: 'No checkouts for that email.' });
        ref = tx[0].reference;
        if (url.searchParams.get('all')) return J(200, { checkouts: tx.slice(0, 10).map(t => ({ ref: t.reference, status: t.status, amount: (t.amount || 0) / 100, at: t.createdAt || t.created_at })) });
      }
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(ref)) return J(400, { message: 'Bad reference.' });
      const v = await paystack(env, '/transaction/verify/' + encodeURIComponent(ref));
      return J(200, { status: v.data && v.data.status, gateway: v.data && v.data.gateway_response, order: normalise(v.data || {}, {}) });
    }
    if (route === 'orders/manual' && request.method === 'POST') {
      if (!kv) return J(503, { message: 'Manual orders need the GG_KV store to be connected.' });
      const o = manualFields(body);
      let ref = String(body.ref || '');
      if (ref) { if (!/^GGM-[A-Z0-9]{6}$/.test(ref) || !(await kv.get('mo:' + ref))) return J(404, { message: 'Order not found.' }); }
      else { const a = crypto.getRandomValues(new Uint8Array(6)); ref = 'GGM-' + Array.from(a, x => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[x % 32]).join(''); }
      o.order_id = ref; o.added_by = auth.email; o.added_at = new Date().toISOString();
      await kv.put('mo:' + ref, JSON.stringify(o));
      const st0 = STATUSES.includes(body.status) ? body.status : 'paid';
      if (!body.ref && st0 !== 'paid') await kv.put('st:' + ref, JSON.stringify({ status: st0, at: new Date().toISOString(), by: auth.email }));
      return J(200, { ok: true, ref, order: { ...o, ref, online: false, manual: true, emailed: false, status: STATUSES.includes(body.status) ? body.status : 'paid' } });
    }
    if (route === 'status' && request.method === 'POST') {
      if (!kv) return J(503, { message: 'Order statuses need the GG_KV store to be connected.' });
      const ref = String(body.ref || '').slice(0, 80), status = String(body.status || '');
      if (!/^[A-Za-z0-9_-]+$/.test(ref) || !STATUSES.includes(status)) return J(400, { message: 'Bad status update.' });
      const v = { status, at: new Date().toISOString(), by: auth.email };
      await kv.put('st:' + ref, JSON.stringify(v));
      return J(200, { ref, ...v });
    }
    if (route === 'visits' && request.method === 'GET') return J(200, await visits(env, days, kv));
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
      await logSend(kv, { type: 'Marketing', subject: f.subject, by: auth.email, to: 'All subscribers (' + r.sent + ')' }, mkt.renderEmail(f, {}));
      return J(200, { ok: true, ...r });
    }
    if (route === 'email/send-selected' && request.method === 'POST') {
      if (body.confirm !== 'SEND') return J(400, { message: 'Type SEND to confirm.' });
      const to = Array.isArray(body.to) ? body.to.filter(mkt.validEmail) : [];
      if (!to.length) return J(400, { message: 'Choose at least one person.' });
      if (to.length > 100) return J(400, { message: 'Up to 100 people at a time. Use "All subscribers" for bigger sends.' });
      const f = emailFields(body); const r = await mkt.sendSelected(f, to, kv);
      if (r.sent) await logSend(kv, { type: 'Marketing', subject: f.subject, by: auth.email, to: to.length <= 3 ? to.join(', ') : r.sent + ' people', recipients: to.slice(0, 100) }, mkt.renderEmail(f, {}));
      return J(200, { ok: true, ...r });
    }
    if (route === 'photos' && request.method === 'POST') {
      if (!kv) return J(503, { message: 'Photo uploads need the GG_KV store.' });
      const type = /^image\/(jpeg|png|webp)$/.test(body.type || '') ? body.type : 'image/jpeg';
      let bin;
      try { bin = Uint8Array.from(atob(String(body.data || '')), c => c.charCodeAt(0)); } catch { return J(400, { message: 'Bad image data.' }); }
      if (!bin.length || bin.length > 3 * 1024 * 1024) return J(400, { message: 'Image must be under 3 MB.' });
      const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
      await kv.put('ph:' + id, bin, { metadata: { type, by: auth.email }, expirationTtl: 60 * 60 * 24 * 365 });
      return J(200, { id, url: `${new URL(request.url).origin}/api/p/${id}` });
    }
    if (route === 'email/invoice' && request.method === 'POST') {
      // Sends a message with a PDF invoice/receipt attached (pdf = base64). Admin-only, never stored.
      const to = String(body.to || '').trim();
      const subject = String(body.subject || '').slice(0, 200);
      const filename = String(body.filename || 'GiftGrid_Invoice.pdf').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
      if (!/\.pdf$/i.test(filename)) return J(400, { message: 'Attachment must be a PDF.' });
      const html = mkt.renderInvoice({ message: String(body.message || '').slice(0, 6000), title: String(body.title || 'Your invoice & receipt').slice(0, 120) });
      if (body.mode === 'preview') return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
      let b64 = typeof body.pdf === 'string' ? body.pdf.replace(/^data:[^,]*,/, '') : '';
      if (!b64 || b64.length > 4_000_000) return J(400, { message: 'Missing or oversized PDF.' });
      if (!subject) return J(400, { message: 'Subject is required.' });
      const att = [{ filename, content: b64 }];
      if (body.mode === 'test') { await mkt.sendWithAttachment(auth.email, html, '[TEST] ' + subject, att); return J(200, { ok: true, to: auth.email }); }
      if (body.mode !== 'send' || body.confirm !== 'SEND') return J(400, { message: 'Confirm before sending.' });
      if (!mkt.validEmail(to)) return J(400, { message: 'Invalid recipient email.' });
      const r = await mkt.sendWithAttachment(to, html, subject, att);
      await logSend(kv, { type: 'Invoice', subject, by: auth.email, to, attachment: filename, id: r && r.id }, html);
      return J(200, { ok: true, to, id: r && r.id });
    }
    if (route === 'email/delivered' && request.method === 'POST') {
      const ref = String(body.ref || '');
      if (!/^[A-Za-z0-9_-]+$/.test(ref)) return J(400, { message: 'Bad order reference.' });
      let o;
      if (ref.startsWith('GGM-')) { o = kv && await kv.get('mo:' + ref, 'json'); if (!o) return J(404, { message: 'Order not found.' }); }
      else { const v = await paystack(env, '/transaction/verify/' + encodeURIComponent(ref)); o = normalise(v.data || {}, {}); }
      const photos = (Array.isArray(body.photos) ? body.photos : []).filter(u => /^https:\/\/(giftgrid\.com\.ng|[a-z0-9-]+\.giftgrid-site\.pages\.dev)\/api\/p\/[a-f0-9]{24}$/.test(u)).slice(0, 12);
      const html = mkt.renderDelivered({ buyerName: o.buyer, recipient: o.recipient, items: o.items.map(i => i.qty + '× ' + i.name), photos, message: String(body.message || '').slice(0, 4000) });
      const subject = 'Your GiftGrid gift has been delivered' + (o.recipient ? ' to ' + o.recipient.split(' ')[0] : '');
      if (body.mode === 'preview') return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
      if (body.mode === 'test') { await mkt.sendDelivered(auth.email, html, '[TEST] ' + subject); return J(200, { ok: true, to: auth.email }); }
      if (body.mode !== 'send' || body.confirm !== 'SEND') return J(400, { message: 'Confirm before sending.' });
      if (!mkt.validEmail(o.email)) return J(400, { message: 'This order has no buyer email.' });
      await mkt.sendDelivered(o.email, html, subject);
      if (kv) {
        await kv.put('dlv:' + ref, JSON.stringify({ at: new Date().toISOString(), by: auth.email, to: o.email, photos: photos.length, logged: true }));
        await logSend(kv, { type: 'Delivery photos', subject, by: auth.email, to: o.email, ref, photos: photos.length }, html);
        await kv.put('st:' + ref, JSON.stringify({ status: 'delivered', at: new Date().toISOString(), by: auth.email }));
      }
      return J(200, { ok: true, to: o.email });
    }
    if (route === 'history/backfill' && request.method === 'POST') {
      // One-off: rebuild the HTML of emails sent before history was saved, so they can be viewed.
      if (!kv) return J(503, { message: 'Needs GG_KV.' });
      if (body.dry) {
        const [camps, invs, dlvs, phs] = await Promise.all(['camp:', 'inv:', 'dlv:', 'ph:'].map(p => listAll(kv, p)));
        const get = async ks => Promise.all(ks.map(async k => ({ k: k.name, v: await kv.get(k.name, 'json') })));
        return J(200, { camp: await get(camps), inv: await get(invs), dlv: (await get(dlvs)).filter(x => x.v && !x.v.logged),
          photos: phs.map(k => ({ id: k.name.slice(3), at: k.expiration ? new Date((k.expiration - 365 * 86400) * 1000).toISOString() : null })) });
      }
      const done = [];
      for (const it of (Array.isArray(body.items) ? body.items : []).slice(0, 20)) {
        const lk = String(it.legacy || '');
        if (lk.startsWith('inv:')) {
          const v = await kv.get(lk, 'json'); if (!v) continue;
          const html = mkt.renderInvoice({ message: String(it.message || '').slice(0, 6000), title: String(it.title || 'Your invoice & receipt').slice(0, 120) });
          await logSend(kv, { type: 'Invoice', subject: v.subject, by: v.by, to: v.to, attachment: v.filename, id: v.id, rebuilt: true }, html, v.at);
          await kv.delete(lk); done.push(lk);
        } else if (lk.startsWith('dlv:')) {
          const ref = lk.slice(4); const v = await kv.get(lk, 'json'); if (!v || v.logged) continue;
          let o; if (ref.startsWith('GGM-')) o = await kv.get('mo:' + ref, 'json'); else { const t = await paystack(env, '/transaction/verify/' + encodeURIComponent(ref)); o = normalise(t.data || {}, {}); }
          const photos = (Array.isArray(it.photos) ? it.photos : []).filter(u => /^https:\/\/giftgrid\.com\.ng\/api\/p\/[a-f0-9]{24}$/.test(u)).slice(0, 12);
          const html = mkt.renderDelivered({ buyerName: o.buyer, recipient: o.recipient, items: o.items.map(i => i.qty + '× ' + i.name), photos, message: String(it.message || '').slice(0, 4000) });
          const subject = 'Your GiftGrid gift has been delivered' + (o.recipient ? ' to ' + o.recipient.split(' ')[0] : '');
          await logSend(kv, { type: 'Delivery photos', subject, by: v.by, to: v.to, ref, photos: photos.length, rebuilt: true }, html, v.at);
          await kv.put(lk, JSON.stringify({ ...v, logged: true })); done.push(lk);
        }
      }
      return J(200, { ok: true, done });
    }
    if (route === 'history' && request.method === 'GET') return J(200, { emails: await history(kv) });
    if (route === 'history/view' && request.method === 'GET') {
      const k = url.searchParams.get('k') || '';
      if (!kv || !/^\d{14}-[a-z0-9]{1,6}$/.test(k)) return J(400, { message: 'Bad key.' });
      const h = await kv.get('eml:' + k);
      if (!h) return new Response('<p style="font-family:sans-serif;padding:20px">This email\'s content was not saved.</p>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      return new Response(h, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "script-src 'none'" } });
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

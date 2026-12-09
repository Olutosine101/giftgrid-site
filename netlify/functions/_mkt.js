// Marketing email helpers: subscriber list (Resend contacts + one segment) and the branded email template.
// Needs RESEND_API_KEY with full access. The segment id is kept in RESEND_SEGMENT_ID or the GG_KV store.
const C = require('./_config');
const RESEND = 'https://api.resend.com';
const SEGMENT_NAME = 'GiftGrid newsletter';

const cfEnv = () => (typeof globalThis !== 'undefined' && globalThis.__GG_ENV) || {};
const key = () => process.env.RESEND_API_KEY || cfEnv().RESEND_API_KEY || '';

async function resend(path, opts = {}) {
  if (!key()) throw new Error('RESEND_API_KEY is not set');
  const r = await fetch(RESEND + path, {
    ...opts,
    headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j.message || j.error || `Resend error ${r.status}`;
    const e = new Error(/restricted|permission|not allowed/i.test(msg) ? `${msg} (the Resend API key needs "Full access" for subscribers and campaigns)` : msg);
    e.status = r.status; throw e;
  }
  return j;
}

// Find or create the newsletter segment. Cached in KV (if bound) so it is created once.
async function segmentId(kv) {
  const fixed = process.env.RESEND_SEGMENT_ID || cfEnv().RESEND_SEGMENT_ID;
  if (fixed) return fixed;
  if (kv) { const v = await kv.get('cfg:segment_id'); if (v) return v; }
  try {
    const list = await resend('/segments');
    const hit = (list.data || []).find(s => s.name === SEGMENT_NAME);
    if (hit) { if (kv) await kv.put('cfg:segment_id', hit.id); return hit.id; }
  } catch (e) { if (e.status && e.status !== 404 && e.status !== 405) throw e; }
  const made = await resend('/segments', { method: 'POST', body: JSON.stringify({ name: SEGMENT_NAME }) });
  if (kv) await kv.put('cfg:segment_id', made.id);
  return made.id;
}

// ---------- Unsubscribe links for emails sent to chosen people ----------
const enc = new TextEncoder();
function unsubSecret() { const e = cfEnv(); return process.env.UNSUB_SECRET || e.UNSUB_SECRET || process.env.PAYSTACK_SECRET_KEY || e.PAYSTACK_SECRET_KEY || key(); }
async function unsubToken(email) {
  const k = await crypto.subtle.importKey('raw', enc.encode('unsub:' + unsubSecret()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(String(email).toLowerCase())));
  return Array.from(sig.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
}
async function unsubUrl(email) { return `${C.SITE_URL}/api/unsubscribe?e=${encodeURIComponent(String(email).toLowerCase())}&t=${await unsubToken(email)}`; }
async function unsubscribe(email, token, kv) {
  email = String(email || '').trim().toLowerCase();
  if (!validEmail(email) || token !== await unsubToken(email)) return false;
  if (kv) await kv.put('unsub:' + email, new Date().toISOString());
  try { await resend(`/contacts/${encodeURIComponent(email)}`, { method: 'PATCH', body: JSON.stringify({ unsubscribed: true }) }); }
  catch (e) { try { await resend('/contacts', { method: 'POST', body: JSON.stringify({ email, unsubscribed: true }) }); } catch (e2) { console.error('unsubscribe failed:', e2.message); } }
  return true;
}

const validEmail = e => /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/.test(String(e || '')) && String(e).length <= 254;

// Add (or re-subscribe) a person who opted in. Stores when/how they consented as contact properties.
async function addSubscriber({ email, firstName = '', source = 'website' }, kv) {
  email = String(email || '').trim().toLowerCase();
  if (!validEmail(email)) throw new Error('Please enter a valid email.');
  const seg = await segmentId(kv);
  if (kv) await kv.delete('unsub:' + email);
  const body = {
    email, first_name: String(firstName || '').slice(0, 60), unsubscribed: false,
    segments: [{ id: seg }],
    properties: { consent_source: source, consent_at: new Date().toISOString() },
  };
  try {
    return await resend('/contacts', { method: 'POST', body: JSON.stringify(body) });
  } catch (e) {
    // Already a contact: re-attach to the segment and mark subscribed.
    if (e.status === 409 || /already exists/i.test(e.message)) {
      try { await resend(`/contacts/${encodeURIComponent(email)}`, { method: 'PATCH', body: JSON.stringify({ unsubscribed: false, first_name: body.first_name || undefined }) }); } catch {}
      try { await resend(`/contacts/${encodeURIComponent(email)}/segments/${seg}`, { method: 'POST' }); } catch {}
      return { email, existing: true };
    }
    // Some accounts reject custom properties that were not declared first; retry without them.
    if (/propert/i.test(e.message)) { delete body.properties; return resend('/contacts', { method: 'POST', body: JSON.stringify(body) }); }
    throw e;
  }
}

async function listSubscribers(kv, max = 2000) {
  const seg = await segmentId(kv);
  const out = []; let after;
  while (out.length < max) {
    const q = new URLSearchParams({ limit: '100', segment_id: seg }); if (after) q.set('after', after);
    const r = await resend('/contacts?' + q);
    out.push(...(r.data || []));
    if (!r.has_more || !(r.data || []).length) break;
    after = r.data[r.data.length - 1].id;
  }
  return { segment_id: seg, contacts: out };
}

// ---------- Branded template ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = u => (/^https?:\/\/[^\s"'<>]+$/i.test(String(u || '').trim()) ? String(u).trim() : '');
function inline(t) {
  return esc(t)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, a, u) => `<a href="${u}" style="color:#2C4A24;font-weight:600">${a}</a>`);
}
function bodyHtml(text) {
  return String(text || '').trim().split(/\n\s*\n/).map(block => {
    const lines = block.split('\n');
    if (lines.every(l => /^\s*[-•]\s+/.test(l))) {
      return '<ul style="margin:0 0 18px;padding-left:20px">' + lines.map(l => `<li style="margin:0 0 6px">${inline(l.replace(/^\s*[-•]\s+/, ''))}</li>`).join('') + '</ul>';
    }
    return `<p style="margin:0 0 18px">${lines.map(inline).join('<br>')}</p>`;
  }).join('');
}

function renderEmail({ preheader = '', heading = '', body = '', image = '', buttonText = '', buttonUrl = '' }, { test = false, unsub: unsubLink = '' } = {}) {
  const site = C.SITE_URL;
  const img = safeUrl(image), btn = safeUrl(buttonUrl);
  const unsub = test ? '#' : (unsubLink || '{{{RESEND_UNSUBSCRIBE_URL}}}');
  // Header and fallback hero are images, so mail apps that recolour emails in dark mode (Gmail) cannot hide the logo.
  // Every email gets an image card: the chosen image scaled down on a soft panel, or the branded default.
  const card = img
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EEF2E4;border-radius:14px"><tr><td align="center" style="padding:22px">
<img src="${esc(img)}" width="340" alt="" style="display:block;width:100%;max-width:340px;height:auto;border:0;border-radius:10px"></td></tr></table>`
    : `<img src="${site}/img/email/hero-default.jpg" width="536" alt="" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:14px">`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"><title>${esc(heading)}</title>
<style>:root{color-scheme:light only;supported-color-schemes:light only}@media (max-width:620px){.px{padding-left:20px!important;padding-right:20px!important}.h1{font-size:26px!important}}</style></head>
<body style="margin:0;padding:0;background:#EDEAE0">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDEAE0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Helvetica,Arial,sans-serif;color:#16260F">
<tr><td style="padding:0;line-height:0;font-size:0"><a href="${site}/"><img src="${site}/img/email/header.png" width="600" alt="GiftGrid" style="display:block;width:100%;max-width:600px;height:auto;border:0"></a></td></tr>
<tr><td class="px" style="padding:32px 32px 0">${card}</td></tr>
<tr><td class="px" style="padding:30px 32px 10px">
<h1 class="h1" style="margin:0 0 18px;font-family:Georgia,'Times New Roman',serif;font-weight:500;font-size:30px;line-height:1.15;color:#16260F">${esc(heading)}</h1>
<div style="font-size:16px;line-height:1.6;color:#2b3826">${bodyHtml(body)}</div>
${btn && buttonText ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 26px"><tr><td style="background:#F7EA2C;border-radius:999px;border:1px solid #0F1E0C"><a href="${esc(btn)}" style="display:inline-block;padding:14px 28px;font-size:15px;font-weight:700;color:#0F1E0C;text-decoration:none">${esc(buttonText)}</a></td></tr></table>` : ''}
</td></tr>
<tr><td class="px" style="padding:22px 32px;background:#F4F1E8;font-size:13px;line-height:1.6;color:#56604E">
<strong style="color:#16260F">GiftGrid</strong> · Gift boxes and hampers, delivered across Lagos<br>
1b Saheed Owoyele Street, Ifako-Gbagada, Lagos<br>
WhatsApp <a href="https://wa.me/${C.WHATSAPP}" style="color:#2C4A24">+234 808 944 0743</a> · <a href="${site}/" style="color:#2C4A24">giftgrid.com.ng</a><br><br>
You are receiving this because you asked for GiftGrid offers and gift ideas. <a href="${unsub}" style="color:#2C4A24">Unsubscribe</a>
</td></tr></table></td></tr></table></body></html>`;
}

async function sendTest(fields, to) {
  return resend('/emails', { method: 'POST', body: JSON.stringify({ from: C.FROM_EMAIL, to, reply_to: C.REPLY_TO, subject: '[TEST] ' + fields.subject, html: renderEmail(fields, { test: true }) }) });
}
async function sendCampaign(fields, kv) {
  const seg = await segmentId(kv);
  return resend('/broadcasts', { method: 'POST', body: JSON.stringify({
    segment_id: seg, from: C.FROM_EMAIL, reply_to: C.REPLY_TO, subject: fields.subject,
    name: `${new Date().toISOString().slice(0, 10)} · ${fields.subject}`.slice(0, 120),
    html: renderEmail(fields), send: true,
  }) });
}

// Send to chosen people, one email each (nobody sees the other recipients). Skips anyone who unsubscribed.
async function sendSelected(fields, emails, kv) {
  const list = [...new Set(emails.map(e => String(e || '').trim().toLowerCase()).filter(validEmail))].slice(0, 100);
  const blocked = new Set();
  try {
    let after; for (let i = 0; i < 30; i++) {
      const q = new URLSearchParams({ limit: '100' }); if (after) q.set('after', after);
      const r = await resend('/contacts?' + q);
      (r.data || []).forEach(c => { if (c.unsubscribed) blocked.add(String(c.email).toLowerCase()); });
      if (!r.has_more || !(r.data || []).length) break; after = r.data[r.data.length - 1].id;
    }
  } catch (e) { console.error('contact check failed:', e.message); }
  if (kv) await Promise.all(list.map(async e => { if (await kv.get('unsub:' + e)) blocked.add(e); }));
  const to = list.filter(e => !blocked.has(e));
  if (!to.length) return { sent: 0, skipped: list.length - to.length };
  const msgs = await Promise.all(to.map(async e => {
    const u = await unsubUrl(e);
    return { from: C.FROM_EMAIL, to: [e], reply_to: C.REPLY_TO, subject: fields.subject, html: renderEmail(fields, { unsub: u }),
      headers: { 'List-Unsubscribe': `<${u}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } };
  }));
  await resend('/emails/batch', { method: 'POST', body: JSON.stringify(msgs) });
  return { sent: to.length, skipped: list.length - to.length };
}

module.exports = { sendSelected, unsubscribe, unsubUrl, addSubscriber, listSubscribers, renderEmail, sendTest, sendCampaign, validEmail, segmentId };

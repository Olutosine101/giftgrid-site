// Marketing email helpers. The subscriber list lives in the site's own KV store (GG_KV), so this works with a
// send-only Resend key: every email goes out through Resend's normal send API, one copy per person, each with
// its own unsubscribe link (/api/unsubscribe).
//   KV keys:  sub:<email>  -> subscriber record (also kept in the key's metadata so listing needs no extra reads)
//             unsub:<email> -> set when someone unsubscribes
const C = require('./_config');
const RESEND = 'https://api.resend.com';

const cfEnv = () => (typeof globalThis !== 'undefined' && globalThis.__GG_ENV) || {};
const key = () => process.env.RESEND_API_KEY || cfEnv().RESEND_API_KEY || '';

async function resend(path, opts = {}) {
  if (!key()) throw new Error('RESEND_API_KEY is not set');
  const r = await fetch(RESEND + path, {
    ...opts,
    headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.message || j.error || `Resend error ${r.status}`); e.status = r.status; throw e; }
  return j;
}

const validEmail = e => /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/.test(String(e || '')) && String(e).length <= 254;
const norm = e => String(e || '').trim().toLowerCase();
function needKv(kv) { if (!kv) throw new Error('The GG_KV store is not connected, so the email list is unavailable.'); }

// ---------- Unsubscribe links ----------
const enc = new TextEncoder();
function unsubSecret() { const e = cfEnv(); return process.env.UNSUB_SECRET || e.UNSUB_SECRET || process.env.PAYSTACK_SECRET_KEY || e.PAYSTACK_SECRET_KEY || key(); }
async function unsubToken(email) {
  const k = await crypto.subtle.importKey('raw', enc.encode('unsub:' + unsubSecret()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(norm(email))));
  return Array.from(sig.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
}
async function unsubUrl(email) { return `${C.SITE_URL}/api/unsubscribe?e=${encodeURIComponent(norm(email))}&t=${await unsubToken(email)}`; }

async function putSub(kv, rec) {
  const meta = { e: rec.email, n: rec.first_name || '', a: rec.created_at, u: rec.unsubscribed ? 1 : 0 };
  await kv.put('sub:' + rec.email, JSON.stringify(rec), { metadata: meta });
}

async function unsubscribe(email, token, kv) {
  email = norm(email);
  if (!validEmail(email) || token !== await unsubToken(email)) return false;
  needKv(kv);
  const now = new Date().toISOString();
  await kv.put('unsub:' + email, now);
  const rec = (await kv.get('sub:' + email, 'json')) || { email, first_name: '', created_at: now, source: 'unsubscribe link' };
  rec.unsubscribed = true; rec.unsubscribed_at = now;
  await putSub(kv, rec);
  return true;
}

// Add (or re-subscribe) someone who opted in; records when and where they consented.
async function addSubscriber({ email, firstName = '', source = 'website' }, kv) {
  email = norm(email);
  if (!validEmail(email)) throw new Error('Please enter a valid email.');
  needKv(kv);
  const old = await kv.get('sub:' + email, 'json');
  const now = new Date().toISOString();
  const rec = { ...(old || {}), email, first_name: String(firstName || (old && old.first_name) || '').slice(0, 60),
    created_at: (old && old.created_at) || now, source: String(source).slice(0, 120), consent_at: now, unsubscribed: false };
  delete rec.unsubscribed_at;
  await kv.delete('unsub:' + email);
  await putSub(kv, rec);
  return { email, existing: !!old };
}

async function listSubscribers(kv) {
  needKv(kv);
  const out = []; let cursor;
  do {
    const l = await kv.list({ prefix: 'sub:', cursor, limit: 1000 });
    l.keys.forEach(k => { const m = k.metadata || {}; out.push({ email: m.e || k.name.slice(4), first_name: m.n || '', created_at: m.a || null, unsubscribed: !!m.u }); });
    cursor = l.list_complete ? null : l.cursor;
  } while (cursor);
  out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return { contacts: out };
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
  const unsub = test ? '#' : (unsubLink || `${C.SITE_URL}/privacy/`);
  // Header and fallback hero are images, so mail apps that recolour emails in dark mode (Gmail) cannot hide the logo.
  // Every email gets an image: the chosen image at full width, or the branded default. No panel around it.
  const card = `<img src="${esc(img || site + '/img/email/hero-default.jpg')}" width="536" alt="" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:14px">`;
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

// One copy per person (nobody sees the other recipients), in batches of 100. Skips anyone who unsubscribed.
async function sendTo(fields, emails, kv, checked = false) {
  const list = [...new Set(emails.map(norm).filter(validEmail))];
  const blocked = new Set();
  if (kv && !checked) await Promise.all(list.map(async e => { if (await kv.get('unsub:' + e)) blocked.add(e); }));
  const to = list.filter(e => !blocked.has(e));
  for (let i = 0; i < to.length; i += 100) {
    const msgs = await Promise.all(to.slice(i, i + 100).map(async e => {
      const u = await unsubUrl(e);
      return { from: C.FROM_EMAIL, to: [e], reply_to: C.REPLY_TO, subject: fields.subject, html: renderEmail(fields, { unsub: u }),
        headers: { 'List-Unsubscribe': `<${u}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } };
    }));
    await resend('/emails/batch', { method: 'POST', body: JSON.stringify(msgs) });
  }
  return { sent: to.length, skipped: list.length - to.length };
}
const sendSelected = (fields, emails, kv) => sendTo(fields, emails.slice(0, 100), kv);
async function sendCampaign(fields, kv) {
  const { contacts } = await listSubscribers(kv);
  return sendTo(fields, contacts.filter(c => !c.unsubscribed).map(c => c.email), kv, true);
}

// ---------- Delivery confirmation (transactional: no unsubscribe line) ----------
function renderDelivered({ buyerName = '', recipient = '', items = [], photos = [], message = '', date = '' }) {
  const site = C.SITE_URL;
  const first = String(buyerName || '').trim().split(/\s+/)[0] || 'there';
  const pics = photos.map(safeUrl).filter(Boolean).slice(0, 12);
  const cells = [];
  for (let i = 0; i < pics.length; i += 2) {
    const td = u => u ? `<td width="50%" style="padding:6px" valign="top"><a href="${esc(u)}"><img src="${esc(u)}" width="256" alt="Your delivered gift" style="display:block;width:100%;max-width:256px;height:auto;border:0;border-radius:10px"></a></td>` : '<td width="50%" style="padding:6px"></td>';
    cells.push(`<tr>${td(pics[i])}${td(pics[i + 1])}</tr>`);
  }
  const list = items.map(i => `<li style="margin:0 0 4px">${esc(i)}</li>`).join('');
  const intro = message && message.trim() ? bodyHtml(message) : `<p style="margin:0 0 18px">Hi ${esc(first)},</p><p style="margin:0 0 18px">Good news: your gift${recipient ? ` for <strong>${esc(recipient)}</strong>` : ''} has been delivered${date ? ` (${esc(date)})` : ''}. Here are photos of what we packed and sent, so you can see exactly what arrived.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"><title>Your gift has been delivered</title>
<style>:root{color-scheme:light only}@media (max-width:620px){.px{padding-left:18px!important;padding-right:18px!important}}</style></head>
<body style="margin:0;padding:0;background:#EDEAE0">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">Your gift${recipient ? ' for ' + esc(recipient) : ''} has been delivered. See the photos inside.&#8203;&nbsp;&#8203;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDEAE0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Helvetica,Arial,sans-serif;color:#16260F">
<tr><td style="padding:0;line-height:0;font-size:0"><a href="${site}/"><img src="${site}/img/email/header.png" width="600" alt="GiftGrid" style="display:block;width:100%;max-width:600px;height:auto;border:0"></a></td></tr>
<tr><td class="px" style="padding:32px 32px 8px">
<h1 style="margin:0 0 18px;font-family:Georgia,'Times New Roman',serif;font-weight:500;font-size:28px;line-height:1.2;color:#16260F">Your gift has been delivered</h1>
<div style="font-size:16px;line-height:1.6;color:#2b3826">${intro}</div>
${list ? `<p style="margin:0 0 6px;font-size:14px;color:#56604E">Your order</p><ul style="margin:0 0 20px;padding-left:20px;font-size:15px;line-height:1.5">${list}</ul>` : ''}
</td></tr>
${cells.length ? `<tr><td class="px" style="padding:0 26px 10px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${cells.join('')}</table></td></tr>` : ''}
<tr><td class="px" style="padding:14px 32px 30px;font-size:16px;line-height:1.6;color:#2b3826">
<p style="margin:0 0 18px">Thank you for choosing GiftGrid. If you enjoyed the experience, a quick Google review helps others find us.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 8px"><tr><td style="background:#F7EA2C;border-radius:999px;border:1px solid #0F1E0C"><a href="${esc(C.REVIEW_URL || site)}" style="display:inline-block;padding:13px 26px;font-size:15px;font-weight:700;color:#0F1E0C;text-decoration:none">Leave a review</a></td></tr></table>
</td></tr>
<tr><td class="px" style="padding:22px 32px;background:#F4F1E8;font-size:13px;line-height:1.6;color:#56604E">
<strong style="color:#16260F">GiftGrid</strong> · Gift boxes and hampers, delivered across Lagos<br>
1b Saheed Owoyele Street, Ifako-Gbagada, Lagos<br>
WhatsApp <a href="https://wa.me/${C.WHATSAPP}" style="color:#2C4A24">+234 808 944 0743</a> · <a href="${site}/" style="color:#2C4A24">giftgrid.com.ng</a><br><br>
You are receiving this email because you placed an order with GiftGrid.
</td></tr></table></td></tr></table></body></html>`;
}
async function sendDelivered(to, html, subject) {
  return resend('/emails', { method: 'POST', body: JSON.stringify({ from: C.FROM_EMAIL, to, reply_to: C.REPLY_TO, subject, html }) });
}

// ---------- Invoice / receipt email (transactional, PDF attached) ----------
function renderInvoice({ message = '', title = 'Your invoice' }) {
  const site = C.SITE_URL;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"><title>${esc(title)}</title>
<style>:root{color-scheme:light only}@media (max-width:620px){.px{padding-left:18px!important;padding-right:18px!important}}</style></head>
<body style="margin:0;padding:0;background:#EDEAE0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDEAE0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Helvetica,Arial,sans-serif;color:#16260F">
<tr><td style="padding:0;line-height:0;font-size:0"><a href="${site}/"><img src="${site}/img/email/header.png" width="600" alt="GiftGrid" style="display:block;width:100%;max-width:600px;height:auto;border:0"></a></td></tr>
<tr><td class="px" style="padding:32px 32px 24px">
<h1 style="margin:0 0 18px;font-family:Georgia,'Times New Roman',serif;font-weight:500;font-size:28px;line-height:1.2;color:#16260F">${esc(title)}</h1>
<div style="font-size:16px;line-height:1.6;color:#2b3826">${bodyHtml(message)}</div>
</td></tr>
<tr><td class="px" style="padding:22px 32px;background:#F4F1E8;font-size:13px;line-height:1.6;color:#56604E">
<strong style="color:#16260F">GiftGrid</strong> · Gift boxes and hampers, delivered across Lagos<br>
1b Saheed Owoyele Street, Ifako-Gbagada, Lagos<br>
WhatsApp <a href="https://wa.me/${C.WHATSAPP}" style="color:#2C4A24">+234 808 944 0743</a> · <a href="${site}/" style="color:#2C4A24">giftgrid.com.ng</a><br><br>
You are receiving this email because you placed an order with GiftGrid.
</td></tr></table></td></tr></table></body></html>`;
}
async function sendWithAttachment(to, html, subject, attachments) {
  return resend('/emails', { method: 'POST', body: JSON.stringify({ from: C.FROM_EMAIL, to, reply_to: C.REPLY_TO, subject, html, attachments }) });
}

module.exports = { renderInvoice, sendWithAttachment, renderDelivered, sendDelivered, addSubscriber, listSubscribers, unsubscribe, unsubUrl, renderEmail, sendTest, sendCampaign, sendSelected, validEmail };

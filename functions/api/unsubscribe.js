// GET/POST /api/unsubscribe?e=<email>&t=<token>  — unsubscribe link in emails sent to chosen people
import mkt from '../../netlify/functions/_mkt.js';

const page = (title, msg) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} | GiftGrid</title></head>
<body style="margin:0;background:#F4F1E8;font-family:Helvetica,Arial,sans-serif;color:#16260F"><div style="max-width:480px;margin:12vh auto;padding:32px;background:#fff;border-radius:16px;text-align:center">
<img src="/img/email/header.png" alt="GiftGrid" style="width:100%;border-radius:10px;margin-bottom:24px"><h1 style="font-family:Georgia,serif;font-weight:500;font-size:26px;margin:0 0 12px">${title}</h1>
<p style="font-size:16px;line-height:1.6;margin:0 0 20px">${msg}</p><a href="/" style="color:#2C4A24;font-weight:600">Back to giftgrid.com.ng</a></div></body></html>`,
  { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });

async function handle({ request, env }) {
  globalThis.__GG_ENV = env;
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && typeof process !== 'undefined') process.env[k] = v;
  const u = new URL(request.url);
  const ok = await mkt.unsubscribe(u.searchParams.get('e'), u.searchParams.get('t'), env.GG_KV);
  if (request.method === 'POST') return new Response(ok ? 'ok' : 'invalid', { status: ok ? 200 : 400 });
  return ok ? page("You're unsubscribed", 'You will not get any more GiftGrid marketing emails. Order and delivery emails for gifts you buy will still reach you.')
            : page('Link not valid', 'This unsubscribe link is incomplete. Reply to any GiftGrid email or write to hello@giftgrid.com.ng and we will remove you.');
}
export const onRequestGet = handle;
export const onRequestPost = handle;

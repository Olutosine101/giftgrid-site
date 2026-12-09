// POST /api/subscribe  { email, first_name?, source?, website? }  — newsletter opt-in (Resend contacts)
import mkt from '../../netlify/functions/_mkt.js';
const J = (s, b) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export async function onRequestPost({ request, env }) {
  globalThis.__GG_ENV = env;
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && typeof process !== 'undefined') process.env[k] = v;
  let b = {};
  try { b = await request.json(); } catch { return J(400, { message: 'Bad request' }); }
  if (b.website) return J(200, { ok: true }); // honeypot: bots fill hidden fields
  if (!mkt.validEmail(b.email)) return J(400, { message: 'Please enter a valid email.' });
  // light rate limit per IP (needs GG_KV; skipped if not connected)
  const ip = request.headers.get('cf-connecting-ip') || '';
  if (env.GG_KV && ip) {
    const k = 'rl:sub:' + ip, n = parseInt(await env.GG_KV.get(k) || '0', 10);
    if (n >= 5) return J(429, { message: 'Too many tries. Please try again later.' });
    await env.GG_KV.put(k, String(n + 1), { expirationTtl: 3600 });
  }
  try {
    await mkt.addSubscriber({ email: b.email, firstName: b.first_name, source: String(b.source || 'website signup').slice(0, 60) }, env.GG_KV);
    return J(200, { ok: true });
  } catch (e) {
    console.error('subscribe failed:', e.message);
    return J(502, { message: 'Sorry, we could not sign you up right now. Please try again.' });
  }
}
export const onRequest = () => J(405, { message: 'Use POST' });

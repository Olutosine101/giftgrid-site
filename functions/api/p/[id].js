// GET /api/p/<id> — delivery photos uploaded from the admin dashboard (stored in GG_KV, kept for a year)
export async function onRequestGet({ params, env }) {
  const id = String(params.id || '');
  if (!/^[a-f0-9]{24}$/.test(id) || !env.GG_KV) return new Response('Not found', { status: 404 });
  const r = await env.GG_KV.getWithMetadata('ph:' + id, 'arrayBuffer');
  if (!r || !r.value) return new Response('Not found', { status: 404 });
  return new Response(r.value, { headers: { 'Content-Type': (r.metadata && r.metadata.type) || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Robots-Tag': 'noindex' } });
}

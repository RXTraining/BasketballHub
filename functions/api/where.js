/* The visitor's approximate town, for the owner's visitor profiles (v6.80).
   Cloudflare already works this out for every request. The IP address is never read here,
   returned or stored. */
export function onRequestGet({ request }) {
  const c = request.cf || {};
  return new Response(JSON.stringify({ town: c.city || null, region: c.regionCode || c.region || null, country: c.country || null }),
    { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

/**
 * RX.TRAINING — Cloudflare Pages Function for media storage on R2.
 *
 * Routes (all under /api/media):
 *   POST   /api/media      → upload a file to R2. Returns { key, url }.
 *   GET    /api/media?key= → stream a file back (public read, CDN-cached).
 *   DELETE /api/media?key= → remove a file.
 *
 * Bindings / vars configured in the Cloudflare Pages project (see setup guide):
 *   env.RX_MEDIA      → R2 bucket binding
 *   env.UPLOAD_TOKEN  → shared secret required for POST/DELETE (write auth)
 *   env.SUPABASE_URL / env.SUPABASE_ANON → optional; default to the production project below
 *
 * Who may write:
 *   - Upload a new file: anyone holding UPLOAD_TOKEN. That token is in the public page, so this
 *     is only a speed bump. It stays until every role has a real sign-in (auth plan, Phase 2).
 *   - DELETE, and overwriting a brand/ asset (the link-preview card): ALSO the owner's signed-in
 *     session, checked with Supabase. Without this, anyone could wipe every photo or deface the
 *     card, since the file keys are visible in data the public key can read.
 *
 * Uploads are namespaced per client:  media/<customerId>/<uid>-<filename>
 */

const MAX_IMAGE = 8 * 1024 * 1024;    // 8 MB (app compresses photos before sending)
// 90 MB sits just under Cloudflare's 100 MB request-body limit on Free/Pro plans, leaving room
// for request overhead. Must match MAX_VIDEO_MB in index.html — if the app allows more than the
// function does, the upload fails with a 413 only after the user has waited through it.
const MAX_VIDEO = 90 * 1024 * 1024;   // 90 MB
const ALLOWED = [/^image\//, /^video\//];

// The public project URL and anon key: both already ship in index.html, so nothing secret here.
const SUPA_URL = "https://hlqesgnemuquwxetyhaw.supabase.co";
const SUPA_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhscWVzZ25lbXVxdXd4ZXR5aGF3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI2MTM1NDcsImV4cCI6MjA5ODE4OTU0N30.n8xYCIg7eSq-V2dyRPkUDQ8Vdwtgn65LINwZKcV2UjU";

/* Is this request from the signed-in owner? Asks the database with the same check Team Master
   uses (tm_allowed reads the x-rx-owner header and validates the 30-day owner session token).
   Any failure counts as "no": a destructive action must never go through on doubt. */
async function isOwner(request, env) {
  const tok = request.headers.get("x-rx-owner") || "";
  if (!/^[a-f0-9]{32,128}$/i.test(tok)) return false;
  const base = env.SUPABASE_URL || SUPA_URL, key = env.SUPABASE_ANON || SUPA_ANON;
  try {
    const r = await fetch(`${base}/rest/v1/rpc/tm_allowed`, {
      method: "POST",
      headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json", "x-rx-owner": tok },
      body: "{}",
    });
    return r.ok && (await r.json()) === true;
  } catch (e) {
    return false;
  }
}

function cors(resp) {
  resp.headers.set("Access-Control-Allow-Origin", "*");
  resp.headers.set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  resp.headers.set("Access-Control-Allow-Headers", "content-type,x-upload-token,x-file-name,x-customer-id,x-fixed-key,x-rx-owner");
  return resp;
}
const json = (obj, status = 200) =>
  cors(new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } }));

function safe(s, fallback) {
  return (s || fallback).toString().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
}
function rid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") return cors(new Response(null, { status: 204 }));
  if (!env.RX_MEDIA) return json({ error: "R2 bucket binding RX_MEDIA is not configured." }, 500);

  // ---- GET: public read (no token) ----
  if (method === "GET") {
    const key = url.searchParams.get("key");
    if (!key) return json({ error: "missing key" }, 400);
    const obj = await env.RX_MEDIA.get(key);
    if (!obj) return json({ error: "not found" }, 404);
    const h = new Headers();
    obj.writeHttpMetadata(h);
    h.set("etag", obj.httpEtag);
    h.set("Cache-Control", "public, max-age=31536000, immutable");
    h.set("Access-Control-Allow-Origin", "*");
    return new Response(obj.body, { headers: h });
  }

  // ---- write operations require the token ----
  const token = request.headers.get("x-upload-token") || url.searchParams.get("token");
  if (!env.UPLOAD_TOKEN || token !== env.UPLOAD_TOKEN) return json({ error: "unauthorized" }, 401);

  if (method === "POST") {
    const ctype = request.headers.get("content-type") || "application/octet-stream";
    if (!ALLOWED.some((re) => re.test(ctype))) return json({ error: "file type not allowed" }, 415);
    const isVideo = ctype.startsWith("video/");
    const body = await request.arrayBuffer();
    const cap = isVideo ? MAX_VIDEO : MAX_IMAGE;
    if (body.byteLength > cap)
      return json({
        error: `file too large — ${Math.round(body.byteLength / 1048576)}MB exceeds the ` +
               `${Math.round(cap / 1048576)}MB limit for ${isVideo ? "videos" : "images"}`,
      }, 413);

    const customer = safe(request.headers.get("x-customer-id"), "unassigned");
    const name = safe(request.headers.get("x-file-name"), isVideo ? "clip.mp4" : "photo.jpg");
    /* Brand assets are written repeatedly to the SAME key on purpose — the link-preview card has
       to live at one address because the og:image tag baked into every page can never change.
       Restricted to the brand/ prefix so this cannot be used to overwrite a client's media, which
       is namespaced per customer and write-once by design. */
    const fixed = request.headers.get("x-fixed-key");
    const useFixed = !!(fixed && /^brand\/[a-zA-Z0-9._-]{1,60}$/.test(fixed));
    // overwriting a brand asset replaces what every shared link shows: owner only
    if (useFixed && !(await isOwner(request, env))) return json({ error: "owner sign-in required" }, 403);
    const key = useFixed ? fixed : `media/${customer}/${rid()}-${name}`;

    await env.RX_MEDIA.put(key, body, { httpMetadata: { contentType: ctype } });
    return json({ key, url: `${url.origin}/api/media?key=${encodeURIComponent(key)}` });
  }

  if (method === "DELETE") {
    const key = url.searchParams.get("key");
    if (!key) return json({ error: "missing key" }, 400);
    if (!(await isOwner(request, env))) return json({ error: "owner sign-in required" }, 403);
    await env.RX_MEDIA.delete(key);
    return json({ ok: true });
  }

  return json({ error: "method not allowed" }, 405);
}

// immich-photo-frame-pwa: serves the offline-first photo frame PWA and a small, frame-scoped Immich proxy.
//
// Each frame is identified by its secret (Bearer token, or ?k= for media URLs). The secret maps to
// one owner's Immich API key. The frame shows one album at a time: by default the frame's own
// album (e.g. the one a public upload link feeds), or any other album the owner can see (owned or
// shared with them), picked on the frame. The proxy only exposes assets of albums the owner can see, and the
// only writes it can do are "remove from this album", "(un)favorite", "rotate" (Immich's
// non-destructive editor: the original file is untouched) and "move to Immich's trash" (recoverable
// for 30 days; never a permanent delete).
//
// A frame's secret, default album and API key come either straight from config.json, or from an
// ImmichFrame config dir (Settings.yml + api-key), so an existing ImmichFrame setup can be reused.
//
// Routes (all under BASE, default /frame):
//   GET    /frame/                      PWA shell (static files in ./public, no auth)
//   GET    /frame/healthz               liveness (no auth)
//   GET    /frame/api/ping              auth check / connectivity probe
//   GET    /frame/api/config            frame name, upload URL
//   GET    /frame/api/qr.svg            QR code for the upload link
//   GET    /frame/api/albums            albums the owner can see; the frame's default first
//   GET    /frame/api/album/:id/cover   small cover image for the album picker
//   GET    /frame/api/assets            album listing (images only, slim metadata)
//   GET    /frame/api/asset/:id/preview ~1440px JPEG
//   GET    /frame/api/asset/:id/thumb   Immich's small thumbnail (~250px WebP), for gallery tiles
//   GET    /frame/api/asset/:id/live    Live Photo motion part (MP4), 404 if none
//   PUT    /frame/api/asset/:id/favorite  {favorite: bool}: Immich favorite (owner's own photos only)
//   POST   /frame/api/asset/:id/rotate  turn 90° clockwise, saved as an Immich edit (owner's own photos only)
//   DELETE /frame/api/asset/:id         remove the asset from the album (not from Immich)
//   DELETE /frame/api/asset/:id?delete=1  move the asset to Immich's trash (owner's own photos only)
// The asset routes take ?album=<id>; without it they use the frame's default album.

import { readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { join, dirname, resolve, extname } from "node:path";
import { timingSafeEqual } from "node:crypto";

const CONFIG_PATH = process.env.FRAME_VIEWER_CONFIG || "/config/config.json";
const PUBLIC_DIR = resolve(process.env.FRAME_VIEWER_PUBLIC || join(import.meta.dir, "public"));
const PORT = Number(process.env.PORT || 8090);
const BASE = process.env.FRAME_VIEWER_BASE || "/frame";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type FrameCfg = {
  id: string; name: string; uploadUrl?: string; qrFile?: string;
  // Either an ImmichFrame config dir...
  immichframeDir?: string;
  // ...or the values themselves (files are read relative to config.json).
  secret?: string; secretFile?: string; albumId?: string; apiKey?: string; apiKeyFile?: string;
};
type Frame = FrameCfg & { uploadUrl: string; albumId: string; apiKey: string; secret: Buffer; qr: string };
type Album = {
  id: string; name: string; count: number; cover: string | null; shared: boolean;
  start: string | null; end: string | null; // dates of its oldest / newest photo
};
type Item = {
  id: string; v: string; date: string | null; city: string | null; state: string | null;
  country: string | null; live: string | null; w: number | null; h: number | null; fav: boolean;
};

const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as { immichUrl: string; frames: FrameCfg[] };
const cfgDir = dirname(CONFIG_PATH);
const readCfgFile = (p: string) => readFileSync(resolve(cfgDir, p), "utf8").trim();
const IMMICH = cfg.immichUrl.replace(/\/+$/, "") + "/api";
// Pull what we need out of ImmichFrame's Settings.yml without a YAML dependency: the file is ours
// and has one account with one album.
function fromImmichFrame(dir: string) {
  const d = resolve(cfgDir, dir);
  const y = readFileSync(join(d, "Settings.yml"), "utf8");
  const secret = y.match(/^\s*AuthenticationSecret:\s*"?([^"\s#]+)"?/m)?.[1];
  const albums = y.match(/^\s*Albums:\s*\n((?:\s*-\s*.*\n?)+)/m)?.[1].match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) || [];
  if (!secret || albums.length !== 1) throw new Error(`${d}/Settings.yml: need AuthenticationSecret and exactly one album`);
  return { secret, albumId: albums[0], apiKey: readFileSync(join(d, "api-key"), "utf8").trim() };
}

// The QR is inlined into the page, so drop any XML prolog / DOCTYPE before <svg.
const inlineSvg = (svg: string) => svg.slice(Math.max(0, svg.indexOf("<svg")));

function frameSettings(f: FrameCfg) {
  if (f.immichframeDir) return fromImmichFrame(f.immichframeDir);
  const secret = f.secret || (f.secretFile ? readCfgFile(f.secretFile) : "");
  const apiKey = f.apiKey || (f.apiKeyFile ? readCfgFile(f.apiKeyFile) : "");
  if (!secret || secret.length < 16) throw new Error(`frame ${f.id}: secret (16+ chars) or secretFile required`);
  if (!apiKey) throw new Error(`frame ${f.id}: apiKey or apiKeyFile required`);
  if (!f.albumId || !UUID.test(f.albumId)) throw new Error(`frame ${f.id}: albumId required`);
  return { secret, albumId: f.albumId, apiKey };
}

const frames: Frame[] = cfg.frames.map((f) => {
  const s = frameSettings(f);
  return {
    ...f, uploadUrl: f.uploadUrl || "", albumId: s.albumId, apiKey: s.apiKey, secret: Buffer.from(s.secret),
    qr: f.qrFile ? inlineSvg(readCfgFile(f.qrFile)) : "",
  };
});

function frameFor(req: Request, url: URL): Frame | null {
  const h = req.headers.get("authorization") || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7).trim() : url.searchParams.get("k") || "";
  if (!tok) return null;
  const t = Buffer.from(tok);
  for (const f of frames) if (t.length === f.secret.length && timingSafeEqual(t, f.secret)) return f;
  return null;
}

function immich(f: Frame, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("x-api-key", f.apiKey);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return fetch(IMMICH + path, { ...init, headers, signal: AbortSignal.timeout(60_000) });
}

// Albums the owner can see (owned and shared with them), cached a few minutes.
const albumLists = new Map<string, { at: number; items: Album[]; byId: Map<string, Album> }>();

async function listAlbums(f: Frame, maxAgeMs: number) {
  const hit = albumLists.get(f.id);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit;
  const r = await immich(f, "/albums");
  if (!r.ok) throw new Error(`immich albums ${r.status}`);
  const raw: any[] = await r.json();
  const items: Album[] = raw.map((a) => ({
    id: a.id,
    name: a.albumName || "Untitled",
    count: a.assetCount || 0,
    cover: a.albumThumbnailAssetId || null,
    shared: !!a.shared,
    start: a.startDate || null,
    end: a.endDate || null,
  }));
  // The frame's own album first, then by name.
  items.sort((a, b) => (b.id === f.albumId ? 1 : 0) - (a.id === f.albumId ? 1 : 0) || a.name.localeCompare(b.name));
  const entry = { at: Date.now(), items, byId: new Map(items.map((a) => [a.id, a])) };
  albumLists.set(f.id, entry);
  return entry;
}

// ?album= picks the album; absent means the frame's default. Unknown albums resolve to null.
async function albumFor(f: Frame, url: URL): Promise<string | null> {
  const a = url.searchParams.get("album");
  if (!a || a === f.albumId) return f.albumId;
  if (!UUID.test(a)) return null;
  let l = await listAlbums(f, 5 * 60_000);
  if (!l.byId.has(a)) l = await listAlbums(f, 0);
  return l.byId.has(a) ? a : null;
}

// Album listings are cached briefly so two frames syncing (and every media request's membership
// check) don't hammer Immich.
const lists = new Map<string, { at: number; items: Item[]; byId: Map<string, Item> }>();

async function listAlbum(f: Frame, albumId: string, maxAgeMs: number) {
  const ck = f.id + ":" + albumId;
  const hit = lists.get(ck);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit;
  const items: Item[] = [];
  let page: number | null = 1;
  while (page) {
    const r = await immich(f, "/search/metadata", {
      method: "POST",
      body: JSON.stringify({ albumIds: [albumId], withExif: true, type: "IMAGE", size: 1000, page }),
    });
    if (!r.ok) throw new Error(`immich search ${r.status}`);
    const d: any = await r.json();
    for (const a of d.assets.items) {
      if (a.isTrashed) continue;
      const e = a.exifInfo || {};
      items.push({
        id: a.id,
        v: a.thumbhash || a.checksum,
        date: a.localDateTime || null,
        city: e.city || null,
        state: e.state || null,
        country: e.country || null,
        // An edited (e.g. rotated) still no longer matches its motion clip, so don't play the clip.
        live: a.isEdited ? null : a.livePhotoVideoId || null,
        w: a.width || null,
        h: a.height || null,
        fav: !!a.isFavorite,
      });
    }
    page = d.assets.nextPage ? Number(d.assets.nextPage) : null;
  }
  const entry = { at: Date.now(), items, byId: new Map(items.map((i) => [i.id, i])) };
  lists.set(ck, entry);
  return entry;
}

async function albumItem(f: Frame, albumId: string, id: string) {
  let l = await listAlbum(f, albumId, 5 * 60_000);
  if (!l.byId.has(id)) l = await listAlbum(f, albumId, 0); // added since the cached listing
  return l.byId.get(id) || null;
}

// Fingerprint of the PWA's files. Frames compare it on every sync and reload themselves when the
// viewer has been updated (static files can change without a server restart).
let appVer = { at: 0, v: "" };
function appVersion() {
  if (Date.now() - appVer.at < 10_000) return appVer.v;
  const parts = readdirSync(PUBLIC_DIR).sort().map((n) => {
    const st = statSync(join(PUBLIC_DIR, n));
    return `${n}:${st.size}:${st.mtimeMs}`;
  });
  appVer = { at: Date.now(), v: Bun.hash(parts.join("|")).toString(36) };
  return appVer.v;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function media(f: Frame, albumId: string, id: string, kind: string) {
  const item = await albumItem(f, albumId, id);
  if (!item) return json({ error: "not in album" }, 404);
  let path: string;
  if (kind === "preview") path = `/assets/${id}/thumbnail?size=preview&edited=true`;
  else if (kind === "thumb") path = `/assets/${id}/thumbnail?size=thumbnail&edited=true`;
  else if (kind === "live") {
    if (!item.live) return json({ error: "not a live photo" }, 404);
    path = `/assets/${item.live}/video/playback`;
  } else return json({ error: "unknown kind" }, 404);
  return proxy(f, path);
}

async function proxy(f: Frame, path: string) {
  const r = await immich(f, path);
  if (!r.ok) return json({ error: `immich ${r.status}` }, r.status === 404 ? 404 : 502);
  const headers = new Headers({ "cache-control": "private, max-age=86400" });
  for (const h of ["content-type", "content-length"]) {
    const v = r.headers.get(h);
    if (v) headers.set(h, v);
  }
  return new Response(r.body, { status: 200, headers });
}

async function setFavorite(f: Frame, albumId: string, id: string, req: Request) {
  const item = await albumItem(f, albumId, id);
  if (!item) return json({ error: "not in album" }, 404);
  let fav: boolean;
  try {
    fav = !!((await req.json()) as any).favorite;
  } catch {
    return json({ error: "bad body" }, 400);
  }
  const r = await immich(f, "/assets", { method: "PUT", body: JSON.stringify({ ids: [id], isFavorite: fav }) });
  // Immich only lets an asset's owner change it; 400/403 means it's someone else's photo.
  if (r.status === 400 || r.status === 403) return json({ error: "not allowed" }, 403);
  if (!r.ok) return json({ error: `immich ${r.status}` }, 502);
  item.fav = fav;
  console.log(`[${f.id}] ${fav ? "favorited" : "unfavorited"} ${id}`);
  return json({ ok: true, favorite: fav });
}

// Turn a photo 90° clockwise with Immich's editor. Other edits (crop, mirror) are kept: a rotate
// that is already the last step gets its angle bumped (and is dropped at 360°), otherwise a new
// rotate is added at the end, so an earlier crop keeps meaning the same area.
async function rotateAsset(f: Frame, albumId: string, id: string) {
  const item = await albumItem(f, albumId, id);
  if (!item) return json({ error: "not in album" }, 404);
  const g = await immich(f, `/assets/${id}/edits`);
  if (g.status === 400 || g.status === 403) return json({ error: "not allowed" }, 403);
  if (!g.ok) return json({ error: `immich ${g.status}` }, 502);
  const edits: { action: string; parameters: any }[] = ((await g.json()) as any).edits
    .map((e: any) => ({ action: e.action, parameters: e.parameters }));
  const last = edits[edits.length - 1];
  let angle = 90;
  if (last && last.action === "rotate") {
    angle = ((Number(last.parameters.angle) || 0) + 90) % 360;
    if (angle) last.parameters = { angle };
    else edits.pop();
  } else edits.push({ action: "rotate", parameters: { angle } });
  const r = edits.length
    ? await immich(f, `/assets/${id}/edits`, { method: "PUT", body: JSON.stringify({ edits }) })
    : await immich(f, `/assets/${id}/edits`, { method: "DELETE" });
  if (r.status === 403) return json({ error: "not allowed" }, 403);
  if (r.status === 400) {
    const msg = ((await r.json().catch(() => ({}))) as any).message;
    console.warn(`[${f.id}] rotate ${id} refused: ${JSON.stringify(msg)}`);
    return json({ error: "not allowed", detail: msg }, 403);
  }
  if (!r.ok) return json({ error: `immich ${r.status}` }, 502);
  lists.delete(f.id + ":" + albumId);
  console.log(`[${f.id}] rotated ${id} (now ${edits.find((e) => e.action === "rotate")?.parameters.angle ?? 0}° in Immich)`);
  return json({ ok: true });
}

async function trashAsset(f: Frame, albumId: string, id: string) {
  const item = await albumItem(f, albumId, id);
  if (!item) return json({ ok: true }); // already gone from the album
  // Without "force" Immich moves it to the trash, where it can be restored for 30 days.
  const r = await immich(f, "/assets", { method: "DELETE", body: JSON.stringify({ ids: [id] }) });
  if (r.status === 400 || r.status === 403) return json({ error: "not allowed" }, 403);
  if (!r.ok) return json({ error: `immich ${r.status}` }, 502);
  lists.delete(f.id + ":" + albumId);
  albumLists.delete(f.id);
  console.log(`[${f.id}] moved ${id} to Immich trash`);
  return json({ ok: true });
}

async function removeFromAlbum(f: Frame, albumId: string, id: string) {
  const r = await immich(f, `/albums/${albumId}/assets`, { method: "DELETE", body: JSON.stringify({ ids: [id] }) });
  // 400/403: the owner may only view this album (shared to them read-only).
  if (r.status === 400 || r.status === 403) return json({ error: "not allowed" }, 403);
  if (!r.ok) return json({ error: `immich ${r.status}` }, 502);
  const res: any[] = await r.json();
  const one = res.find((x) => x.id === id);
  lists.delete(f.id + ":" + albumId);
  albumLists.delete(f.id);
  // "not_found" means it was already gone: the frame's goal is reached either way.
  if (one && !one.success && one.error === "no_permission") return json({ error: "not allowed" }, 403);
  if (one && !one.success && one.error !== "not_found") return json({ error: one.error }, 409);
  console.log(`[${f.id}] removed ${id} from album ${albumId}`);
  return json({ ok: true });
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".webmanifest": "application/manifest+json", ".json": "application/json",
};

function staticFile(rel: string) {
  const file = resolve(PUBLIC_DIR, "." + (rel === "/" || rel === "" ? "/index.html" : rel));
  if (!file.startsWith(PUBLIC_DIR + "/") || !existsSync(file) || !statSync(file).isFile()) return null;
  const headers = {
    "content-type": TYPES[extname(file)] || "application/octet-stream",
    "cache-control": "no-cache",
  };
  // Cloudflare (and some browsers) cache .js/.css for hours whatever the origin says, so the page
  // asks for them with the app version in the URL: every deploy gets URLs nothing has cached yet.
  if (file === resolve(PUBLIC_DIR, "index.html")) {
    const v = appVersion();
    const html = readFileSync(file, "utf8").replace(/(href|src)="(app\.(?:css|js))"/g, `$1="$2?v=${v}"`);
    return new Response(html, { headers: { ...headers, "cache-control": "no-store" } });
  }
  return new Response(Bun.file(file), { headers });
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;
  if (p === BASE) return Response.redirect(BASE + "/" + url.search, 302);
  if (!p.startsWith(BASE + "/")) return new Response("not found", { status: 404 });
  const rel = p.slice(BASE.length);

  if (rel === "/healthz") return new Response("ok");
  if (!rel.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    return staticFile(rel) || new Response("not found", { status: 404 });
  }

  const f = frameFor(req, url);
  if (!f) return json({ error: "unauthorized" }, 401);
  const api = rel.slice(4); // after "/api"

  if (api === "/ping") return json({ ok: true, frame: f.name, ver: appVersion() });
  if (api === "/config") return json({ name: f.name, uploadUrl: f.uploadUrl, defaultAlbum: f.albumId });
  if (api === "/qr.svg") {
    if (!f.qr) return new Response("", { status: 204, headers: { "cache-control": "no-store" } });
    return new Response(f.qr, { headers: { "content-type": "image/svg+xml", "cache-control": "private, max-age=86400" } });
  }
  if (api === "/albums") {
    const l = await listAlbums(f, 30_000);
    // cover: the cover photo's id, so frames can keep covers and notice when one changes.
    return json({ defaultAlbum: f.albumId, items: l.items });
  }
  const c = api.match(/^\/album\/([^/]+)\/cover$/);
  if (c && UUID.test(c[1])) {
    const a = (await listAlbums(f, 5 * 60_000)).byId.get(c[1]);
    if (!a || !a.cover) return json({ error: "no cover" }, 404);
    return proxy(f, `/assets/${a.cover}/thumbnail?size=thumbnail&edited=true`);
  }

  const albumId = await albumFor(f, url);
  if (!albumId) return json({ error: "unknown album" }, 404);
  if (api === "/assets") {
    const l = await listAlbum(f, albumId, 30_000);
    const al = (await listAlbums(f, 5 * 60_000)).byId.get(albumId);
    return json({ name: f.name, ver: appVersion(), album: { id: albumId, name: al ? al.name : "", isDefault: albumId === f.albumId },
      count: l.items.length, items: l.items });
  }
  const m = api.match(/^\/asset\/([^/]+)(?:\/(preview|thumb|live|favorite|rotate))?$/);
  if (m && UUID.test(m[1])) {
    if (m[2] === "favorite" && req.method === "PUT") return setFavorite(f, albumId, m[1], req);
    if (m[2] === "rotate" && req.method === "POST") return rotateAsset(f, albumId, m[1]);
    if ((m[2] === "preview" || m[2] === "thumb" || m[2] === "live") && req.method === "GET") return media(f, albumId, m[1], m[2]);
    if (!m[2] && req.method === "DELETE")
      return url.searchParams.get("delete") === "1" ? trashAsset(f, albumId, m[1]) : removeFromAlbum(f, albumId, m[1]);
  }
  return json({ error: "not found" }, 404);
}

Bun.serve({
  port: PORT,
  idleTimeout: 120,
  async fetch(req) {
    try {
      return await handle(req);
    } catch (e) {
      console.error(new Date().toISOString(), req.method, new URL(req.url).pathname, e);
      return json({ error: "server error" }, 502);
    }
  },
});
console.log(`frame-viewer on :${PORT}, ${frames.length} frame(s): ${frames.map((f) => f.id).join(", ")}`);

/* Photo frame viewer: an offline-first slideshow for one Immich album.
 *
 * - Every 15 minutes (and on Refresh) it fetches the album's listing (metadata only).
 * - Photos are downloaded progressively: the next AHEAD photos in play order are kept ready in the
 *   Cache API, topped up as the slideshow advances. Everything downloaded stays cached, so over time
 *   the frame builds a full offline copy; with no network it plays whatever it has. "Save whole
 *   album" (Settings, on by default) downloads the rest of the album in the background, one photo
 *   at a time, while the slideshow is showing.
 * - Play order is random (a shuffled bag, so the look-ahead knows what's next) or by date.
 * - Live Photo clips (iPhone clips are HEVC) are only used when the browser can play HEVC; otherwise
 *   the Live Photos setting is switched off automatically.
 * - "Remove" takes the photo out of the album on the server. Offline removals are queued.
 * - It shows one album at a time: the frame's own upload album by default, or any album the owner
 *   can see. Switching albums clears the photo cache.
 * - Without the Cache API (not a secure context, e.g. framed by an http:// Home Assistant dashboard)
 *   photos are kept in memory instead, capped at MEM_CACHE_BYTES, so nothing survives a reload.
 *
 * Written for Firefox 68 and Android System WebView 106: ES2017, no optional chaining / nullish
 * coalescing / class fields.
 */
(function () {
  'use strict';

  var VERSION = '1.10.0';
  var PHOTO_CACHE = 'frame-photos-v1';
  var COVER_CACHE = 'frame-covers-v1';   // album picker covers: kept across album switches
  var AHEAD = 10;   // photos kept downloaded ahead of the slideshow
  var MEM_CACHE_BYTES = 80 * 1024 * 1024;   // in-memory photo cache cap when there's no Cache API
  var SYNC_EVERY_MS = 15 * 60 * 1000;
  var PING_EVERY_MS = 60 * 1000;
  var FADE_MS = 1600;
  var CONTROLS_HIDE_MS = 20000;
  var INTERVALS = [10, 20, 30, 60, 120];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  var ROOT = new URL('.', location.href).href;           // .../frame/
  var API = ROOT + 'api/';

  function $(s) { return document.querySelector(s); }
  function el(tag, cls) { var e = document.createElement(tag); if (cls) e.className = cls; return e; }
  function sleepMs(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  // Live Photo clips from iPhones are HEVC. Browsers that can't decode it (e.g. Android WebView 106)
  // would "play" them as audio only, so Live Photos are off there.
  var hevcOk = (function () {
    try {
      var v = document.createElement('video');
      return !!(v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') || v.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"'));
    } catch (e) { return false; }
  })();
  function shuffle(a) { for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; } return a; }

  // ---------- persistent state ----------
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem('frame.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem('frame.' + k, JSON.stringify(v)); } catch (e) { /* full or blocked */ } }
  };

  var defaults = { live: true, sound: false, collage: true, shuffle: true, interval: 30, endMode: 'repeat', transition: 'kenburns', keepAll: true };
  // How the slideshow moves from one photo to the next (taps and swipes always switch instantly).
  // Only opacity and transform are animated, which the frames' GPU handles smoothly.
  // Ken Burns is a crossfade plus a slow pan and zoom while each photo shows.
  var TRANSITIONS = [['kenburns', 'Ken Burns'], ['fade', 'Crossfade'], ['drift', 'Drift'], ['slide', 'Slide'], ['zoom', 'Zoom'], ['black', 'Fade through black'], ['none', 'None'], ['random', 'Random']];
  var END_MODES = [['repeat', 'Repeat'], ['next', 'Next album'], ['random', 'Random album']];
  var settings = Object.assign({}, defaults, store.get('settings', {}));
  // Before 1.5 Ken Burns was its own "Motion" switch next to the transition: fold it in.
  if ('motion' in settings) {
    if (settings.motion !== false && (!settings.transition || settings.transition === 'fade')) settings.transition = 'kenburns';
    else if (settings.motion === false && settings.transition === 'kenburns') settings.transition = 'fade';
    delete settings.motion;
    store.set('settings', settings);
  }
  function saveSettings() { store.set('settings', settings); }
  function liveOn() { return settings.live && hevcOk; }
  var lastTransition = null;
  function pickTransition() {
    var t = settings.transition, ids = TRANSITIONS.map(function (x) { return x[0]; }).filter(function (x) { return x !== 'random'; });
    if (t === 'random') {
      ids = ids.filter(function (x) { return x !== 'none'; });   // a random hard cut would look like a glitch
      var opts = ids.filter(function (x) { return x !== lastTransition; });
      t = opts[Math.floor(Math.random() * opts.length)];
    } else if (ids.indexOf(t) < 0) t = 'fade';
    lastTransition = t;
    return t;
  }
  function setTransition(node, t) {
    node.className = node.className.replace(/(^|\s)t-\w+/g, '') + ' t-' + t;
  }

  // Inside an Android WebView (e.g. the ImmichFrame app) a page reload is a navigation, which the
  // host app may hand to the browser; there the viewer swaps in new code without navigating.
  var inWebView = /; wv\)/.test(navigator.userAgent) || /[?&]authsecret=/.test(location.search);

  var key = null;
  (function readKey() {
    var q = new URLSearchParams(location.search);
    var k = q.get('key') || q.get('authsecret') || q.get('k');
    if (k) {
      store.set('key', k);
      try { history.replaceState(null, '', location.pathname); } catch (e) { /* ignore */ }
    }
    key = k || store.get('key', null);
  })();

  var frameName = store.get('name', '');
  var albumId = store.get('album', null);          // null = the frame's default (upload) album
  var albumName = store.get('albumName', '');
  var defaultName = store.get('defaultName', '');
  function aq(path) { return albumId ? path + (path.indexOf('?') < 0 ? '?' : '&') + 'album=' + albumId : path; }
  // The saved library belongs to one album; if it's for another, start clean.
  if (store.get('libAlbum', null) !== albumId) { store.set('lib', []); store.set('libAlbum', albumId); }
  // The album listing: [{id, v, date, city, state, country, live, w, h,
  //   c: preview cached, a: aspect ratio (once cached), hasLive: clip cached, bad: undecodable}]
  var lib = store.get('lib', []);
  lib.forEach(function (m) { if (m.c === undefined) m.c = true; });   // pre-progressive versions cached everything
  // An https page inside an http one (Home Assistant's iframe card) isn't a secure context, so
  // there's no Cache API: photos go in memory and whatever the last page load cached is gone.
  var memCache = typeof caches === 'undefined' ? memoryCache(MEM_CACHE_BYTES) : null;
  if (memCache) lib.forEach(function (m) { m.c = false; m.hasLive = false; });
  var libById = {};
  function reindex() { libById = {}; lib.forEach(function (m) { libById[m.id] = m; }); }
  reindex();
  function saveLib() { store.set('lib', lib); }
  // Removals not yet confirmed by the server: [{id, album}] (album null = default).
  var pending = store.get('pendingRemove', []).map(function (x) { return typeof x === 'string' ? { id: x, album: null } : x; });
  function savePending() { store.set('pendingRemove', pending); }
  var lastSync = store.get('lastSync', 0);

  // ---------- network ----------
  var online = true;
  function setOnline(v) {
    if (dead) return;
    online = v;
    $('#offline').hidden = v;
  }

  function api(path, opts) {
    opts = opts || {};
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeout || 20000) : null;
    var init = { method: opts.method || 'GET', headers: { Authorization: 'Bearer ' + key }, cache: 'no-store' };
    if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers['Content-Type'] = 'application/json'; }
    if (ctrl) init.signal = ctrl.signal;
    return fetch(API + path, init).then(function (r) {
      if (timer) clearTimeout(timer);
      if (r.status === 401) { var a = new Error('unauthorized'); a.auth = true; throw a; }
      // Proxies (e.g. a Cloudflare tunnel) answer 502/503/504/530 when the server is down: same as offline.
      if (r.status >= 500) { var o = new Error('server ' + r.status); o.offline = true; throw o; }
      return r;
    }, function (err) {
      if (timer) clearTimeout(timer);
      var o = new Error('network: ' + (err && err.message)); o.offline = true; throw o;
    });
  }

  // ---------- photo cache ----------
  var cachePromise = null;
  function photoCache() {
    if (!cachePromise) cachePromise = memCache ? Promise.resolve(memCache) : caches.open(PHOTO_CACHE);
    return cachePromise;
  }
  // The slice of the Cache interface used here (match / put / delete), held in a Map in insertion
  // order and trimmed oldest-first past maxBytes. A trimmed photo just looks uncached: renderSlide
  // and prefetch download it again when it comes up.
  function memoryCache(maxBytes) {
    var map = new Map(), bytes = 0;
    function drop(k) { var b = map.get(k); if (b) { bytes -= b.size; map.delete(k); } }
    return {
      match: function (k) {
        var b = map.get(k);
        if (!b) return Promise.resolve(undefined);
        map.delete(k); map.set(k, b);                    // recently used: keep it longest
        return Promise.resolve(new Response(b));
      },
      put: function (k, res) {
        return res.blob().then(function (b) {
          drop(k); map.set(k, b); bytes += b.size;
          var it = map.keys();
          while (bytes > maxBytes && map.size > 1) drop(it.next().value);
        });
      },
      delete: function (k) { var had = map.has(k); drop(k); return Promise.resolve(had); },
      clear: function () { map.clear(); bytes = 0; }
    };
  }
  function ck(kind, id) { return ROOT + 'cache/' + kind + '/' + id; }
  function cachedBlob(kind, id) {
    return photoCache().then(function (c) { return c.match(ck(kind, id)); }).then(function (r) { return r ? r.blob() : null; });
  }
  function putBlob(kind, id, blob, type) {
    return photoCache().then(function (c) {
      return c.put(ck(kind, id), new Response(blob, { headers: { 'content-type': blob.type || type } }));
    });
  }
  function dropBlobs(id) {
    forgetThumb(id);
    return photoCache().then(function (c) { return Promise.all([c.delete(ck('preview', id)), c.delete(ck('thumb', id)), c.delete(ck('live', id))]); });
  }

  // ---------- thumbnails in memory ----------
  // Reading a thumbnail back from the Cache API takes ~80 ms on a frame, so a grid of 30 tiles took
  // seconds to fill every time it opened. Thumbnails once read stay in memory as object URLs (capped,
  // least recently used go first), and the grid's first screens are read ahead in the background.
  var THUMB_MEM_BYTES = 100 * 1024 * 1024, WARM_TILES = 60;   // ~5000 Immich thumbnails; the frames have 2 GB. WARM_TILES: drawn straight away when the grid opens
  var thumbMem = new Map(), thumbMemBytes = 0;
  function memThumb(id) {
    var e = thumbMem.get(id);
    if (!e) return null;
    thumbMem.delete(id); thumbMem.set(id, e);
    return e.url;
  }
  function keepThumb(id, blob) {
    forgetThumb(id);
    var e = { url: URL.createObjectURL(blob), size: blob.size || 0 };
    thumbMem.set(id, e); thumbMemBytes += e.size;
    var it = thumbMem.keys();
    while (thumbMemBytes > THUMB_MEM_BYTES && thumbMem.size > 1) forgetThumb(it.next().value);
    return e.url;
  }
  function forgetThumb(id) {
    var e = thumbMem.get(id);
    if (!e) return;
    thumbMem.delete(id); thumbMemBytes -= e.size;
    URL.revokeObjectURL(e.url);
  }
  function forgetAllThumbs() {
    thumbMem.forEach(function (e) { URL.revokeObjectURL(e.url); });
    thumbMem.clear(); thumbMemBytes = 0;
  }
  // The grid's order: newest first.
  function galleryOrder() { return lib.slice().sort(function (a, b) { return (b.date || '').localeCompare(a.date || ''); }); }
  // In the background, read every grid thumbnail into memory (in grid order, until the memory cap),
  // then every album cover, so neither the grid nor the album picker has to load as you scroll:
  // saved thumbnails, or Immich's small ones for photos not downloaded yet. Past the memory cap it
  // still saves the rest of Immich's thumbnails on the frame, so those tiles never wait on the
  // network. Never decodes or downloads full photos, and gives way while the grid is loading.
  var warming = false;
  async function warmThumbs() {
    if (warming || dead) return;
    warming = true;
    try {
      var ids = galleryOrder().map(function (m) { return m.id; });
      for (var i = 0; i < ids.length; i++) {
        if (dead) return;
        while (tileActive > 0 && !dead) await sleepMs(150);
        var full = thumbMemBytes > THUMB_MEM_BYTES * 0.9;   // full: don't push out what's there
        var id = ids[i];
        if (thumbMem.has(id) || !libById[id]) continue;
        var b = await cachedBlob('thumb', id);
        if (!b && !isCached(id) && online) b = await serverThumb(id);   // saves it on the frame
        if (b && !full && libById[id] && !thumbMem.has(id)) keepThumb(id, b);
        if (!galleryOpen) await sleepMs(20);
      }
      await warmCovers();
    } catch (e) { /* best effort */ } finally { warming = false; }
  }

  // Decode a downloaded photo once: its aspect ratio, plus a small JPEG thumbnail made in the
  // browser so the gallery doesn't have to decode dozens of full-size photos on a slow frame.
  var THUMB = 320;   // grid tiles are ~270 px on a 1080p frame; fewer pixels decode faster
  function analyze(blob) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        var w = img.naturalWidth, h = img.naturalHeight, a = w / h || 1.5;
        var done = function (t) { URL.revokeObjectURL(url); resolve({ a: a, thumb: t }); };
        try {
          var k = Math.min(1, THUMB / Math.max(w, h));
          var c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
          var g = c.getContext('2d');
          g.imageSmoothingQuality = 'high';
          g.drawImage(img, 0, 0, c.width, c.height);
          c.toBlob(function (t) { done(t); }, 'image/jpeg', 0.75);
        } catch (e) { done(null); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  function cachedCount() { var n = 0; for (var i = 0; i < lib.length; i++) if (lib[i].c) n++; return n; }
  function isCached(id) { var m = libById[id]; return !!(m && m.c); }

  function dropLocal(id) {
    var i = -1;
    for (var k = 0; k < lib.length; k++) if (lib[k].id === id) { i = k; break; }
    if (i >= 0) { lib.splice(i, 1); delete libById[id]; saveLib(); }
    bagRemove(id);
    return dropBlobs(id);
  }

  function needsWork(id) {
    var m = libById[id];
    return !!m && !m.bad && (!m.c || (liveOn() && !!m.live && !m.hasLive && !m.noLive));
  }

  // Download one photo (and its Live clip) into the cache. Resolves true when it's ready to show.
  var inflight = {};
  function ensureCached(id) {
    var m = libById[id];
    if (!m) return Promise.resolve(false);
    if (!needsWork(id)) return Promise.resolve(m.c);
    if (inflight[id]) return inflight[id];
    var p = (async function () {
      if (!m.c) {
        var r = await api(aq('asset/' + id + '/preview'), { timeout: 120000 });
        setOnline(true);
        if (r.status === 404) { if (libById[id] === m) await dropLocal(id); return false; }   // left the album
        if (!r.ok) throw new Error('preview ' + r.status);
        var blob = await r.blob();
        var info = await analyze(blob);
        if (!info) { m.bad = true; saveLib(); return false; }
        if (libById[id] !== m) return false;              // removed, or album switched, meanwhile
        await putBlob('preview', id, blob, 'image/jpeg');
        if (info.thumb) await putBlob('thumb', id, info.thumb, 'image/jpeg');
        forgetThumb(id);                                  // the sharper own thumbnail from now on
        m.a = info.a; m.c = true; saveLib();
        onCached(id);
      }
      if (liveOn() && m.live && !m.hasLive && !m.noLive) {
        m.hasLive = await downloadLive(id);
        if (!m.hasLive) m.noLive = true;                  // don't retry a clip the server can't give us
        saveLib();
      }
      return true;
    })().then(function (v) { delete inflight[id]; return v; }, function (e) {
      delete inflight[id];
      if (e.offline) setOnline(false);
      else if (isQuota(e)) {
        // Out of storage: not this photo's fault. Stop downloading until the next sync.
        if (!storageFull) toast('This frame’s storage is full · can’t save more photos');
        storageFull = true;
      } else {
        // Refused by the server (not a network problem): skip it until the next sync retries it.
        console.warn('download', id, e);
        if (libById[id] && !libById[id].c) { libById[id].bad = true; saveLib(); }
      }
      return isCached(id);
    });
    inflight[id] = p;
    return p;
  }

  async function downloadLive(id) {
    try {
      var r = await api(aq('asset/' + id + '/live'), { timeout: 180000 });
      if (!r.ok) return false;
      await putBlob('live', id, await r.blob(), 'video/mp4');
      return true;
    } catch (e) {
      if (e.offline) throw e;
      return false;
    }
  }

  function isQuota(e) {
    return !!e && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || /quota/i.test(e.message || ''));
  }
  var storageFull = false;

  // "Save whole album" (a setting, on by default): once the look-ahead is ready, keep downloading
  // the rest of the album in the background. Not without the Cache API (memory can't hold an album).
  function saveAllOn() { return !!settings.keepAll && !memCache; }
  var lastShown = 0;   // when the last slide started showing (background downloads skip transitions)

  // A photo finished downloading: update the counts on whatever is open.
  function onCached(id) {
    refreshCounts();
    if (galleryOpen) {
      var t = $('#grid .tile.off[data-id="' + id + '"]');
      if (t) { t.classList.remove('off'); loadTile(t); }
    }
  }
  function refreshCounts() {
    if (galleryOpen) galleryCount();
    if (!$('#settings').hidden) renderSettings();
  }

  // Keep the next AHEAD photos in play order downloaded, one at a time (then the rest, with "Save
  // whole album"; the look-ahead is checked again before every download, so it always comes first).
  var prefetching = false;
  async function prefetch() {
    if (prefetching || !key || dead) return;
    prefetching = true;
    try {
      for (;;) {
        if (storageFull) break;
        var todo = upcoming(AHEAD).filter(needsWork);
        // The rest of the album, in grid order (newest first). An app update waits for downloads to
        // stop; this picks up again after the reload.
        if (!todo.length && saveAllOn() && !updatePending) {
          todo = galleryOrder().filter(function (m) { return needsWork(m.id); }).map(function (m) { return m.id; });
          if (!todo.length) break;
          // Low priority: not while the grid, album picker or controls are open, not before the grid
          // thumbnails are in, and not during a transition (decoding a full photo can make it stutter).
          if (galleryOpen || albumsOpen || controlsOpen || warming || Date.now() - lastShown < FADE_MS + 400) { await sleepMs(1000); continue; }
          await sleepMs(300);
          if (dead || !libById[todo[0]] || !needsWork(todo[0])) continue;
        }
        if (!todo.length) break;
        if (!currentSlide && !cachedCount()) status('Loading photos…');
        var ok = await ensureCached(todo[0]);
        if (!ok && !online) break;                        // offline: try again when we're back
        if (ok && needSlide() && !galleryOpen && !albumsOpen) next();
        updateEmpty();
      }
    } finally {
      prefetching = false;
      refreshCounts();
      if (currentSlide || cachedCount() || online) status('');
      else status('Waiting for the internet…');
    }
  }

  // ---------- sync ----------
  var syncing = false;

  // Returns the number of removals/deletes the server refused (view-only album, someone else's photo).
  async function flushPending() {
    var todo = pending.slice(), refused = 0;
    for (var i = 0; i < todo.length; i++) {
      var p = todo[i];
      var q = [];
      if (p.album) q.push('album=' + p.album);
      if (p.del) q.push('delete=1');
      var path = 'asset/' + p.id + (q.length ? '?' + q.join('&') : '');
      var r = await api(path, { method: 'DELETE' });
      // Anything but a network failure is final: done, already gone, or not allowed.
      pending = pending.filter(function (x) { return x !== p; });
      savePending();
      if (!r.ok) { refused++; console.warn('remove', p.id, r.status); }
    }
    return refused;
  }

  async function sync(manual) {
    if (dead) return;
    if (syncing || !key) { if (manual && syncing) toast('Already checking…'); return; }
    syncing = true;
    storageFull = false;
    var added = 0, removed = 0;
    if (manual) status('Checking for new photos…');
    try {
      await flushPending();
      var r = await api(aq('assets'));
      setOnline(true);
      if (r.status === 404 && albumId) {
        // The chosen album was deleted or unshared: go back to the frame's own album.
        syncing = false;
        toast('That album is gone · back to the frame’s album');
        await switchAlbum(null, '');
        return;
      }
      if (!r.ok) throw new Error('assets ' + r.status);
      var d = await r.json();
      checkAppVersion(d.ver, manual);
      if (d.name && d.name !== frameName) { frameName = d.name; store.set('name', frameName); }
      if (d.album && d.album.name && d.album.name !== albumName) { albumName = d.album.name; store.set('albumName', albumName); }
      if (d.album && d.album.isDefault) {
        if (d.album.name !== defaultName) { defaultName = d.album.name; store.set('defaultName', defaultName); }
        store.set('defaultAlbumId', d.album.id);
      }
      updateQrText();
      loadQr();

      var skip = {};
      pending.forEach(function (p) { skip[p.id] = true; });
      var remote = d.items.filter(function (i) { return !skip[i.id]; });
      var rById = {};
      remote.forEach(function (i) { rById[i.id] = i; });

      // Gone from the album: forget it. Changed (edited / rotated): re-download when it comes up.
      var firstLoad = !lib.length;
      var locals = lib.slice();
      for (var i = 0; i < locals.length; i++) {
        var m = locals[i], rm = rById[m.id];
        if (!rm) { await dropLocal(m.id); removed++; continue; }
        m.bad = false;                                    // give failed downloads another try
        if (rm.v !== m.v) { await dropBlobs(m.id); m.c = false; m.hasLive = false; m.bad = false; m.noLive = false; }
        m.v = rm.v; m.date = rm.date; m.city = rm.city; m.state = rm.state; m.country = rm.country;
        if (m.live !== rm.live) { m.live = rm.live; m.hasLive = false; m.noLive = false; }
        m.w = rm.w; m.h = rm.h; m.fav = rm.fav;
      }
      // New photos join the catalog; after the first load they're next in line, so uploads show up soon.
      var fresh = remote.filter(function (x) { return !libById[x.id]; });
      fresh.forEach(function (x) { var n = Object.assign({}, x, { c: false }); lib.push(n); libById[n.id] = n; });
      if (!firstLoad) { added = fresh.length; arrange(fresh.map(function (x) { return x.id; })).forEach(function (id) { bag.push(id); }); }

      // Live Photos off (or unplayable here): free the space their clips take.
      if (!liveOn()) {
        var c = await photoCache();
        for (var k = 0; k < lib.length; k++) if (lib[k].hasLive) { await c.delete(ck('live', lib[k].id)); lib[k].hasLive = false; }
      }
      saveLib();

      lastSync = Date.now(); store.set('lastSync', lastSync);
      setTimeout(warmThumbs, 3000);
      if (manual) toast(added || removed ? summary(added, removed) : 'Up to date · ' + lib.length + ' photos');
      else if (added) toast(summary(added, removed));
      setTimeout(prefetch, 0);
    } catch (e) {
      if (e.auth) { showLogin(); }
      else if (e.offline) { setOnline(false); if (manual) toast('Can’t reach the server · showing saved photos'); }
      else { console.error(e); if (manual) toast('Refresh failed'); }
    } finally {
      syncing = false;
      status('');
      if (switching) {
        switching = false;
        // New album is empty (or failed): don't leave the old album's photo up.
        if (!lib.length && currentEl) { disposeSlide(currentEl); currentEl = null; currentSlide = null; }
      }
      updateEmpty();
      if (needSlide() && cachedCount() && !galleryOpen) next();
    }
  }
  // ---------- self-update ----------
  // The server reports a fingerprint of the viewer's files. When it changes, reload at a quiet
  // moment (next slide change with nothing open), or right away after a manual Refresh.
  var bootApp = null, updatePending = false;
  function checkAppVersion(v, manual) {
    if (!v) return;
    if (!bootApp) { bootApp = v; return; }
    if (v === bootApp) return;
    updatePending = true;
    if (manual) { toast('Updating the viewer…'); reloadWhenIdle(30); }
  }
  function calm() {
    return !controlsOpen && !galleryOpen && !albumsOpen && !sleeping && $('#confirm').hidden && $('#login').hidden;
  }
  function idle() { return !syncing && !prefetching && !favBusy && !Object.keys(inflight).length; }
  function reloadWhenIdle(tries) {
    if (idle()) reloadApp();
    else if (tries > 0) setTimeout(function () { reloadWhenIdle(tries - 1); }, 1000);
  }
  var dead = false, intervals = [];
  function reloadApp() {
    if (dead) return;
    if (!inWebView) { try { location.reload(); } catch (e) { /* ignore */ } return; }
    // Fetch the new page and replace this document in place: no navigation, same URL.
    fetch(ROOT + 'index.html', { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : null; }).then(function (html) {
      if (!html || html.indexOf('app.js') < 0 || dead || !idle()) return;
      dead = true;
      clearTimeout(timer); clearTimeout(hideTimer);
      intervals.forEach(function (i) { clearInterval(i); });
      if (io) io.disconnect();
      if (aio) aio.disconnect();
      keepAwake(false);
      var v = document.querySelectorAll('video');
      for (var k = 0; k < v.length; k++) { try { v[k].pause(); } catch (e) { /* ignore */ } }
      document.open(); document.write(html); document.close();
    }).catch(function () { /* offline: try again on a later sync */ });
  }

  function summary(a, r) {
    var p = [];
    if (a) p.push(a + ' new photo' + (a === 1 ? '' : 's'));
    if (r) p.push(r + ' removed');
    return p.join(' · ');
  }

  function loadQr() {
    var cached = store.get('qr', '');
    if (cached) setQr(cached);
    api('qr.svg').then(function (r) { return r.ok ? r.text() : null; }).then(function (svg) {
      if (svg === null) return;
      if (svg.indexOf('<svg') < 0) svg = '';      // no upload link configured for this frame
      if (svg !== cached) { store.set('qr', svg); setQr(svg); }
    }).catch(function () { /* offline: keep the cached one */ });
  }
  function setQr(svg) {
    $('#qr').innerHTML = svg; $('#emptyQr').innerHTML = svg;
    $('.qrcard').hidden = !svg; $('#emptyQr').hidden = !svg;
  }

  // ---------- slide selection ----------
  // Play order: a bag of the album's ids, taken from the end, so what's coming is known ahead of
  // time and upcoming() can download it. Random order shuffles the bag; otherwise it's by date,
  // oldest first, carrying on after a reload from the last photo shown (orderPos).
  var bag = [];
  function allIds() { return lib.filter(function (m) { return !m.bad; }).map(function (m) { return m.id; }); }
  function dateKey(id) { var m = libById[id]; return ((m && m.date) || '') + '|' + id; }
  // ids in bag order (the last plays first). resume: in date order, start after orderPos.
  function arrange(ids, resume) {
    if (settings.shuffle) return shuffle(ids);
    var keys = {};
    ids.forEach(function (id) { keys[id] = dateKey(id); });
    var asc = ids.slice().sort(function (a, b) { return keys[a] < keys[b] ? -1 : keys[a] > keys[b] ? 1 : 0; });
    var pos = resume && store.get('orderPos', '');
    if (pos) {
      var i = 0;
      while (i < asc.length && keys[asc[i]] <= pos) i++;
      asc = asc.slice(i).concat(asc.slice(0, i));
    }
    return asc.reverse();
  }
  function bagRefill() {
    var showing = currentSlide ? currentSlide.ids : [];
    bag = arrange(allIds().filter(function (id) { return showing.indexOf(id) < 0; }), true);
    if (!bag.length) bag = arrange(allIds(), true);
  }
  // Put a photo back: anywhere when shuffled, next in line in date order.
  function bagAdd(id) { if (settings.shuffle) bag.splice(Math.floor(Math.random() * (bag.length + 1)), 0, id); else bag.push(id); }
  function bagRemove(id) { bag = bag.filter(function (x) { return x !== id; }); }
  function upcoming(n) {
    if (!bag.length) bagRefill();
    if (bag.length < n) {
      // Line up the next round behind this one so the look-ahead never runs dry.
      var inBag = {};
      bag.forEach(function (id) { inBag[id] = true; });
      bag = arrange(allIds().filter(function (id) { return !inBag[id]; })).concat(bag);
    }
    return bag.slice(-n).reverse();
  }
  // Next photo to show that's already downloaded (pred narrows it). Prefers the front of the bag.
  // In date order a collage partner (pred) only comes from the next few, so it stays close in date.
  function bagTake(pred) {
    for (var pass = 0; pass < 2; pass++) {
      if (!bag.length || pass === 1) {
        if (pass === 1 && !cachedCount()) return null;
        if (pass === 1) bagRefill();
      }
      var stop = pred && !settings.shuffle ? Math.max(0, bag.length - AHEAD) : 0;
      for (var i = bag.length - 1; i >= stop; i--) {
        var id = bag[i];
        if (!libById[id]) { bag.splice(i, 1); continue; }
        if (isCached(id) && (!pred || pred(id))) { bag.splice(i, 1); return id; }
      }
      if (pred) return null;   // nothing cached fits the pairing; don't reshuffle for it
    }
    return null;
  }

  function landscape() { return window.innerWidth >= window.innerHeight; }
  // A photo whose orientation fights the screen's: portrait on a landscape frame, or vice versa.
  function mismatched(id) {
    var m = libById[id];
    if (!m || !m.a) return false;
    return landscape() ? m.a < 0.85 : m.a > 1.18;
  }

  var slideCount = 0;
  // Photos shown this round; when every photo has been shown, the album has "ended".
  var seen = {}, seenCount = 0;
  function markSeen(ids) { ids.forEach(function (id) { if (!seen[id]) { seen[id] = true; seenCount++; } }); }
  function resetRound() { seen = {}; seenCount = 0; }
  function roundDone() { var n = allIds().length; return n > 0 && seenCount >= n; }
  function buildSlide(firstId, single) {
    if (!cachedCount()) return null;
    var first = firstId || bagTake();
    if (!first) return null;
    var ids = [first];
    if (!single && settings.collage) {
      if (mismatched(first)) {
        var p = bagTake(function (id) { return id !== first && mismatched(id); });
        if (p) ids.push(p);
      } else if (cachedCount() >= 6 && slideCount % 7 === 6) {
        var a = bagTake(function (id) { return id !== first; });
        var b = a && bagTake(function (id) { return id !== first && id !== a; });
        if (a && b) ids.push(a, b); else if (a) bagAdd(a);
      }
    }
    markSeen(ids);
    if (!settings.shuffle && !single) store.set('orderPos', dateKey(first));
    return { ids: ids };
  }

  // ---------- rendering ----------
  var stage = $('#stage');
  var currentEl = null, currentSlide = null, timer = null, animations = [], showToken = 0;
  var hist = [], hIndex = -1;
  var paused = false, sleeping = false, galleryOpen = false;

  function fmtDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
    return m ? MONTHS[+m[2] - 1] + ' ' + (+m[3]) + ', ' + m[1] : '';
  }
  function fmtPlace(m) {
    var p = [];
    if (m.city) p.push(m.city);
    if (m.state && m.state !== m.city) p.push(m.state);
    else if (m.country && m.country !== m.city) p.push(m.country);
    return p.join(', ');
  }

  function loadImg(img, url) {
    return new Promise(function (resolve) {
      img.onload = function () { resolve(true); };
      img.onerror = function () { resolve(false); };
      img.src = url;
    }).then(function (ok) {
      return ok && img.decode ? img.decode().then(function () { return true; }, function () { return true; }) : ok;
    });
  }

  async function renderSlide(sl) {
    var ids = sl.ids.filter(function (id) { return libById[id]; });
    if (!ids.length) return null;
    var layout = ids.length === 1 ? 'single' : ids.length === 2 ? 'pair' : 'collage';
    var land = landscape();
    var root = el('div', 'slide ' + layout + (land ? ' land' : ' port'));
    root._urls = []; root._kbs = []; root._ids = ids;
    var loads = [], cells = [];
    for (var i = 0; i < ids.length; i++) {
      var blob = await cachedBlob('preview', ids[i]);
      if (!blob) { if (libById[ids[i]]) { libById[ids[i]].c = false; saveLib(); } continue; }
      var url = URL.createObjectURL(blob);
      root._urls.push(url);
      var m = libById[ids[i]] || {};
      var cell = el('div', 'cell c' + i + (layout === 'single' ? '' : ' cover'));
      cell.setAttribute('data-id', ids[i]);
      if (layout === 'single') { var bg = el('img', 'bg'); bg.alt = ''; bg.src = url; cell.appendChild(bg); }
      var kb = el('div', 'kb');
      var img = el('img'); img.alt = '';
      kb.appendChild(img); cell.appendChild(kb);
      root._kbs.push(kb);
      cells.push({ cell: cell, m: m, i: i });
      root.appendChild(cell);
      loads.push(loadImg(img, url));
    }
    // Captions go to the photo in the lower-left corner first (c0 in landscape, c1 in portrait,
    // where the photos stack), and the others only show a date or place not already on screen.
    // A collage's other small photos never show a place (no room).
    var first = land ? 0 : 1, shownD = {}, shownP = {};
    cells.sort(function (a, b) { return (a.i === first ? -1 : a.i) - (b.i === first ? -1 : b.i); });
    cells.forEach(function (c) {
      var d = fmtDate(c.m.date), pl = layout === 'collage' && c.i > 0 && c.i !== first ? '' : fmtPlace(c.m);
      if (shownD[d]) d = ''; else if (d) shownD[d] = true;
      if (shownP[pl]) pl = ''; else if (pl) shownP[pl] = true;
      if (!d && !pl) return;
      var cap = el('div', 'cap');
      if (d) { var dd = el('div', 'd'); dd.textContent = d; cap.appendChild(dd); }
      if (pl) { var pp = el('div', 'p'); pp.textContent = pl; cap.appendChild(pp); }
      c.cell.appendChild(cap);
    });
    if (!root._kbs.length) { disposeSlide(root); return null; }
    await Promise.all(loads);
    return root;
  }

  function disposeSlide(s) {
    if (!s) return;
    var vids = s.querySelectorAll('video');
    for (var i = 0; i < vids.length; i++) { try { vids[i].pause(); vids[i].removeAttribute('src'); vids[i].load(); } catch (e) { /* ignore */ } }
    (s._urls || []).forEach(function (u) { URL.revokeObjectURL(u); });
    if (s.parentNode) s.parentNode.removeChild(s);
  }

  function kenBurns(node) {
    if (!node.animate) return null;
    var dur = settings.interval * 1000 + FADE_MS * 2;
    var s0 = 1 + Math.random() * 0.03, s1 = 1.09 + Math.random() * 0.07;
    var dx = (Math.random() * 2 - 1) * 3, dy = (Math.random() * 2 - 1) * 2.5;
    var a = 'scale(' + s0.toFixed(3) + ') translate(0%, 0%)';
    var b = 'scale(' + s1.toFixed(3) + ') translate(' + dx.toFixed(2) + '%, ' + dy.toFixed(2) + '%)';
    var frames = Math.random() < 0.35 ? [{ transform: b }, { transform: a }] : [{ transform: a }, { transform: b }];
    return node.animate(frames, { duration: dur, easing: 'ease-in-out', fill: 'forwards' });
  }

  // mode: undefined = slow crossfade (slideshow), 'fast' = short fade (tapped next/prev),
  // 'instant' = no fade (picked in the gallery; rendered behind it before it closes).
  // Nothing on screen yet (and none being drawn), or the slideshow is waiting for a download. A
  // second next() while the first slide is still being drawn would skip a photo.
  var drawing = 0;
  function needSlide() { return stalled || (!currentSlide && !drawing); }
  async function show(sl, push, mode) {
    drawing++;
    try { await showSlide(sl, push, mode); } finally { drawing--; }
  }
  async function showSlide(sl, push, mode) {
    var token = ++showToken;
    clearTimeout(timer);
    var node = await renderSlide(sl);
    if (token !== showToken) { disposeSlide(node); return; }
    if (!node) { if (cachedCount()) timer = setTimeout(function () { next(); }, 300); else stalled = true; updateEmpty(); return; }
    stalled = false;
    lastShown = Date.now();
    sl = { ids: node._ids };
    var old = currentEl;
    // The very first photo (and one picked by hand) just fades in; the old photo leaves the same way
    // the new one arrives. Ken Burns moves the photo whichever way it arrived.
    var tr = old && mode !== 'instant' ? pickTransition() : null;
    var motion = tr ? tr === 'kenburns' : settings.transition === 'kenburns';
    if (!tr || tr === 'kenburns') tr = 'fade';
    setTransition(node, tr);
    if (mode) node.classList.add(mode);
    stage.appendChild(node);
    void node.offsetWidth;
    node.classList.add('show');
    currentEl = node; currentSlide = sl;
    if (old) {
      if (mode === 'instant') disposeSlide(old);
      else {
        if (mode) old.classList.add(mode);
        setTransition(old, tr);
        old.classList.remove('show'); old.classList.add('out');
        setTimeout(function () { disposeSlide(old); }, FADE_MS + 400);
      }
    }
    // Later slides crossfade out of this one at the normal pace.
    if (mode) setTimeout(function () { node.classList.remove(mode); }, mode === 'fast' ? 600 : 60);
    animations = [];
    if (motion) node._kbs.forEach(function (k) { var a = kenBurns(k); if (a) animations.push(a); });
    if (paused) animations.forEach(function (a) { a.pause(); });
    if (push !== false) {
      hist = hist.slice(0, hIndex + 1);
      hist.push(sl);
      if (hist.length > 60) hist.shift();
      hIndex = hist.length - 1;
    }
    slideCount++;
    if (controlsOpen) markSelection();
    setTimeout(prefetch, 0);
    if (sl.ids.length === 1) setTimeout(function () { if (currentEl === node) playLive(node, sl.ids[0]); }, mode === 'instant' ? 300 : mode === 'fast' ? 600 : FADE_MS);
    schedule();
  }

  async function playLive(node, id) {
    var m = libById[id];
    if (!liveOn() || !m || !m.hasLive || sleeping) return;
    var blob = await cachedBlob('live', id);
    if (!blob || currentEl !== node) return;
    var url = URL.createObjectURL(blob);
    node._urls.push(url);
    var v = el('video', 'live');
    v.muted = !settings.sound;
    v.setAttribute('playsinline', ''); v.playsInline = true;
    v.preload = 'auto';
    v.src = url;
    v.addEventListener('playing', function () {
      // A clip whose video track can't be decoded "plays" as audio only: drop it, keep the still.
      if (!v.videoWidth) { v.pause(); if (v.parentNode) v.parentNode.removeChild(v); return; }
      v.classList.add('on');
    });
    v.addEventListener('ended', function () { v.classList.remove('on'); setTimeout(function () { if (v.parentNode) v.parentNode.removeChild(v); }, 600); });
    v.addEventListener('error', function () { if (v.parentNode) v.parentNode.removeChild(v); });
    node._kbs[0].appendChild(v);
    var p = v.play();
    if (p && p.catch) p.catch(function () {
      // Autoplay with sound can be refused without a user gesture: retry muted.
      if (!v.muted) { v.muted = true; v.play().catch(function () { if (v.parentNode) v.parentNode.removeChild(v); }); }
      else if (v.parentNode) v.parentNode.removeChild(v);
    });
  }

  function schedule() {
    clearTimeout(timer);
    if (!paused && !sleeping && !galleryOpen && !albumsOpen) timer = setTimeout(function () {
      if (updatePending && calm() && idle()) { reloadApp(); return; }
      next();
    }, settings.interval * 1000);
  }

  // stalled: it was time for the next photo but none was downloaded yet; prefetch calls next() as
  // soon as one is.
  var stalled = false;
  function next(mode) {
    if (dead) return;
    if (hIndex < hist.length - 1) { hIndex++; show(hist[hIndex], false, mode); return; }
    if (roundDone()) {
      if (settings.endMode !== 'repeat' && !switching) { advanceAlbum(); return; }
      resetRound();
    }
    var sl = buildSlide();
    if (sl) show(sl, true, mode);
    else { stalled = true; setTimeout(prefetch, 0); }
  }
  function prev(mode) {
    if (hIndex > 0) { hIndex--; show(hist[hIndex], false, mode); }
    else toast('That’s the first one');
  }

  function setPaused(v) {
    paused = v;
    animations.forEach(function (a) { try { v ? a.pause() : a.play(); } catch (e) { /* ignore */ } });
    var u = $('#pauseIcon');
    u.setAttribute('href', v ? '#i-play' : '#i-pause');
    u.setAttribute('xlink:href', v ? '#i-play' : '#i-pause');
    $('#pausedBadge').hidden = !v;
    schedule();
  }

  // ---------- UI: controls ----------
  var controlsOpen = false, hideTimer = null, selectedId = null;

  function showControls(x, y) {
    controlsOpen = true;
    selectedId = null;
    if (typeof x === 'number' && currentEl) {
      var hit = document.elementFromPoint(x, y);
      var cell = hit && hit.closest ? hit.closest('.cell') : null;
      if (cell) selectedId = cell.getAttribute('data-id');
    }
    if (!selectedId && currentSlide) selectedId = currentSlide.ids[0];
    $('#controls').hidden = false;
    $('#settings').hidden = true;
    $('#fsBtn').hidden = isFullscreen() || !(document.fullscreenEnabled || document.mozFullScreenEnabled);
    markSelection();
    bumpHide();
  }
  function hideControls() {
    controlsOpen = false;
    $('#controls').hidden = true;
    $('#settings').hidden = true;
    clearTimeout(hideTimer);
    markSelection();
  }
  function bumpHide() { clearTimeout(hideTimer); hideTimer = setTimeout(hideControls, CONTROLS_HIDE_MS); }
  function updateFavBtn() {
    var id = selectedId || (currentSlide && currentSlide.ids[0]);
    var m = id && libById[id];
    $('#favBtn').classList.toggle('faved', !!(m && m.fav));
  }
  function markSelection() {
    updateFavBtn();
    var cells = stage.querySelectorAll('.cell');
    for (var i = 0; i < cells.length; i++) {
      var on = controlsOpen && cells.length > 1 && cells[i].getAttribute('data-id') === selectedId && cells[i].parentNode === currentEl;
      cells[i].classList.toggle('sel', on);
    }
  }

  var toastTimer = null;
  function toast(msg) {
    if (dead) return;
    var t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3500);
  }
  function status(msg) { if (dead) return; var s = $('#status'); s.textContent = msg; s.hidden = !msg; }

  function renderSettings() {
    var toggles = document.querySelectorAll('.toggle');
    for (var i = 0; i < toggles.length; i++) {
      var k = toggles[i].getAttribute('data-set');
      var unsupported = !hevcOk && (k === 'live' || k === 'sound');
      toggles[i].classList.toggle('on', !unsupported && !!settings[k]);
      toggles[i].classList.toggle('dis', unsupported);
    }
    // Browsers that can't play Live Photo clips (HEVC) don't get their settings at all.
    var lr = document.querySelectorAll('.liveRow');
    for (var j = 0; j < lr.length; j++) lr[j].hidden = !hevcOk;
    var seg = $('#intervalSeg');
    seg.innerHTML = '';
    INTERVALS.forEach(function (s) {
      var b = el('button', settings.interval === s ? 'on' : '');
      b.textContent = s < 60 ? s + 's' : (s / 60) + 'm';
      b.setAttribute('data-interval', s);
      seg.appendChild(b);
    });
    var ts = $('#transitionSel');
    if (!ts.options.length) TRANSITIONS.forEach(function (t) { var o = el('option'); o.value = t[0]; o.textContent = t[1]; ts.appendChild(o); });
    if (ts.value !== settings.transition) ts.value = settings.transition;
    var es = $('#endSeg');
    es.innerHTML = '';
    END_MODES.forEach(function (m) {
      var b = el('button', settings.endMode === m[0] ? 'on' : '');
      b.textContent = m[1];
      b.setAttribute('data-end', m[0]);
      es.appendChild(b);
    });
    var ago = lastSync ? Math.round((Date.now() - lastSync) / 60000) : null;
    var info = cachedCount() + ' of ' + lib.length + ' photos saved on this frame' + (albumName ? ' from “' + albumName + '”' : '') +
      '<br>' + (ago === null ? 'Never checked' : 'Last checked ' + (ago < 1 ? 'just now' : ago + ' min ago')) +
      (online ? '' : ' · offline') + '<br>Viewer ' + VERSION;
    $('#info').innerHTML = info;
    $('#saveAllRow').hidden = !!memCache || !lib.length;
    $('#hostRow').hidden = !inWebView;
    var saved = cachedCount();
    $('#saveAllText').textContent = 'Save whole album · ' + (saved >= lib.length ? 'all ' + lib.length + ' saved'
      : saved + ' of ' + lib.length + (saveAllOn() ? (storageFull ? ' · storage full' : online ? ' · downloading' : ' · offline') : ''));
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (e) {
        if (e && e.usage) $('#info').innerHTML = info + ' · ' + Math.round(e.usage / 1048576) + ' MB used';
      });
    }
  }

  function changeSetting(k) {
    if (!hevcOk && (k === 'live' || k === 'sound')) { toast('This browser can’t play Live Photos (HEVC video)'); return; }
    settings[k] = !settings[k];
    saveSettings();
    renderSettings();
    if (k === 'live') { if (settings.live) setTimeout(prefetch, 0); else sync(false); }
    if (k === 'keepAll' && settings.keepAll) { storageFull = false; setTimeout(prefetch, 0); }
    if (k === 'collage') { hist = hist.slice(0, hIndex + 1); }
    if (k === 'shuffle') {
      // Start the new order now (date order from the oldest photo), and download what's next in it.
      hist = hist.slice(0, hIndex + 1);
      store.set('orderPos', '');
      bag = [];
      resetRound();
      setTimeout(prefetch, 0);
    }
  }

  // ---------- favorite ----------
  var favBusy = false;
  async function toggleFav(forId) {
    var id = forId || selectedId || (currentSlide && currentSlide.ids[0]);
    var m = id && libById[id];
    if (!m || favBusy) return;
    favBusy = true;
    var want = !m.fav;
    m.fav = want; updateFavBtn(); markTileFav(id);
    try {
      var r = await api(aq('asset/' + id + '/favorite'), { method: 'PUT', body: { favorite: want } });
      setOnline(true);
      if (r.status === 403) throw { msg: 'Only the person who added this photo can favorite it' };
      if (!r.ok) throw { msg: 'Couldn’t change the favorite' };
      saveLib();
      toast(want ? '★ Added to favorites' : 'Removed from favorites');
    } catch (e) {
      m.fav = !want; updateFavBtn(); markTileFav(id);
      if (e && e.offline) { setOnline(false); toast('Favorites need an internet connection'); }
      else toast((e && e.msg) || 'Couldn’t change the favorite');
    } finally { favBusy = false; }
    if (controlsOpen) bumpHide();
  }

  // ---------- rotate ----------
  // Saved in Immich as an edit (the original file is untouched). The frame turns its own copies
  // right away and fetches Immich's version on the next sync. Taps run one after another.
  var rotating = Promise.resolve();
  function rotatePhoto(id) { rotating = rotating.then(function () { return rotateOnce(id); }); }
  async function rotateOnce(id) {
    var m = libById[id];
    if (!m) return;
    try {
      var r = await api(aq('asset/' + id + '/rotate'), { method: 'POST' });
      setOnline(true);
      if (r.status === 403) { toast('Only the person who added this photo can rotate it'); return; }
      if (!r.ok) { toast('Couldn’t rotate this photo'); return; }
    } catch (e) {
      if (e && e.offline) { setOnline(false); toast('Rotating needs an internet connection'); }
      else toast('Couldn’t rotate this photo');
      return;
    }
    if (libById[id] !== m) return;
    m.v = '';                                             // next sync re-downloads Immich's rotated version
    if (m.live) { m.live = null; m.hasLive = false; photoCache().then(function (c) { c.delete(ck('live', id)); }); }
    var pb = await cachedBlob('preview', id);
    var rb = pb && await rotateBlob(pb);
    if (rb && libById[id] === m) {
      var info = await analyze(rb);
      await putBlob('preview', id, rb, 'image/jpeg');
      if (info) { m.a = info.a; if (info.thumb) await putBlob('thumb', id, info.thumb, 'image/jpeg'); }
    }
    saveLib();
    refreshTile(id);
    toast('Rotated · saved to Immich');
  }
  function rotateBlob(blob) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () {
        try {
          var c = document.createElement('canvas');
          c.width = img.naturalHeight; c.height = img.naturalWidth;
          var g = c.getContext('2d');
          g.translate(c.width, 0); g.rotate(Math.PI / 2);
          g.drawImage(img, 0, 0);
          c.toBlob(function (b) { URL.revokeObjectURL(url); resolve(b); }, 'image/jpeg', 0.92);
        } catch (e) { URL.revokeObjectURL(url); resolve(null); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  // ---------- trash ----------
  var trashId = null, confirmUrl = null;
  function askTrash() {
    var id = selectedId || (currentSlide && currentSlide.ids[0]);
    if (!id || !libById[id]) return;
    trashId = id;
    hideControls();
    setPausedForDialog(true);
    cachedBlob('preview', id).then(function (b) {
      if (confirmUrl) URL.revokeObjectURL(confirmUrl);
      confirmUrl = b ? URL.createObjectURL(b) : '';
      $('#confirmImg').src = confirmUrl;
      $('#confirmSub').textContent = 'Remove from album: it’s taken out of “' + (albumName || 'this album') +
        '” and stays in Immich. Delete photo: it goes to Immich’s trash, where it can be restored for 30 days.';
      $('#confirm').hidden = false;
    });
  }
  function closeConfirm() {
    $('#confirm').hidden = true;
    if (confirmUrl) { URL.revokeObjectURL(confirmUrl); confirmUrl = null; }
    setPausedForDialog(false);
  }
  async function doTrash(del, forId) {
    var id = forId || trashId;
    trashId = null;
    if (!forId) closeConfirm();
    if (!id || !libById[id]) return;
    pending.push({ id: id, album: albumId, del: !!del }); savePending();
    var showing = currentSlide && currentSlide.ids.indexOf(id) >= 0;
    hist = hist.filter(function (s) { return s.ids.indexOf(id) < 0; });
    hIndex = Math.min(hIndex, hist.length - 1);
    await dropLocal(id);
    removeTile(id);
    updateEmpty();
    if (showing) { hIndex = hist.length - 1; next(); }
    try {
      var refused = await flushPending();
      toast(refused ? (del ? 'Only the person who added this photo can delete it' : 'This album is view-only · it can’t be removed here')
        : (del ? 'Moved to Immich’s trash' : 'Removed from the album'));
      if (refused) sync(false);
    }
    catch (e) { if (e.offline) { setOnline(false); toast((del ? 'Deleted' : 'Removed') + ' · will sync when back online'); } }
  }
  var dialogPaused = false;
  function setPausedForDialog(v) {
    if (v && !paused) { dialogPaused = true; setPaused(true); $('#pausedBadge').hidden = true; }
    else if (!v && dialogPaused) { dialogPaused = false; setPaused(false); }
  }

  // ---------- fullscreen + screen wake lock ----------
  function isFullscreen() {
    return !!(document.fullscreenElement || document.mozFullScreenElement || document.webkitFullscreenElement) ||
      (window.matchMedia && matchMedia('(display-mode: fullscreen)').matches);
  }
  // Browsers only allow fullscreen from a tap, so the first tap on a plain tab goes fullscreen.
  function goFullscreen() {
    if (isFullscreen()) return;
    var d = document.documentElement;
    var f = d.requestFullscreen || d.mozRequestFullScreen || d.webkitRequestFullscreen;
    if (!f) return;
    try { var p = f.call(d); if (p && p.catch) p.catch(function () {}); } catch (e) { /* ignore */ }
  }
  // Keep the display on while showing photos; Sleep releases it so the screen can turn off.
  var wakeLock = null;
  function keepAwake(on) {
    if (!navigator.wakeLock) return;
    if (on && !wakeLock && document.visibilityState === 'visible') {
      wakeLock = 'pending';
      navigator.wakeLock.request('screen').then(function (l) {
        wakeLock = l;
        l.addEventListener('release', function () { if (wakeLock === l) wakeLock = null; });
      }, function () { wakeLock = null; });
    } else if (!on && wakeLock && wakeLock !== 'pending') {
      wakeLock.release().catch(function () {});
      wakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', function () { if (!sleeping) keepAwake(true); });

  // ---------- sleep ----------
  function goSleep() {
    hideControls();
    closeGallery(); closeAlbums();
    keepAwake(false);
    sleeping = true;
    clearTimeout(timer);
    animations.forEach(function (a) { try { a.pause(); } catch (e) { /* ignore */ } });
    var v = stage.querySelectorAll('video');
    for (var i = 0; i < v.length; i++) v[i].pause();
    $('#sleep').hidden = false;
  }
  function wake() {
    $('#sleep').hidden = true;
    sleeping = false;
    keepAwake(true);
    if (!paused) animations.forEach(function (a) { try { a.play(); } catch (e) { /* ignore */ } });
    next();
  }

  // ---------- gallery ----------
  var io = null, galleryUrls = {};
  function openGallery() {
    if (galleryOpen || !lib.length) return;
    hideControls();
    galleryOpen = true;
    clearTimeout(timer);
    var g = $('#gallery'), grid = $('#grid');
    grid.innerHTML = '';
    var items = galleryOrder();
    galleryCount();
    if (io) io.disconnect();
    io = 'IntersectionObserver' in window ? new IntersectionObserver(onTiles, { root: null, rootMargin: '1200px 0px' }) : null;
    docScroll(true);
    // Only the first screen of tiles is built (and drawn from memory) right away; the rest are
    // added in batches afterwards, so a big album doesn't hold up the first screen.
    var first = firstScreenTiles(), token = ++galleryToken;
    function addTiles(from, to) {
      var frag = document.createDocumentFragment(), made = [];
      for (var i = from; i < to; i++) {
        var m = items[i];
        var t = el('div', 'tile');
        t.setAttribute('data-id', m.id);
        var img = el('img'); img.alt = ''; img.decoding = 'async';
        img.onload = function () { this.classList.add('ok'); };
        var u = i < first && memThumb(m.id);
        if (u) { galleryUrls[m.id] = u; img.src = u; }
        t.appendChild(img);
        if (m.fav) tileStar(t, true);
        frag.appendChild(t);
        made.push(t);
      }
      grid.appendChild(frag);
      made.forEach(function (t) { if (io) io.observe(t); else loadTile(t); });
    }
    addTiles(0, Math.min(first, items.length));
    (function more(from) {
      if (from >= items.length) return;
      setTimeout(function () {
        if (!galleryOpen || token !== galleryToken) return;
        var to = Math.min(items.length, from + 120);
        addTiles(from, to);
        more(to);
      }, 60);
    })(first);
    g.hidden = false;
    window.scrollTo(0, 0);
    updateSubbar();
    bumpIdle();
  }
  // The grid and album picker scroll the page itself (see app.css: pull-to-refresh hosts).
  function docScroll(on) {
    document.documentElement.classList.toggle('docscroll', on);
    if (!on) window.scrollTo(0, 0);
  }
  var galleryToken = 0;
  // How many tiles fill the screen (the grid's columns are at least 24vmin wide, plus 4 px gaps).
  function firstScreenTiles() {
    var vmin = Math.min(window.innerWidth, window.innerHeight) / 100;
    var cols = Math.max(1, Math.floor((window.innerWidth - 4) / (24 * vmin + 4)));
    var tile = (window.innerWidth - 4) / cols;
    return cols * (Math.ceil(window.innerHeight / tile) + 1);
  }
  function galleryCount() {
    $('#gcount').textContent = lib.length + ' photo' + (lib.length === 1 ? '' : 's') + ' · ' + cachedCount() + ' saved on this frame · hold a photo for options';
  }
  function tileStar(t, on) {
    var s = t.querySelector('.star');
    if (on && !s) {
      s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      s.setAttribute('class', 'icon star');
      var u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      u.setAttribute('href', '#i-star');
      u.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#i-star');
      s.appendChild(u);
      t.appendChild(s);
    } else if (!on && s) t.removeChild(s);
  }
  function markTileFav(id) {
    var t = galleryOpen && $('#grid .tile[data-id="' + id + '"]');
    if (t) tileStar(t, !!(libById[id] && libById[id].fav));
  }
  function refreshTile(id) {
    forgetThumb(id);
    var t = galleryOpen && $('#grid .tile[data-id="' + id + '"]');
    if (!t) return;
    delete galleryUrls[id];
    loadTile(t);
  }
  // A photo removed or deleted from the gallery's menu: take its tile out.
  function removeTile(id) {
    if (!galleryOpen) return;
    var t = $('#grid .tile[data-id="' + id + '"]');
    if (!t) return;
    if (io) io.unobserve(t);
    forgetThumb(id);
    delete galleryUrls[id];
    t.parentNode.removeChild(t);
    galleryCount();
    if (!lib.length) closeGallery();
  }

  // ---------- gallery: long-press menu ----------
  // Hold a tile (or right-click it) for Favorite / Remove from album / Delete photo.
  var menuId = null, press = null, gridTouch = false, eatClick = false, LONG_PRESS_MS = 500;
  function openMenu(tile, x, y) {
    var id = tile.getAttribute('data-id'), m = libById[id];
    if (!m || !galleryOpen) return;
    closeMenu();
    menuId = id;
    eatClick = gridTouch;                                 // the finger lifting mustn't tap the menu
    tile.classList.add('held');
    $('#menuFav').classList.toggle('faved', !!m.fav);
    $('#menuFavText').textContent = m.fav ? 'Remove from favorites' : 'Favorite';
    var box = $('#tileMenuBox');
    $('#tileMenu').hidden = false;
    var r = tile.getBoundingClientRect();
    if (typeof x !== 'number') { x = r.left + r.width / 2; y = r.top + r.height / 2; }
    // Below the finger if it fits, otherwise above it, always on screen.
    var bw = box.offsetWidth, bh = box.offsetHeight, W = window.innerWidth, H = window.innerHeight, pad = 8;
    var left = Math.max(pad, Math.min(x - bw / 2, W - bw - pad));
    var top = y + 16;
    if (top + bh > H - pad) top = y - bh - 16;
    top = Math.max(pad, Math.min(top, H - bh - pad));
    box.style.left = left + 'px'; box.style.top = top + 'px';
    try { if (navigator.vibrate) navigator.vibrate(15); } catch (e) { /* ignore */ }
  }
  function closeMenu() {
    var held = document.querySelectorAll('#grid .tile.held');
    for (var i = 0; i < held.length; i++) held[i].classList.remove('held');
    menuId = null;
    $('#tileMenu').hidden = true;
  }
  function menuAct(f) { return function () { var id = menuId; closeMenu(); if (id) f(id); }; }
  function cancelPress() { if (press) { clearTimeout(press.timer); press = null; } }
  (function () {
    var grid = $('#grid');
    grid.addEventListener('touchstart', function (e) {
      cancelPress();
      gridTouch = true;
      if (e.touches.length !== 1) return;                 // a pinch closes the gallery instead
      var tile = e.target.closest ? e.target.closest('.tile') : null;
      if (!tile) return;
      var t = e.touches[0];
      press = { tile: tile, x: t.clientX, y: t.clientY };
      press.timer = setTimeout(function () { var p = press; press = null; if (p && !menuId) openMenu(p.tile, p.x, p.y); }, LONG_PRESS_MS);
    }, { passive: true });
    grid.addEventListener('touchmove', function (e) {
      if (!press) return;
      var t = e.touches[0];
      if (Math.abs(t.clientX - press.x) > 10 || Math.abs(t.clientY - press.y) > 10) cancelPress();   // scrolling
    }, { passive: true });
    grid.addEventListener('touchend', function (e) {
      cancelPress();
      if (!e.touches.length) gridTouch = false;
      if (eatClick) { eatClick = false; e.preventDefault(); }   // no click from the long press
    }, { passive: false });
    grid.addEventListener('touchcancel', function () { cancelPress(); gridTouch = false; eatClick = false; });
    // Right-click, and Android's own long-press event (whichever comes first opens the menu).
    grid.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      var tile = e.target.closest ? e.target.closest('.tile') : null;
      if (!tile || menuId) return;
      cancelPress();
      openMenu(tile, e.clientX, e.clientY);
    });
  })();
  function onTiles(entries) {
    entries.forEach(function (e) { if (e.isIntersecting) loadTile(e.target); else unloadTile(e.target); });
  }
  // Tiles load a few at a time from small thumbnails: the one the frame made when it downloaded the
  // photo, or, for photos not downloaded yet, Immich's own (~20 KB instead of a ~450 KB preview the
  // frame would have to decode and shrink). Photos cached before thumbnails existed get one made on first view.
  var tileQueue = [], tileActive = 0, TILE_JOBS = 6;
  function loadTile(t) {
    var id = t.getAttribute('data-id');
    if (galleryUrls[id]) return;
    var u = memThumb(id);
    if (u) { galleryUrls[id] = u; t.classList.remove('off'); t.firstChild.src = u; return; }
    galleryUrls[id] = 'loading';
    tileQueue.push(t);
    pumpTiles();
  }
  function pumpTiles() {
    while (tileActive < TILE_JOBS && tileQueue.length) {
      var t = tileQueue.shift(), id = t.getAttribute('data-id');
      if (galleryUrls[id] !== 'loading') continue;       // scrolled away before its turn
      tileActive++;
      tileBlob(id).then((function (t, id) {
        return function (b) { tileActive--; showTile(t, id, b); pumpTiles(); };
      })(t, id));
    }
  }
  async function tileBlob(id) {
    try {
      var tb = await cachedBlob('thumb', id);
      if (tb) return tb;
      if (!isCached(id)) return online ? await serverThumb(id) : null;
      var pb = await cachedBlob('preview', id);
      if (!pb) return null;
      var info = await analyze(pb);
      if (info && info.thumb) { putBlob('thumb', id, info.thumb, 'image/jpeg'); return info.thumb; }
      return pb;
    } catch (e) { return null; }
  }
  // Immich's thumbnail for a photo not downloaded yet. It's kept (tiny), but the photo still counts
  // as not saved; downloading the photo later replaces it with the frame's own, sharper thumbnail.
  async function serverThumb(id) {
    var m = libById[id];
    try {
      var r = await api(aq('asset/' + id + '/thumb'), { timeout: 30000 });
      setOnline(true);
      if (!r.ok) return null;
      var b = await r.blob();
      if (libById[id] !== m || m.c) return b;             // downloaded meanwhile: its own thumb wins
      await putBlob('thumb', id, b, 'image/webp');
      return b;
    } catch (e) {
      if (e && e.offline) setOnline(false);
      return null;
    }
  }
  function showTile(t, id, b) {
    if (!galleryOpen || galleryUrls[id] !== 'loading') return;
    if (!b) { delete galleryUrls[id]; t.classList.add('off'); return; }
    t.classList.remove('off');
    galleryUrls[id] = keepThumb(id, b);
    t.firstChild.src = galleryUrls[id];
  }
  function unloadTile(t) {
    var id = t.getAttribute('data-id');
    var u = galleryUrls[id];
    if (!u) return;
    delete galleryUrls[id];
    if (u !== 'loading') { t.firstChild.classList.remove('ok'); t.firstChild.removeAttribute('src'); }   // the URL stays in memory
  }
  var closingGallery = false;
  async function closeGallery(openId) {
    if (!galleryOpen || closingGallery) return;
    closeMenu();
    closingGallery = true;
    // Draw the picked photo behind the gallery first, so it's already there when the gallery closes.
    if (openId && libById[openId] && !isCached(openId)) {
      status('Loading…');
      var got = await ensureCached(openId);
      status('');
      if (!got) { closingGallery = false; toast('That photo isn’t saved on this frame yet · needs internet'); return; }
    }
    if (openId && libById[openId]) { try { await show(buildSlide(openId, true), true, 'instant'); } catch (e) { console.warn(e); } }
    closingGallery = false;
    galleryOpen = false;
    if (io) { io.disconnect(); io = null; }
    galleryUrls = {}; tileQueue = [];                    // thumbnails stay in memory for next time
    $('#grid').innerHTML = '';
    $('#gallery').hidden = true;
    if (!albumsOpen) docScroll(false);
    updateSubbar();
    schedule();
  }

  // ---------- albums ----------
  var switching = false, albumsOpen = false, aio = null;

  function updateQrText() {
    $('#qrText').textContent = albumId && defaultName ? 'Scan to add photos to “' + defaultName + '”' : 'Scan to add photos';
  }

  // The album list is remembered, so the picker opens straight away; it's refreshed in the background
  // and redrawn only if something changed.
  async function openAlbums() {
    hideControls();
    var list = $('#albumList');
    var saved = store.get('albumsCache', null), shown = '';
    albumsOpen = true;
    docScroll(true);
    $('#albums').hidden = false;
    window.scrollTo(0, 0);
    updateSubbar();
    bumpIdle();
    clearTimeout(timer);
    if (saved && saved.items) { renderAlbums(saved); shown = JSON.stringify(saved); }
    else list.innerHTML = '<p class="amsg">Loading albums…</p>';
    var d;
    try { d = await (await api('albums')).json(); setOnline(true); }
    catch (e) {
      if (e.offline) setOnline(false);
      if (!shown && albumsOpen) list.innerHTML = '<p class="amsg">Albums need an internet connection. The frame keeps showing its saved photos.</p>';
      return;
    }
    store.set('albumsCache', d);
    pruneCovers(d);
    if (!albumsOpen || JSON.stringify(d) === shown) return;
    // Something changed: redraw, unless the list is being scrolled (then it shows next time).
    if (shown && window.pageYOffset > 50) return;
    renderAlbums(d);
  }
  function renderAlbums(d) {
    var list = $('#albumList');
    list.innerHTML = '';
    var current = albumId || d.defaultAlbum;
    // The frame's own album first; then the rest by year of their newest photo (newest first),
    // newest first within a year, like Immich's default "Most recent photo" sort; empty ones last.
    var ordered = orderedAlbums(d);
    var mine = ordered.filter(function (a) { return a.id === d.defaultAlbum; });
    var others = ordered.filter(function (a) { return a.id !== d.defaultAlbum; });
    var groups = [], byKey = {};
    others.forEach(function (a) {
      var y = a.end ? a.end.slice(0, 4) : 'No photos';
      if (!byKey[y]) { byKey[y] = []; groups.push({ title: y, items: byKey[y] }); }
      byKey[y].push(a);
    });
    if (mine.length) groups.unshift({ title: 'This frame’s album', items: mine });
    // Covers load as cards scroll into view (an account can have hundreds of albums).
    if (aio) aio.disconnect();
    aio = 'IntersectionObserver' in window ? new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { aio.unobserve(e.target); loadCover(e.target); } });
    }, { root: null, rootMargin: '2000px 0px' }) : null;
    // Each piece (year heading, album card, upload QR) is made only when it's added. An account can
    // have hundreds of albums: the first screen is added right away, the rest in batches after it.
    var parts = [], qr = store.get('qr', '');
    groups.forEach(function (g) {
      parts.push(function () { var h = el('h3', 'ayear'); h.textContent = g.title; return h; });
      g.items.forEach(function (a) { parts.push(function () { return albumCard(a, a.id === d.defaultAlbum, a.id === current); }); });
      // The upload QR sits next to the frame's own album.
      if (g.items === mine && qr) parts.push(function () {
        // Laid out like an album card: the QR stands in for the cover, the words sit below it.
        var q = el('div', 'aqr');
        var qc = el('div', 'acover'); var qq = el('div', 'qr'); qq.innerHTML = qr; qc.appendChild(qq); q.appendChild(qc);
        var qn = el('div', 'aname'); qn.textContent = 'Add photos'; q.appendChild(qn);
        var qm = el('div', 'ameta'); qm.textContent = 'Scan with a phone to upload to ' + (mine[0] ? mine[0].name : 'this frame'); q.appendChild(qm);
        return q;
      });
    });
    var token = ++albumsToken;
    function add(from, to) {
      var frag = document.createDocumentFragment();
      for (var i = from; i < to; i++) {
        var n = parts[i]();
        if (n.classList.contains('cur')) n.classList.add('kfocus');
        frag.appendChild(n);
      }
      list.appendChild(frag);
    }
    var first = Math.min(parts.length, 30);
    add(0, first);
    (function more(from) {
      if (from >= parts.length) return;
      setTimeout(function () {
        if (!albumsOpen || token !== albumsToken) return;
        var to = Math.min(parts.length, from + 80);
        add(from, to);
        more(to);
      }, 50);
    })(first);
  }
  var albumsToken = 0;

  function albumCard(a, isDefault, isCurrent) {
    if (isDefault && a.name !== defaultName) { defaultName = a.name; store.set('defaultName', defaultName); }
    if (isDefault) store.set('defaultAlbumId', a.id);
    var b = el('button', 'acard' + (isCurrent ? ' cur' : ''));
    b.setAttribute('data-album', a.id);
    if (a.cover) b.setAttribute('data-cover', a.cover === true ? '' : a.cover);
    var cov = el('div', 'acover');
    var img = el('img'); img.alt = '';
    img.onload = function () { img.classList.add('ok'); };
    cov.appendChild(img);
    b.appendChild(cov);
    var t = el('div', 'aname'); t.textContent = a.name; b.appendChild(t);
    var m = el('div', 'ameta');
    m.textContent = a.count + ' item' + (a.count === 1 ? '' : 's') + (isDefault ? ' · uploads go here' : '') + (isCurrent ? ' · showing' : '');
    b.appendChild(m);
    if (a.cover) {
      var u = coverMem[coverKey(a.id, a.cover === true ? '' : a.cover)];
      if (u) img.src = u;                                 // usually already in memory
      else if (aio) aio.observe(b); else loadCover(b);
    }
    return b;
  }
  // Covers are saved on the frame (keyed by album and cover photo, so a new cover is fetched) and
  // kept in memory (up to a cap) once shown or read ahead by warmCovers.
  var coverMem = {}, coverBytes = 0, COVER_MEM_BYTES = 24 * 1024 * 1024;
  function keepCover(k, bl) {
    if (!coverMem[k]) { coverMem[k] = URL.createObjectURL(bl); coverBytes += bl.size || 0; }
    return coverMem[k];
  }
  function forgetCover(k) {
    if (!coverMem[k]) return;
    URL.revokeObjectURL(coverMem[k]); delete coverMem[k];
  }
  // A cover from the frame's storage, or from the server (then saved).
  function coverBlob(id, cover) {
    var k = coverKey(id, cover), cc = null;
    return coverCache().then(function (c) {
      cc = cover ? c : null;                              // an old server gives no cover id: don't save
      return cc ? cc.match(k) : null;
    }).then(function (hit) {
      if (hit) return hit.blob();
      return api('album/' + id + '/cover').then(function (r) {
        if (!r.ok) return null;
        return r.blob().then(function (bl) {
          if (cc) return cc.put(k, new Response(bl, { headers: { 'content-type': bl.type || 'image/webp' } })).then(function () { return bl; }, function () { return bl; });
          return bl;
        });
      });
    });
  }
  async function warmCovers() {
    var d = store.get('albumsCache', null);
    if ((!d || !d.items) && online) {
      try { d = await (await api('albums')).json(); store.set('albumsCache', d); } catch (e) { return; }
    }
    if (!d || !d.items) return;
    var list = orderedAlbums(d);
    for (var i = 0; i < list.length; i++) {
      if (dead || coverBytes > COVER_MEM_BYTES) return;
      var a = list[i];
      if (!a.cover || a.cover === true) continue;
      var k = coverKey(a.id, a.cover);
      if (coverMem[k]) continue;
      var bl = null;
      try { bl = await coverBlob(a.id, a.cover); } catch (e) { if (e && e.offline) return; }
      if (bl) keepCover(k, bl);
      if (!albumsOpen) await sleepMs(20);
    }
  }
  function coverKey(id, cover) { return ROOT + 'cache/cover/' + id + '/' + cover; }
  function coverCache() {
    if (typeof caches === 'undefined') return Promise.resolve(null);
    return caches.open(COVER_CACHE).catch(function () { return null; });
  }
  function loadCover(card) {
    var id = card.getAttribute('data-album'), cover = card.getAttribute('data-cover') || '', img = card.querySelector('img');
    var k = coverKey(id, cover);
    if (coverMem[k]) { img.src = coverMem[k]; return; }
    coverBlob(id, cover).then(function (bl) {
      if (!bl) return;
      var u = keepCover(k, bl);
      if (albumsOpen) img.src = u;
    }).catch(function () {});
  }
  // Forget saved covers of albums that are gone or have a new cover.
  function pruneCovers(d) {
    var want = {};
    d.items.forEach(function (a) { if (a.cover && a.cover !== true) want[coverKey(a.id, a.cover)] = true; });
    coverCache().then(function (c) {
      if (!c) return;
      return c.keys().then(function (reqs) {
        reqs.forEach(function (r) {
          if (!want[r.url]) { c.delete(r); forgetCover(r.url); }
        });
      });
    }).catch(function () {});
  }

  function closeAlbums(quiet) {
    if (!albumsOpen) return;
    albumsOpen = false;
    updateSubbar();
    if (aio) { aio.disconnect(); aio = null; }
    $('#albums').hidden = true;
    $('#albumList').innerHTML = '';
    if (!galleryOpen) docScroll(false);
    if (!quiet) schedule();
  }

  async function pickAlbum(id, name) {
    var d = store.get('defaultAlbumId', null);
    var target = id === d ? null : id;
    if (target === albumId) { closeAlbums(); return; }
    try { await api('ping', { timeout: 8000 }); setOnline(true); }
    catch (e) { setOnline(false); toast('Switching albums needs an internet connection'); return; }
    closeAlbums();
    await switchAlbum(target, name);
  }

  // Switch albums: forget everything saved for the old one, then download the new one from scratch.
  async function switchAlbum(id, name) {
    try { await flushPending(); } catch (e) { /* offline: those removals are dropped with the old album */ }
    pending = []; savePending();
    forgetAllThumbs();
    switching = true;
    albumId = id; store.set('album', id);
    albumName = name || ''; store.set('albumName', albumName);
    lib = []; reindex(); saveLib(); store.set('libAlbum', id);
    bag = []; hist = []; hIndex = -1;
    store.set('orderPos', '');
    stalled = true;                                       // show the new album's first photo as soon as it's in
    resetRound();
    lastSync = 0; store.set('lastSync', 0);
    cachePromise = null;
    if (memCache) memCache.clear();
    else try { await caches.delete(PHOTO_CACHE); } catch (e) { /* ignore */ }
    updateQrText();
    toast('Switching to “' + (albumName || 'the frame’s album') + '”…');
    await sync(false);
  }

  // Album order shared by the picker and "Next album": the frame's own album, then by year of the
  // newest photo (newest first), newest first within a year; empty albums last.
  function orderedAlbums(d) {
    var mine = d.items.filter(function (a) { return a.id === d.defaultAlbum; });
    var others = d.items.filter(function (a) { return a.id !== d.defaultAlbum; });
    others.sort(function (a, b) { return (b.end || '').localeCompare(a.end || '') || a.name.localeCompare(b.name); });
    return mine.concat(others);
  }

  // End of the album with "Next album" / "Random album": move on (albums with photos only).
  var advancing = false, advanceTries = 0;
  async function advanceAlbum() {
    if (advancing) return;
    advancing = true;
    try {
      var d = await (await api('albums')).json();
      var list = orderedAlbums(d).filter(function (a) { return a.count > 0; });
      var cur = albumId || d.defaultAlbum, target = null;
      if (settings.endMode === 'next') {
        var i = list.map(function (a) { return a.id; }).indexOf(cur);
        target = list[(i + 1) % list.length];
      } else {
        var others = list.filter(function (a) { return a.id !== cur; });
        target = others[Math.floor(Math.random() * others.length)];
      }
      if (!target || target.id === cur) { resetRound(); advancing = false; next(); return; }
      advanceTries++;
      await switchAlbum(target.id === d.defaultAlbum ? null : target.id, target.name);
    } catch (e) {
      // Offline or failed: keep going round this album.
      resetRound(); advancing = false; next(); return;
    }
    advancing = false;
    // Landed on an album with no photos (e.g. videos only)? Try another, a few times.
    if (!lib.length && advanceTries < 5) advanceAlbum(); else advanceTries = 0;
  }

  function updateSubbar() {
    $('#subbar').hidden = !(galleryOpen || albumsOpen);
    $('#sbGallery').classList.toggle('on', galleryOpen);
    $('#sbAlbums').classList.toggle('on', albumsOpen);
    if (!galleryOpen && !albumsOpen && !controlsOpen) $('#settings').hidden = true;
  }

  // ---------- back to the slideshow ----------
  // A frame left on the grid or the album picker goes back to the slideshow after 2 minutes untouched.
  var IDLE_RETURN_MS = 2 * 60 * 1000, idleTimer = null;
  function bumpIdle() {
    clearTimeout(idleTimer);
    if (galleryOpen || albumsOpen) idleTimer = setTimeout(backToSlideshow, IDLE_RETURN_MS);
  }
  function backToSlideshow() {
    if (dead || (!galleryOpen && !albumsOpen)) return;
    closeMenu();
    $('#settings').hidden = true;
    if (galleryOpen) closeGallery(); else closeAlbums();
  }
  ['touchstart', 'pointerdown', 'keydown', 'wheel', 'scroll'].forEach(function (ev) {
    document.addEventListener(ev, function () { if (galleryOpen || albumsOpen) bumpIdle(); }, { capture: true, passive: true });
  });

  // ---------- empty / login ----------
  function updateEmpty() {
    var empty = !lib.length && !!key && !switching;
    $('#empty').hidden = !empty;
    if (!empty) return;
    var isDefault = !albumId;
    $('#emptyTitle').textContent = isDefault ? 'No photos yet' : '“' + (albumName || 'This album') + '” has no photos';
    $('#emptySub').textContent = isDefault
      ? (frameName ? frameName + '’s frame is empty. ' : '') + (store.get('qr', '') ? 'Scan to add the first photos.' : 'Add photos to its album in Immich.')
      : 'Tap to pick another album, or scan to add photos to “' + (defaultName || 'the frame’s album') + '”.';
  }
  function showLogin() { $('#login').hidden = false; $('#keyInput').focus(); }

  // ---------- input ----------
  var actions = {
    prev: function () { prev('instant'); bumpHide(); },
    next: function () { next('instant'); bumpHide(); },
    pause: function () { setPaused(!paused); bumpHide(); },
    trash: askTrash,
    fav: toggleFav,
    gallery: function () { if (galleryOpen) closeGallery(); else { closeAlbums(true); openGallery(); } },
    albums: function () { if (albumsOpen) closeAlbums(); else { if (galleryOpen) closeGallery(); openAlbums(); } },
    closeAlbums: closeAlbums,
    refresh: function () { sync(true); bumpHide(); },
    sleep: goSleep,
    // The ImmichFrame Android app answers on port 53287 on the frame itself; /settings opens its
    // settings screen. Used instead of the app's pull-down, which can be switched off (settingsLock).
    hostSettings: function () {
      hideControls();
      fetch('http://127.0.0.1:53287/settings', { mode: 'no-cors', cache: 'no-store' })
        .catch(function () { toast('Couldn’t reach the ImmichFrame app'); });
    },
    settings: function () { var p = $('#settings'); p.hidden = !p.hidden; if (!p.hidden) renderSettings(); bumpHide(); },
    fullscreen: function () { goFullscreen(); hideControls(); },
    closeGallery: function () { closeGallery(); },
    menuFav: menuAct(function (id) { toggleFav(id); }),
    menuRotate: function () { if (menuId) rotatePhoto(menuId); },   // the menu stays open: tap again to keep turning
    menuRemove: menuAct(function (id) { doTrash(false, id); }),
    menuDelete: menuAct(function (id) { doTrash(true, id); }),
    cancelTrash: closeConfirm,
    doTrash: function () { doTrash(false); },
    doDelete: function () { doTrash(true); },
    saveKey: function () {
      var v = $('#keyInput').value.trim();
      if (!v) return;
      key = v; store.set('key', v);
      $('#login').hidden = true;
      sync(true);
    }
  };

  document.addEventListener('click', function (e) {
    var t = e.target;
    var b = t.closest ? t.closest('[data-act],[data-set],[data-interval],[data-end]') : null;
    if (b) {
      e.stopPropagation();
      if (b.hasAttribute('data-act')) { var f = actions[b.getAttribute('data-act')]; if (f) f(); }
      else if (b.hasAttribute('data-set')) { changeSetting(b.getAttribute('data-set')); bumpHide(); }
      else if (b.hasAttribute('data-end')) { settings.endMode = b.getAttribute('data-end'); saveSettings(); renderSettings(); bumpHide(); }
      else { settings.interval = +b.getAttribute('data-interval'); saveSettings(); renderSettings(); schedule(); bumpHide(); }
      return;
    }
    if (t === $('#controls')) { hideControls(); return; }
    if (t === $('#tileMenu')) { closeMenu(); return; }
    if (controlsOpen && t.closest && t.closest('#controls')) { bumpHide(); return; }
    var tile = t.closest ? t.closest('.tile') : null;
    if (tile) { closeGallery(tile.getAttribute('data-id')); return; }
    var ac = t.closest ? t.closest('[data-album]') : null;
    if (ac) { pickAlbum(ac.getAttribute('data-album'), ac.querySelector('.aname').textContent); return; }
    if (t.closest && t.closest('#empty') && key) { showControls(); return; }
  });
  $('#keyInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') actions.saveKey(); });
  $('#transitionSel').addEventListener('change', function (e) {
    settings.transition = e.target.value; saveSettings(); lastTransition = null; bumpHide();
  });

  function dist(ts) { var dx = ts[0].clientX - ts[1].clientX, dy = ts[0].clientY - ts[1].clientY; return Math.sqrt(dx * dx + dy * dy); }

  // Stage gestures: tap = controls, swipe = next/prev, pinch either way = gallery.
  var t0 = null, pinch = null, lastTouch = 0;
  stage.addEventListener('touchstart', function (e) {
    lastTouch = Date.now();
    if (e.touches.length === 2) { pinch = { d: dist(e.touches) }; t0 = null; }
    else if (e.touches.length === 1 && !pinch) { var t = e.touches[0]; t0 = { x: t.clientX, y: t.clientY, at: Date.now() }; }
  }, { passive: true });
  stage.addEventListener('touchmove', function (e) {
    if (pinch && e.touches.length === 2) {
      var r = dist(e.touches) / pinch.d;
      if (r < 0.72 || r > 1.38) { pinch = { done: true, d: pinch.d }; openGallery(); }
    }
  }, { passive: true });
  stage.addEventListener('touchend', function (e) {
    lastTouch = Date.now();
    if (pinch) { if (e.touches.length === 0) pinch = null; return; }
    if (!t0) return;
    var t = e.changedTouches[0];
    var dx = t.clientX - t0.x, dy = t.clientY - t0.y, dt = Date.now() - t0.at;
    t0 = null;
    e.preventDefault();
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 900) { if (dx < 0) next('instant'); else prev('instant'); return; }
    if (Math.abs(dx) < 14 && Math.abs(dy) < 14 && dt < 700) onTap(t.clientX, t.clientY);
  }, { passive: false });
  stage.addEventListener('click', function (e) {
    if (Date.now() - lastTouch < 800) return;
    onTap(e.clientX, e.clientY);
  });
  function onTap(x, y) {
    if (!isFullscreen()) { goFullscreen(); return; }
    if (controlsOpen) hideControls(); else showControls(x, y);
  }

  // Pinch in the gallery closes it again.
  var gp = null;
  $('#gallery').addEventListener('touchstart', function (e) { gp = e.touches.length === 2 ? dist(e.touches) : null; }, { passive: true });
  $('#gallery').addEventListener('touchmove', function (e) {
    if (gp && e.touches.length === 2) { var r = dist(e.touches) / gp; if (r > 1.38 || r < 0.72) { gp = null; closeGallery(); } }
  }, { passive: true });

  $('#sleep').addEventListener('click', wake);
  $('#sleep').addEventListener('touchend', function (e) { e.preventDefault(); wake(); }, { passive: false });

  // Keyboard cursor for the gallery and album views.
  function cursorItems() { return document.querySelectorAll(galleryOpen ? '#grid .tile' : '#albumList .acard'); }
  function moveCursor(step) {
    var items = cursorItems(), at = -1;
    for (var i = 0; i < items.length; i++) if (items[i].classList.contains('kfocus')) { at = i; items[i].classList.remove('kfocus'); }
    if (!items.length) return;
    var n = at < 0 ? 0 : Math.max(0, Math.min(items.length - 1, at + step));
    items[n].classList.add('kfocus');
    try { items[n].scrollIntoView({ block: 'nearest' }); } catch (e) { items[n].scrollIntoView(false); }
  }
  function openCursor() {
    var c = document.querySelector(galleryOpen ? '#grid .tile.kfocus' : '#albumList .acard.kfocus');
    if (!c) return;
    if (galleryOpen) closeGallery(c.getAttribute('data-id'));
    else pickAlbum(c.getAttribute('data-album'), c.querySelector('.aname').textContent);
  }

  // Keys: ← → prev/next (cursor in gallery/albums), ↑ ↓ slideshow ⇄ gallery ⇄ albums, Enter opens,
  // space pause, f favorite, Delete/Backspace remove…, r refresh, s sleep, g gallery, a albums, Esc close.
  document.addEventListener('keydown', function (e) {
    if (dead) return;
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var k = e.key && e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (sleeping) { e.preventDefault(); wake(); return; }
    if (!$('#confirm').hidden) { if (k === 'Escape') { e.preventDefault(); closeConfirm(); } return; }
    if (menuId) {
      if (k === 'Escape') { e.preventDefault(); closeMenu(); }
      else if (k === 'f') actions.menuFav();
      else if (k === 'r') actions.menuRotate();
      return;
    }
    if (galleryOpen && (k === 'Delete' || k === 'Backspace' || k === 'ContextMenu' || k === 'm')) {
      e.preventDefault();
      var kf = document.querySelector('#grid .tile.kfocus');
      if (kf) openMenu(kf);
      return;
    }
    if ((galleryOpen || albumsOpen) && (k === 'ArrowRight' || k === 'ArrowLeft')) {
      e.preventDefault(); moveCursor(k === 'ArrowRight' ? 1 : -1); return;
    }
    if ((galleryOpen || albumsOpen) && k === 'Enter') { e.preventDefault(); openCursor(); return; }
    if (k === 'ArrowRight') next('instant');
    else if (k === 'ArrowLeft') prev('instant');
    else if (k === ' ') { e.preventDefault(); setPaused(!paused); }
    else if (k === 'g') actions.gallery();
    else if (k === 'a') actions.albums();
    else if (k === 'r') sync(true);
    else if (k === 's') goSleep();
    else if (k === 'f' && !galleryOpen && !albumsOpen) toggleFav();
    else if ((k === 'Delete' || k === 'Backspace') && !galleryOpen && !albumsOpen) { e.preventDefault(); askTrash(); }
    else if (k === 'ArrowUp') { e.preventDefault(); if (albumsOpen) return; if (galleryOpen) { closeGallery(); openAlbums(); } else openGallery(); }
    else if (k === 'ArrowDown') { e.preventDefault(); if (albumsOpen) { closeAlbums(); openGallery(); } else if (galleryOpen) closeGallery(); }
    else if (k === 'Escape') { e.preventDefault(); hideControls(); closeGallery(); closeAlbums(); }
  });

  window.addEventListener('online', function () { if (dead) return; setOnline(true); sync(false); setTimeout(prefetch, 0); });
  window.addEventListener('offline', function () { if (!dead) setOnline(false); });
  window.addEventListener('resize', function () { hist = hist.slice(0, hIndex + 1); });

  // ---------- boot ----------
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function (e) { console.warn('sw', e); });
  if (navigator.storage && navigator.storage.persisted) {
    navigator.storage.persisted().then(function (p) { if (!p && navigator.storage.persist) navigator.storage.persist(); }).catch(function () {});
  }

  if (!key) { showLogin(); return; }
  keepAwake(true);
  var qr = store.get('qr', '');
  setQr(qr);
  updateQrText();
  updateEmpty();
  if (cachedCount()) next();
  sync(false);
  intervals.push(setInterval(function () { sync(false); }, SYNC_EVERY_MS));
  intervals.push(setInterval(function () {
    if (online && navigator.onLine !== false) return;
    api('ping', { timeout: 8000 }).then(function (r) {
      setOnline(true);
      r.json().then(function (d) { checkAppVersion(d && d.ver, false); }, function () {});
      if (Date.now() - lastSync > SYNC_EVERY_MS / 2 || pending.length) sync(false);
      setTimeout(prefetch, 0);
    }).catch(function () { setOnline(false); });
  }, PING_EVERY_MS));
})();

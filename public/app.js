/* Photo frame viewer: an offline-first slideshow for one Immich album.
 *
 * - Every photo (and Live Photo clip, if enabled) is stored in the Cache API. The slideshow only ever
 *   reads from that cache, so it keeps running with no network.
 * - Every 15 minutes (and on Refresh) it asks the server for the album listing, downloads what's new
 *   or changed, and drops what was removed.
 * - "Remove" takes the photo out of the album on the server. Offline removals are queued.
 * - It shows one album at a time: the frame's own upload album by default, or any album the owner
 *   can see. Switching albums clears the photo cache and downloads the new album from scratch.
 *
 * Written for Firefox 68 and Android System WebView 106: ES2017, no optional chaining / nullish
 * coalescing / class fields.
 */
(function () {
  'use strict';

  var VERSION = '1.0.0';
  var PHOTO_CACHE = 'frame-photos-v1';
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
  function shuffle(a) { for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; } return a; }

  // ---------- persistent state ----------
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem('frame.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem('frame.' + k, JSON.stringify(v)); } catch (e) { /* full or blocked */ } }
  };

  var defaults = { live: true, sound: false, motion: true, collage: true, interval: 30 };
  var settings = Object.assign({}, defaults, store.get('settings', {}));
  function saveSettings() { store.set('settings', settings); }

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
  var lib = store.get('lib', []);          // [{id, v, date, city, state, country, live, a, hasLive}]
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
    online = v;
    $('#offline').hidden = v;
  }

  function api(path, opts) {
    opts = opts || {};
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeout || 20000) : null;
    var init = { method: opts.method || 'GET', headers: { Authorization: 'Bearer ' + key }, cache: 'no-store' };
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
  function photoCache() { if (!cachePromise) cachePromise = caches.open(PHOTO_CACHE); return cachePromise; }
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
    return photoCache().then(function (c) { return Promise.all([c.delete(ck('preview', id)), c.delete(ck('live', id))]); });
  }

  function aspectOf(blob) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () { var a = img.naturalWidth / img.naturalHeight; URL.revokeObjectURL(url); resolve(a || 1.5); };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  function addLocal(m) {
    if (libById[m.id]) return;
    lib.push(m); libById[m.id] = m; saveLib();
    bagAdd(m.id);
    updateEmpty();
    // After an album switch the old album's last photo stays up until the first new one is ready.
    if ((!currentSlide || switching) && !galleryOpen) { switching = false; next(); }
  }

  function dropLocal(id) {
    var i = -1;
    for (var k = 0; k < lib.length; k++) if (lib[k].id === id) { i = k; break; }
    if (i >= 0) { lib.splice(i, 1); delete libById[id]; saveLib(); }
    bagRemove(id);
    return dropBlobs(id);
  }

  async function downloadOne(item) {
    var r = await api(aq('asset/' + item.id + '/preview'), { timeout: 120000 });
    if (!r.ok) throw new Error('preview ' + r.status);
    var blob = await r.blob();
    var a = await aspectOf(blob);
    if (a === null) throw new Error('undecodable image ' + item.id);
    await putBlob('preview', item.id, blob, 'image/jpeg');
    var m = Object.assign({}, item, { a: a, hasLive: false });
    if (item.live && settings.live) m.hasLive = await downloadLive(item.id);
    return m;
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

  // ---------- sync ----------
  var syncing = false;

  // Returns the number of removals the server refused (e.g. a view-only shared album).
  async function flushPending() {
    var todo = pending.slice(), refused = 0;
    for (var i = 0; i < todo.length; i++) {
      var p = todo[i];
      var path = 'asset/' + p.id + (p.album ? '?album=' + p.album : '');
      var r = await api(path, { method: 'DELETE' });
      // Anything but a network failure is final: done, already gone, or not allowed.
      pending = pending.filter(function (x) { return x !== p; });
      savePending();
      if (!r.ok) { refused++; console.warn('remove', p.id, r.status); }
    }
    return refused;
  }

  async function sync(manual) {
    if (syncing || !key) { if (manual && syncing) toast('Already checking…'); return; }
    syncing = true;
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

      // Removed from the album, or the photo itself changed (edited / rotated): drop it.
      var locals = lib.slice();
      for (var i = 0; i < locals.length; i++) {
        var m = locals[i], rm = rById[m.id];
        if (!rm || rm.v !== m.v) { await dropLocal(m.id); if (!rm) removed++; }
        else { m.date = rm.date; m.city = rm.city; m.state = rm.state; m.country = rm.country; m.live = rm.live; }
      }
      saveLib();

      var todo = remote.filter(function (x) { return !libById[x.id]; });
      var total = todo.length, done = 0;
      var worker = async function () {
        while (todo.length) {
          var it = todo.shift();
          try { addLocal(await downloadOne(it)); added++; }
          catch (e) { if (e.offline) throw e; console.warn('download failed', it.id, e); }
          done++;
          status('Downloading ' + done + ' of ' + total);
        }
      };
      if (total) { status('Downloading 0 of ' + total); await Promise.all([worker(), worker()]); }

      // Live Photo clips: fetch any missing ones, or clear them all when the setting is off.
      if (settings.live) {
        var needLive = lib.filter(function (x) { return x.live && !x.hasLive; });
        for (var j = 0; j < needLive.length; j++) {
          status('Live Photos ' + (j + 1) + ' of ' + needLive.length);
          needLive[j].hasLive = await downloadLive(needLive[j].id);
        }
      } else {
        var c = await photoCache();
        for (var k = 0; k < lib.length; k++) if (lib[k].hasLive) { await c.delete(ck('live', lib[k].id)); lib[k].hasLive = false; }
      }
      saveLib();

      lastSync = Date.now(); store.set('lastSync', lastSync);
      if (manual) toast(added || removed ? summary(added, removed) : 'Up to date · ' + lib.length + ' photos');
      else if (added) toast(summary(added, removed));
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
      if (!currentSlide && lib.length && !galleryOpen) next();
    }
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
  var bag = [];
  function bagRefill() {
    var showing = currentSlide ? currentSlide.ids : [];
    bag = shuffle(lib.map(function (m) { return m.id; }).filter(function (id) { return showing.indexOf(id) < 0; }));
    if (!bag.length) bag = shuffle(lib.map(function (m) { return m.id; }));
  }
  function bagAdd(id) { bag.splice(Math.floor(Math.random() * (bag.length + 1)), 0, id); }
  function bagRemove(id) { bag = bag.filter(function (x) { return x !== id; }); }
  function bagTake(pred) {
    if (!bag.length) bagRefill();
    for (var i = bag.length - 1; i >= Math.max(0, bag.length - 15); i--) {
      var id = bag[i];
      if (!libById[id]) { bag.splice(i, 1); continue; }
      if (!pred || pred(id)) { bag.splice(i, 1); return id; }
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
  function buildSlide(firstId, single) {
    if (!lib.length) return null;
    var first = firstId || bagTake();
    if (!first) return null;
    var ids = [first];
    if (!single && settings.collage) {
      if (mismatched(first)) {
        var p = bagTake(function (id) { return id !== first && mismatched(id); });
        if (p) ids.push(p);
      } else if (lib.length >= 6 && slideCount % 7 === 6) {
        var a = bagTake(function (id) { return id !== first; });
        var b = a && bagTake(function (id) { return id !== first && id !== a; });
        if (a && b) ids.push(a, b); else if (a) bagAdd(a);
      }
    }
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
    var root = el('div', 'slide ' + layout + (landscape() ? ' land' : ' port'));
    root._urls = []; root._kbs = []; root._ids = ids;
    var loads = [];
    for (var i = 0; i < ids.length; i++) {
      var blob = await cachedBlob('preview', ids[i]);
      if (!blob) { dropLocal(ids[i]); continue; }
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
      var d = fmtDate(m.date), pl = fmtPlace(m);
      if (d || pl) {
        var cap = el('div', 'cap');
        if (d) { var dd = el('div', 'd'); dd.textContent = d; cap.appendChild(dd); }
        if (pl) { var pp = el('div', 'p'); pp.textContent = pl; cap.appendChild(pp); }
        cell.appendChild(cap);
      }
      root.appendChild(cell);
      loads.push(loadImg(img, url));
    }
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
  async function show(sl, push, mode) {
    var token = ++showToken;
    clearTimeout(timer);
    var node = await renderSlide(sl);
    if (token !== showToken) { disposeSlide(node); return; }
    if (!node) { currentSlide = null; if (lib.length) { timer = setTimeout(function () { next(); }, 300); } updateEmpty(); return; }
    sl = { ids: node._ids };
    if (mode) node.classList.add(mode);
    stage.appendChild(node);
    void node.offsetWidth;
    node.classList.add('show');
    var old = currentEl;
    currentEl = node; currentSlide = sl;
    if (old) {
      if (mode === 'instant') disposeSlide(old);
      else { if (mode) old.classList.add(mode); old.classList.remove('show'); setTimeout(function () { disposeSlide(old); }, FADE_MS + 400); }
    }
    // Later slides crossfade out of this one at the normal pace.
    if (mode) setTimeout(function () { node.classList.remove(mode); }, mode === 'fast' ? 600 : 60);
    animations = [];
    if (settings.motion) node._kbs.forEach(function (k) { var a = kenBurns(k); if (a) animations.push(a); });
    if (paused) animations.forEach(function (a) { a.pause(); });
    if (push !== false) {
      hist = hist.slice(0, hIndex + 1);
      hist.push(sl);
      if (hist.length > 60) hist.shift();
      hIndex = hist.length - 1;
    }
    slideCount++;
    if (controlsOpen) markSelection();
    if (sl.ids.length === 1) setTimeout(function () { if (currentEl === node) playLive(node, sl.ids[0]); }, mode === 'instant' ? 300 : mode === 'fast' ? 600 : FADE_MS);
    schedule();
  }

  async function playLive(node, id) {
    var m = libById[id];
    if (!settings.live || !m || !m.hasLive || sleeping) return;
    var blob = await cachedBlob('live', id);
    if (!blob || currentEl !== node) return;
    var url = URL.createObjectURL(blob);
    node._urls.push(url);
    var v = el('video', 'live');
    v.muted = !settings.sound;
    v.setAttribute('playsinline', ''); v.playsInline = true;
    v.preload = 'auto';
    v.src = url;
    v.addEventListener('playing', function () { v.classList.add('on'); });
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
    if (!paused && !sleeping && !galleryOpen && !albumsOpen) timer = setTimeout(function () { next(); }, settings.interval * 1000);
  }

  function next(mode) {
    if (hIndex < hist.length - 1) { hIndex++; show(hist[hIndex], false, mode); return; }
    var sl = buildSlide();
    if (sl) show(sl, true, mode);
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
    clearTimeout(hideTimer);
    markSelection();
  }
  function bumpHide() { clearTimeout(hideTimer); hideTimer = setTimeout(hideControls, CONTROLS_HIDE_MS); }
  function markSelection() {
    var cells = stage.querySelectorAll('.cell');
    for (var i = 0; i < cells.length; i++) {
      var on = controlsOpen && cells.length > 1 && cells[i].getAttribute('data-id') === selectedId && cells[i].parentNode === currentEl;
      cells[i].classList.toggle('sel', on);
    }
  }

  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3500);
  }
  function status(msg) { var s = $('#status'); s.textContent = msg; s.hidden = !msg; }

  function renderSettings() {
    var toggles = document.querySelectorAll('.toggle');
    for (var i = 0; i < toggles.length; i++) toggles[i].classList.toggle('on', !!settings[toggles[i].getAttribute('data-set')]);
    var seg = $('#intervalSeg');
    seg.innerHTML = '';
    INTERVALS.forEach(function (s) {
      var b = el('button', settings.interval === s ? 'on' : '');
      b.textContent = s < 60 ? s + 's' : (s / 60) + 'm';
      b.setAttribute('data-interval', s);
      seg.appendChild(b);
    });
    var ago = lastSync ? Math.round((Date.now() - lastSync) / 60000) : null;
    var info = lib.length + ' photos saved on this frame' + (albumName ? ' from “' + albumName + '”' : '') +
      '<br>' + (ago === null ? 'Never checked' : 'Last checked ' + (ago < 1 ? 'just now' : ago + ' min ago')) +
      (online ? '' : ' · offline') + '<br>Viewer ' + VERSION;
    $('#info').innerHTML = info;
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (e) {
        if (e && e.usage) $('#info').innerHTML = info + ' · ' + Math.round(e.usage / 1048576) + ' MB used';
      });
    }
  }

  function changeSetting(k) {
    settings[k] = !settings[k];
    saveSettings();
    renderSettings();
    if (k === 'live') sync(false);
    if (k === 'collage' || k === 'motion') { hist = hist.slice(0, hIndex + 1); }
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
      $('#confirmSub').textContent = 'It’s taken out of the “' + (albumName || 'frame') +
        '” album. The photo itself stays in Immich.';
      $('#confirm').hidden = false;
    });
  }
  function closeConfirm() {
    $('#confirm').hidden = true;
    if (confirmUrl) { URL.revokeObjectURL(confirmUrl); confirmUrl = null; }
    setPausedForDialog(false);
  }
  async function doTrash() {
    var id = trashId;
    closeConfirm();
    if (!id) return;
    pending.push({ id: id, album: albumId }); savePending();
    var showing = currentSlide && currentSlide.ids.indexOf(id) >= 0;
    hist = hist.filter(function (s) { return s.ids.indexOf(id) < 0; });
    hIndex = Math.min(hIndex, hist.length - 1);
    await dropLocal(id);
    updateEmpty();
    if (showing) { hIndex = hist.length - 1; next(); }
    try {
      var refused = await flushPending();
      toast(refused ? 'This album is view-only · it can’t be removed here' : 'Removed from the frame');
      if (refused) sync(false);
    }
    catch (e) { if (e.offline) { setOnline(false); toast('Removed · will sync when back online'); } }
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
    var items = lib.slice().sort(function (a, b) { return (b.date || '').localeCompare(a.date || ''); });
    $('#gcount').textContent = items.length + ' photo' + (items.length === 1 ? '' : 's') + (frameName ? ' · ' + frameName + '’s frame' : '');
    if (io) io.disconnect();
    io = 'IntersectionObserver' in window ? new IntersectionObserver(onTiles, { root: g, rootMargin: '400px 0px' }) : null;
    items.forEach(function (m) {
      var t = el('div', 'tile');
      t.setAttribute('data-id', m.id);
      var img = el('img'); img.alt = ''; img.decoding = 'async';
      img.onload = function () { img.classList.add('ok'); };
      t.appendChild(img);
      grid.appendChild(t);
      if (io) io.observe(t); else loadTile(t);
    });
    g.hidden = false;
    g.scrollTop = 0;
  }
  function onTiles(entries) {
    entries.forEach(function (e) { if (e.isIntersecting) loadTile(e.target); else unloadTile(e.target); });
  }
  function loadTile(t) {
    var id = t.getAttribute('data-id');
    if (galleryUrls[id]) return;
    galleryUrls[id] = 'loading';
    cachedBlob('preview', id).then(function (b) {
      if (!b || !galleryOpen || galleryUrls[id] !== 'loading') { if (galleryUrls[id] === 'loading') delete galleryUrls[id]; return; }
      galleryUrls[id] = URL.createObjectURL(b);
      t.firstChild.src = galleryUrls[id];
    });
  }
  function unloadTile(t) {
    var id = t.getAttribute('data-id');
    var u = galleryUrls[id];
    if (!u) return;
    delete galleryUrls[id];
    if (u !== 'loading') { t.firstChild.classList.remove('ok'); t.firstChild.removeAttribute('src'); URL.revokeObjectURL(u); }
  }
  var closingGallery = false;
  async function closeGallery(openId) {
    if (!galleryOpen || closingGallery) return;
    closingGallery = true;
    // Draw the picked photo behind the gallery first, so it's already there when the gallery closes.
    if (openId && libById[openId]) { try { await show(buildSlide(openId, true), true, 'instant'); } catch (e) { console.warn(e); } }
    closingGallery = false;
    galleryOpen = false;
    if (io) { io.disconnect(); io = null; }
    Object.keys(galleryUrls).forEach(function (id) { if (galleryUrls[id] !== 'loading') URL.revokeObjectURL(galleryUrls[id]); });
    galleryUrls = {};
    $('#grid').innerHTML = '';
    $('#gallery').hidden = true;
    schedule();
  }

  // ---------- albums ----------
  var switching = false, albumsOpen = false, albumUrls = [];

  function updateQrText() {
    $('#qrText').textContent = albumId && defaultName ? 'Scan to add photos to “' + defaultName + '”' : 'Scan to add photos';
  }

  async function openAlbums() {
    hideControls();
    var list = $('#albumList');
    list.innerHTML = '<p class="amsg">Loading albums…</p>';
    albumsOpen = true;
    $('#albums').hidden = false;
    clearTimeout(timer);
    var d;
    try { d = await (await api('albums')).json(); setOnline(true); }
    catch (e) {
      if (e.offline) setOnline(false);
      list.innerHTML = '<p class="amsg">Albums need an internet connection. The frame keeps showing its saved photos.</p>';
      return;
    }
    if (!albumsOpen) return;
    list.innerHTML = '';
    var current = albumId || d.defaultAlbum;
    d.items.forEach(function (a) {
      var isDefault = a.id === d.defaultAlbum;
      if (isDefault) store.set('defaultAlbumId', a.id);
      if (isDefault && a.name !== defaultName) { defaultName = a.name; store.set('defaultName', defaultName); }
      var b = el('button', 'acard' + (a.id === current ? ' cur' : ''));
      b.setAttribute('data-album', a.id);
      var cov = el('div', 'acover');
      var img = el('img'); img.alt = '';
      img.onload = function () { img.classList.add('ok'); };
      cov.appendChild(img);
      b.appendChild(cov);
      var t = el('div', 'aname'); t.textContent = a.name; b.appendChild(t);
      var m = el('div', 'ameta');
      m.textContent = a.count + ' item' + (a.count === 1 ? '' : 's') + (isDefault ? ' · uploads go here' : '') + (a.id === current ? ' · showing' : '');
      b.appendChild(m);
      list.appendChild(b);
      if (a.cover) {
        api('album/' + a.id + '/cover').then(function (r) { return r.ok ? r.blob() : null; }).then(function (bl) {
          if (!bl || !albumsOpen) return;
          var u = URL.createObjectURL(bl); albumUrls.push(u); img.src = u;
        }).catch(function () {});
      }
    });
  }

  function closeAlbums() {
    if (!albumsOpen) return;
    albumsOpen = false;
    $('#albums').hidden = true;
    $('#albumList').innerHTML = '';
    albumUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    albumUrls = [];
    schedule();
  }

  async function pickAlbum(id, name) {
    var d = store.get('defaultAlbumId', null);
    var target = id === d ? null : id;
    closeAlbums();
    if (target === albumId) return;
    await switchAlbum(target, name);
  }

  // Switch albums: forget everything saved for the old one, then download the new one from scratch.
  async function switchAlbum(id, name) {
    try { await flushPending(); } catch (e) { /* offline: those removals are dropped with the old album */ }
    pending = []; savePending();
    switching = true;
    albumId = id; store.set('album', id);
    albumName = name || ''; store.set('albumName', albumName);
    lib = []; reindex(); saveLib(); store.set('libAlbum', id);
    bag = []; hist = []; hIndex = -1;
    lastSync = 0; store.set('lastSync', 0);
    cachePromise = null;
    try { await caches.delete(PHOTO_CACHE); } catch (e) { /* ignore */ }
    updateQrText();
    toast('Switching to “' + (albumName || 'the frame’s album') + '”…');
    await sync(false);
  }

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
    gallery: openGallery,
    albums: openAlbums,
    closeAlbums: closeAlbums,
    refresh: function () { sync(true); bumpHide(); },
    sleep: goSleep,
    settings: function () { var p = $('#settings'); p.hidden = !p.hidden; if (!p.hidden) renderSettings(); bumpHide(); },
    fullscreen: function () { goFullscreen(); hideControls(); },
    closeGallery: function () { closeGallery(); },
    cancelTrash: closeConfirm,
    doTrash: doTrash,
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
    var b = t.closest ? t.closest('[data-act],[data-set],[data-interval]') : null;
    if (b) {
      e.stopPropagation();
      if (b.hasAttribute('data-act')) { var f = actions[b.getAttribute('data-act')]; if (f) f(); }
      else if (b.hasAttribute('data-set')) { changeSetting(b.getAttribute('data-set')); bumpHide(); }
      else { settings.interval = +b.getAttribute('data-interval'); saveSettings(); renderSettings(); schedule(); bumpHide(); }
      return;
    }
    if (t === $('#controls')) { hideControls(); return; }
    if (controlsOpen && t.closest && t.closest('#controls')) { bumpHide(); return; }
    var tile = t.closest ? t.closest('.tile') : null;
    if (tile) { closeGallery(tile.getAttribute('data-id')); return; }
    var ac = t.closest ? t.closest('[data-album]') : null;
    if (ac) { pickAlbum(ac.getAttribute('data-album'), ac.querySelector('.aname').textContent); return; }
    if (t.closest && t.closest('#empty') && key) { showControls(); return; }
  });
  $('#keyInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') actions.saveKey(); });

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

  document.addEventListener('keydown', function (e) {
    if (e.target && e.target.tagName === 'INPUT') return;
    if (e.key === 'ArrowRight') next('instant');
    else if (e.key === 'ArrowLeft') prev('instant');
    else if (e.key === ' ') setPaused(!paused);
    else if (e.key === 'g') galleryOpen ? closeGallery() : openGallery();
    else if (e.key === 'Escape') { hideControls(); closeGallery(); closeAlbums(); }
  });

  window.addEventListener('online', function () { sync(false); });
  window.addEventListener('offline', function () { setOnline(false); });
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
  if (lib.length) next();
  sync(false);
  setInterval(function () { sync(false); }, SYNC_EVERY_MS);
  setInterval(function () {
    if (online && navigator.onLine !== false) return;
    api('ping', { timeout: 8000 }).then(function () {
      setOnline(true);
      if (Date.now() - lastSync > SYNC_EVERY_MS / 2 || pending.length) sync(false);
    }).catch(function () { setOnline(false); });
  }, PING_EVERY_MS);
})();

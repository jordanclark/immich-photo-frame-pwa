/* App-shell service worker. Photos live in their own cache (frame-photos-v1), written by app.js;
 * this worker only keeps the page itself available offline. Network first, so updates land on the
 * next load, falling back to the cached copy when the server can't be reached. */
var SHELL = 'frame-shell-v1';
var FILES = ['./', './index.html', './app.js', './app.css', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(SHELL).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('frame-shell-') === 0 && k !== SHELL; })
      .map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function withTimeout(p, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('timeout')); }, ms);
    p.then(function (v) { clearTimeout(t); resolve(v); }, function (err) { clearTimeout(t); reject(err); });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.indexOf('/api/') >= 0 || url.pathname.indexOf('/cache/') >= 0) return;
  var nav = req.mode === 'navigate';
  e.respondWith(
    withTimeout(fetch(req, { cache: 'no-store' }), 6000).then(function (res) {
      if (res.ok && res.type === 'basic') {
        var copy = res.clone();
        caches.open(SHELL).then(function (c) { c.put(nav ? './index.html' : req, copy); });
      }
      return res;
    }).catch(function () {
      return caches.open(SHELL).then(function (c) {
        return c.match(nav ? './index.html' : req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          return (nav ? c.match('./') : Promise.resolve(null)).then(function (h2) {
            return h2 || new Response('offline', { status: 503 });
          });
        });
      });
    })
  );
});

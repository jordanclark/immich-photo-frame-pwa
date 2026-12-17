# immich-photo-frame-pwa

An offline-first digital photo frame for [Immich](https://immich.app), built as a small PWA plus a
tiny proxy server. It was made for cheap Android picture frames (Frameo-style, Android 8.1, 32-bit
ARM, 2 GB RAM). It runs in any browser or WebView from roughly 2019 onwards (Firefox 68+,
Chromium 80+).

Unlike frame apps that stream every slide from the server, this one **downloads the whole album into
the browser's storage once** and plays from there. Repeat slides cost no bandwidth. When the internet
drops, the frame keeps going and shows a small "offline" icon.

## Features

- **Offline-first.** Photos and Live Photo clips live in the Cache API, and a service worker keeps
  the app itself available offline.
- **Background sync every 15 minutes**, plus a Refresh button. New photos are downloaded, photos
  removed from the album are dropped, and edited photos are re-fetched.
- **Slideshow.** Slow crossfades, Ken Burns pan and zoom, and a blurred fill behind photos that don't
  match the screen shape. Portrait photos on a landscape screen are paired side by side, with a
  three-photo collage now and then.
- **Captions** show the photo's date and place (city, state or country) from EXIF. There's no clock.
- **Live Photos** play their motion clip once, muted by default. There are settings for sound and
  for turning Live Photos off.
- **Tap for controls:**
  - prev / pause / next;
  - remove from album (asks first, and queues the removal while offline);
  - gallery, albums, refresh, sleep;
  - settings for speed, motion, collages and Live Photos.
- **Upload QR.** Tapping also shows a QR code for an upload link, such as an
  [Immich Public Proxy](https://github.com/alangrainger/immich-public-proxy) upload share, so anyone
  standing at the frame can add photos.
- **Gallery.** Pinch, or tap the grid button, to browse every downloaded photo. Tap one to jump to
  it.
- **Album picker.** The frame shows its default album, but can switch to any album the owner can see,
  including albums shared with them. Switching clears the cache and downloads the new album from
  scratch.
- **Screen wake lock** while showing photos. Sleep blanks the screen and releases the lock.

## How it works

```
frame (browser / WebView)  ──HTTPS──>  this server (Bun)  ──>  Immich API
  PWA + Cache API                        per-frame secret → owner's API key
```

Each frame has a **secret**. The server maps it to one Immich user's API key and a default album,
and the API key never reaches the frame. The server only exposes albums that user can see, and the
only change it can make is "remove this asset from this album". Nothing is ever deleted from Immich.

Routes, all under `/frame` by default (`FRAME_VIEWER_BASE`):

| Route | What |
|---|---|
| `GET /frame/` | the PWA (no auth) |
| `GET /frame/api/assets?album=` | album listing (images only, small metadata) |
| `GET /frame/api/asset/:id/preview` | Immich "preview" size JPEG (~1440 px) |
| `GET /frame/api/asset/:id/live` | Live Photo motion clip |
| `DELETE /frame/api/asset/:id?album=` | remove from album |
| `GET /frame/api/albums`, `/album/:id/cover` | album picker |
| `GET /frame/api/qr.svg`, `/config`, `/ping` | upload QR, frame info, connectivity check |

The frame sends its secret as `Authorization: Bearer …`. It reads the secret from `?key=` (or
`?authsecret=`) on first load and keeps it in localStorage.

## Setup

### 1. Immich API key

In Immich, sign in as the user whose albums the frame shows and create an API key with:

`album.read`, `asset.read`, `asset.view`, `albumAsset.delete` (`albumAsset.delete` is only needed
for the remove button).

### 2. Config

```sh
mkdir config
cp config.example.json config/config.json
openssl rand -hex 24 > config/frame1.secret       # the frame's secret
echo 'YOUR_IMMICH_API_KEY' > config/frame1.api-key
# optional: a QR code for your upload link
npx qrcode -t svg -o config/frame1-qr.svg "https://example.com/upload/s/xyz" </dev/null
```

Each entry in `frames` needs `id`, `name`, `albumId` (the default album's UUID), and the secret and
API key. Give each either inline (`secret`, `apiKey`) or as a file next to `config.json`
(`secretFile`, `apiKeyFile`). `uploadUrl` and `qrFile` are optional.

If you already run [ImmichFrame](https://github.com/immichFrame/ImmichFrame), a frame can reuse that
setup instead. Set `"immichframeDir": "/path/to/immichframe/config"`, and the server reads
`AuthenticationSecret`, the single album in `Albums` and the `api-key` file from it. The frame then
uses the same secret as ImmichFrame.

### 3. Run

Docker:

```sh
docker compose -f compose.example.yml up -d
```

Or directly with [Bun](https://bun.sh): `FRAME_VIEWER_CONFIG=config/config.json bun server.ts`.

Environment variables:

| Variable | Default |
|---|---|
| `FRAME_VIEWER_CONFIG` | `/config/config.json` |
| `FRAME_VIEWER_BASE` | `/frame` |
| `PORT` | `8090` |

Put it behind HTTPS (a reverse proxy or Cloudflare Tunnel), since service workers need a secure
origin.

### 4. Point the frame at it

Open `https://your.host/frame/?key=<frame secret>` once. The key is saved and removed from the
address bar.

On an Android frame, the best host is something that is the home screen and runs fullscreen. The
[ImmichFrame Android app](https://github.com/immichFrame/ImmichFrame_Android) in WebView mode
works well:
- Set its URL to `https://your.host/frame/` and its auth secret to the frame's secret. It appends
  `?authsecret=`, which the viewer accepts.
- It boots straight into the viewer, stays fullscreen and keeps the screen on.

Firefox also works. Current Firefox still supports Android 8 on 32-bit ARM, and the first tap goes
fullscreen.

## Browser support

The client is plain ES2017 with no build step and no dependencies. It avoids optional chaining,
`clamp()`, `aspect-ratio`, `inset` and `backdrop-filter`, so it runs on old WebViews. It uses the
Cache API, service workers, the Web Animations API, IntersectionObserver and localStorage.

## License

MIT

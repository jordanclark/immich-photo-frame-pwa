# immich-photo-frame-pwa

An offline-first digital photo frame for [Immich](https://immich.app), built as a small PWA plus a
tiny proxy server. It was made for cheap Android picture frames (Frameo-style, Android 8.1, 32-bit
ARM, 2 GB RAM). It runs in any browser or WebView from roughly 2019 onwards (Firefox 68+,
Chromium 80+).

Unlike frame apps that stream every slide from the server, this one **keeps the photos in the
browser's storage**. It downloads a few photos ahead of the slideshow and keeps everything it
downloads, so over time it builds a full offline copy. Repeat slides cost no bandwidth. When the
internet drops, the frame keeps going with what it has and shows a small "offline" icon.

![A photo on the frame, with its date and place](docs/screenshots/slideshow.jpg)

## A quick tour

### Split screen and collages

A portrait photo on a landscape frame would waste half the screen, so portrait photos are paired side
by side. Every seventh slide or so is a three-photo collage. A date or place already shown on one of
the photos isn't repeated on the others, and captions on the right half of the screen are right-aligned.

<p>
<img src="docs/screenshots/pair.jpg" width="49%" alt="Two portrait photos side by side">
<img src="docs/screenshots/collage.jpg" width="49%" alt="A three-photo collage">
</p>

### Tap for controls

Tap the frame to show the controls bar and the upload QR code:
- previous / pause / next;
- remove and ★ favorite;
- albums and the grid view;
- refresh, sleep and settings.

The bar hides itself again after 20 seconds.

![The controls bar and the upload QR code, after starring a photo](docs/screenshots/controls.jpg)

### The QR code: family can add photos from their phone

This is the feature that makes a frame work for family members. The QR code links to an upload page
for the frame's album, such as an [Immich Public Proxy](https://github.com/alangrainger/immich-public-proxy)
upload share. Anyone standing at the frame can scan it with their phone's camera and add photos, with
no account and no app. New uploads go to the front of the queue, so they show up within a few
minutes.

A frame with no photos yet shows the code full size, so a brand-new frame explains itself:

![An empty frame showing a large QR code](docs/screenshots/empty-qr.jpg)

### Curate the library from the frame

The frame is a good place to tidy up a photo library: you see every photo eventually, one at a time.

- **★ Star** a photo you love. It becomes a favorite in Immich, so the best shots are easy to find
  later in Immich's Favorites.
- **Remove** a photo that shouldn't be on the frame. The frame asks what to do:
  - **Remove from album** takes it off the frame but keeps it in Immich;
  - **Delete photo** moves it to Immich's trash, where it can be restored for 30 days.

  Immich only lets a photo's owner star or delete it.

![The remove dialog: Keep it, Remove from album, Delete photo](docs/screenshots/remove.jpg)

- **Change albums.** The frame shows its own album by default, but it can switch to any album its
  owner can see. The picker groups albums by year, with the frame's album and its upload QR first.

![The album picker](docs/screenshots/albums.jpg)

### Grid view

Pinch, or tap the grid button, to see the whole album. Tap a photo to jump to it. Hold a photo (or
right-click it) for a menu: **Favorite**, **Rotate right**, **Remove from album** or **Delete photo**.
Favorites show a small ★ on their tile. Rotating is saved in Immich as an edit (the original file is
untouched, and Immich's editor can undo it); the menu stays open, so tap again to keep turning.

![The grid view](docs/screenshots/gallery.jpg)

### Settings

![Settings: transition, Live Photos, collages, speed and end-of-album behaviour](docs/screenshots/settings.jpg)

Settings cover:
- the transition between photos: Ken Burns (the default: a crossfade plus a slow pan and zoom),
  crossfade, drift, slide, zoom, fade through black, none (a straight cut), or random;
- Live Photos and their sound;
- collages;
- random order, or by date (oldest first);
- how long each photo shows;
- what happens when the album ends: repeat it, go to the next album, or pick a random one;
- **Save whole album** (on by default), which downloads every photo of the album in the background
  so the frame works offline; switch it off to keep only the next few photos.

<sub>The screenshots come from a demo server. The photos are stock photos from Unsplash
([credits](docs/screenshots/CREDITS.md)); the captions and albums are made up; and the QR code
points to example.com.</sub>

## Features

- **Offline-first, progressive.** Photos live in the Cache API, and a service worker keeps the app
  itself available offline.
  - It keeps the next 10 photos in play order downloaded and tops up as it plays. The play order is
    worked out ahead of time (random or by date), so the look-ahead knows what's coming.
  - **Save whole album** (Settings, on by default) downloads the rest of the album in the
    background, newest first, after the look-ahead. It's low priority: one photo at a time, only
    while the slideshow is showing (not with the grid, album picker or controls open), after the grid
    thumbnails are in, and never during a transition. It carries on after a reload.
  - Startup only needs the first photo.
- **Listing sync every 15 minutes**, plus a Refresh button.
  - New uploads move to the front of the queue.
  - Photos removed from the album are dropped.
  - Edited photos are re-fetched.
- **Slideshow.** A choice of transitions (Ken Burns pan and zoom, crossfade, drift, slide, zoom,
  fade through black, none, or a random mix; only opacity and transform are animated, so cheap frames stay
  smooth), and a blurred fill behind photos that don't
  match the screen shape. Portrait photos on a landscape screen are paired side by side, with a
  three-photo collage now and then.
- **Captions** show the photo's date and place (city, state or country) from EXIF. There's no clock.
- **Live Photos** play their motion clip once, muted by default, with settings for sound and for
  turning them off.
  - iPhone clips are HEVC. Browsers that can't decode HEVC, such as older Android WebViews, get
    Live Photos switched off automatically.
- **Tap for controls:**
  - prev / pause / next;
  - ★ favorite (Immich only lets a photo's owner favorite it);
  - remove: asks Keep it / Remove from album / Delete photo. Delete moves the photo to Immich's
    trash, where it can be restored for 30 days, and only works for the photo's owner. Removals
    made offline are queued;
  - gallery, albums, refresh, sleep (the gallery and album views keep a smaller version of the bar);
  - settings for the transition, speed, collages and Live Photos.
- **Upload QR.** Tapping also shows a QR code for an upload link, such as an
  [Immich Public Proxy](https://github.com/alangrainger/immich-public-proxy) upload share, so anyone
  standing at the frame can add photos.
- **Gallery.** Pinch, or tap the grid button, to browse the whole album. Tap a photo to jump to it.
  - Hold a photo (or right-click it) for Favorite / Rotate right / Remove from album / Delete photo.
    The menu is the confirmation, so these act right away (a deleted photo can still be restored
    from Immich's trash for 30 days). Favorites have a ★ on their tile.
  - Rotate right is saved with Immich's editor (non-destructive). The frame turns its own copy at
    once and picks up Immich's version on the next sync. A rotated Live Photo stops playing its clip,
    since the clip isn't rotated.
  - Tiles use small thumbnails the browser makes from the downloaded photos.
  - Photos not downloaded yet show Immich's own small thumbnail (about 20 KB) as they scroll into
    view, so browsing doesn't download and shrink full-size photos.
- **Back to the slideshow** by itself after 2 minutes without a touch in the grid or album picker.
- **Inside the ImmichFrame Android app** (web view mode): Settings has an **App settings** button
  that opens the app's own settings through its local remote-control port (53287). The app's
  pull-down also opens them, but it takes *every* downward swipe, so scrolling the grid back up
  opened the app's settings: switch on the app's settings lock (`settingsLock`) to turn the pull-down
  off. Despite the app's warning, the lock only disables the pull-down; App settings, a remote's Up
  button and `http://<frame>:53287/settings` still work.
- **Preloads in the background:** every grid thumbnail and album cover is read into memory (up to
  100 MB of thumbnails, about 5,000) while the slideshow runs, so neither view loads as you scroll.
  Past that, the rest of the thumbnails are still saved on the frame.
- **Album picker.** The frame shows its default album, but can switch to any album the owner can see,
  including albums shared with them.
  - The picker groups albums by year, with the frame's own album and its upload QR first.
  - Switching clears the cache.
- **Keyboard / remote:**
  - ← → previous/next, and space pauses.
  - ↑ opens the gallery and then the album picker, and ↓ goes back.
  - In those views, ← → move the selection, Enter opens it and Esc closes. In the gallery, Delete
    (or m) opens the menu for the selected photo; in the menu, f favorites it and r rotates it.
  - f favorites, Delete or Backspace opens the remove dialog, r refreshes and s sleeps (any key
    wakes it).
  - g toggles the gallery and a toggles the albums.
- **When an album ends:** repeat it, go to the next album, or pick a random one (a setting).
- **Self-updating.** Frames notice a new version on their next sync and reload at a quiet moment.
- **Screen wake lock** while showing photos. Sleep blanks the screen and releases the lock.

## How it works

```
frame (browser / WebView)  ──HTTPS──>  this server (Bun)  ──>  Immich API
  PWA + Cache API                        per-frame secret → owner's API key
```

Each frame has a **secret**. The server maps it to one Immich user's API key and a default album,
and the API key never reaches the frame. The server only exposes albums that user can see, and the
only changes it can make are removing a photo from the album, (un)favoriting it, rotating it (as an
Immich edit), and moving it to Immich's trash. Nothing is ever deleted permanently.

Routes, all under `/frame` by default (`FRAME_VIEWER_BASE`):

| Route | What |
|---|---|
| `GET /frame/` | the PWA (no auth) |
| `GET /frame/api/assets?album=` | album listing (images only, small metadata) |
| `GET /frame/api/asset/:id/preview` | Immich "preview" size JPEG (~1440 px) |
| `GET /frame/api/asset/:id/thumb` | Immich "thumbnail" size (~250 px), for gallery tiles |
| `GET /frame/api/asset/:id/live` | Live Photo motion clip |
| `PUT /frame/api/asset/:id/favorite` | `{"favorite": true}` |
| `POST /frame/api/asset/:id/rotate` | turn 90° clockwise (Immich edit) |
| `DELETE /frame/api/asset/:id?album=` | remove from album (`&delete=1`: move to Immich's trash) |
| `GET /frame/api/albums`, `/album/:id/cover` | album picker |
| `GET /frame/api/qr.svg`, `/config`, `/ping` | upload QR, frame info, connectivity check |

The frame sends its secret as `Authorization: Bearer …`. It reads the secret from `?key=` (or
`?authsecret=`) on first load and keeps it in localStorage.

## Setup

### 1. Immich API key

In Immich, sign in as the user whose albums the frame shows and create an API key with:

`album.read`, `asset.read`, `asset.view`, `albumAsset.delete`, `asset.update`, `asset.delete`,
`asset.edit.get`, `asset.edit.create` and `asset.edit.delete`. Everything after `asset.view` is only
needed for remove from album, favorite, delete and rotate respectively. Rotate needs an Immich
version with the built-in photo editor (the `/assets/:id/edits` API, present in Immich 3.x).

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

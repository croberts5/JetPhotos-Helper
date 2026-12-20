# JetPhotos Helper

A Chrome/Firefox extension that improves the photo upload experience on [JetPhotos](https://www.jetphotos.com).

## Features

### Upload page enhancements
Each of these is a setting in the popup (all off by default):

- **Registration check** — on Auto-Fill, checks whether you already have accepted photos of the registration and links to them (JP's own `regExists` flag only matches the exact registration + airport pair)
- **Latest photo date** — on Auto-Fill, shows the most recent photo date anyone has for the registration. Shown with the registration check in a panel below JP's Auto-Fill result card
- **IATA → ICAO autocomplete** — swaps a 3-letter IATA code typed in the Auto-Fill airport field for its 4-letter ICAO code, and names the airport underneath
- **Airport from photo GPS** — reads the GPS coordinates in the chosen photo and fills the Auto-Fill airport field with the nearest airport's ICAO code (within 25 km, and only if the field is empty)
- **Manual date entry** — type the photo date as text (MM/DD/YYYY or YYYY-MM-DD); the extension drives JP's date picker so the form stays in sync, and rejects dates the picker doesn't allow
- **Localize UTC timestamp** — rewrites `YYYY-MM-DD HH:MM UTC` timestamps in the upload page heading (e.g. the rejected-photo expiry) in your local time

### My Photos (queue and rejected)
- **Open photos in offline mode** — on My Photos → Queue, each row gets a JetPhotos Helper button in its Actions column (beside Edit watermark and Delete); on the Queue and Rejected tabs, JetPhotos' photo preview gets one beside its close button. Clicking either opens that photo's full rendition (at least 1200px on the long edge) in offline mode in a new tab, with the 19px black credit bar JetPhotos adds to the bottom of these photos cropped off, so offline mode analyses exactly what was uploaded. The thumbnail and the rest of the preview work as before. On by default

### Popup
- The settings above, grouped as Features and Interface Tweaks
- **Theme** button — Auto (follows the OS light/dark setting, the default), Light or Dark, for the popup, About page and offline mode
- **Language** picker — overrides the browser language for the extension's own pages
- **About** page — features, changelog and credits
- **Launch offline mode**

### Offline mode
A standalone image inspector (no upload required) for previewing how JetPhotos will process your photo. Drop a JPEG on the page or click to choose one; the close button on the image's corner clears it.

- **Equalize** — applies the same histogram equalization + gamma correction pipeline JetPhotos uses
- **Center** — overlays centering lines at 23/50/77% (vertical) and 28/50/72% (horizontal) matching JetPhotos' framing guides. Click or drag on the image with the left button for a horizontal line and its mirror across the centre, or the right button for a vertical pair
- **Horizon** — overlays a 32px grid for checking horizon alignment, with a 3× magnifier under the cursor
- **Histogram** — renders a luminance histogram with gray fill, blue stroke, and a pink average line, scaled to clip dominant spikes the same way JetPhotos does
- **Compress to 1024px** — resizes the long side to 1024px before processing, matching JetPhotos' upload compression
- **Render at full size** — shows the image at its actual pixel size (scroll to pan) instead of scaled to fit the window

Both checkboxes are remembered between sessions.

## Bug fixes

- **Input trimming** — the Auto Fill fields and Serial Number strip leading and trailing whitespace
- **Serial number preservation** — a serial number typed before Auto-Fill is restored when the registration has no auto-fill match (JP still clears it)

### Retired in 2.0.0

The redesigned site now covers these natively, so they were removed:
- **Hide submission guidelines** — the guidelines panel is collapsed by default
- **Registration & serial check** — the Auto-Fill result card shows which fields are set
- **Registration fallback** — the typed registration is kept when Auto-Fill finds no match

## How it hooks the site

jetphotos.com is a Next.js app. Auto-Fill is a React Server Action (`POST /addphotos` with a `next-action` header, reply in RSC `text/x-component` format). `page-hook.js` wraps `window.fetch` in the page world, extracts the row containing `fillAircraft`, and posts it to the content script. Form fields are React-controlled, so the content script writes them through the native value setter and dispatches `input`/`change` events. Registration lookups use the server-rendered `/search?keywords-type=reg&…` pages and `/api/viewer` for the signed-in user's id.

## Permissions

Only `storage` (for settings, and for handing a queued photo to offline mode). Content scripts run on `https://www.jetphotos.com/*`; the upload-page features activate on `/addphotos` and the open-in-offline-mode buttons on `/my-photos?tab=queue` and `?tab=rejected`. Photos are fetched from the same origin with the user's own session (no extra host permissions). `offline/offline.html` is web-accessible to jetphotos.com so those pages can open it.

## Theming

`src/shared/theme.css` mirrors the site's design tokens (Fira Sans, 3px/4px radii, light and dark palettes). The popup's theme button switches the popup, About page and offline mode between Auto (follows the OS light/dark setting, the default), Light and Dark. Injected upload-page UI uses the site's own CSS variables directly, so it follows the theme chosen on jetphotos.com.

## Project structure

```
├── src/
│   ├── offline/
│   │   ├── equalize.ts     # Histogram equalization + gamma correction + resize helpers
│   │   ├── offline.ts      # Offline mode logic (canvas rendering, histogram, overlays, magnifier)
│   │   ├── offline.html
│   │   └── offline.css
│   ├── options/
│   │   ├── config.ts       # Popup script — settings, theme button, language picker, storage
│   │   ├── jp.ts           # Content script — upload page enhancements
│   │   ├── queue.ts        # Content script — My Photos queue/rejected → offline mode
│   │   ├── jp-content.css  # Styles for UI injected into jetphotos.com (uses the site's CSS variables)
│   │   ├── exif.ts         # Minimal EXIF GPS reader (JPEG APP1 → TIFF IFD → GPS sub-IFD)
│   │   ├── about.ts        # About page script
│   │   ├── jp.html / jp.css        # Popup
│   │   └── about.html / about.css  # About page
│   ├── shared/
│   │   ├── theme.css       # JetPhotos design tokens + Fira Sans for extension pages
│   │   ├── theme.ts        # Applies the popup's Auto / Light / Dark choice
│   │   └── handoff.ts      # Passes a queued photo from the queue page to offline mode
│   ├── content.ts          # document_start — injects the page hook
│   ├── page-hook.js        # Page-world fetch hook (Auto-Fill server action)
│   ├── i18n.ts             # t(), loadLocale(), initDomI18n()
│   └── globals.d.ts        # TypeScript ambient declarations
├── _locales/               # i18n strings (en, es, fr, de, it, pt, pl, zh_CN, ja, tr, ru)
├── fonts/                  # Fira Sans woff2 + licence (SIL OFL 1.1)
├── icons/                  # Toolbar icons (16/32/48/128 px PNG) + icon.svg source
├── favicon.png             # 512 px icon used by the popup, About page and offline mode
├── airports.json           # ICAO → [IATA, name, city, lat, lon], generated from OurAirports
├── dist/                   # Build output — load this directory as the extension
├── scripts/
│   ├── build.js            # esbuild bundler + static asset copier
│   └── build-airports.js   # Regenerates airports.json from OurAirports
├── THIRD_PARTY_NOTICES.md
└── manifest.json
```

## Development

**Prerequisites:** Node.js

```bash
npm install
```

| Command | What it does |
|---|---|
| `npm run build` | Type-check, then production build into `dist/` |
| `npm run dev` | Development build (unminified, inline sourcemaps) |
| `npm run watch` | Development build, rebuilding on change |
| `npm run typecheck` | TypeScript check only |
| `npm run lint` | ESLint |
| `npm run build:airports` | Re-download OurAirports data and regenerate `airports.json` |

The compiled extension lives in `dist/`. Load it in Chrome via `chrome://extensions` → *Load unpacked*, or in Firefox via `about:debugging` → *Load Temporary Add-on*.

## Internationalization

Strings live in `_locales/<locale>/messages.json` following the standard WebExtensions i18n format, supported by Chrome, Firefox, and Safari Web Extensions.

`src/i18n.ts` exposes three helpers:

- **`t(key)`** — returns the string for `key`. Checks a user-override cache first; falls back to `browser.i18n.getMessage` if no override is loaded.
- **`loadLocale(locale)`** — fetches `_locales/{locale}/messages.json` and populates the override cache. Called on page load when the user has a stored language preference.
- **`initDomI18n()`** — walks the DOM and hydrates `data-i18n="key"` (sets `textContent`) and `data-i18n-tooltip="key"` (sets `data-tooltip`) attributes.

Users can override the browser's default language from the popup's language picker. The selection is stored in `browser.storage.local` under the key `jpHelper.locale` and is applied by every extension page on load.

Supported locales: English, Spanish, French, German, Italian, Portuguese, Polish, Mandarin (Simplified), Japanese, Turkish, Russian.

## Tests

Nope

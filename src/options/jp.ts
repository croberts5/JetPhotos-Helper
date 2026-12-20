import browser from 'webextension-polyfill';
import { t, loadLocale } from '../i18n';
import { readGpsFromFile } from './exif';
import { isMyPhotosPage, mountMyPhotos, unmountMyPhotos, installQueueClickHandler } from './queue';

/* JetPhotos Helper — upload page enhancements (plus the My Photos queue
   hook in queue.ts).

   jetphotos.com is now a Next.js (React) app. Three consequences shape this
   file:
   - Form fields are React-controlled. Writing `.value` alone is overwritten
     on the next render, so every write goes through setFieldValue(), which
     dispatches the input/change event React listens for.
   - The page can re-render or be reached by client-side navigation, so the
     script does not cache elements. mount() is idempotent and re-runs from a
     MutationObserver; listeners are delegated to `document`.
   - Auto-Fill is a server action over fetch, not XHR. page-hook.js forwards
     its parsed result with source 'JPH_PAGE_HOOK'. */

const UPLOAD_PATH = '/addphotos';
const NAMESPACE = 'jpHelper';
const HIDDEN_CLASS = 'jph-hidden';

const SEL = {
    autofillForm:     'form[aria-label="Auto Fill"]',
    autofillReg:      'input[name="autoFillAircraft"]',
    autofillLocation: 'input[name="autoFillLocation"]',
    serial:           '#uploadFormSerial, input[name="serial"]',
    dateButton:       '#uploadPhotoDate',
    dateHidden:       'input[name="photoDate"]',
    dateDialog:       '[role="dialog"]',
    autofillResult:   'section[aria-label="Auto-Fill result"]',
} as const;

const ID = {
    infoPanel:   'jph-info-panel',
    airportHint: 'jph-airport-hint',
    manualDate:  'jph-manual-date',
} as const;

// Beyond this the nearest airport is almost certainly not where the photo was
// taken, so the hint is still shown but the location field is left alone.
const GPS_MAX_DISTANCE_KM = 25;

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
    root.querySelector<T>(sel);

function debounce<T extends (...args: any[]) => void>(fn: T, delay: number): (...args: Parameters<T>) => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return (...args: Parameters<T>) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => fn(...args), delay);
    };
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function waitFor<T>(probe: () => T | null | undefined, timeoutMs = 1500): Promise<T | null> {
    const start = performance.now();
    while (performance.now() - start < timeoutMs) {
        const found = probe();
        if (found) return found;
        await sleep(30);
    }
    return null;
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

const PREF_KEYS = [
    'fetchExistingReg', 'showLatestDate', 'allowManualDateEntry',
    'iataIcaoAutoComplete', 'gpsToIcao', 'localizeUtcTimestamp',
    'openInOfflineMode',
] as const;

// On until the user unticks them (the popup's checkbox carries `checked`).
const DEFAULT_ON: ReadonlyArray<typeof PREF_KEYS[number]> = ['openInOfflineMode'];

type Prefs = Record<typeof PREF_KEYS[number], boolean>;

async function getUserPreferences(): Promise<Prefs> {
    const result = await browser.storage.local.get(PREF_KEYS.map(k => `${NAMESPACE}.${k}`));
    const prefs = {} as Prefs;
    for (const k of PREF_KEYS) {
        const stored = result[`${NAMESPACE}.${k}`] as boolean | undefined;
        prefs[k] = stored ?? DEFAULT_ON.includes(k);
    }
    return prefs;
}

let prefs: Prefs | null = null;

// ---------------------------------------------------------------------------
// React-safe field writes
// ---------------------------------------------------------------------------

// Set while we write a field ourselves, so our own input listeners ignore the
// synthetic event instead of reacting to it (e.g. re-running the IATA swap).
let writing = false;

// React installs a value tracker on each controlled element; if the tracker
// sees the new value first, React treats the dispatched event as a no-op.
// Calling the prototype's native setter skips the tracker, so React sees a
// real change and updates its state. (In a content script's isolated world a
// plain assignment would also skip it, but this works in any world.)
function setFieldValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
    writing = true;
    try {
        const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    } finally {
        writing = false;
    }
}

// ---------------------------------------------------------------------------
// Element lookups
// ---------------------------------------------------------------------------

function getAutofillForm(): HTMLFormElement | null {
    return $<HTMLFormElement>(SEL.autofillForm)
        ?? $<HTMLInputElement>(SEL.autofillReg)?.closest('form')
        ?? null;
}

function getAutofillSubmit(): HTMLButtonElement | null {
    return getAutofillForm()?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
}

// ---------------------------------------------------------------------------
// Requests to jetphotos.com
// ---------------------------------------------------------------------------

// Firefox runs a content script's own fetch() with the extension's identity,
// so the request isn't same-origin with the page and the user's JetPhotos
// login cookie may not go with it. `content.fetch` (Firefox only) sends the
// request as the page itself; Chromium content-script fetches already behave
// that way, so they use the normal fetch.
const pageFetch: typeof fetch =
    (globalThis as unknown as { content?: { fetch?: typeof fetch } }).content?.fetch?.bind(
        (globalThis as unknown as { content: object }).content,
    ) ?? fetch;

installQueueClickHandler(pageFetch);

// ---------------------------------------------------------------------------
// Viewer (logged-in user) id
// ---------------------------------------------------------------------------

let viewerIdPromise: Promise<string | null> | null = null;

function getViewerId(): Promise<string | null> {
    viewerIdPromise ??= pageFetch(`${location.origin}/api/viewer`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then(json => (json?.viewer?.id != null ? String(json.viewer.id) : null))
        .catch(() => null);
    return viewerIdPromise;
}

// ---------------------------------------------------------------------------
// Registration lookups (search pages are server-rendered HTML)
// ---------------------------------------------------------------------------

function searchUrl(registration: string, extra: Record<string, string>): string {
    const params = new URLSearchParams({
        'keywords-type': 'reg',
        'keywords-contain': '0',
        keywords: registration,
        ...extra,
    });
    return `https://www.jetphotos.com/search?${params}`;
}

async function fetchDoc(url: string): Promise<Document | null> {
    try {
        const res = await pageFetch(url, { credentials: 'same-origin' });
        if (!res.ok) return null;
        return new DOMParser().parseFromString(await res.text(), 'text/html');
    } catch {
        return null;
    }
}

// Several independent signals for "this result page lists photos", so one
// renamed attribute doesn't silently break the check.
function hasPhotoResults(doc: Document): boolean {
    return !!doc.querySelector('[data-photo]')
        || Array.from(doc.querySelectorAll('a[href^="/photo/"]')).some(a => /^\/photo\/\d+/.test(a.getAttribute('href') ?? ''))
        || !!doc.querySelector('img[src*="cdn.jetphotos.com"]');
}

// Returns the search URL when the viewer has accepted photos of `registration`.
// JetPhotos' own `regExists` flag only matches the exact reg + airport pair,
// so this searches across all of the viewer's photos instead.
async function fetchExistingEntry(registration: string): Promise<string | undefined> {
    const userId = await getViewerId();
    if (!registration || !userId) return undefined;

    const url = searchUrl(registration, {
        'photographer-group': `photographer;${userId}`,
        'sort-order': '0',
    });
    const doc = await fetchDoc(url);
    return doc && hasPhotoResults(doc) ? url : undefined;
}

// Most recent "Photo date" across everyone's photos of `registration`.
async function fetchLatestDate(registration: string): Promise<string | null> {
    if (!registration) return null;

    const doc = await fetchDoc(searchUrl(registration, { 'sort-order': '2' })); // 2 = photo taken date, newest
    if (!doc) return null;

    // Each result links its photo date as /photo/date/YYYY-MM-DD/YYYY-MM-DD.
    for (const a of Array.from(doc.querySelectorAll('a[href^="/photo/date/"]'))) {
        const match = (a.textContent ?? '').match(/\d{4}-\d{2}-\d{2}/) ?? a.getAttribute('href')?.match(/\d{4}-\d{2}-\d{2}/);
        if (match) return match[0];
    }

    // Fallback: the "Photo date:" label in the result text.
    const match = doc.body?.textContent?.match(/Photo date:\s*(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
}

// ---------------------------------------------------------------------------
// Info panel (existing submissions + latest photo date)
// ---------------------------------------------------------------------------

let lookupToken = 0;

// The site's Auto-Fill result card (Aircraft / Operator / Serial / Location).
function getAutofillResult(): HTMLElement | null {
    return $<HTMLElement>(SEL.autofillResult)
        ?? (getAutofillForm()?.nextElementSibling?.matches('section') ? getAutofillForm()!.nextElementSibling as HTMLElement : null);
}

function renderInfoPanel(existingEntryURL: string | undefined, latestDate: string | null | undefined): void {
    document.getElementById(ID.infoPanel)?.remove();
    if (!existingEntryURL && !latestDate) return;

    const panel = document.createElement('div');
    panel.id = ID.infoPanel;
    panel.className = 'jph-panel';
    panel.setAttribute('role', 'status');
    panel.setAttribute('aria-live', 'polite');

    if (existingEntryURL) {
        const link = document.createElement('a');
        link.href = existingEntryURL;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = t('content_existing_entry');
        link.className = 'jph-panel__link';
        panel.appendChild(link);
    }

    if (latestDate) {
        const row = document.createElement('div');
        row.className = 'jph-panel__date';
        row.textContent = `${t('content_latest_shoot')} ${latestDate}`;
        panel.appendChild(row);
    }

    // Starts in the Auto Fill box; placeInfoPanel() moves it under the
    // result card as soon as that exists (immediately, or after the user picks
    // an operator when the registration has several).
    getAutofillForm()?.appendChild(panel);
    placeInfoPanel();
}

// Keeps the info panel directly below the site's Auto-Fill result card.
// Called after rendering and from mount() on every DOM change, so it also
// catches a card that appears late or is re-rendered.
function placeInfoPanel(): void {
    const panel = document.getElementById(ID.infoPanel);
    const result = getAutofillResult();
    if (!panel || !result || panel.previousElementSibling === result) return;
    panel.classList.add('jph-panel--below-result');
    result.insertAdjacentElement('afterend', panel);
}

async function runRegistrationLookups(registration: string): Promise<void> {
    const token = ++lookupToken;
    document.getElementById(ID.infoPanel)?.remove();
    if (!prefs || !registration) return;

    const [existing, latest] = await Promise.all([
        prefs.fetchExistingReg ? fetchExistingEntry(registration) : Promise.resolve(undefined),
        prefs.showLatestDate ? fetchLatestDate(registration) : Promise.resolve(undefined),
    ]);

    // A newer Auto-Fill started while we were fetching; drop this result.
    if (token !== lookupToken) return;
    renderInfoPanel(existing, latest);
}

// ---------------------------------------------------------------------------
// Serial number preservation
// ---------------------------------------------------------------------------

// The last serial the user typed. JetPhotos clears the serial field when an
// Auto-Fill finds no aircraft; we put the user's value back.
let capturedSerial = '';

async function restoreSerialAfterMiss(): Promise<void> {
    if (!capturedSerial) return;
    // Wait for the page to apply its own (clearing) state update first.
    const serial = await waitFor(() => {
        const el = $<HTMLInputElement>(SEL.serial);
        return el && !el.value ? el : null;
    }, 1000);
    if (serial && !serial.value) {
        setFieldValue(serial, capturedSerial);
    }
}

// ---------------------------------------------------------------------------
// Auto-Fill responses from page-hook.js
// ---------------------------------------------------------------------------

interface AutofillMessage {
    type: 'AUTOFILL_RESPONSE';
    request: { reg: string; icao: string };
    result: { fillAircraft?: Array<{ fillreg?: string; cn?: string }> | Record<string, unknown>; regExists?: boolean };
}

function handleAutofill(msg: AutofillMessage): void {
    const aircraft = Array.isArray(msg.result.fillAircraft) ? msg.result.fillAircraft : [];
    const match = aircraft[0];
    const registration = (match?.fillreg || msg.request.reg || '').trim();

    if (match) {
        // The page just wrote its own serial (or none); the user's earlier
        // value no longer applies.
        capturedSerial = '';
    } else if (msg.request.reg) {
        restoreSerialAfterMiss();
    }

    runRegistrationLookups(registration);
}

window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data as { source?: string; payload?: AutofillMessage } | null;
    if (data?.source !== 'JPH_PAGE_HOOK' || data.payload?.type !== 'AUTOFILL_RESPONSE') return;
    if (!isUploadPage()) return;
    handleAutofill(data.payload);
});

// ---------------------------------------------------------------------------
// Input trimming (delegated)
// ---------------------------------------------------------------------------

const TRIM_FIELDS = [SEL.autofillReg, SEL.autofillLocation, SEL.serial].join(', ');

const debouncedTrim = debounce((el: HTMLInputElement) => {
    if (!el.isConnected) return;
    const trimmed = el.value.trim();
    if (trimmed !== el.value) setFieldValue(el, trimmed);
}, 500);

const debouncedCaptureSerial = debounce((value: string) => {
    capturedSerial = value;
}, 500);

document.addEventListener('input', (e) => {
    if (writing || !isUploadPage()) return;
    const el = e.target as HTMLInputElement;
    if (!(el instanceof HTMLInputElement)) return;

    if (el.matches(TRIM_FIELDS)) debouncedTrim(el);
    if (el.matches(SEL.serial)) debouncedCaptureSerial(el.value.trim());
    if (el.matches(SEL.autofillLocation) && prefs?.iataIcaoAutoComplete) {
        debouncedAirportInput(el, el.value.trim().toUpperCase());
    }
}, true);

// ---------------------------------------------------------------------------
// Airport lookup (IATA → ICAO, ICAO hint)
// ---------------------------------------------------------------------------

type AirportEntry = [iata: string, name: string, city: string, lat?: number, lon?: number];

let airportsByIcao: Record<string, AirportEntry> | null = null;
let airportsByIata: Record<string, string> | null = null;

async function loadAirports(): Promise<void> {
    if (airportsByIcao) return;
    const res = await fetch(browser.runtime.getURL('airports.json'));
    const data: Record<string, AirportEntry> = await res.json();
    airportsByIcao = data;
    airportsByIata = {};
    for (const [icao, [iata]] of Object.entries(data)) {
        if (iata) airportsByIata[iata] = icao;
    }
}

function getOrCreateAirportHint(locationInput: HTMLInputElement): HTMLDivElement {
    let hint = document.getElementById(ID.airportHint) as HTMLDivElement | null;
    // The input sits inside a <label> wrapper; the hint goes under that.
    const anchor = locationInput.closest('label') ?? locationInput;
    if (hint && hint.previousElementSibling === anchor) return hint;
    hint?.remove();
    hint = document.createElement('div');
    hint.id = ID.airportHint;
    hint.className = 'jph-airport-hint';
    hint.setAttribute('role', 'status');
    hint.setAttribute('aria-live', 'polite');
    anchor.insertAdjacentElement('afterend', hint);
    return hint;
}

function showAirportHint(locationInput: HTMLInputElement, text: string): void {
    const hint = getOrCreateAirportHint(locationInput);
    hint.textContent = text;
    hint.classList.remove(HIDDEN_CLASS);
}

function hideAirportHint(): void {
    document.getElementById(ID.airportHint)?.classList.add(HIDDEN_CLASS);
}

const debouncedAirportInput = debounce(async (locationInput: HTMLInputElement, raw: string) => {
    await loadAirports();
    if (!locationInput.isConnected) return;

    if (raw.length === 3) {
        const icao = airportsByIata?.[raw];
        if (icao) {
            setFieldValue(locationInput, icao);
            const [, name, city] = airportsByIcao![icao];
            showAirportHint(locationInput, `${raw} → ${icao} — ${city ? city + ', ' : ''}${name}`);
            getAutofillSubmit()?.focus();
            return;
        }
    }

    if (raw.length === 4) {
        const entry = airportsByIcao?.[raw];
        if (entry) {
            const [iata, name, city] = entry;
            showAirportHint(locationInput, `${city ? city + ', ' : ''}${name}${iata ? ` (${iata})` : ''}`);
            getAutofillSubmit()?.focus();
            return;
        }
    }

    hideAirportHint();
}, 500);

function bindAirportLookup(): void {
    const input = $<HTMLInputElement>(SEL.autofillLocation);
    if (!input || input.dataset.jphAirport) return;
    input.dataset.jphAirport = '1';

    input.addEventListener('focus', () => {
        loadAirports().catch(() => {});
        document.getElementById(ID.airportHint)?.classList.remove(HIDDEN_CLASS);
    });
    input.addEventListener('blur', (e) => {
        // Keep the hint while focus moves to Auto-Fill — that's the airport
        // the user is about to submit.
        if (e.relatedTarget && e.relatedTarget === getAutofillSubmit()) return;
        hideAirportHint();
    });
}

// ---------------------------------------------------------------------------
// Nearest airport from photo GPS
// ---------------------------------------------------------------------------

function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
    const EARTH_RADIUS_KM = 6371;
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(bLat - aLat);
    const dLon = toRad(bLon - aLon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

// Linear scan over the ~9k airports in airports.json. Entries without
// coordinates are skipped rather than guessed at.
function findNearestAirport(lat: number, lon: number): { icao: string; entry: AirportEntry; km: number } | null {
    if (!airportsByIcao) return null;
    let best: { icao: string; entry: AirportEntry; km: number } | null = null;
    for (const [icao, entry] of Object.entries(airportsByIcao)) {
        const [, , , airportLat, airportLon] = entry;
        if (typeof airportLat !== 'number' || typeof airportLon !== 'number') continue;
        const km = haversineKm(lat, lon, airportLat, airportLon);
        if (!best || km < best.km) best = { icao, entry, km };
    }
    return best;
}

const MILES_PER_KM = 0.621371;

function formatDistance(km: number): string {
    const round = (n: number) => (n < 10 ? n.toFixed(1) : Math.round(n).toString());
    return `${round(km)} km / ${round(km * MILES_PER_KM)} mi`;
}

async function handlePhotoFile(file: File): Promise<void> {
    const locationInput = $<HTMLInputElement>(SEL.autofillLocation);
    if (!locationInput) return;

    const coords = await readGpsFromFile(file);
    if (!coords) return;

    await loadAirports();
    const nearest = findNearestAirport(coords.lat, coords.lon);
    if (!nearest) return;

    // Never clobber a location the user typed — GPS only fills the gap, but
    // the hint shows either way so a mismatch stays visible.
    if (!locationInput.value.trim() && nearest.km <= GPS_MAX_DISTANCE_KM) {
        setFieldValue(locationInput, nearest.icao);
    }

    const [, name, city] = nearest.entry;
    showAirportHint(locationInput,
        `${t('content_gps_nearest')} ${nearest.icao} — ${city ? city + ', ' : ''}${name} (${formatDistance(nearest.km)})`);
}

function onFileChosen(files: FileList | null | undefined): void {
    if (!prefs?.gpsToIcao || !isUploadPage()) return;
    const file = Array.from(files ?? []).find(f => f.type === 'image/jpeg');
    // Failures are silent by design — this is an assist, not a gate.
    if (file) handlePhotoFile(file).catch(() => {});
}

document.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement | null;
    if (input?.tagName === 'INPUT' && input.type === 'file') onFileChosen(input.files);
}, true);

document.addEventListener('drop', (e) => onFileChosen((e as DragEvent).dataTransfer?.files), true);

// ---------------------------------------------------------------------------
// Manual date entry — drives the react-day-picker popover
// ---------------------------------------------------------------------------

// Accepts MM/DD/YYYY (also with - or .) and ISO YYYY-MM-DD.
function parseDateInput(raw: string): { y: number; m: number; d: number } | null {
    const s = raw.trim();
    let y: number, m: number, d: number;
    let match = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    if (match) {
        [m, d, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
    } else if ((match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
        [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
    } else {
        return null;
    }
    const date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
    return { y, m, d };
}

const pad = (n: number) => String(n).padStart(2, '0');

function isoToDisplay(iso: string): string {
    const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return match ? `${match[2]}/${match[3]}/${match[1]}` : '';
}

function getDateDialog(): HTMLElement | null {
    return $<HTMLButtonElement>(SEL.dateButton)?.parentElement?.querySelector<HTMLElement>(SEL.dateDialog) ?? null;
}

async function applyManualDate(input: HTMLInputElement): Promise<void> {
    const raw = input.value.trim();
    input.classList.remove('jph-date-input--error');
    input.removeAttribute('aria-invalid');
    if (!raw) return;

    const fail = () => {
        input.classList.add('jph-date-input--error');
        input.setAttribute('aria-invalid', 'true');
        input.title = t('content_date_invalid');
    };

    const parsed = parseDateInput(raw);
    const button = $<HTMLButtonElement>(SEL.dateButton);
    if (!parsed || !button) return fail();

    const iso = `${parsed.y}-${pad(parsed.m)}-${pad(parsed.d)}`;
    if ($<HTMLInputElement>(SEL.dateHidden)?.value === iso) return;

    // Open the picker if it isn't already.
    let dialog = getDateDialog();
    if (!dialog) {
        button.click();
        dialog = await waitFor(getDateDialog);
    }
    if (!dialog) return fail();

    const yearSel = dialog.querySelector<HTMLSelectElement>('select.rdp-years_dropdown');
    if (yearSel) {
        if (!Array.from(yearSel.options).some(o => o.value === String(parsed.y))) {
            button.click(); // close
            return fail();
        }
        setFieldValue(yearSel, String(parsed.y));
    }
    await sleep(30);
    const monthSel = getDateDialog()?.querySelector<HTMLSelectElement>('select.rdp-months_dropdown');
    if (monthSel) setFieldValue(monthSel, String(parsed.m - 1));

    const dayButton = await waitFor(() =>
        getDateDialog()?.querySelector<HTMLButtonElement>(`[data-day="${iso}"]:not([data-outside]) button`), 800);

    // Out-of-range (e.g. future) dates render disabled.
    if (!dayButton || dayButton.disabled || dayButton.closest('[data-disabled="true"]')) {
        if (getDateDialog()) button.click();
        return fail();
    }
    dayButton.click();

    const applied = await waitFor(() => $<HTMLInputElement>(SEL.dateHidden)?.value === iso, 800);
    if (!applied) return fail();
    input.value = isoToDisplay(iso);
    input.title = '';
}

// Enter and the blur-triggered `change` can both request an apply; running
// them concurrently makes them fight over the picker. Run them one at a time
// — the second sees the date already set and returns early.
let manualDateQueue: Promise<void> = Promise.resolve();

function queueManualDate(input: HTMLInputElement): void {
    manualDateQueue = manualDateQueue.then(() => applyManualDate(input)).catch(() => {});
}

function ensureManualDateInput(): void {
    const button = $<HTMLButtonElement>(SEL.dateButton);
    const container = button?.parentElement;
    if (!button || !container || document.getElementById(ID.manualDate)) return;

    const input = document.createElement('input');
    input.id = ID.manualDate;
    input.type = 'text';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.className = 'jph-date-input';
    input.placeholder = t('content_date_placeholder');
    input.setAttribute('aria-label', t('content_date_placeholder'));
    input.value = isoToDisplay($<HTMLInputElement>(SEL.dateHidden)?.value ?? '');

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault(); // don't submit the upload form
            e.stopPropagation();
            queueManualDate(input);
        }
    });
    // Also fires when focus moves into the picker during an apply, so
    // applies are queued rather than run concurrently.
    input.addEventListener('change', () => queueManualDate(input));

    // Outside React's container so the picker popover keeps its position.
    container.insertAdjacentElement('afterend', input);

    // Mirror dates picked with the calendar back into the text field.
    const hidden = $<HTMLInputElement>(SEL.dateHidden);
    if (hidden && !hidden.dataset.jphWatched) {
        hidden.dataset.jphWatched = '1';
        new MutationObserver(() => {
            const el = document.getElementById(ID.manualDate) as HTMLInputElement | null;
            if (el && document.activeElement !== el) el.value = isoToDisplay(hidden.value);
        }).observe(hidden, { attributes: true, attributeFilter: ['value'] });
    }
}

// ---------------------------------------------------------------------------
// Localize UTC timestamps in the page headings
// ---------------------------------------------------------------------------

// e.g. "2027-01-02 04:09 UTC" or "2027-01-02 04:09:00 UTC"
const UTC_RE = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})? UTC/g;

function localizeText(text: string): string {
    return text.replace(UTC_RE, match => {
        const date = new Date(match.replace(' UTC', '').replace(' ', 'T') + 'Z');
        return isNaN(date.getTime()) ? match : date.toLocaleString();
    });
}

function localizeUtcTimestamps(): void {
    document.querySelectorAll('main h1, main h2, h2').forEach(heading => {
        const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = node.nodeValue ?? '';
            if (!text.includes('UTC')) continue;
            const replaced = localizeText(text);
            if (replaced !== text) node.nodeValue = replaced;
        }
    });
}

// ---------------------------------------------------------------------------
// Mounting
// ---------------------------------------------------------------------------

function isUploadPage(): boolean {
    return location.pathname === UPLOAD_PATH || location.pathname.startsWith(`${UPLOAD_PATH}/`);
}

// Idempotent: safe to call on every DOM change. Each step re-creates its
// injected element only if React re-rendered it away.
function mount(): void {
    if (isMyPhotosPage()) {
        if (prefs?.openInOfflineMode) mountMyPhotos();
        else unmountMyPhotos();
    }
    if (!prefs || !isUploadPage()) return;
    placeInfoPanel();
    if (prefs.allowManualDateEntry) ensureManualDateInput();
    if (prefs.iataIcaoAutoComplete) bindAirportLookup();
    if (prefs.localizeUtcTimestamp) localizeUtcTimestamps();
}

let scheduled = false;
function scheduleMount(): void {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
        scheduled = false;
        mount();
    });
}

(async () => {
    const stored = await browser.storage.local.get(`${NAMESPACE}.locale`);
    const locale = stored[`${NAMESPACE}.locale`] as string | undefined;
    if (locale) await loadLocale(locale).catch(() => {});

    prefs = await getUserPreferences();
    mount();
    new MutationObserver(scheduleMount).observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
    });

    browser.storage.onChanged.addListener(async (changes, area) => {
        if (area !== 'local' || !Object.keys(changes).some(k => k.startsWith(`${NAMESPACE}.`))) return;
        prefs = await getUserPreferences();
        mount();
    });
})();

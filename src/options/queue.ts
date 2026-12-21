import browser from 'webextension-polyfill';
import { t } from '../i18n';
import { handoffKey, QUEUE_CREDIT_BAR_PX, type Handoff } from '../shared/handoff';

/* My Photos → Queue / Rejected: open a photo in offline mode.

   Adds a button showing the JetPhotos Helper mark to the site's photo
   preview (the modal that opens from a thumbnail), next to its close button,
   on the Queue and Rejected tabs. It opens that photo's full rendition in
   offline mode. The site's own thumbnail, Actions buttons and modal behaviour
   are left as they are. Off unless "Open photos in offline mode" is ticked. */

const QUEUE_PATH = '/my-photos';
const BUTTON_ATTR = 'data-jph-queue-id';
const MODAL_BUTTON_CLASS = 'jph-modal-btn';
// The image URL to fetch, when it differs from the default /full (the modal
// already loaded its own, so reusing that URL comes from the browser cache).
const SRC_ATTR = 'data-jph-src';
const OPEN_SELECTOR = `.${MODAL_BUTTON_CLASS}`;

// The thumbnail is /my-photos/image/<id>/400; the full rendition is .../full.
const THUMB_RE = /\/my-photos\/image\/(\d+)\//;

// The full rendition must be at least this big on its long edge, so the
// 400px thumbnail can never be mistaken for it.
const MIN_LONG_EDGE = 1200;

const SVG_NS = 'http://www.w3.org/2000/svg';

// The My Photos tab being shown. JetPhotos moved the tabs to their own paths
// (/my-photos/queue, /my-photos/rejected); the old /my-photos?tab=queue form
// now redirects there, but is still recognised in case it comes back.
function myPhotosTab(): string | null {
    const path = location.pathname.replace(/\/+$/, '');
    if (path.startsWith(QUEUE_PATH + '/')) return path.slice(QUEUE_PATH.length + 1);
    return path === QUEUE_PATH ? new URLSearchParams(location.search).get('tab') : null;
}

// The Queue and Rejected tabs: rejected photos use the same modal and the
// same full rendition (credit bar included).
export function isMyPhotosPage(): boolean {
    const tab = myPhotosTab();
    return tab === 'queue' || tab === 'rejected';
}

// The JetPhotos Helper mark (two viewfinder corners), drawn in currentColor so
// it follows the button's colour (and its hover colour) in both site themes.
function createHelperIcon(strokeWidth = 2.25): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '1em');
    svg.setAttribute('height', '1em');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.classList.add('jph-queue-icon');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M3 8V3h5M13 8v5H8');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', String(strokeWidth));
    path.setAttribute('stroke-linecap', 'square');
    svg.appendChild(path);
    return svg;
}

// The site's photo preview: a dialog whose image is the photo's full
// rendition (/my-photos/image/<id>/full?v=w), with a close button in the
// top-right corner of its box.
function mountModalButton(): void {
    for (const dialog of Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'))) {
        const img = dialog.querySelector<HTMLImageElement>('img[src*="/my-photos/image/"]');
        const id = img?.getAttribute('src')?.match(THUMB_RE)?.[1];
        const close = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
        if (!img || !id || !close?.parentElement) continue;

        const existing = close.parentElement.querySelector<HTMLButtonElement>(`.${MODAL_BUTTON_CLASS}`);
        if (existing?.getAttribute(BUTTON_ATTR) === id) continue;
        existing?.remove();

        const label = t('content_queue_open_offline');
        const button = document.createElement('button');
        button.type = 'button';
        // Same look as the close button (bare 48px icon button, brand colour
        // on hover); jp-content.css moves it one button-width to the left.
        button.className = close.className;
        button.classList.add(MODAL_BUTTON_CLASS);
        button.setAttribute(BUTTON_ATTR, id);
        button.setAttribute(SRC_ATTR, img.src);
        button.setAttribute('aria-label', label);
        button.title = label;
        // Thinner stroke at the close icon's larger size, to match its weight.
        const icon = createHelperIcon(1.6);
        const iconClass = close.querySelector('svg')?.getAttribute('class');
        if (iconClass) icon.setAttribute('class', `${iconClass} jph-queue-icon`);
        button.appendChild(icon);
        close.after(button);
    }
}

// Idempotent: called on every DOM change while a My Photos tab is showing.
export function mountMyPhotos(): void {
    if (isMyPhotosPage()) mountModalButton();
}

// The "Open photos in offline mode" option is off: take our button out
// again (the site's own markup was never changed).
export function unmountMyPhotos(): void {
    for (const el of Array.from(document.querySelectorAll(OPEN_SELECTOR))) el.remove();
}

function fileNameFor(button: Element, id: string): string {
    // The thumbnail's alt is "N14228 - Boeing 737-824 - United Airlines";
    // lead with the reg.
    const alt = button.closest('[role="dialog"]')?.querySelector('img[src*="/my-photos/image/"]')?.getAttribute('alt') ?? '';
    const reg = alt.split(' - ')[0].trim().replace(/[^\w-]+/g, '');
    return `${reg ? reg + '-' : ''}${id}.jpg`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

async function fetchFullRendition(id: string, request: typeof fetch, src?: string): Promise<Handoff> {
    const createdAt = Date.now();
    try {
        const res = await request(src ?? `${location.origin}/my-photos/image/${id}/full`, { credentials: 'same-origin' });
        if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) {
            return { createdAt, error: 'fetch_failed' };
        }
        const blob = await res.blob();
        const bitmap = await createImageBitmap(blob);
        const longEdge = Math.max(bitmap.width, bitmap.height);
        bitmap.close();
        if (longEdge < MIN_LONG_EDGE) return { createdAt, error: 'too_small' };
        return { createdAt, dataUrl: await blobToDataUrl(blob), cropBottom: QUEUE_CREDIT_BAR_PX };
    } catch {
        return { createdAt, error: 'fetch_failed' };
    }
}

// Click on our button: open offline mode straight away (inside the click, so
// it isn't treated as a pop-up), then fetch the photo and hand it over.
export function installQueueClickHandler(request: typeof fetch): void {
    document.addEventListener('click', async (e) => {
        const button = (e.target as Element | null)?.closest?.<HTMLButtonElement>(OPEN_SELECTOR);
        if (!button || !isMyPhotosPage()) return;

        // Keep the click from reaching the site's handlers (the modal's
        // click-outside-to-close).
        e.preventDefault();
        e.stopPropagation();

        const id = button.getAttribute(BUTTON_ATTR)!;
        const handoffId = crypto.randomUUID();
        window.open(browser.runtime.getURL(`offline/offline.html?handoff=${handoffId}`), '_blank');

        // Disabled while fetching, so it can't be clicked twice (dimmed by
        // jp-content.css).
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        const handoff = await fetchFullRendition(id, request, button.getAttribute(SRC_ATTR) ?? undefined);
        if (handoff.dataUrl) handoff.name = fileNameFor(button, id);
        await browser.storage.local.set({ [handoffKey(handoffId)]: handoff }).catch(() => {});
        button.disabled = false;
        button.removeAttribute('aria-busy');
    }, true);
}

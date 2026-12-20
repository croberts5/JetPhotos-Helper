import browser from 'webextension-polyfill';
import { t } from '../i18n';
import { handoffKey, QUEUE_CREDIT_BAR_PX, type Handoff } from '../shared/handoff';

/* My Photos → Queue / Rejected: open a photo in offline mode.

   Two entry points, both showing the JetPhotos Helper mark:
   - on the Queue tab, a button in each row's Actions column, next to the site's own
     "Edit watermark" and "Delete" buttons;
   - a button in the site's photo preview (the modal that opens from a
     thumbnail), next to its close button, on both the Queue and Rejected tabs.
   Either opens that photo's full rendition in offline mode. The site's own
   thumbnail, badge and modal behaviour are left as they are. */

const QUEUE_PATH = '/my-photos';
const BUTTON_ATTR = 'data-jph-queue-id';
const BUTTON_CLASS = 'jph-queue-btn';
const MODAL_BUTTON_CLASS = 'jph-modal-btn';
// The image URL to fetch, when it differs from the default /full (the modal
// already loaded its own, so reusing that URL comes from the browser cache).
const SRC_ATTR = 'data-jph-src';
const OPEN_SELECTOR = `.${BUTTON_CLASS}, .${MODAL_BUTTON_CLASS}`;

// The thumbnail is /my-photos/image/<id>/400; the full rendition is .../full.
const THUMB_RE = /\/my-photos\/image\/(\d+)\//;

// The full rendition must be at least this big on its long edge, so the
// 400px thumbnail can never be mistaken for it.
const MIN_LONG_EDGE = 1200;

const SVG_NS = 'http://www.w3.org/2000/svg';

function myPhotosTab(): string | null {
    return location.pathname === QUEUE_PATH ? new URLSearchParams(location.search).get('tab') : null;
}

export function isQueuePage(): boolean {
    return myPhotosTab() === 'queue';
}

// The Queue and Rejected tabs. The photo-preview button appears on both:
// rejected photos use the same modal and the same full rendition (credit bar
// included).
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

// The row's photo id, from its thumbnail (/my-photos/image/<id>/400).
function rowPhotoId(row: HTMLTableRowElement): string | null {
    return row.querySelector('img[src*="/my-photos/image/"]')?.getAttribute('src')?.match(THUMB_RE)?.[1] ?? null;
}

// The Actions cell's button group: the last cell holds a flex <div> with the
// site's icon buttons ("Edit watermark", "Delete").
function actionsGroup(row: HTMLTableRowElement): HTMLElement | null {
    const sibling = row.lastElementChild?.querySelector('button[aria-label]');
    return sibling?.parentElement ?? null;
}

// Builds our button as a copy of the site's neighbouring one: same classes
// (size, border, theme colours, hover, focus ring) and the same hover
// tooltip markup, so it matches the site without restyling it ourselves.
function createActionButton(template: HTMLButtonElement | null, id: string): HTMLButtonElement {
    const label = t('content_queue_open_offline');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = template?.className ?? '';
    button.classList.add(BUTTON_CLASS);
    button.setAttribute(BUTTON_ATTR, id);
    button.setAttribute('aria-label', label);
    const icon = createHelperIcon();
    const iconClass = template?.querySelector('svg')?.getAttribute('class');
    if (iconClass) icon.setAttribute('class', `${iconClass} jph-queue-icon`);
    button.appendChild(icon);

    const tipTemplate = template?.querySelector('[data-tip-text]');
    if (tipTemplate) {
        const tip = document.createElement('span');
        tip.className = tipTemplate.className;
        tip.setAttribute('aria-hidden', 'true');
        tip.setAttribute('data-tip-text', '');
        tip.textContent = label;
        button.appendChild(tip);
    } else {
        button.title = label;
    }
    return button;
}

function mountQueueButtons(): void {
    for (const row of Array.from(document.querySelectorAll<HTMLTableRowElement>('table tbody tr'))) {
        const id = rowPhotoId(row);
        const group = id ? actionsGroup(row) : null;
        if (!id || !group) continue;

        const existing = group.querySelector<HTMLButtonElement>(`.${BUTTON_CLASS}`);
        if (existing?.getAttribute(BUTTON_ATTR) === id) continue;
        existing?.remove(); // React reused the row for another photo.

        const template = group.querySelector<HTMLButtonElement>(`button[aria-label]:not(.${BUTTON_CLASS})`);
        group.prepend(createActionButton(template, id));
    }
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

// Idempotent: called on every DOM change while the queue tab is showing.
export function mountMyPhotos(): void {
    if (isQueuePage()) mountQueueButtons();
    if (isMyPhotosPage()) mountModalButton();
}

// The "Open photos in offline mode" option was turned off: take our buttons
// out again (the site's own markup was never changed).
export function unmountMyPhotos(): void {
    for (const el of Array.from(document.querySelectorAll(OPEN_SELECTOR))) el.remove();
}

function fileNameFor(button: Element, id: string): string {
    // The thumbnail's alt is "N14228 - Boeing 737-824 - United Airlines";
    // lead with the reg.
    const alt = button.closest('tr, [role="dialog"]')?.querySelector('img[src*="/my-photos/image/"]')?.getAttribute('alt') ?? '';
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

        // Keep the click from reaching the site's handlers (a row's, or the
        // modal's click-outside-to-close).
        e.preventDefault();
        e.stopPropagation();

        const id = button.getAttribute(BUTTON_ATTR)!;
        const handoffId = crypto.randomUUID();
        window.open(browser.runtime.getURL(`offline/offline.html?handoff=${handoffId}`), '_blank');

        // Disabled while fetching: the site's own disabled style greys it out,
        // and it can't be clicked twice.
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        const handoff = await fetchFullRendition(id, request, button.getAttribute(SRC_ATTR) ?? undefined);
        if (handoff.dataUrl) handoff.name = fileNameFor(button, id);
        await browser.storage.local.set({ [handoffKey(handoffId)]: handoff }).catch(() => {});
        button.disabled = false;
        button.removeAttribute('aria-busy');
    }, true);
}

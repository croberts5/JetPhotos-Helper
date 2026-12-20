// Passing a queued photo from the My Photos page to offline mode.
//
// The full-size image is only served to the signed-in user, so the content
// script (which has the JetPhotos session) fetches it and leaves it in
// extension storage under a one-off key; offline mode, opened with
// ?handoff=<id>, picks it up and deletes it.

export const HANDOFF_PREFIX = 'jpHelper.handoff.';

// Anything older than this is an abandoned hand-off (tab closed early, etc.).
export const HANDOFF_MAX_AGE_MS = 10 * 60 * 1000;

// JetPhotos adds a black credit bar to the bottom of the full rendition it
// serves for a queued photo: a fixed 19px, whatever the photo's size. Offline
// mode crops it off so it analyses exactly the photo that was uploaded.
export const QUEUE_CREDIT_BAR_PX = 19;

export interface Handoff {
    createdAt: number;
    // Pixels to crop off the bottom before analysing (the credit bar).
    cropBottom?: number;
    // Set on success: the JPEG as a data: URL, and a file name for it.
    dataUrl?: string;
    name?: string;
    // Set on failure instead.
    error?: 'fetch_failed' | 'too_small';
}

export function handoffKey(id: string): string {
    return HANDOFF_PREFIX + id;
}

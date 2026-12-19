import browser from 'webextension-polyfill';

// The user's choice in the popup's theme button: "system" (the default)
// follows the OS light/dark setting; "light" / "dark" force a theme.
export const THEME_PREF_KEY = 'jpHelper.theme';

export type ThemePref = 'system' | 'light' | 'dark';

// Order the popup button cycles through.
export const THEME_PREFS: readonly ThemePref[] = ['system', 'light', 'dark'];

function isThemePref(value: unknown): value is ThemePref {
    return value === 'system' || value === 'light' || value === 'dark';
}

// Forces light or dark with a class on <html>; "system" removes both so
// theme.css falls back to prefers-color-scheme.
export function applyTheme(pref: ThemePref): void {
    const root = document.documentElement;
    root.classList.toggle('dark', pref === 'dark');
    root.classList.toggle('light', pref === 'light');
}

export async function getThemePref(): Promise<ThemePref> {
    try {
        const stored = await browser.storage.local.get(THEME_PREF_KEY);
        const value = stored[THEME_PREF_KEY];
        return isThemePref(value) ? value : 'system';
    } catch {
        return 'system';
    }
}

export function setThemePref(pref: ThemePref): Promise<void> {
    return browser.storage.local.set({ [THEME_PREF_KEY]: pref });
}

// Applies the saved theme and keeps following it while the page is open, so
// changing it in the popup restyles an open About or offline mode tab too.
export async function initTheme(): Promise<void> {
    applyTheme(await getThemePref());

    browser.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !(THEME_PREF_KEY in changes)) return;
        const value = changes[THEME_PREF_KEY].newValue;
        applyTheme(isThemePref(value) ? value : 'system');
    });
}

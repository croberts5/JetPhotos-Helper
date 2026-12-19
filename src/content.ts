import browser from 'webextension-polyfill';

// Runs at document_start on every jetphotos.com page.

// Inject the page-world fetch hook as early as possible so it is in place
// before the upload page's Auto-Fill server action can fire.
const script = document.createElement('script');
script.src = browser.runtime.getURL('page-hook.js');
script.onload = () => script.remove();
(document.head || document.documentElement).appendChild(script);

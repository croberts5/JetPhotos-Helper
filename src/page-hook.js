/* JetPhotos Helper — page-world hook.

   jetphotos.com is a Next.js app. Auto-Fill is a React Server Action: the
   browser POSTs to /addphotos with a `next-action` header and a JSON body
   like [{"reg":"N766AN","icao":"KLAX"}], and the reply is an RSC stream
   (text/x-component) whose rows look like

     0:{"a":"$@1",...}
     1:{"fillAircraft":[...],"fillLocation":null,"regExists":false,...}

   This wraps window.fetch, picks out the row that carries `fillAircraft`, and
   forwards it with the request's reg/icao to the content script. Responses
   are read from a clone, so the page's own handling is untouched. */
(() => {
    if (window.__jphFetchHooked) return;
    window.__jphFetchHooked = true;

    const originalFetch = window.fetch;

    function headerValue(headers, name) {
        if (!headers) return null;
        if (headers instanceof Headers) return headers.get(name);
        if (Array.isArray(headers)) {
            const pair = headers.find(([k]) => String(k).toLowerCase() === name);
            return pair ? pair[1] : null;
        }
        for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === name) return headers[key];
        }
        return null;
    }

    // Pulls the first object row containing `key` out of an RSC text stream.
    function findRow(text, key) {
        for (const line of text.split('\n')) {
            const colon = line.indexOf(':');
            if (colon < 0) continue;
            const rest = line.slice(colon + 1);
            if (rest[0] !== '{' || !rest.includes(`"${key}"`)) continue;
            try {
                const obj = JSON.parse(rest);
                if (obj && typeof obj === 'object' && key in obj) return obj;
            } catch {
                /* not a JSON row */
            }
        }
        return null;
    }

    function parseRequest(body) {
        if (typeof body !== 'string') return null;
        try {
            const args = JSON.parse(body);
            const first = Array.isArray(args) ? args[0] : null;
            if (first && typeof first === 'object' && 'reg' in first) {
                return { reg: String(first.reg ?? ''), icao: String(first.icao ?? '') };
            }
        } catch {
            /* not JSON */
        }
        return null;
    }

    window.fetch = function (input, init) {
        const promise = originalFetch.apply(this, arguments);

        try {
            const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
            const action = headerValue(init?.headers ?? (input instanceof Request ? input.headers : null), 'next-action');
            const request = parseRequest(init?.body);

            if (method === 'POST' && action && request) {
                promise.then((res) => {
                    const type = res.headers.get('content-type') || '';
                    if (!type.includes('text/x-component')) return;
                    res.clone().text().then((text) => {
                        const result = findRow(text, 'fillAircraft');
                        if (!result) return;
                        window.postMessage({
                            source: 'JPH_PAGE_HOOK',
                            payload: { type: 'AUTOFILL_RESPONSE', request, result },
                        }, window.location.origin);
                    }).catch(() => {});
                }).catch(() => {});
            }
        } catch {
            /* never let the hook break the page's request */
        }

        return promise;
    };
})();

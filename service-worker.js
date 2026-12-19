const CACHE_VERSION = '2026.12.19.2';
const CACHE_NAME = `geniusmw-${CACHE_VERSION}`;
const CACHE_ASSETS = [
    '/',
    '/index.html',
    '/manifest.json',
    '/pages/msofi-ai.html',
    '/pages/login.html',
    '/pages/register.html',
    '/pages/profile.html',
    '/pages/payments.html',
    '/pages/support.html',
    '/pages/forgot-password.html',
    '/pages/reset-password.html',
    '/css/style.css?v=2026.12.19.2',
    '/js/app.js?v=2026.1.10',
    '/js/supabase.js',
    '/js/env.js',
    '/js/msofi-ai.js?v=2026.12.19.2',
    '/js/msofi-markup.mjs',
    '/js/gemini-stream.js',
    '/js/msofi-gateway.js?v=2026.12.10',
    '/js/login.js?v=2026.1.10',
    '/js/register.js?v=2026.1.10',
    '/js/profile.js?v=2.0.2',
    '/js/payments.js?v=2.0.2',
    '/js/support.js?v=2.0.2',
    '/js/forgot-password.js?v=2026.1.10',
    '/js/reset-password.js?v=2026.1.10',
    '/js/pwa-install.js?v=2026.1.8',
    '/js/version-check.js?v=2026.1.8',
    '/assets/Icon.png?v=2026.1.8',
    '/assets/Icon.png?v=2',
    '/assets/Logo.png?v=2026.1.8',
    '/assets/Logo.png?v=2',
    '/assets/Icon.png?v=2026.1.9'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(CACHE_ASSETS))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => Promise.all(
            keys.map((key) => {
                if (key !== CACHE_NAME) {
                    return caches.delete(key);
                }
                return null;
            })
        ))
    );
    self.clients.claim();
});

function isNavigationRequest(request) {
    return request.mode === 'navigate' || (request.method === 'GET' && request.headers.get('accept')?.includes('text/html'));
}

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;

    const requestUrl = new URL(event.request.url);
    const isVersionFile = requestUrl.pathname === '/version.json';
    const isServiceWorker = requestUrl.pathname.endsWith('/service-worker.js');

    if (isNavigationRequest(event.request) || isVersionFile || isServiceWorker) {
        event.respondWith(
            fetch(event.request)
                .then((response) => {
                    if (response && response.status === 200) {
                        const responseClone = response.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone));
                    }
                    return response;
                })
                .catch(() => caches.match(event.request).then((cached) => cached || caches.match('/index.html')))
        );
        return;
    }

    event.respondWith(
        caches.match(event.request).then((cached) => {
            if (cached) {
                return cached;
            }
            return fetch(event.request)
                .then((response) => {
                    if (!response || response.status !== 200 || response.type !== 'basic') {
                        return response;
                    }
                    const responseClone = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone));
                    return response;
                })
                .catch(() => caches.match('/index.html'));
        })
    );
});

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});

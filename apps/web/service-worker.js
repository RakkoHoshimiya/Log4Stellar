/**
 * Log4Stellar app-shell service worker (scope `/`).
 *
 * Caches ONLY public static assets selected by `pwa-policy.mjs`:
 *   - /static/build/*
 *   - /static/extensions/*
 *   - /static/resources/*
 *
 * Never cached: workbench HTML, /api/*, /static/mount/* (workspace files),
 * /sync/*, /git/*, /login, session responses, requests with Range or
 * Authorization headers, and opaque/no-cors responses. The worker does not
 * intercept navigation requests at all.
 *
 * Strategy is network-first with a cache fallback: online loads always see the
 * current build output (so a deploy is picked up without bumping the cache
 * version), and offline static requests fall back to the last good copy.
 */
import { PWA_CACHE_NAME, PWA_CACHE_PREFIX, isCacheableRequest } from './pwa-policy.mjs';

function isStorableResponse(response) {
	return Boolean(response)
		&& response.status === 200
		&& response.ok
		&& response.type === 'basic'
		&& !response.headers.has('set-cookie')
		&& !/\bno-store\b/i.test(response.headers.get('cache-control') ?? '');
}

async function networkFirst(request) {
	const cache = await caches.open(PWA_CACHE_NAME);
	try {
		const response = await fetch(request);
		if (isStorableResponse(response)) {
			// A quota error must not break the live response, but the write is
			// awaited so the worker is not terminated before it lands.
			await cache.put(request, response.clone()).catch(() => {});
		}
		return response;
	} catch (error) {
		const cached = await cache.match(request);
		if (cached) {
			return cached;
		}
		throw error;
	}
}

self.addEventListener('install', event => {
	// Nothing is precached: no HTML, user content or API response is known
	// before a page runs. Activate the new worker immediately.
	event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
	event.waitUntil((async () => {
		const keys = await caches.keys();
		await Promise.all(keys
			.filter(key => key.startsWith(PWA_CACHE_PREFIX) && key !== PWA_CACHE_NAME)
			.map(key => caches.delete(key)));
		await self.clients.claim();
	})());
});

self.addEventListener('fetch', event => {
	const request = event.request;
	if (!isCacheableRequest(request, self.location.origin)) {
		return;
	}
	event.respondWith(networkFirst(request));
});

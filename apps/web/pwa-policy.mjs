/**
 * Pure policy for the Log4Stellar PWA service worker and the workbench HTML
 * metadata injected by the auth gateway.
 *
 * This module is shared by the browser service worker (`service-worker.js`),
 * the Node auth gateway and the unit tests, so the "what may be cached" rule
 * lives in one place.
 *
 * Only public, immutable-ish application assets are cacheable. User content
 * (`/static/mount/*`), APIs, sessions, login pages, sync/git routes and the
 * workbench HTML itself are never matched by the allowlist below.
 */

export const PWA_CACHE_PREFIX = 'log4stellar-pwa-';
export const PWA_CACHE_NAME = PWA_CACHE_PREFIX + 'static-v1';

/** Static asset route families that carry no user data. */
export const PWA_CACHEABLE_PREFIXES = Object.freeze([
	'/static/build/',
	'/static/extensions/',
	'/static/resources/',
]);

/**
 * Returns true for a pathname under one of the static asset prefixes.
 *
 * Percent-encoded paths are rejected so an encoded traversal such as
 * `/static/build/%2e%2e/static/mount/secret` can never be mistaken for a
 * static asset, even before the HTTP server decodes the path. The URL parser
 * already removes literal `.`/`..` segments, but the explicit segment check
 * keeps this function safe when called with a raw pathname.
 */
export function isCacheableAssetPath(pathname) {
	if (typeof pathname !== 'string' || !pathname.startsWith('/')) {
		return false;
	}
	if (pathname.includes('%') || pathname.includes('\\') || pathname.includes('\0')) {
		return false;
	}
	if (!PWA_CACHEABLE_PREFIXES.some(prefix => pathname.startsWith(prefix))) {
		return false;
	}
	const segments = pathname.split('/').slice(1);
	return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Same-origin, http(s) URL check followed by the pathname allowlist.
 * Query strings are allowed (the cache key is the full request URL); the
 * static route itself decides whether a query selects a public asset.
 */
export function isCacheableAssetUrl(urlString, expectedOrigin) {
	let url;
	try {
		url = new URL(urlString);
	} catch {
		return false;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		return false;
	}
	if (url.username || url.password) {
		return false;
	}
	if (expectedOrigin !== undefined) {
		let origin;
		try {
			origin = new URL(expectedOrigin).origin;
		} catch {
			return false;
		}
		if (url.origin !== origin) {
			return false;
		}
	}
	return isCacheableAssetPath(url.pathname);
}

/**
 * Request-level guard for the service worker. `request` only needs the shape
 * of a Fetch `Request` (`method`, `mode`, `destination`, `cache`, `url` and a
 * `headers.has` lookup), so this stays pure and testable outside a browser.
 */
export function isCacheableRequest(request, expectedOrigin) {
	if (!request || request.method !== 'GET') {
		return false;
	}
	// A navigation is HTML (login, workbench, account pages). Never intercept it.
	if (request.mode === 'navigate' || request.destination === 'document') {
		return false;
	}
	// Opaque responses cannot be inspected or safely cached.
	if (request.mode === 'no-cors') {
		return false;
	}
	// Range and credential-bearing requests are not static asset fetches.
	if (request.headers.has('range') || request.headers.has('authorization')) {
		return false;
	}
	if (request.cache === 'no-store') {
		return false;
	}
	return isCacheableAssetUrl(request.url, expectedOrigin);
}

export const PWA_CLIENT_TAG = '<script type="module" id="log4stellar-pwa-client" src="/pwa-client.js"></script>';
export const PWA_MANIFEST_LINK = '<link rel="manifest" href="/manifest.json">';
export const PWA_APPLE_TITLE = '<meta name="apple-mobile-web-app-title" content="Log4Stellar">';
export const PWA_APPLE_TOUCH_ICON = '<link rel="apple-touch-icon" sizes="192x192" href="/code-192.png">';
export const PWA_THEME_COLOR = '<meta name="theme-color" content="#12224f">';

function replaceOrInsertHeadTag(html, pattern, replacement) {
	if (pattern.test(html)) {
		return html.replace(pattern, replacement);
	}
	return html.replace(/<\/head>/i, `\t\t${replacement}\n\t</head>`);
}

/**
 * Applies the branded Log4Stellar metadata and the registration client to a
 * workbench HTML document. The client is the only executable addition; it is
 * a same-origin module that registers `/service-worker.js` with scope `/`.
 *
 * Every transformation is idempotent, and the function returns the input
 * untouched when it is not a string.
 */
export function injectPwaShell(html) {
	if (typeof html !== 'string') {
		return html;
	}
	let result = html;
	result = replaceOrInsertHeadTag(
		result,
		/<meta\s+name=["']apple-mobile-web-app-title["'][^>]*>/i,
		PWA_APPLE_TITLE,
	);
	result = replaceOrInsertHeadTag(
		result,
		/<link\b[^>]*\brel=["']manifest["'][^>]*>/i,
		PWA_MANIFEST_LINK,
	);
	result = replaceOrInsertHeadTag(
		result,
		/<link\b[^>]*\brel=["']apple-touch-icon["'][^>]*>/i,
		PWA_APPLE_TOUCH_ICON,
	);
	result = replaceOrInsertHeadTag(
		result,
		/<meta\s+name=["']theme-color["'][^>]*>/i,
		PWA_THEME_COLOR,
	);
	result = replaceOrInsertHeadTag(
		result,
		/<link\b[^>]*\brel=["']icon["'][^>]*>/i,
		'<link rel="icon" href="/favicon.ico" type="image/x-icon" />',
	);
	if (!result.includes('src="/pwa-client.js"')) {
		if (/<\/body>/i.test(result)) {
			result = result.replace(/<\/body>/i, `\t\t${PWA_CLIENT_TAG}\n\t</body>`);
		} else {
			result += PWA_CLIENT_TAG;
		}
	}
	return result;
}

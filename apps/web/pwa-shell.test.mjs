import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { authGateway } from './auth-gateway.mjs';
import {
	PWA_CACHE_NAME,
	PWA_CACHE_PREFIX,
	injectPwaShell,
	isCacheableAssetPath,
	isCacheableAssetUrl,
	isCacheableRequest,
} from './pwa-policy.mjs';

const origin = new URL('https://workspace.invalid');
const manifestUrl = new URL('../../resources/server/manifest.json', import.meta.url);
const workbenchHtmlUrl = new URL('../../src/vs/code/browser/workbench/workbench.html', import.meta.url);

function request(url, { method = 'GET', mode = 'cors', destination = '', headers = {}, cache = 'default' } = {}) {
	const normalized = new Headers();
	for (const [name, value] of Object.entries(headers)) {
		normalized.set(name, value);
	}
	return { url, method, mode, destination, cache, headers: normalized };
}

test('cacheable asset classification allows only public static route families', () => {
	const allowed = [
		'https://workspace.invalid/static/build/out/vs/editor/editor.main.js',
		'https://workspace.invalid/static/build/resources/server/manifest.json',
		'https://workspace.invalid/static/build/out/nls.messages.js?v=1',
		'https://workspace.invalid/static/extensions/0/media/index.js',
		'https://workspace.invalid/static/resources/logo.png',
	];
	for (const url of allowed) {
		assert.equal(isCacheableAssetUrl(url, origin), true, 'should cache ' + url);
		assert.equal(isCacheableAssetPath(new URL(url).pathname), true, 'path for ' + url);
		assert.equal(isCacheableRequest(request(url), origin), true, 'request for ' + url);
	}

	const deniedUrls = [
		'/',
		'/index.html',
		'/login',
		'/api/session',
		'/api/auth/get-session',
		'/api/offline-editing/offline-client.js',
		'/static/mount/note.md',
		'/static/mount/secret.txt?download=1',
		'/static/build/',
		'/static/build/../static/mount/note.md',
		'/static/build/%2e%2e/static/mount/note.md',
		'/static/build/out%2f..%2f..%2fmount%2fnote.md',
		'/static/build//out/main.js',
		'/static/extensions/../mount/note.md',
		'/static/resources/../mount/note.md',
		'/sync/v1/snapshot',
		'/git/v1/status',
		'/account/security',
		'/account/tenants',
		'/pwa-client.js',
		'/service-worker.js',
		'/manifest.json',
		'/code-192.png',
		'/favicon.ico',
		'/static/sources/out/main.js',
		'/static/devextensions/package.json',
	];
	for (const path of deniedUrls) {
		const url = 'https://workspace.invalid' + path;
		assert.equal(isCacheableAssetUrl(url, origin), false, 'must not cache ' + path);
	}

	assert.equal(isCacheableAssetUrl('https://evil.invalid/static/build/out/a.js', origin), false, 'cross-origin');
	assert.equal(isCacheableAssetUrl('file:///static/build/a.js', origin), false, 'non-http scheme');
	assert.equal(isCacheableAssetUrl('https://user:pass@workspace.invalid/static/build/a.js', origin), false, 'credentials in URL');
	assert.equal(isCacheableAssetUrl('not a url', origin), false, 'invalid URL');
});

test('request guard excludes navigation, opaque, range, credentialed and no-store requests', () => {
	const asset = 'https://workspace.invalid/static/build/out/vs/workbench/workbench.web.main.js';
	assert.equal(isCacheableRequest(request(asset), origin), true);
	assert.equal(isCacheableRequest(request(asset, { method: 'POST' }), origin), false);
	assert.equal(isCacheableRequest(request(asset, { mode: 'navigate', destination: 'document' }), origin), false);
	assert.equal(isCacheableRequest(request(asset, { mode: 'no-cors' }), origin), false);
	assert.equal(isCacheableRequest(request(asset, { headers: { Range: 'bytes=0-99' } }), origin), false);
	assert.equal(isCacheableRequest(request(asset, { headers: { Authorization: 'Bearer token' } }), origin), false);
	assert.equal(isCacheableRequest(request(asset, { cache: 'no-store' }), origin), false);
	assert.equal(isCacheableRequest(request(asset, { headers: { Cookie: 'session=secret' } }), origin), true);
	assert.equal(isCacheableRequest(request('https://workspace.invalid/api/session'), origin), false);
});

test('branded manifest uses the Log4Stellar identity and matching PNG dimensions', async () => {
	const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
	assert.equal(manifest.name, 'Log4Stellar');
	assert.equal(manifest.short_name, 'Log4Stellar');
	assert.equal(manifest.start_url, '/');
	assert.equal(manifest.scope, '/');
	assert.equal(manifest.display, 'standalone');
	assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
	assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
	assert.doesNotMatch(JSON.stringify(manifest), /Code - OSS|code-oss/i);

	const sizes = new Set(manifest.icons.filter(icon => icon.type === 'image/png').map(icon => icon.sizes));
	assert.ok(sizes.has('192x192'), '192 icon');
	assert.ok(sizes.has('512x512'), '512 icon');
	for (const icon of manifest.icons) {
		const bytes = await readFile(new URL(icon.src, manifestUrl));
		assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', icon.src + ' is a PNG');
		assert.equal(bytes.readUInt32BE(16) + 'x' + bytes.readUInt32BE(20), icon.sizes, icon.src + ' dimensions');
	}
});

test('workbench template carries Log4Stellar apple metadata', async () => {
	const html = await readFile(workbenchHtmlUrl, 'utf8');
	assert.match(html, /<meta name="apple-mobile-web-app-title" content="Log4Stellar">/);
	assert.match(html, /rel="apple-touch-icon"[^>]*code-192\.png/);
	assert.match(html, /<meta name="theme-color" content="#12224f">/);
	assert.doesNotMatch(html, /apple-mobile-web-app-title" content="Code"/);
});

test('injected PWA shell is branded, keeps the session client and is idempotent', () => {
	const html = '<!DOCTYPE html><html><head>\n'
		+ '\t\t<meta name="apple-mobile-web-app-title" content="Code">\n'
		+ '\t\t<link rel="apple-touch-icon" href="https://workspace.invalid/static/build/code-192.png">\n'
		+ '\t\t<link rel="icon" href="https://workspace.invalid/static/build/favicon.ico" type="image/x-icon">\n'
		+ '\t\t<link rel="manifest" href="https://workspace.invalid/static/build/manifest.json">\n'
		+ '\t</head><body>\n'
		+ '\t\t<script type="module" id="log4stellar-session-client" data-account="AccountOne" src="/session-client.js"></script>\n'
		+ '\t</body></html>';
	const once = injectPwaShell(html);
	assert.equal(injectPwaShell(once), once, 'second injection is a no-op');
	assert.equal(once.match(/log4stellar-pwa-client/g)?.length, 1);
	assert.equal(once.match(/apple-mobile-web-app-title/g)?.length, 1);
	assert.match(once, /<meta name="apple-mobile-web-app-title" content="Log4Stellar">/);
	assert.match(once, /<link rel="manifest" href="\/manifest\.json">/);
	assert.match(once, /<link rel="apple-touch-icon" sizes="192x192" href="\/code-192\.png">/);
	assert.match(once, /<meta name="theme-color" content="#12224f">/);
	assert.match(once, /<link rel="icon" href="\/favicon\.ico" type="image\/x-icon" \/>/);
	assert.match(once, /<script type="module" id="log4stellar-pwa-client" src="\/pwa-client\.js"><\/script>/);
	assert.ok(once.indexOf('log4stellar-session-client') < once.indexOf('log4stellar-pwa-client'));
	// Non-string bodies are returned untouched.
	assert.equal(injectPwaShell(undefined), undefined);
	assert.equal(injectPwaShell(null), null);

	const minimal = '<html><head></head><body></body></html>';
	const parsed = injectPwaShell(minimal);
	assert.match(parsed, /apple-mobile-web-app-title" content="Log4Stellar"/);
	assert.match(parsed, /rel="manifest" href="\/manifest\.json"/);
	assert.match(parsed, /src="\/pwa-client\.js"/);
});

test('service worker and registration client keep the static-only contract', async () => {
	const workerSource = await readFile(new URL('./service-worker.js', import.meta.url), 'utf8');
	assert.match(workerSource, /from '\.\/pwa-policy\.mjs'/);
	assert.match(workerSource, /isCacheableRequest\(request, self\.location\.origin\)/);
	assert.match(workerSource, /PWA_CACHE_PREFIX/);
	assert.match(workerSource, /caches\.delete/);
	assert.match(workerSource, /response\.type === 'basic'/);
	assert.match(workerSource, /set-cookie/);
	assert.equal(PWA_CACHE_NAME.startsWith(PWA_CACHE_PREFIX), true);

	const clientSource = await readFile(new URL('./pwa-client.js', import.meta.url), 'utf8');
	assert.match(clientSource, /navigator\.serviceWorker\.register\('\/service-worker\.js', \{ scope: '\/', type: 'module' \}\)/);
});

function context(path, { method = 'GET' } = {}) {
	const headers = new Headers();
	const ctx = {
		secure: true,
		host: origin.host,
		path,
		method,
		query: {},
		state: {},
		headers,
		req: { socket: { remoteAddress: '127.0.0.1' } },
		get: name => headers.get(name) ?? '',
		set: (name, value) => headers.set(name, value),
		is: expected => headers.get('content-type')?.startsWith(expected) ?? false,
	};
	return ctx;
}

function gateway({ session = { user: { id: 'AccountOne' }, session: { expiresAt: new Date(Date.now() + 100_000).toISOString() } }, onAuth } = {}) {
	return authGateway({
		auth: {
			handler: async () => {
				onAuth?.();
				return Response.json(session);
			},
		},
		origin,
		canReadWorkspace: () => true,
		matchesWorkspaceAccount: () => true,
		defaultWorkspaceId: () => 'log4stellar-main',
		workspacesOf: () => [],
		resolveRole: () => 3,
		workspaces: {},
	}, 1024, () => 'en');
}

test('PWA routes are served before the session gate', async () => {
	let authCalls = 0;
	const middleware = gateway({ onAuth: () => authCalls++ });

	const worker = context('/service-worker.js');
	await middleware(worker);
	assert.equal(worker.status ?? 200, 200);
	assert.equal(worker.type, 'js');
	assert.equal(worker.headers.get('service-worker-allowed'), '/');
	assert.equal(worker.headers.get('cache-control'), 'no-store');
	assert.match(worker.body, /pwa-policy\.mjs/);

	const client = context('/pwa-client.js');
	await middleware(client);
	assert.equal(client.status ?? 200, 200);
	assert.match(client.body, /serviceWorker\.register/);

	const policy = context('/pwa-policy.mjs');
	await middleware(policy);
	assert.equal(policy.status ?? 200, 200);
	assert.match(policy.body, /isCacheableAssetUrl/);

	const manifest = context('/manifest.json');
	await middleware(manifest);
	assert.equal(manifest.status ?? 200, 200);
	assert.equal(manifest.type, 'application/manifest+json');
	assert.equal(manifest.headers.get('cache-control'), 'no-cache');
	assert.equal(JSON.parse(manifest.body).name, 'Log4Stellar');

	for (const [path, type] of [['/code-192.png', 'image/png'], ['/code-512.png', 'image/png'], ['/favicon.ico', 'image/x-icon']]) {
		const icon = context(path);
		await middleware(icon);
		assert.equal(icon.status ?? 200, 200, path);
		assert.equal(icon.type, type, path);
		assert.equal(Buffer.isBuffer(icon.body), true, path);
	}
	assert.equal(authCalls, 0, 'PWA code and brand assets never consult the session');
});

test('workbench HTML gets branded metadata and the registration client after the gate', async () => {
	const middleware = gateway();
	const ctx = context('/');
	let rendered = false;
	await middleware(ctx, async () => {
		rendered = true;
		ctx.status = 200;
		ctx.body = '<!DOCTYPE html><html><head><meta name="apple-mobile-web-app-title" content="Code">'
			+ '<link rel="apple-touch-icon" href="https://workspace.invalid/static/build/code-192.png">'
			+ '<link rel="manifest" href="https://workspace.invalid/static/build/manifest.json">'
			+ '</head><body><script type="module" id="log4stellar-session-client" src="/session-client.js"></script></body></html>';
	});
	assert.equal(ctx.status, 200);
	assert.equal(rendered, true);
	assert.match(ctx.body, /<meta name="apple-mobile-web-app-title" content="Log4Stellar">/);
	assert.match(ctx.body, /<link rel="manifest" href="\/manifest\.json">/);
	assert.match(ctx.body, /<link rel="apple-touch-icon" sizes="192x192" href="\/code-192\.png">/);
	assert.match(ctx.body, /id="log4stellar-pwa-client" src="\/pwa-client\.js"/);
	assert.ok(ctx.body.indexOf('log4stellar-session-client') < ctx.body.indexOf('log4stellar-pwa-client'));
});

test('an unauthenticated workbench is redirected and never patched', async () => {
	const middleware = gateway({ session: null });
	const ctx = context('/');
	let rendered = false;
	await middleware(ctx, async () => { rendered = true; });
	assert.equal(rendered, false);
	assert.equal(ctx.status, 303);
	assert.equal(ctx.headers.get('location'), '/login');
	assert.equal(ctx.body, undefined);
});

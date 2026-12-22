#!/usr/bin/env node
// Small browser-matrix runner for web-e2e.browser.test.mjs.
//
// Usage (from anywhere, after installing Playwright at the repo root):
//   LOG4STELLAR_WEB_E2E_URL=https://host[:port] \
//   LOG4STELLAR_WEB_E2E_USER=... LOG4STELLAR_WEB_E2E_PASSWORD=... \
//   node apps/web/test-support/e2e-matrix.mjs [browser ...]
//
// Browsers: chromium (Playwright's bundled Chromium), chrome, msedge, firefox,
// webkit (the Playwright Safari engine). Aliases edge -> msedge and safari -> webkit.
// Default matrix: chrome,msedge. Override with CLI arguments or
// LOG4STELLAR_WEB_E2E_MATRIX=chromium,firefox,webkit.
//
// Browsers whose executable/channel is not installed are reported as "unavailable"
// instead of failing the matrix; the runner still exits non-zero when no browser ran.
// Set LOG4STELLAR_BROWSER_IT=1 here indirectly: the runner passes it to the test.

import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const testFile = resolve(here, '../web-e2e.browser.test.mjs');
const aliases = { edge: 'msedge', safari: 'webkit' };
const known = new Set(['chromium', 'chrome', 'msedge', 'firefox', 'webkit']);
const fromArgv = process.argv.slice(2);
const rawMatrix = fromArgv.length
	? fromArgv.join(',')
	: (process.env.LOG4STELLAR_WEB_E2E_MATRIX || 'chrome,msedge');
const matrix = [...new Set(rawMatrix.split(',').map(name => name.trim().toLowerCase()).filter(Boolean)
	.map(name => aliases[name] || name))];
const unknown = matrix.filter(name => !known.has(name));
if (!matrix.length || unknown.length) {
	console.error(`Unknown browser name(s): ${unknown.join(', ') || '<none>'} in "${rawMatrix}". Use: ${[...known].join(', ')}`);
	process.exit(2);
}
const missing = ['LOG4STELLAR_WEB_E2E_URL', 'LOG4STELLAR_WEB_E2E_USER', 'LOG4STELLAR_WEB_E2E_PASSWORD']
	.filter(name => !process.env[name]);
if (missing.length) {
	console.error(`Set ${missing.join(', ')} before running the browser matrix. See apps/web/docs/web-e2e.md.`);
	process.exit(2);
}

const playwright = await import(process.env.LOG4STELLAR_PLAYWRIGHT_MODULE || 'playwright');

function launchOptions(name) {
	if (name === 'chrome' || name === 'msedge') {
		return { channel: name, headless: true };
	}
	return { headless: true };
}

// A lightweight launch check keeps a missing channel (for example Edge on Linux)
// from looking like a product failure.
async function availability(name) {
	const kind = name === 'firefox' ? 'firefox' : name === 'webkit' ? 'webkit' : 'chromium';
	try {
		const browser = await playwright[kind].launch(launchOptions(name));
		await browser.close();
		return { available: true };
	} catch (error) {
		return { available: false, reason: error.message.split('\n')[0] };
	}
}

function runBrowser(name) {
	return new Promise(resolve => {
		console.log(`\n=== workbench browser smoke: ${name} ===`);
		const child = spawn(process.execPath, ['--test', '--test-reporter=spec', testFile], {
			stdio: 'inherit',
			env: {
				...process.env,
				LOG4STELLAR_BROWSER_IT: '1',
				LOG4STELLAR_WEB_E2E_BROWSER: name,
			},
		});
		child.on('error', error => {
			console.error(`Could not start the test process for ${name}: ${error.message}`);
			resolve(1);
		});
		child.on('exit', (code, signal) => {
			if (signal) {
				console.error(`${name}: test process killed by ${signal}`);
				resolve(1);
			} else {
				resolve(code ?? 1);
			}
		});
	});
}

const results = [];
const unavailable = [];
for (const name of matrix) {
	const status = await availability(name);
	if (!status.available) {
		unavailable.push({ name, reason: status.reason });
		console.log(`- ${name}: unavailable (${status.reason}) - skipped`);
		continue;
	}
	const code = await runBrowser(name);
	results.push({ name, code });
}

console.log('\n=== browser matrix summary ===');
for (const result of results) {
	console.log(`- ${result.name}: ${result.code === 0 ? 'passed' : `failed (exit ${result.code})`}`);
}
for (const entry of unavailable) {
	console.log(`- ${entry.name}: unavailable - ${entry.reason}`);
}
if (!results.length) {
	console.error('No browser in the matrix was available. Install one with "pnpm exec playwright install <chromium|firefox|webkit>" or choose chromium/chrome.');
	process.exit(1);
}
process.exit(results.some(result => result.code !== 0) ? 1 : 0);

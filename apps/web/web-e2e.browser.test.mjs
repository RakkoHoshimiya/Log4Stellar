import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Real-browser smoke test for the workbench main flow. It is deliberately skipped
// unless LOG4STELLAR_BROWSER_IT=1 and a workbench URL + disposable account are
// supplied, because the workbench is a separate deployable release.
//
// Required:
//   LOG4STELLAR_BROWSER_IT=1
//   LOG4STELLAR_WEB_E2E_URL=https://host[:port]   workbench origin
//   LOG4STELLAR_WEB_E2E_USER, LOG4STELLAR_WEB_E2E_PASSWORD
// Optional:
//   LOG4STELLAR_WEB_E2E_NOTE=Welcome.md           note at the workspace root
//   LOG4STELLAR_WEB_E2E_BROWSER=chromium|chrome|msedge|firefox|webkit
//   LOG4STELLAR_WEB_E2E_LOGOUT=1                  also exercise the Accounts -> Sign Out flow
//   LOG4STELLAR_WEB_E2E_LOCALE=en-US              browser locale (default en-US)
//   LOG4STELLAR_WEB_E2E_INSECURE_TLS=1            Chromium only: accept self-signed TLS
//   LOG4STELLAR_WEB_E2E_HOST_RESOLVER_RULES="MAP *.127.0.0.1.sslip.io 127.0.0.1"
//   LOG4STELLAR_WEB_E2E_HEADED=1
//   LOG4STELLAR_WEB_E2E_ARTIFACTS=/some/tmp/dir  keep failure screenshots there
//   LOG4STELLAR_PLAYWRIGHT_MODULE=<module>        alternate Playwright install
//
// The markdown preview lives in a webview iframe on a wildcard host derived from
// LOG4STELLAR_WEBVIEW_HOST, so the test browser must be able to resolve that host
// and trust the deployment certificate. See docs/web-e2e.md for setup and the
// browser matrix runner (test-support/e2e-matrix.mjs).
//
// The flow appends a unique marker to the selected note, so point it at a
// disposable workspace (or a dedicated note) instead of real user content.

const enabled = process.env.LOG4STELLAR_BROWSER_IT === '1';
const baseUrl = process.env.LOG4STELLAR_WEB_E2E_URL?.trim();
const username = process.env.LOG4STELLAR_WEB_E2E_USER;
const password = process.env.LOG4STELLAR_WEB_E2E_PASSWORD;
const noteSetting = process.env.LOG4STELLAR_WEB_E2E_NOTE?.trim();

// The reason is explicit so the CI skip check can prove this suite was deliberately
// skipped instead of silently absent.
const skipReason = !enabled
	? 'set LOG4STELLAR_BROWSER_IT=1 to run the browser integration tests'
	: !baseUrl || !username || !password
		? 'set LOG4STELLAR_WEB_E2E_URL, LOG4STELLAR_WEB_E2E_USER and LOG4STELLAR_WEB_E2E_PASSWORD to run the workbench browser smoke test'
		: false;

const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';

function browserTarget() {
	const requested = (process.env.LOG4STELLAR_WEB_E2E_BROWSER || 'chromium').toLowerCase();
	switch (requested) {
		case 'chromium': return { kind: 'chromium' };
		case 'chrome': return { kind: 'chromium', channel: 'chrome' };
		case 'msedge':
		case 'edge': return { kind: 'chromium', channel: 'msedge' };
		case 'firefox': return { kind: 'firefox' };
		case 'webkit':
		case 'safari': return { kind: 'webkit' };
		default:
			throw new Error(`Unsupported LOG4STELLAR_WEB_E2E_BROWSER=${requested}; use chromium, chrome, msedge, firefox or webkit`);
	}
}

function isWorkspaceWrite(response) {
	if (response.request().method() !== 'PUT') {
		return false;
	}
	try {
		return new URL(response.url()).pathname.startsWith('/static/mount/') && response.ok();
	} catch {
		return false;
	}
}

async function waitForWorkbench(page) {
	await page.locator('.monaco-workbench').waitFor({ state: 'visible', timeout: 60_000 });
	const tree = page.getByRole('tree', { name: 'Files Explorer' });
	try {
		await tree.waitFor({ state: 'visible', timeout: 15_000 });
	} catch (error) {
		// A fresh context starts with the default layout, but a deployment may remember
		// a collapsed primary sidebar. Toggle it once and retry before giving up.
		await page.keyboard.press(`${modifier}+b`);
		await tree.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => { throw error; });
	}
	return tree;
}

async function openNote(page, tree, requested) {
	const item = requested
		? tree.getByRole('treeitem', { name: requested, exact: true })
		: tree.getByRole('treeitem', { name: /\.(md|markdown)$/i }).first();
	await item.waitFor({ state: 'visible', timeout: 30_000 });
	const label = requested
		|| ((await item.getAttribute('aria-label')) ?? (await item.innerText())).trim();
	await item.click();
	const tabTitle = label.replace(/\.(md|markdown)$/i, '');
	await page.locator('.tabs-container .tab.active').filter({ hasText: tabTitle }).waitFor({ timeout: 15_000 });
	return label;
}

// The preview is a webview iframe; the source view is a Monaco editor. Poll for
// either one so the caller can tell which association the deployment picked and
// fail with an explicit reason instead of a generic locator timeout.
async function readNoteView(page, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const previewText = await page.frameLocator('iframe.webview').frameLocator('#active-frame').locator('body')
			.innerText({ timeout: 400 }).catch(() => '');
		if (previewText.trim()) {
			return { mode: 'preview', text: previewText };
		}
		const sourceText = await page.locator('.monaco-editor:visible .view-lines').last()
			.innerText({ timeout: 400 }).catch(() => '');
		if (sourceText.trim()) {
			return { mode: 'source', text: sourceText };
		}
		await page.waitForTimeout(250);
	}
	return { mode: 'none', text: '' };
}

async function runPaletteCommand(page, query, optionPattern) {
	await page.keyboard.press('F1');
	const input = page.locator('.quick-input-widget input:visible').last();
	await input.waitFor({ state: 'visible', timeout: 10_000 });
	await input.fill('>' + query);
	const option = page.locator('.quick-input-widget .monaco-list-row:visible')
		.filter({ hasText: optionPattern }).first();
	await option.waitFor({ state: 'visible', timeout: 10_000 });
	await option.click();
}

async function trySourceEditor(page, timeoutMs) {
	const editor = page.locator('.monaco-editor:visible').first();
	try {
		await editor.waitFor({ state: 'visible', timeout: timeoutMs });
		await page.locator('.monaco-editor:visible .view-lines').last().waitFor({ state: 'visible', timeout: 5_000 });
		return true;
	} catch {
		return false;
	}
}

async function ensurePreviewMode(page) {
	// Source view: the title action "Open as Preview" is one click. Fall back to the
	// matching command in the command palette.
	const oneClick = page.getByRole('button', { name: /^(Reopen as Preview|Open as Preview)$/i }).first();
	if (await oneClick.isVisible().catch(() => false)) {
		await oneClick.click().catch(() => {});
		if ((await readNoteView(page, 5_000)).mode === 'preview') {
			return 'one-click title action';
		}
	}
	await runPaletteCommand(page, 'Open as Preview', /^(Markdown: )?(Open|Reopen) as Preview$/i);
	return 'command palette';
}

async function switchToSource(page) {
	// Preview view: the title action "Reopen as source file" (or "Open Source File"
	// for the webview panel preview) is one click. Fall back to the command palette,
	// then to the Markdown "Toggle Preview" keybinding if the UI is not in English.
	const oneClick = page.getByRole('button', { name: /^(Reopen as source file|Open Source File)$/i }).first();
	if (await oneClick.isVisible().catch(() => false)) {
		await oneClick.click().catch(() => {});
		if (await trySourceEditor(page, 8_000)) {
			return 'one-click title action';
		}
	}
	try {
		await runPaletteCommand(page, 'Reopen as source file', /^(Markdown: )?(Reopen as source file|Open Source File)$/i);
		if (await trySourceEditor(page, 15_000)) {
			return 'command palette';
		}
	} catch {
		// The palette labels are localized; the keybinding below does not depend on
		// the UI language.
	}
	await page.keyboard.press(process.platform === 'darwin' ? 'Shift+Meta+V' : 'Shift+Control+V');
	if (await trySourceEditor(page, 15_000)) {
		return 'Markdown toggle-preview keybinding';
	}
	throw new Error('Could not switch the markdown note into edit mode (no source editor became visible)');
}

async function collectDiagnostics(page, errors, artifacts, screenshot, stage) {
	const safe = async (fn, fallback) => {
		try {
			return await fn();
		} catch {
			return fallback;
		}
	};
	const tabs = await safe(() => page.locator('.tabs-container .tab').allInnerTexts(), []);
	const alerts = await safe(() => page.getByRole('alert').allInnerTexts(), []);
	const explorer = await safe(() => page.locator('.explorer-viewlet').innerText({ timeout: 2_000 }), '');
	const frames = page.frames().map(frame => frame.url() || '<empty>').map(url => url.slice(0, 200));
	return [
		`stage: ${stage}`,
		`url: ${page.url()}`,
		`title: ${await safe(() => page.title(), '<unavailable>')}`,
		`tabs: ${JSON.stringify(tabs)}`,
		`alerts: ${JSON.stringify(alerts)}`,
		`explorer: ${JSON.stringify(explorer.slice(0, 400))}`,
		`frames: ${JSON.stringify(frames)}`,
		`page errors: ${JSON.stringify(errors.slice(-10))}`,
		`screenshot: ${screenshot ?? 'not captured'}`,
		`artifacts: ${artifacts}`,
	].join('\n');
}

test('workbench browser smoke: open markdown preview, edit and save, reload and confirm persistence', { skip: skipReason, timeout: 180_000 }, async testContext => {
	const base = new URL(baseUrl);
	const note = message => testContext.diagnostic(`[web-e2e] ${message}`);
	const requestedArtifacts = process.env.LOG4STELLAR_WEB_E2E_ARTIFACTS;
	const artifacts = requestedArtifacts || await mkdtemp(join(tmpdir(), 'l4s-web-e2e-'));
	const ownsArtifacts = !requestedArtifacts;
	const errors = [];
	let stage = 'start';
	let browser;
	let page;
	let passed = false;

	try {
		const target = browserTarget();
		const playwright = await import(process.env.LOG4STELLAR_PLAYWRIGHT_MODULE || 'playwright');
		const launcher = playwright[target.kind];
		assert.ok(launcher, `Playwright module has no ${target.kind} browser type`);

		const args = [];
		if (target.kind === 'chromium') {
			if (process.env.LOG4STELLAR_WEB_E2E_INSECURE_TLS === '1') {
				args.push('--ignore-certificate-errors');
			}
			const resolverRules = process.env.LOG4STELLAR_WEB_E2E_HOST_RESOLVER_RULES?.trim();
			if (resolverRules) {
				args.push(`--host-resolver-rules=${resolverRules}`);
			}
		}
		stage = `launch ${process.env.LOG4STELLAR_WEB_E2E_BROWSER || 'chromium'}`;
		try {
			browser = await launcher.launch({
				headless: process.env.LOG4STELLAR_WEB_E2E_HEADED !== '1',
				channel: target.channel,
				args,
			});
		} catch (error) {
			if (/Executable doesn't exist|is not found|Failed to launch/i.test(error.message)) {
				throw new Error(`${error.message}\nInstall ${process.env.LOG4STELLAR_WEB_E2E_BROWSER || 'chromium'} with "pnpm exec playwright install" or choose another LOG4STELLAR_WEB_E2E_BROWSER.`, { cause: error });
			}
			throw error;
		}
		const context = await browser.newContext({
			ignoreHTTPSErrors: true,
			locale: process.env.LOG4STELLAR_WEB_E2E_LOCALE || 'en-US',
			viewport: { width: 1440, height: 900 },
		});
		page = await context.newPage();
		page.setDefaultTimeout(20_000);
		page.setDefaultNavigationTimeout(60_000);
		page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
		page.on('console', message => {
			if (message.type() === 'error') {
				errors.push(`console: ${message.text()}`);
			}
		});

		// 1. Login page -> sign in.
		stage = 'load login page';
		note(`goto ${new URL('/login', base.origin)}`);
		await page.goto(new URL('/login', base.origin).toString(), { waitUntil: 'domcontentloaded' });
		const loginForm = page.locator('form').filter({ has: page.locator('input[name=username]') }).first();
		await loginForm.locator('input[name=username]').waitFor({ state: 'visible', timeout: 20_000 });

		stage = 'sign in';
		note(`sign in as ${username}`);
		await loginForm.locator('input[name=username]').fill(username);
		await loginForm.locator('input[name=password]').fill(password);
		const authenticated = page.waitForURL(url => url.origin === base.origin && url.pathname === '/', { timeout: 60_000 });
		await loginForm.locator('button[type=submit]').click();
		try {
			await authenticated;
		} catch (error) {
			const alert = await page.getByRole('alert').allInnerTexts().catch(() => []);
			const heading = await page.getByRole('heading', { level: 1 }).allInnerTexts().catch(() => []);
			const mfa = heading.some(text => /two-step|verification/i.test(text));
			throw new Error(`Sign-in did not reach the workbench (url=${page.url()}, heading=${JSON.stringify(heading)}, alerts=${JSON.stringify(alert)})${mfa ? '; this account requires two-step verification, which this smoke test does not automate' : '; check LOG4STELLAR_WEB_E2E_USER / LOG4STELLAR_WEB_E2E_PASSWORD and the workspace membership'}`, { cause: error });
		}

		// 2. Wait for the workbench explorer, then open a markdown note.
		stage = 'wait for workbench';
		note('waiting for the Files Explorer');
		let tree = await waitForWorkbench(page);
		stage = 'open markdown note';
		const noteLabel = await openNote(page, tree, noteSetting);
		note(`opened ${noteLabel}`);

		// 3. Confirm the note renders in the Markdown preview. Deployments normally open
		//    Markdown notes in the preview; if this one opened as source, switch once.
		stage = 'confirm markdown preview';
		let rendered = await readNoteView(page, 30_000);
		if (rendered.mode === 'source') {
			const how = await ensurePreviewMode(page);
			note(`note opened as source; switched to preview via ${how}`);
			rendered = await readNoteView(page, 30_000);
		}
		assert.equal(rendered.mode, 'preview', 'The markdown preview webview did not render. The preview iframe loads from the wildcard host configured by LOG4STELLAR_WEBVIEW_HOST: make sure that host resolves from the test browser and that its TLS certificate is trusted (for Chromium, LOG4STELLAR_WEB_E2E_INSECURE_TLS=1 accepts a self-signed certificate).');
		assert.ok(rendered.text.trim().length > 0, 'The markdown preview rendered without any text');
		note(`preview rendered (${rendered.text.trim().length} chars)`);

		// 4. Switch to edit mode through the one-click editor action, with fallbacks.
		stage = 'switch to edit mode';
		const editHow = await switchToSource(page);
		note(`edit mode via ${editHow}`);
		await trySourceEditor(page, 15_000);

		// 5. Type a unique marker at the end of the note. Register the save watcher
		//    before typing so either the autosave path or Ctrl/Cmd+S satisfies it.
		stage = 'type and save';
		const marker = `l4s-e2e-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
		const viewLines = page.locator('.monaco-editor:visible .view-lines').last();
		await viewLines.waitFor({ state: 'visible', timeout: 10_000 });
		await viewLines.click();
		await page.keyboard.press(`${modifier}+End`);
		const saved = page.waitForResponse(isWorkspaceWrite, { timeout: 45_000 });
		await page.keyboard.type(`\n\n${marker}\n`);
		await page.locator('.monaco-editor:visible .view-lines').filter({ hasText: marker }).first()
			.waitFor({ state: 'visible', timeout: 15_000 });
		await page.keyboard.press(`${modifier}+S`);
		const saveResponse = await saved;
		note(`save confirmed by ${saveResponse.request().method()} ${new URL(saveResponse.url()).pathname} (${saveResponse.status()})`);

		// 6. Reload the workbench (open editors are not restored in a fresh web
		//    context), reopen the same note, and confirm the marker came back from
		//    the server rather than from the editor buffer.
		stage = 'reload and confirm persistence';
		await page.reload({ waitUntil: 'domcontentloaded' });
		tree = await waitForWorkbench(page);
		const reopenedLabel = await openNote(page, tree, noteLabel);
		const afterReload = await readNoteView(page, 30_000);
		assert.notEqual(afterReload.mode, 'none', 'The note content did not render after reload');
		assert.ok(afterReload.text.includes(marker), `The marker ${marker} typed before reload was not present after reload (rendered in ${afterReload.mode} mode). The editor may have shown the text without the workspace write committing.`);
		note(`after reload ${reopenedLabel} contains the saved marker (${afterReload.mode} mode)`);

		// 7. Optionally exercise the sign-out UI.
		if (process.env.LOG4STELLAR_WEB_E2E_LOGOUT === '1') {
			stage = 'sign out';
			await page.getByRole('button', { name: 'Accounts', exact: true }).click();
			const signOut = page.getByRole('menuitem', { name: 'Sign Out', exact: true });
			await signOut.waitFor({ state: 'visible', timeout: 10_000 });
			await Promise.all([
				page.waitForURL(url => url.origin === base.origin && url.pathname === '/login', { timeout: 30_000 }),
				signOut.click(),
			]);
			await page.locator('form input[name=username]').waitFor({ state: 'visible', timeout: 15_000 });
			note('signed out through Accounts -> Sign Out');
		}

		passed = true;
	} catch (error) {
		let diagnosticText = '';
		if (page && !page.isClosed()) {
			const screenshot = join(artifacts, `failure-${Date.now()}.png`);
			await page.screenshot({ path: screenshot, fullPage: true, timeout: 10_000 }).catch(() => {});
			diagnosticText = await collectDiagnostics(page, errors, artifacts, screenshot, stage);
		} else {
			diagnosticText = [`stage: ${stage}`, `page errors: ${JSON.stringify(errors.slice(-10))}`, `artifacts: ${artifacts}`].join('\n');
		}
		throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- web-e2e diagnostics ---\n${diagnosticText}`, { cause: error });
	} finally {
		await browser?.close().catch(() => {});
		if (passed && ownsArtifacts) {
			await rm(artifacts, { recursive: true, force: true }).catch(() => {});
		} else if (!passed) {
			testContext.diagnostic(`[web-e2e] failure artifacts kept at ${artifacts}`);
		}
	}
});

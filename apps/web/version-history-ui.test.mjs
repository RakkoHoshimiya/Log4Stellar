import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

// Loads the web workspace extension in a VM with a recording `vscode` stub, so the
// version command and the preview version picker can be driven without a workbench.
// The point of these tests is the client half of the bounded history contract:
// the workbench must request a recent window and must surface the transient window
// to callers that ask for one.
const code = await readFile(new URL('./workspace-extension/extension.js', import.meta.url), 'utf8');
// Values created inside the VM context have that realm's prototypes; compare plain copies.
const plain = value => JSON.parse(JSON.stringify(value));

const uri = {
	scheme: 'vscode-test-web',
	authority: 'mount-Owner123.notes',
	path: '/docs/note.md',
	toString: () => 'vscode-test-web://mount-Owner123.notes/docs/note.md',
};

function sandbox({ fetchImpl, pickVersion } = {}) {
	const registered = new Map();
	const fetchCalls = [];
	const vscode = {
		env: { language: 'en', openExternal: async () => {} },
		Uri: {
			from: value => value,
			parse: value => value,
			joinPath: (base, ...parts) => ({ ...base, path: [base.path ?? '/', ...parts].join('/') }),
		},
		FileType: { File: 1, Directory: 2 },
		FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
		QuickPickItemKind: { Separator: -1 },
		FileSystemError: {
			FileNotFound: value => Object.assign(new Error('FileNotFound'), { name: 'FileNotFound', uri: value }),
			FileExists: value => Object.assign(new Error('FileExists'), { name: 'FileExists', uri: value }),
			NoPermissions: value => Object.assign(new Error('NoPermissions'), { name: 'NoPermissions', uri: value }),
			Unavailable: message => Object.assign(new Error('Unavailable'), { name: 'Unavailable', message }),
		},
		EventEmitter: class {
			constructor() { this.listeners = []; }
			get event() { return listener => { this.listeners.push(listener); return { dispose: () => {} }; }; }
			fire(value) { for (const listener of this.listeners) listener(value); }
			dispose() {}
		},
		CancellationTokenSource: class {
			constructor() {
				this.token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) };
			}
			cancel() {}
			dispose() {}
		},
		workspace: {
			workspaceFolders: [],
			registerFileSystemProvider: () => ({ dispose: () => {} }),
			registerFileSearchProvider: () => ({ dispose: () => {} }),
			registerTextSearchProvider: () => ({ dispose: () => {} }),
			onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
			fs: { writeFile: async () => {} },
		},
		commands: {
			registerCommand: (name, handler) => {
				registered.set(name, handler);
				return { dispose: () => {} };
			},
			executeCommand: async () => undefined,
		},
		extensions: { getExtension: () => undefined },
		window: {
			registerCustomEditorProvider: () => ({ dispose: () => {} }),
			showSaveDialog: async () => undefined,
			showQuickPick: async items => (typeof pickVersion === 'function' ? pickVersion(items) : undefined),
			showWarningMessage: async () => undefined,
			showInformationMessage: async () => undefined,
			showErrorMessage: async () => undefined,
		},
	};
	const module = { exports: {} };
	const baseFetch = fetchImpl ?? ((url) => {
		const target = new URL(String(url));
		if (target.searchParams.get('versions') === '1') {
			return new Response(JSON.stringify([{ id: 'current', createdAt: 2, size: 2, current: true, initial: false }]), {
				status: 200, headers: { 'content-type': 'application/json' },
			});
		}
		return new Response(JSON.stringify({ versionHistory: true, versionRestore: true, recycleBin: false }), {
			status: 200, headers: { 'content-type': 'application/json' },
		});
	});
	vm.runInNewContext(code, {
		require: () => vscode, module, URL, URLSearchParams, Headers, Response, AbortController,
		TextEncoder, TextDecoder, Blob: globalThis.Blob,
		fetch: async (url, init) => {
			fetchCalls.push({ url: String(url), init });
			return baseFetch(url, init);
		},
		console,
	});
	return {
		commands: registered,
		fetchCalls,
		exports: module.exports,
		activate: async () => {
			const context = {
				extensionUri: { toString: () => 'https://workspace.invalid/extensions/workspace-files' },
				subscriptions: [],
			};
			await module.exports.activate(context);
			return context;
		},
	};
}

function versionsUrl(call) {
	const url = new URL(call.url);
	assert.equal(url.pathname, '/static/mount/docs/note.md');
	assert.equal(url.searchParams.get('versions'), '1');
	return url;
}

test('the versions command keeps returning a plain array when no limit is requested', async () => {
	const box = sandbox();
	await box.activate();
	const versions = await box.commands.get('log4stellar.workspace.versions')(uri);
	assert.deepEqual(plain(versions), [{ id: 'current', createdAt: 2, size: 2, current: true, initial: false }]);
	const versionCall = box.fetchCalls.find(call => call.url.includes('versions=1'));
	assert.ok(versionCall, 'the command must fetch version history');
	const url = versionsUrl(versionCall);
	assert.equal(url.searchParams.has('limit'), false, 'no limit may be added for legacy callers');
});

test('a limited versions request forwards the window and reports truncation', async () => {
	const rows = [
		{ id: 'current', createdAt: 2, size: 2, current: true, initial: false },
		{ id: 'older', createdAt: 1, size: 1, current: false, initial: true },
	];
	const box = sandbox({
		fetchImpl: url => {
			const target = new URL(String(url));
			if (target.searchParams.get('versions') === '1') {
				return new Response(JSON.stringify(rows), {
					status: 200,
					headers: { 'content-type': 'application/json', 'X-Log4Stellar-Versions-Truncated': '1' },
				});
			}
			return new Response(JSON.stringify({ versionHistory: true }), {
				status: 200, headers: { 'content-type': 'application/json' },
			});
		},
	});
	await box.activate();
	const history = await box.commands.get('log4stellar.workspace.versions')(uri, 2);
	assert.deepEqual(plain(history), { versions: rows, truncated: true });
	const versionCall = box.fetchCalls.find(call => call.url.includes('versions=1'));
	const url = versionsUrl(versionCall);
	assert.equal(url.searchParams.get('limit'), '2');
});

test('a limited versions request without the truncation header is a complete history', async () => {
	const rows = [{ id: 'current', createdAt: 2, size: 2, current: true, initial: true }];
	const box = sandbox({
		fetchImpl: url => {
			const target = new URL(String(url));
			if (target.searchParams.get('versions') === '1') {
				return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response(JSON.stringify({ versionHistory: true }), { status: 200, headers: { 'content-type': 'application/json' } });
		},
	});
	await box.activate();
	const history = await box.commands.get('log4stellar.workspace.versions')(uri, 100);
	assert.deepEqual(plain(history), { versions: rows, truncated: false });
});

test('the Office preview version picker asks for a bounded history window', async () => {
	const requested = [];
	let officeRequests = 0;
	let offered;
	const provider = {
		async request(target, query) {
			requested.push(query);
			return {
				headers: new Headers({ 'X-Log4Stellar-Versions-Truncated': '1' }),
				json: async () => [
					{ id: 'current', createdAt: 2, size: 2, current: true, initial: false },
					{ id: 'older', createdAt: 1, size: 1, current: false, initial: true },
				],
			};
		},
		async requestOfficePreview() {
			officeRequests += 1;
			return { state: 'ready', id: 'p-1' };
		},
	};
	const box = sandbox({ pickVersion: items => { offered = items; return undefined; } });
	// Dismissing the quick pick ends the preview flow before any preview request is sent.
	const outcome = await box.exports.openOfficePreview(provider, uri, { chooseVersion: true });
	assert.equal(outcome, undefined);
	assert.deepEqual(plain(requested), [{ versions: '1', limit: '100' }]);
	assert.equal(officeRequests, 0);
	// A truncated list says so with a non-selectable separator row.
	assert.equal(offered.length, 3);
	assert.equal(offered[2].kind, -1);
	assert.match(offered[2].label, /most recent 100 versions/);
});

test('the version history panel requests the bounded window and shows the truncation notice', async () => {
	const panel = await readFile(
		new URL('../../extensions/markdown-language-features/src/documentHistory.ts', import.meta.url), 'utf8');
	assert.match(panel, /const versionHistoryWindow = 100;/);
	assert.match(panel, /resource, versionHistoryWindow\)/, 'the panel must pass its window to the versions command');
	assert.match(panel, /this\.#labels\.olderHidden/, 'the panel must render the truncation notice');
	assert.equal((panel.match(/olderHidden:/g) ?? []).length, 4, 'the notice must be localized in all four locales');
});

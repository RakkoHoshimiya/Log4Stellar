/**
 * The browser entry point for offline editing (docs/web-offline.md §5).
 *
 * Nothing else in the feature touches `window`, `document` or `fetch`: this module is
 * where the store, the coordinator and the banner are wired to a real page. Keeping that
 * wiring in one place is what lets every other file run unmodified in a Node test and
 * keeps a DOM assumption from leaking into replay logic.
 *
 * It is served at `/api/offline-editing/offline-client.js` and imported by the workbench
 * shell. The workbench reads `window.log4stellarOffline` after the import resolves.
 */

import {
	normalizeOfflineScope,
	offlineEnabled,
	opBlockReasons,
} from './offline-contract.js';
import { openOfflineStore } from './offline-store.js';
import {
	createLeaseManager,
	drainOutbox,
	verifyReplayScope,
} from './offline-coordinator.js';
import {
	documentStatus,
	readCachedDocument,
	writeOfflineDraft,
} from './offline-provider.js';
import {
	offlineBanner,
	outboxRows,
	renderOfflineBanner,
} from './offline-ui.js';

/**
 * The device id the sync API expects, stable across reloads of this browser.
 *
 * The *writer* id is a separate value and lives in `sessionStorage` (see
 * `writerIdentity`): sharing one id between tabs made the single-writer lease always
 * succeed, because each tab saw its own id as the current holder.
 */
function deviceId() {
	const key = 'log4stellar.offline.device';
	try {
		const existing = window.localStorage.getItem(key);
		if (existing) {
			return existing;
		}
		const created = 'tab-' + (globalThis.crypto?.randomUUID?.() ?? String(Math.random()).slice(2, 10));
		window.localStorage.setItem(key, created);
		return created;
	} catch {
		// A browser that refuses localStorage (private mode, disabled storage) still gets a
		// working session; only the device identity is weaker, and the server treats an
		// unfamiliar device as a new one anyway.
		return 'tab-unbound';
	}
}

/** One writer per tab: `sessionStorage` is not shared across tabs, by definition. */
function writerIdentity() {
	try {
		const key = 'log4stellar.offline.writer';
		const existing = window.sessionStorage.getItem(key);
		if (existing) {
			return existing;
		}
		const created = 'writer-' + (globalThis.crypto?.randomUUID?.() ?? String(Math.random()).slice(2, 10));
		window.sessionStorage.setItem(key, created);
		return created;
	} catch {
		return 'writer-' + (globalThis.crypto?.randomUUID?.() ?? String(Math.random()).slice(2, 10));
	}
}

/** Asks the server who we are. It is the only network call in this file. */
async function authenticate() {
	const response = await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' });
	if (!response.ok) {
		return { ok: false, status: response.status };
	}
	const body = await response.json();
	return {
		ok: true,
		origin: window.location.origin,
		accountId: body.accountId,
		// The session says which tenant this account is in; hard-coding `default` scoped
		// every draft to the wrong tenant in a managed deployment.
		tenantId: body.tenantId ?? 'default',
		workspaceId: body.workspaceId,
		expiresMs: Date.now() + (body.remainingMs ?? 0),
	};
}

/**
 * Uploads one operation with the SAME idempotency key it was enqueued with. The key is
 * the reason a lost response produces one version instead of two, so it is read from the
 * stored operation and never minted here.
 */
async function commit(operation) {
	const response = await fetch('/sync/v1/file', {
		method: 'PUT',
		cache: 'no-store',
		credentials: 'same-origin',
		headers: {
			'Content-Type': 'application/json',
			'X-Log4Stellar-Device': operation.deviceId ?? deviceId(),
			// Every sync write declares the workspace and the account it is made for; the
			// gateway compares both, and a request without them is refused.
			// The scope is only available to the controller, so `commit` receives it through
			// the operation that drained it (`operation.scope` set by the caller below).
			...(operation.scope?.workspaceId ? { 'X-Log4Stellar-Workspace': operation.scope.workspaceId } : {}),
			...(operation.scope?.accountId ? { 'X-Log4Stellar-Account': operation.scope.accountId } : {}),
			'Idempotency-Key': operation.idempotencyKey,
			...(operation.baseRevision ? { 'X-Log4Stellar-Base-Revision': operation.baseRevision } : {}),
		},
		body: JSON.stringify({ path: operation.path, text: operation.text, mode: operation.mode }),
	});
	const body = await response.json().catch(() => ({}));
	// The committed text is returned so the local base document can move with it; without
	// this the next reconnect replayed the same edit against a stale base.
	return { status: response.status, body, text: operation.text };
}

/**
 * Builds the offline controller for the current page. Returns `undefined` when offline
 * editing is not available (a shared browser, or no account), so the caller can simply
 * skip rendering instead of catching an exception on every keystroke.
 */
export async function createOfflineController({ root, sharedDevice = false, indexedDB = window.indexedDB } = {}) {
	const session = await authenticate();
	if (!session.ok) {
		return undefined;
	}
	const scope = normalizeOfflineScope({
		origin: session.origin,
		accountId: session.accountId,
		tenantId: session.tenantId,
		workspaceId: session.workspaceId,
		sharedDevice,
	});
	if (!offlineEnabled(scope)) {
		return undefined;
	}

	const store = await openOfflineStore({ scope, indexedDB });
	// A per-tab writer id: `deviceId()` lives in `localStorage`, which every tab shares, so
	// using it here meant two tabs always agreed they were the same writer and both drained
	// the same outbox.
	const lease = createLeaseManager({ store, writerId: writerIdentity() });

	async function refresh() {
		const [operations, scopeRecord, drafts] = await Promise.all([
			store.listOutbox(),
			store.readScopeRecord(),
			store.listDrafts(),
		]);
		const view = offlineBanner({ operations, scopeRecord, drafts, online: navigator.onLine });
		renderOfflineBanner(root, view);
		return view;
	}

	return Object.freeze({
		scope,
		store,
		refresh,
		async replay() {
			const summary = await drainOutbox({
				store,
				scope,
				authenticate,
				// The transport needs the scope for its workspace/account headers, and the
				// coordinator only forwards the operation, so it is attached here.
				commit: operation => commit({ ...operation, scope }),
				acquireLease: () => lease.acquire(),
				releaseLease: () => lease.release(),
			});
			await refresh();
			return summary;
		},
		async save(path, bytes, baseRevision) {
			const result = await writeOfflineDraft({ store, path, bytes, baseRevision, deviceId: deviceId() });
			await refresh();
			return result;
		},
		async open(path) {
			return readCachedDocument({ store, path });
		},
		async status(path) {
			return documentStatus({ store, path });
		},
		async exportAll() {
			return store.exportAllDrafts();
		},
		async verify() {
			return verifyReplayScope({ scope, authenticate });
		},
		rows(operations) {
			return outboxRows({ operations });
		},
		reasons: opBlockReasons,
		close() {
			store.close();
		},
	});
}

if (typeof window !== 'undefined') {
	window.log4stellarOffline = { createOfflineController };
}

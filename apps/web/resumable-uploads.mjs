import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Pool } from 'pg';
import { normalizeWorkspacePath, WorkspaceError } from './workspace-contract.mjs';

export const uploadApiPath = '/api/v1/uploads';
export const uploadPagePath = '/uploads';
const uploadIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ownerPattern = /^[0-9a-f]{64}$/;
const chunkSize = 8 * 1024 * 1024;
const expiresMs = 24 * 60 * 60 * 1000;
const maxPending = 2;
const lockClass = 0x4c345550;
const diskReserve = 256 * 1024 * 1024;
const fail = (status, code) => { throw new WorkspaceError(status, code); };

/**
 * True when a commit failure may have written a version anyway (or is unknown), so the
 * upload must stay `committing` and be retried with the same idempotency key. A 4xx
 * from request validation happened before any write, so it releases the lock.
 */
function isRetryableCommitFailure(error) {
	const status = Number(error?.status);
	return !Number.isInteger(status) || status >= 500;
}

async function readJsonBody(ctx) {
	if (!ctx.is('application/json')) fail(415, 'InvalidUpload');
	const chunks = [];
	let size = 0;
	for await (const chunk of ctx.req) {
		size += chunk.length;
		if (size > 16384) fail(413, 'InvalidUpload');
		chunks.push(chunk);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		return fail(400, 'InvalidUpload');
	}
}

async function assureSpace(directory, bytes) {
	const { bsize, bavail } = await statfs(directory);
	if (bsize * bavail < bytes + diskReserve) fail(507, 'UploadStorageFull');
}

async function readState(directory) {
	try {
		return JSON.parse(await readFile(join(directory, 'upload.json'), 'utf8'));
	} catch (error) {
		if (error.code === 'ENOENT') return undefined;
		throw error;
	}
}

async function saveState(directory, state) {
	const pending = join(directory, 'upload.tmp');
	await writeFile(pending, JSON.stringify(state), { mode: 0o600 });
	await rename(pending, join(directory, 'upload.json'));
}

function payload(id, state) {
	return { id, chunkSize, path: state.path, size: state.size, offset: state.offset,
		digests: state.digests, result: state.result, expiresAt: state.updatedAt + expiresMs };
}

function partPath(directory, index) {
	return join(directory, 'part-' + index);
}

async function* partContents(directory, state) {
	for (const [index, expectedHash] of state.digests.entries()) {
		const hash = createHash('sha256');
		const expected = Math.min(chunkSize, state.size - index * chunkSize);
		let size = 0;
		try {
			for await (const bytes of createReadStream(partPath(directory, index))) {
				size += bytes.length;
				if (size > expected) fail(409, 'UploadPartCorrupt');
				hash.update(bytes);
				yield bytes;
			}
		} catch (error) {
			if (error.code === 'ENOENT') fail(409, 'UploadPartCorrupt');
			throw error;
		}
		if (size !== expected || hash.digest('hex') !== expectedHash) fail(409, 'UploadPartCorrupt');
	}
}

/**
 * Streams one chunk to a private temp file and returns what it received. It does
 * not touch `upload.json`: the caller commits the part in a short section, so the
 * request body is never received while a database connection is held.
 */
async function receiveChunk(ctx, directory, state) {
	const offset = ctx.query.offset;
	if (typeof offset !== 'string' || !/^\d+$/.test(offset) || Number(offset) !== state.offset) {
		fail(409, 'UploadOffsetMismatch');
	}
	const expected = Math.min(chunkSize, state.size - state.offset);
	if (state.result || expected <= 0) fail(409, 'UploadAlreadyReceived');
	if (!ctx.is('application/octet-stream')) fail(415, 'InvalidUpload');
	await assureSpace(directory, expected);
	// A per-request temp name: two concurrent PATCHes for one upload must not share a
	// staging file, otherwise the loser truncates the winner's bytes.
	const pending = join(directory, 'part-' + randomUUID() + '.tmp');
	const hash = createHash('sha256');
	let size = 0;
	let written = false;
	try {
		await pipeline(Readable.from(ctx.req.iterator({ destroyOnReturn: false })), new Transform({
			transform(chunk, _, done) {
				size += chunk.length;
				if (size > expected) return done(new WorkspaceError(413, 'InvalidUploadChunk'));
				hash.update(chunk);
				done(null, chunk);
			},
		}), createWriteStream(pending, { flags: 'wx', mode: 0o600 }));
		if (size !== expected) fail(400, 'InvalidUploadChunk');
		written = true;
		return { pending, size, digest: hash.digest('hex') };
	} finally {
		// Only the success path renames it away; a failure leaves nothing behind.
		if (!written) await rm(pending, { force: true }).catch(() => {});
	}
}

export function openResumableUploads({ configPath, postgres, maxUploadBytes }) {
	const root = join(dirname(configPath), 'resumable-uploads');
	// `max: 2` was the whole reason two slow requests could stall every upload; the
	// sections above no longer hold a connection during I/O, and the pool reflects it.
	const pool = new Pool({ ...postgres, max: 8, connectionTimeoutMillis: 5000 });
	let sweep;

	async function withOwner(owner, action) {
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [lockClass, owner]);
			const result = await action(join(root, owner));
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK').catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}

	async function prune(ownerDirectory) {
		const ids = await readdir(ownerDirectory).catch(error => {
			if (error.code === 'ENOENT') return [];
			throw error;
		});
		let active = 0;
		for (const id of ids.filter(id => uploadIdPattern.test(id))) {
			const directory = join(ownerDirectory, id);
			const state = await readState(directory);
			if (!state || state.updatedAt + expiresMs <= Date.now()) {
				await rm(directory, { recursive: true, force: true });
			} else if (!state.result) {
				active++;
			} else {
				// If the process stopped after committing, remove leftover parts on the next sweep.
				await Promise.all(state.digests.map((_, n) => rm(partPath(directory, n), { force: true })));
			}
		}
		return active;
	}

	const timer = setInterval(() => {
		sweep ??= (async () => {
			const owners = await readdir(root).catch(error => {
				if (error.code === 'ENOENT') return [];
				throw error;
			});
			for (const owner of owners.filter(owner => ownerPattern.test(owner))) await withOwner(owner, prune);
		})().catch(error => console.error('Could not prune expired uploads', error.code ?? error.name))
			.finally(() => { sweep = undefined; });
	}, 60 * 60 * 1000);
	timer.unref();

	async function handle(ctx, { workspaceId, accountId, backend }) {
		const route = /^\/api\/v1\/uploads\/([^/]+)(\/complete)?$/.exec(ctx.path);
		if (!route || !uploadIdPattern.test(route[1])) fail(404, 'UploadNotFound');
		const [, id, complete] = route;
		const owner = createHash('sha256').update(workspaceId + '\0' + accountId).digest('hex');

		// Sectioning. The request body can be up to `chunkSize` and the completed upload up
		// to `maxUploadBytes`, so neither is ever read while a pooled connection (and its
		// transaction, and the per-owner advisory lock) is held. Two slow uploads used to be
		// enough to take the whole endpoint down for everybody, because the pool was two
		// connections wide. Instead: a short section decides what may happen, the network
		// I/O runs outside, and a second short section commits or rolls back.
		if (!complete && ctx.method === 'PUT') {
			const input = await readJsonBody(ctx);
			if (typeof input?.path !== 'string') fail(400, 'InvalidUpload');
			const path = normalizeWorkspacePath(input.path);
			const size = input?.size;
			if (path === '/' || !Number.isSafeInteger(size) || size < 0) fail(400, 'InvalidUpload');
			if (size > maxUploadBytes) fail(413, 'FileTooLarge');
			ctx.body = await withOwner(owner, async ownerDirectory => {
				let state = await readState(join(ownerDirectory, id));
				if (state && state.updatedAt + expiresMs <= Date.now()) fail(410, 'UploadExpired');
				if (state && (state.path !== path || state.size !== size)) fail(409, 'UploadMismatch');
				if (!state) {
					await mkdir(ownerDirectory, { recursive: true, mode: 0o700 });
					if (await prune(ownerDirectory) >= maxPending) fail(429, 'TooManyUploads');
					await assureSpace(ownerDirectory, Math.min(size, chunkSize));
					const directory = join(ownerDirectory, id);
					await mkdir(directory, { recursive: true, mode: 0o700 });
					state = { path, size, offset: 0, digests: [], result: null, updatedAt: Date.now() };
					await saveState(directory, state);
				}
				return payload(id, state);
			});
			ctx.status = 200;
			return;
		}

		if (!complete && ctx.method === 'DELETE') {
			ctx.body = await withOwner(owner, async ownerDirectory => {
				const directory = join(ownerDirectory, id);
				const state = await readState(directory);
				if (!state) fail(404, 'UploadNotFound');
				if (state.updatedAt + expiresMs <= Date.now()) fail(410, 'UploadExpired');
				if (state.result) fail(409, 'UploadAlreadyCompleted');
				if (state.committing) fail(409, 'UploadFinalizing');
				await rm(directory, { recursive: true, force: true });
				return { deleted: true };
			});
			ctx.status = 204;
			return;
		}

		if (!complete && ctx.method === 'PATCH') {
			const ownerDirectory = join(root, owner);
			const snapshot = await withOwner(owner, async directory => {
				const state = await readState(join(directory, id));
				if (!state) fail(404, 'UploadNotFound');
				if (state.updatedAt + expiresMs <= Date.now()) fail(410, 'UploadExpired');
				return state;
			});
			const chunk = await receiveChunk(ctx, join(ownerDirectory, id), snapshot);
			ctx.body = await withOwner(owner, async directory => {
				const uploadDirectory = join(directory, id);
				const state = await readState(uploadDirectory);
				if (!state) {
					await rm(chunk.pending, { force: true });
					fail(404, 'UploadNotFound');
				}
				// Re-validate inside the commit section: another PATCH may have landed while
				// this body was streaming, and only one of them may take this offset.
				if (state.offset !== snapshot.offset) {
					await rm(chunk.pending, { force: true });
					fail(409, 'UploadOffsetMismatch');
				}
				await rename(chunk.pending, partPath(uploadDirectory, state.digests.length));
				state.offset += chunk.size;
				state.digests.push(chunk.digest);
				state.updatedAt = Date.now();
				await saveState(uploadDirectory, state);
				return payload(id, state);
			});
			ctx.status = 200;
			return;
		}

		if (complete && ctx.method === 'POST') {
			const directory = join(root, owner, id);
			const prepared = await withOwner(owner, async ownerDirectory => {
				const uploadDirectory = join(ownerDirectory, id);
				const state = await readState(uploadDirectory);
				if (!state) fail(404, 'UploadNotFound');
				if (state.updatedAt + expiresMs <= Date.now()) fail(410, 'UploadExpired');
				if (state.result) return { state, replay: true };
				if (state.offset !== state.size) fail(409, 'UploadIncomplete');
				await assureSpace(uploadDirectory, state.size);
				state.committing = true;
				await saveState(uploadDirectory, state);
				return { state, replay: false };
			});
			if (!prepared.replay) {
				// The upload itself runs with no connection held. If it fails for a reason that
				// proves nothing was committed, `committing` is cleared so the owner can cancel
				// instead of being locked out of their quota for the next 24 hours.
				let reply;
				try {
					reply = await backend.syncPutFile({
						path: prepared.state.path, mode: 'create', baseRevision: null,
						idempotencyKey: 'upload-' + createHash('sha256').update(owner + id).digest('hex'),
						device: 'web-upload', maxBytes: prepared.state.size,
						source: Readable.from(partContents(directory, prepared.state)),
					});
				} catch (error) {
					await withOwner(owner, async ownerDirectory => {
						const uploadDirectory = join(ownerDirectory, id);
						const state = await readState(uploadDirectory);
						if (!state || state.result) return;
						// Anything the commit path could have accepted must stay retryable; a 4xx
						// from validation means no version was written, so the lock can go.
						if (isRetryableCommitFailure(error)) return;
						state.committing = false;
						state.lastError = typeof error?.code === 'string' ? error.code : 'UploadCommitFailed';
						state.updatedAt = Date.now();
						await saveState(uploadDirectory, state);
					});
					throw error;
				}
				await withOwner(owner, async ownerDirectory => {
					const uploadDirectory = join(ownerDirectory, id);
					const state = await readState(uploadDirectory);
					if (!state) return;
					state.result = {
						path: reply.body.conflictPath ?? reply.body.path,
						revisionId: reply.body.revisionId,
						renamed: Boolean(reply.body.conflictPath),
					};
					state.committing = false;
					state.updatedAt = Date.now();
					await saveState(uploadDirectory, state);
					await Promise.all(state.digests.map((_, n) => rm(partPath(uploadDirectory, n), { force: true })));
				});
			}
			ctx.body = payload(id, prepared.state.result ? prepared.state : (await readState(directory)));
			ctx.status = 200;
			return;
		}

		if (ctx.method === 'GET') {
			ctx.body = await withOwner(owner, async ownerDirectory => {
				const state = await readState(join(ownerDirectory, id));
				if (!state) fail(404, 'UploadNotFound');
				if (state.updatedAt + expiresMs <= Date.now()) fail(410, 'UploadExpired');
				return payload(id, state);
			});
			ctx.status = 200;
			return;
		}

		fail(405, 'UploadMethodNotAllowed');
	}

	return {
		handle,
		async close() {
			clearInterval(timer);
			await sweep;
			await pool.end();
		},
	};
}

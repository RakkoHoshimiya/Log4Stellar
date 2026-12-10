import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WorkspaceError } from '../workspace-contract.mjs';

// A directory-backed stand-in for the RustFS object store. It implements the same
// contract as openRustfsBlobs (content-addressed, digest-verified, range reads) so
// storage-layer integration tests can exercise real PostgreSQL metadata without
// writing to the shared bucket. Blob bytes survive a reopen, which makes restart
// and rollback scenarios testable.
export async function openDirectoryBlobs(_settings, workspaceId, spoolDirectory) {
	await mkdir(spoolDirectory, { recursive: true, mode: 0o700 });
	const root = join(spoolDirectory, 'test-blobs', workspaceId);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const object = digest => join(root, digest);

	async function checkExisting(digest, size) {
		try {
			const found = await stat(object(digest));
			if (found.size !== size) {
				throw new WorkspaceError(502, 'StorageIntegrityMismatch');
			}
			return true;
		} catch (error) {
			if (error.code === 'ENOENT') {
				return false;
			}
			throw error;
		}
	}

	return {
		// `stage`/`upload`/`discard` mirror `openRustfsBlobs`, so the integration tests exercise
		// the same "write the bytes outside the metadata transaction" path the server uses.
		async stage(source, maxBytes) {
			const path = join(spoolDirectory, randomUUID());
			const hash = createHash('sha256');
			let size = 0;
			try {
				const input = Readable.from(source.iterator({ destroyOnReturn: false }));
				await pipeline(input, new Transform({
					transform(chunk, _, callback) {
						size += chunk.length;
						if (size > maxBytes) {
							callback(new WorkspaceError(413, 'FileTooLarge'));
							return;
						}
						hash.update(chunk);
						callback(null, chunk);
					},
				}), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
				return { digest: hash.digest('hex'), size, path };
			} catch (error) {
				await rm(path, { force: true }).catch(() => {});
				throw error;
			}
		},

		async upload(staged) {
			const { digest, size, path } = staged;
			if (await checkExisting(digest, size)) {
				return { ...staged, created: false };
			}
			try {
				await pipeline(createReadStream(path), createWriteStream(object(digest), { flags: 'wx', mode: 0o600 }));
			} catch (error) {
				if (error.code !== 'EEXIST') {
					throw error;
				}
				await checkExisting(digest, size);
				return { ...staged, created: false };
			}
			return { ...staged, created: true };
		},

		async discard(staged) {
			if (staged?.path) {
				await rm(staged.path, { force: true }).catch(() => {});
			}
		},

		async remove(digest) {
			await rm(object(digest), { force: true }).catch(() => {});
		},

		async put(source, maxBytes) {
			const staged = await this.stage(source, maxBytes);
			try {
				await this.upload(staged);
				return { digest: staged.digest, size: staged.size };
			} finally {
				await this.discard(staged);
			}
		},

		async verify(digest, size) {
			if (!digest || !await checkExisting(digest, size)) {
				throw new WorkspaceError(502, 'StorageObjectMissing');
			}
		},

		async read(digest, size, range) {
			if (!await checkExisting(digest, size)) {
				throw new WorkspaceError(502, 'StorageObjectMissing');
			}
			return createReadStream(object(digest), range ? { start: range.start, end: range.end } : {});
		},

		close() {},
	};
}

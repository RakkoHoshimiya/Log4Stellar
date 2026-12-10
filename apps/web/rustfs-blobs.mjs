import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isValidWorkspaceId, WorkspaceError } from './workspace-contract.mjs';

export function rustfsWorkspaceBlobPrefix(workspaceId, tenantId) {
	if (!isValidWorkspaceId(workspaceId)) throw new WorkspaceError(400, 'invalid_workspace');
	if (tenantId !== undefined && !/^tenant-[0-9a-f]{32}$/.test(tenantId)) {
		throw new WorkspaceError(400, 'invalid_tenant');
	}
	const workspace = `workspaces/${workspaceId}`;
	return (tenantId ? `tenants/${tenantId}/${workspace}` : workspace) + '/sha256/';
}

export async function openRustfsBlobs(settings, workspaceId, spoolDirectory, { tenantId } = {}) {
	const prefix = rustfsWorkspaceBlobPrefix(workspaceId, tenantId);
	const { endpoint, region = 'us-east-1', bucket, accessKeyId, secretAccessKey } = settings;
	if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
		throw new Error('The RustFS connection requires an endpoint, bucket and access credentials.');
	}
	await mkdir(spoolDirectory, { recursive: true, mode: 0o700 });
	const client = new S3Client({
		endpoint, region, forcePathStyle: true,
		credentials: { accessKeyId, secretAccessKey },
		requestChecksumCalculation: 'WHEN_REQUIRED',
		responseChecksumValidation: 'WHEN_REQUIRED',
	});
	const object = digest => ({ Bucket: bucket, Key: prefix + digest });

	async function checkExisting(digest, size) {
		try {
			const head = await client.send(new HeadObjectCommand(object(digest)));
			if (head.ContentLength !== size || head.Metadata?.sha256 !== digest) {
				throw new WorkspaceError(502, 'StorageIntegrityMismatch');
			}
			return true;
		} catch (error) {
			if (error.$metadata?.httpStatusCode === 404) {
				return false;
			}
			throw error;
		}
	}

	return {
		/**
		 * Spools `source` to a private disk file and hashes it. Nothing is uploaded and no
		 * PostgreSQL connection is involved, so callers can run this outside their
		 * transaction: the object store write is the slow part and must never happen while
		 * a workspace row lock or a pooled connection is held.
		 */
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

		/**
		 * Uploads a staged object. Idempotent: a second upload of the same digest is a no-op.
		 * `created` reports whether this call actually wrote the object, so a caller that
		 * later fails can compensate without deleting a pre-existing object.
		 */
		async upload(staged) {
			const { digest, size, path } = staged;
			if (await checkExisting(digest, size)) {
				return { ...staged, created: false };
			}
			const data = createReadStream(path);
			try {
				await client.send(new PutObjectCommand({
					...object(digest), Body: data, ContentLength: size,
					ContentType: 'application/octet-stream',
					ChecksumSHA256: Buffer.from(digest, 'hex').toString('base64'),
					Metadata: { sha256: digest },
					IfNoneMatch: '*',
				}));
			} catch (error) {
				if (error.$metadata?.httpStatusCode !== 412 || !await checkExisting(digest, size)) {
					throw error;
				}
			} finally {
				data.destroy();
			}
			return { ...staged, created: true };
		},

		/** Removes one object. Used only to compensate an upload whose transaction failed. */
		async remove(digest) {
			try {
				await client.send(new DeleteObjectCommand(object(digest)));
			} catch (error) {
				if (error.$metadata?.httpStatusCode !== 404) {
					throw error;
				}
			}
		},

		async discard(staged) {
			if (staged?.path) {
				await rm(staged.path, { force: true }).catch(() => {});
			}
		},

		/**
		 * Stage + upload + discard in one call. Kept for callers that already run outside a
		 * transaction (imports, migration); the transactional write paths use the three
		 * separate steps so the upload happens between their short sections.
		 */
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
			const response = await client.send(new GetObjectCommand({
				...object(digest), Range: range ? `bytes=${range.start}-${range.end}` : undefined,
			}));
			const expected = range ? range.end - range.start + 1 : size;
			if (!response.Body || response.ContentLength !== expected || response.Metadata?.sha256 !== digest) {
				response.Body?.destroy();
				throw new WorkspaceError(502, 'StorageIntegrityMismatch');
			}
			return response.Body;
		},

		close() {
			client.destroy();
		},
	};
}

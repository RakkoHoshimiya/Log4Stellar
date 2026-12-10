import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { openRustfsBlobs } from './rustfs-blobs.mjs';
import { syncRetention } from './sync-contract.mjs';
import { selectTenantStorage, tenantMaintenanceLock, tenantStorageProfiles } from './tenant-storage.mjs';
import { isValidWorkspaceId, WorkspaceError } from './workspace-contract.mjs';

const tenantPattern = /^tenant-[a-f0-9]{32}$/;
const moveIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function ensureNoGitBindings(db, workspaceId) {
	for (const table of ['git_repositories', 'git_credentials', 'git_checkpoints']) {
		const { rows: [presence] } = await db.query('SELECT to_regclass($1) IS NOT NULL AS present', ['log4stellar.' + table]);
		if (presence.present && (await db.query(`SELECT 1 FROM log4stellar.${table} WHERE workspace_id=$1 LIMIT 1`, [workspaceId])).rowCount) {
			throw new WorkspaceError(409, 'WorkspaceHasGitData');
		}
	}
}

async function copyObjects(config, profiles, { workspaceId, sourceTenant, targetTenant }, rows, created = []) {
	let source;
	let target;
	try {
		source = await openRustfsBlobs(selectTenantStorage(config.s3, profiles, sourceTenant), workspaceId, spool, { tenantId: sourceTenant });
		target = await openRustfsBlobs(selectTenantStorage(config.s3, profiles, targetTenant), workspaceId, spool, { tenantId: targetTenant });
		for (const { sha256, size_bytes } of rows) {
			const size = Number(size_bytes);
			if (!Number.isSafeInteger(size) || size < 0) throw new WorkspaceError(409, 'InvalidObjectSize');
			const input = await source.read(sha256, size);
			try {
				const copied = await target.put(input, size);
				if (copied.digest !== sha256 || copied.size !== size) throw new WorkspaceError(502, 'StorageIntegrityMismatch');
			} finally {
				input.destroy();
			}
			created.push(sha256);
			const hash = createHash('sha256');
			for await (const bytes of await target.read(sha256, size)) hash.update(bytes);
			if (hash.digest('hex') !== sha256) throw new WorkspaceError(502, 'StorageIntegrityMismatch');
		}
	} finally {
		source?.close();
		target?.close();
		await rm(spool, { recursive: true, force: true });
	}
}

/**
 * Removes the objects a failed move created in the target tenant. Best effort: the point is
 * that the caller's retry does not inherit half a workspace it never asked for.
 */
async function compensateTargetObjects(config, profiles, { workspaceId, targetTenant }, digests) {
	const spool = await mkdtemp(join(tmpdir(), 'log4stellar-workspace-move-'));
	const target = await openRustfsBlobs(selectTenantStorage(config.s3, profiles, targetTenant), workspaceId, spool, { tenantId: targetTenant });
	try {
		for (const digest of digests) {
			await target.remove?.(digest);
		}
	} finally {
		target.close?.();
		await rm(spool, { recursive: true, force: true });
	}
}

const inventory = `
	SELECT sha256, size_bytes FROM log4stellar.storage_file_versions WHERE workspace_id=$1
	UNION
	SELECT e.sha256, e.size_bytes FROM log4stellar.storage_snapshots s
	JOIN log4stellar.storage_snapshot_entries e ON e.snapshot_id=s.id
	WHERE s.workspace_id=$1 AND s.expires_ms>$2 AND e.sha256 IS NOT NULL
	UNION
	SELECT sha256, size_bytes FROM log4stellar.storage_changes
	WHERE workspace_id=$1 AND created_ms>$3 AND sha256 IS NOT NULL
	ORDER BY sha256
`;

export async function moveManagedWorkspace(config, options) {
	const { workspaceId, sourceTenant, targetTenant, sourceAdmin, targetAdmin, moveId, apply = false } = options;
	if (!isValidWorkspaceId(workspaceId) || !tenantPattern.test(sourceTenant) || !tenantPattern.test(targetTenant)
		|| sourceTenant === targetTenant || !sourceAdmin || !targetAdmin || !moveIdPattern.test(moveId)) {
		throw new WorkspaceError(400, 'InvalidWorkspaceMove');
	}
	const profiles = tenantStorageProfiles(config);
	// The digests a copy attempt actually wrote into the target tenant. Compensating on
	// failure is scoped to this list so a pre-existing target object is never removed.
	const createdObjects = [];
	const pool = new Pool({ ...config.postgres, max: 1, connectionTimeoutMillis: 5000 });
	try {
		const db = await pool.connect();
		try {
			await db.query('BEGIN');
			const { rows: [lock] } = await db.query('SELECT pg_try_advisory_xact_lock($1) AS acquired', [tenantMaintenanceLock]);
			if (!lock.acquired) throw new WorkspaceError(409, 'ManagedWebMustBeStopped');
			await db.query('SELECT id FROM log4stellar.managed_tenants WHERE id=ANY($1) ORDER BY id FOR UPDATE', [[sourceTenant, targetTenant]]);
			const grants = await db.query(`SELECT tenant_id FROM log4stellar.managed_tenant_members
				WHERE role=2 AND ((tenant_id=$1 AND user_id=$2) OR (tenant_id=$3 AND user_id=$4))`,
				[sourceTenant, sourceAdmin, targetTenant, targetAdmin]);
			if (grants.rowCount !== 2) throw new WorkspaceError(403, 'TenantAdministratorsRequired');
			const { rows: [prior] } = await db.query('SELECT * FROM log4stellar.managed_workspace_moves WHERE id=$1', [moveId]);
			const { rows: [workspace] } = await db.query('SELECT tenant_id FROM log4stellar.managed_workspaces WHERE id=$1 FOR UPDATE', [workspaceId]);
			if (prior) {
				if (prior.workspace_id !== workspaceId || prior.source_tenant_id !== sourceTenant ||
					prior.target_tenant_id !== targetTenant || workspace?.tenant_id !== targetTenant) {
					throw new WorkspaceError(409, 'WorkspaceMoveStateChanged');
				}
				return { workspaceId, moveId, alreadyMoved: true };
			}
			if (workspace?.tenant_id !== sourceTenant) throw new WorkspaceError(409, 'WorkspaceMoveStateChanged');
			await ensureNoGitBindings(db, workspaceId);
			const now = Date.now();
			const { rows } = await db.query(inventory, [workspaceId, now, now - syncRetention.changesTtlMs]);
			const result = { workspaceId, sourceTenant, targetTenant, moveId, objects: rows.length, applied: apply };
			if (!apply) return result;
			// The digests this move actually created in the target, so a failure after a partial
			// copy can remove exactly those and leave pre-existing target objects alone.
			createdObjects.length = 0;
			await copyObjects(config, profiles, options, rows, createdObjects);
			await db.query('DELETE FROM log4stellar.managed_workspace_members WHERE workspace_id=$1', [workspaceId]);
			await db.query('UPDATE log4stellar.managed_workspaces SET tenant_id=$2 WHERE id=$1', [workspaceId,targetTenant]);
			await db.query(`INSERT INTO log4stellar.managed_workspace_members (tenant_id,workspace_id,user_id,role)
				VALUES ($1,$2,$3,3)`, [targetTenant,workspaceId,targetAdmin]);
			// `source_cleaned_ms` stays NULL on purpose: the run leaves the source objects in
			// place (the documented rollback contract), so the row records that a cleanup is
			// still pending. Nothing else could find them — blob GC only looks at the
			// workspace's current tenant — so they would otherwise leak invisibly.
			await db.query(`INSERT INTO log4stellar.managed_workspace_moves (id,workspace_id,source_tenant_id,target_tenant_id)
				VALUES ($1,$2,$3,$4)`, [moveId,workspaceId,sourceTenant,targetTenant]);
			for (const [tenant, actor] of [[sourceTenant, sourceAdmin], [targetTenant, targetAdmin]]) {
				await db.query(`INSERT INTO log4stellar.managed_audit(tenant_id,actor_id,action,target,detail,at_ms)
					VALUES ($1,$2,'workspace.tenant.moved',$3,$4,$5)`, [tenant,actor,workspaceId,{ moveId },Date.now()]);
			}
			await db.query('COMMIT');
			return {
				...result,
				// The source prefix is kept by contract, so the caller has to know that a
				// cleanup is still outstanding for (moveId, sourceTenant, workspaceId).
				pendingSourceCleanup: true,
				createdObjects: createdObjects.length,
			};
		} catch (error) {
			// Compensation: only the objects this attempt created are removed from the target.
			// Without it a failed copy left partial objects behind that neither rollback nor
			// blob GC could ever attribute, because the workspace row still pointed at the
			// source tenant.
			if (apply && createdObjects.length > 0) {
				await compensateTargetObjects(config, profiles, options, createdObjects).catch(() => {});
			}
			throw error;
		} finally {
			await db.query('ROLLBACK').catch(() => {});
			db.release();
		}
	} finally {
		await pool.end();
	}
}

/**
 * Removes the objects a completed move left in its source tenant and marks the move row
 * cleaned. The rollback contract keeps them until someone says otherwise, so this is an
 * explicit operator step rather than something the move does on its own.
 *
 * `moveId` must name a completed move whose `source_cleaned_ms` is still null; running it
 * twice is a no-op (already cleaned) instead of a second delete pass.
 */
export async function cleanMovedWorkspaceSource(config, { moveId }) {
	if (!moveIdPattern.test(moveId)) throw new WorkspaceError(400, 'InvalidWorkspaceMove');
	const profiles = tenantStorageProfiles(config);
	const pool = new Pool({ ...config.postgres, max: 1, connectionTimeoutMillis: 5000 });
	try {
		const db = await pool.connect();
		let workspaceId;
		let sourceTenant;
		try {
			await db.query('BEGIN');
			const { rows: [move] } = await db.query(
				'SELECT * FROM log4stellar.managed_workspace_moves WHERE id=$1 FOR UPDATE', [moveId]);
			if (!move) throw new WorkspaceError(404, 'WorkspaceMoveNotFound');
			if (move.source_cleaned_ms !== null && move.source_cleaned_ms !== undefined) {
				await db.query('ROLLBACK');
				return { moveId, alreadyCleaned: true, removed: 0 };
			}
			workspaceId = move.workspace_id;
			sourceTenant = move.source_tenant_id;
			const { rows: [current] } = await db.query(
				'SELECT tenant_id FROM log4stellar.managed_workspaces WHERE id=$1', [workspaceId]);
			if (current?.tenant_id !== move.target_tenant_id) {
				// The workspace moved on again; the objects here belong to that later state.
				throw new WorkspaceError(409, 'WorkspaceMoveStateChanged');
			}
			await db.query('COMMIT');
		} catch (error) {
			await db.query('ROLLBACK').catch(() => {});
			throw error;
		} finally {
			db.release();
		}
		const { rows } = await pool.query(inventory, [workspaceId, Date.now(), Date.now() - syncRetention.changesTtlMs]);
		const spool = await mkdtemp(join(tmpdir(), 'log4stellar-workspace-clean-'));
		let source;
		let removed = 0;
		try {
			source = await openRustfsBlobs(selectTenantStorage(config.s3, profiles, sourceTenant), workspaceId, spool, { tenantId: sourceTenant });
			for (const { sha256 } of rows) {
				await source.remove?.(sha256);
				removed += 1;
			}
		} finally {
			source?.close?.();
			await rm(spool, { recursive: true, force: true });
		}
		await pool.query('UPDATE log4stellar.managed_workspace_moves SET source_cleaned_ms=$2 WHERE id=$1 AND source_cleaned_ms IS NULL',
			[moveId, Date.now()]);
		return { moveId, workspaceId, sourceTenant, removed, alreadyCleaned: false };
	} finally {
		await pool.end();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const [workspaceId, sourceTenant, targetTenant, sourceAdmin, targetAdmin, moveId, mode, ...extra] = process.argv.slice(2);
		const config = JSON.parse(await readFile(process.env.LOG4STELLAR_STORAGE_CONFIG, 'utf8'));
		// `--clean-source <moveId>` is the follow-up step that reclaims the source objects a
		// completed move deliberately kept. It takes a move id, not a tenant triple.
		if (workspaceId === '--clean-source') {
			if (extra.length || process.env.LOG4STELLAR_MANAGED_TENANTS !== '1') {
				throw new WorkspaceError(400, 'InvalidWorkspaceMove');
			}
			console.log(JSON.stringify(await cleanMovedWorkspaceSource(config, { moveId: sourceTenant })));
			process.exitCode = 0;
		} else {
			if (extra.length || (mode && mode !== '--apply') || process.env.LOG4STELLAR_MANAGED_TENANTS !== '1') {
				throw new WorkspaceError(400, 'InvalidWorkspaceMove');
			}
			const result = await moveManagedWorkspace(config, { workspaceId,sourceTenant,targetTenant,sourceAdmin,targetAdmin,moveId,apply: mode === '--apply' });
			console.log(JSON.stringify(result));
		}
	} catch (error) {
		console.error(JSON.stringify({ error: error.code ?? error.name }));
		process.exitCode = 1;
	}
}

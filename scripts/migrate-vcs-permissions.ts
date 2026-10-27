/**
 * Rename the version-control permission codes to the one the code checks now.
 *
 * Before the MCP surface shrank to `vcs_health` + `vcs_auth`, three codes were
 * seeded: `vcs.read`, `vcs.write`, `vcs.token`. Nothing reads or writes a
 * repository through this endpoint any more, and the remaining authority is
 * `vcs.auth`. Without this migration the old grants point at codes nothing
 * checks, so holders silently lose access.
 *
 * Idempotent: run it as often as you like. Rules, in order —
 *   1. `vcs.auth` missing  → create it;
 *   2. `vcs.token` present → move its role grants to `vcs.auth`, then delete it;
 *   3. `vcs.read` / `vcs.write` → delete them (their grants cascade).
 *
 *   pnpm rbac:migrate-vcs
 */
import { eq, inArray } from 'drizzle-orm';

import { db } from '@/core/db';
import { permission, rolePermission } from '@/config/db/schema';
import { getUuid } from '@/lib/hash';

interface PermissionRow {
  id: string;
  code: string;
}
interface GrantRow {
  id: string;
  roleId: string;
}

const NEW_CODE = 'vcs.auth';
const OLD_CODE = 'vcs.token';
const RETIRED = ['vcs.read', 'vcs.write'];

async function main() {
  const rows = (await db()
    .select()
    .from(permission)
    .where(
      inArray(permission.code, [NEW_CODE, OLD_CODE, ...RETIRED])
    )) as PermissionRow[];

  const byCode = new Map<string, PermissionRow>(
    rows.map((row) => [row.code, row])
  );
  const added: string[] = [];
  const removed: string[] = [];
  let movedGrants = 0;

  // 1. the surviving permission must exist
  let target = byCode.get(NEW_CODE);
  if (!target) {
    const id = getUuid();
    await db().insert(permission).values({
      id,
      code: NEW_CODE,
      resource: 'vcs',
      action: 'auth',
      title: 'Authenticate to version control',
      description: 'Obtain a version-control credential for this agent',
    });
    added.push(NEW_CODE);
    const [created] = (await db()
      .select()
      .from(permission)
      .where(eq(permission.code, NEW_CODE))) as PermissionRow[];
    target = created;
  }

  // 2. carry the old grants over, then drop the old code
  const old = byCode.get(OLD_CODE);
  if (old) {
    const grants = (await db()
      .select()
      .from(rolePermission)
      .where(eq(rolePermission.permissionId, old.id))) as GrantRow[];
    const existing = (await db()
      .select()
      .from(rolePermission)
      .where(eq(rolePermission.permissionId, target.id))) as GrantRow[];
    const alreadyHas = new Set(existing.map((row) => row.roleId));

    for (const grant of grants) {
      if (alreadyHas.has(grant.roleId)) {
        // the role already holds the new code: drop the stale duplicate
        await db()
          .delete(rolePermission)
          .where(eq(rolePermission.id, grant.id));
        continue;
      }
      await db()
        .update(rolePermission)
        .set({ permissionId: target.id })
        .where(eq(rolePermission.id, grant.id));
      alreadyHas.add(grant.roleId);
      movedGrants += 1;
    }
    await db().delete(permission).where(eq(permission.id, old.id));
    removed.push(OLD_CODE);
  }

  // 3. retire the codes that described operations this endpoint no longer has
  for (const code of RETIRED) {
    const row = byCode.get(code);
    if (!row) continue;
    await db().delete(permission).where(eq(permission.id, row.id));
    removed.push(code);
  }

  const nothing = !added.length && !removed.length && !movedGrants;
  console.log(
    JSON.stringify(
      {
        ok: true,
        nothing_to_do: nothing,
        added,
        removed,
        grants_moved: movedGrants,
        permission_id: target.id,
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

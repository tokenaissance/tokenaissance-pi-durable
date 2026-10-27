/**
 * RBAC Initialization Script
 *
 * Creates default roles and permissions.
 *
 * Usage:
 *   pnpm rbac:init
 *   pnpm rbac:init --admin-email=admin@example.com
 *   pnpm rbac:init --admin-email=admin@example.com --admin-password=your-password
 *   pnpm rbac:init --remote                     # write to the deployed D1
 *   pnpm rbac:init --remote --database=pi-durable-db-dev
 */

import { hashPassword } from 'better-auth/crypto';
import { and, eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';

import * as schema from '../src/config/db/schema';
import { adminScopes } from '../src/lib/admin-operations';
import { d1Target, executeSql, quote, quoteOrNull } from './lib/remote-d1';

// ─── Create DB connection based on provider ─────────────────────────────────
async function createScriptDb() {
  const provider = process.env.DATABASE_PROVIDER || 'sqlite';
  const url = process.env.DATABASE_URL || 'file:data/local.db';

  if (provider === 'postgres' || provider === 'postgresql') {
    const { drizzle } = await import('drizzle-orm/postgres-js');
    const postgres = (await import('postgres')).default;
    const client = postgres(url, { prepare: false, max: 1, idle_timeout: 10 });
    return { db: drizzle({ client }) as any, close: () => client.end() };
  }

  if (provider === 'mysql') {
    const { drizzle } = await import('drizzle-orm/mysql2');
    const mysql = await import('mysql2/promise');
    const connection = await mysql.createConnection(url);
    return {
      db: drizzle({ client: connection }) as any,
      close: () => connection.end(),
    };
  }

  // Default: SQLite / Turso via libsql
  const { createClient } = await import('@libsql/client');
  const { drizzle } = await import('drizzle-orm/libsql');
  const client = createClient({ url });
  return { db: drizzle({ client }) as any, close: () => {} };
}

const defaultPermissions = [
  // Admin access
  {
    code: 'admin.access',
    resource: 'admin',
    action: 'access',
    title: 'Admin Access',
    description: 'Access to admin area',
  },

  // Users management
  {
    code: 'admin.users.read',
    resource: 'users',
    action: 'read',
    title: 'Read Users',
    description: 'View user list and details',
  },
  {
    code: 'admin.users.write',
    resource: 'users',
    action: 'write',
    title: 'Write Users',
    description: 'Create and update users',
  },
  {
    code: 'admin.users.delete',
    resource: 'users',
    action: 'delete',
    title: 'Delete Users',
    description: 'Delete users',
  },

  // Posts management
  {
    code: 'admin.posts.read',
    resource: 'posts',
    action: 'read',
    title: 'Read Posts',
    description: 'View post list and details',
  },
  {
    code: 'admin.posts.write',
    resource: 'posts',
    action: 'write',
    title: 'Write Posts',
    description: 'Create and update posts',
  },
  {
    code: 'admin.posts.delete',
    resource: 'posts',
    action: 'delete',
    title: 'Delete Posts',
    description: 'Delete posts',
  },

  // Guest posts (paid submissions). Review approves (publishes), asks for
  // changes, edits or unpublishes. Reject refunds the payment, so it has its
  // own code and is never granted through a wildcard.
  {
    code: 'admin.guest-posts.read',
    resource: 'guest-posts',
    action: 'read',
    title: 'Read Guest Posts',
    description: 'View guest post submissions',
  },
  {
    code: 'admin.guest-posts.review',
    resource: 'guest-posts',
    action: 'review',
    title: 'Review Guest Posts',
    description: 'Approve, request changes, edit and unpublish guest posts',
  },
  {
    code: 'admin.guest-posts.reject',
    resource: 'guest-posts',
    action: 'reject',
    title: 'Reject Guest Posts',
    description: 'Reject paid guest posts and refund them (moves money)',
  },

  // Categories management
  {
    code: 'admin.categories.read',
    resource: 'categories',
    action: 'read',
    title: 'Read Categories',
    description: 'View category list and details',
  },
  {
    code: 'admin.categories.write',
    resource: 'categories',
    action: 'write',
    title: 'Write Categories',
    description: 'Create and update categories',
  },
  {
    code: 'admin.categories.delete',
    resource: 'categories',
    action: 'delete',
    title: 'Delete Categories',
    description: 'Delete categories',
  },

  // Passwords: dedicated code outside admin.users.* so that wildcard never
  // grants account takeover. Only super_admin (*) holds it by default.
  {
    code: 'admin.passwords.reset',
    resource: 'passwords',
    action: 'reset',
    title: 'Reset Passwords',
    description: "Set another user's sign-in password",
  },

  // Payments management
  {
    code: 'admin.payments.read',
    resource: 'payments',
    action: 'read',
    title: 'Read Payments',
    description: 'View payment list and details',
  },
  {
    code: 'admin.payments.refund',
    resource: 'payments',
    action: 'refund',
    title: 'Refund Payments',
    description:
      'Refund orders through the payment provider and deduct credits',
  },

  // Subscriptions management
  {
    code: 'admin.subscriptions.read',
    resource: 'subscriptions',
    action: 'read',
    title: 'Read Subscriptions',
    description: 'View subscription list and details',
  },

  // Credits management
  {
    code: 'admin.credits.read',
    resource: 'credits',
    action: 'read',
    title: 'Read Credits',
    description: 'View credit list and details',
  },
  {
    code: 'admin.credits.write',
    resource: 'credits',
    action: 'write',
    title: 'Write Credits',
    description: 'Grant or consume credits',
  },

  // API Keys management
  {
    code: 'admin.apikeys.read',
    resource: 'apikeys',
    action: 'read',
    title: 'Read API Keys',
    description: 'View API key list and details',
  },
  {
    code: 'admin.apikeys.write',
    resource: 'apikeys',
    action: 'write',
    title: 'Write API Keys',
    description: 'Create and update API keys',
  },
  {
    code: 'admin.apikeys.delete',
    resource: 'apikeys',
    action: 'delete',
    title: 'Delete API Keys',
    description: 'Delete API keys',
  },

  // Settings management
  {
    code: 'admin.settings.read',
    resource: 'settings',
    action: 'read',
    title: 'Read Settings',
    description: 'View system settings',
  },
  {
    code: 'admin.settings.write',
    resource: 'settings',
    action: 'write',
    title: 'Write Settings',
    description: 'Update system settings',
  },

  // Roles & Permissions management
  {
    code: 'admin.roles.read',
    resource: 'roles',
    action: 'read',
    title: 'Read Roles',
    description: 'View roles and permissions',
  },
  {
    code: 'admin.roles.write',
    resource: 'roles',
    action: 'write',
    title: 'Write Roles',
    description: 'Create and update roles',
  },
  {
    code: 'admin.roles.delete',
    resource: 'roles',
    action: 'delete',
    title: 'Delete Roles',
    description: 'Delete roles',
  },

  // Permissions management
  {
    code: 'admin.permissions.read',
    resource: 'permissions',
    action: 'read',
    title: 'Read Permissions',
    description: 'View permission list and details',
  },
  {
    code: 'admin.permissions.write',
    resource: 'permissions',
    action: 'write',
    title: 'Write Permissions',
    description: 'Create and update permissions',
  },
  {
    code: 'admin.permissions.delete',
    resource: 'permissions',
    action: 'delete',
    title: 'Delete Permissions',
    description: 'Delete permissions',
  },

  // AI Tasks management
  {
    code: 'admin.ai-tasks.read',
    resource: 'ai-tasks',
    action: 'read',
    title: 'Read AI Tasks',
    description: 'View AI task list and details',
  },
  {
    code: 'admin.ai-tasks.write',
    resource: 'ai-tasks',
    action: 'write',
    title: 'Write AI Tasks',
    description: 'Create and update AI tasks',
  },
  {
    code: 'admin.ai-tasks.delete',
    resource: 'ai-tasks',
    action: 'delete',
    title: 'Delete AI Tasks',
    description: 'Delete AI tasks',
  },

  // Version control. One code, because the endpoint does one thing: authenticate
  // a caller and hand back a credential. Reading repositories, creating
  // branches and taking locks are the client's work, so there is no read/write
  // split to grant.
  {
    code: 'vcs.auth',
    resource: 'vcs',
    action: 'auth',
    title: 'Authenticate to version control',
    description: 'Obtain a version-control credential for this agent',
  },

  // Wildcard permission for super admin
  {
    code: '*',
    resource: 'all',
    action: 'all',
    title: 'Super Admin',
    description: 'All permissions (super admin only)',
  },
];

// Keep every exported management capability selectable in the RBAC editor.
for (const code of adminScopes) {
  if (defaultPermissions.some((permission) => permission.code === code))
    continue;
  const [, resource, action] = code.split('.');
  defaultPermissions.push({
    code,
    resource,
    action,
    title: `${resource}: ${action}`,
    description: `Admin API permission: ${code}`,
  });
}

const defaultRoles = [
  {
    name: 'super_admin',
    title: 'Super Admin',
    description: 'Full system access with all permissions',
    status: 'active',
    sort: 1,
    permissions: ['*'],
  },
  {
    name: 'admin',
    title: 'Admin',
    description: 'Administrator with most permissions',
    status: 'active',
    sort: 2,
    permissions: [
      'admin.access',
      'admin.users.*',
      'admin.posts.*',
      // Explicit: guest-posts.reject refunds, like payments.refund.
      'admin.guest-posts.read',
      'admin.guest-posts.review',
      'admin.categories.*',
      // Explicit, not admin.payments.*: wildcards expand to every payments
      // code at seed time, which would silently hand out refunds (real money).
      // Refunds stay with super_admin or a dedicated role.
      'admin.payments.read',
      'admin.payments.write',
      'admin.subscriptions.*',
      'admin.credits.*',
      'admin.apikeys.*',
      'admin.settings.read',
      'admin.ai-tasks.*',
      'vcs.auth',
    ],
  },
  {
    name: 'editor',
    title: 'Editor',
    description: 'Content editor with limited permissions',
    status: 'active',
    sort: 3,
    permissions: [
      'admin.access',
      'admin.posts.read',
      'admin.posts.write',
      'admin.guest-posts.read',
      'admin.guest-posts.review',
      'admin.categories.read',
      'admin.categories.write',
    ],
  },
  {
    name: 'viewer',
    title: 'Viewer',
    description: 'Read-only access to admin area',
    status: 'active',
    sort: 4,
    permissions: [
      'admin.access',
      'admin.users.read',
      'admin.posts.read',
      'admin.categories.read',
      'admin.payments.read',
      'admin.subscriptions.read',
      'admin.credits.read',
    ],
  },
];

/**
 * The remote path builds one SQL file and hands it to wrangler. Ids are derived
 * from the codes and role names, so re-running is a no-op instead of a
 * duplicate: `INSERT OR IGNORE` collides on the primary key, and grants resolve
 * their foreign keys by code, not by an id we would have to read back.
 */
function seedRemote(database?: string) {
  const target = d1Target(database);
  const statements: string[] = [];

  for (const perm of defaultPermissions) {
    statements.push(
      `INSERT OR IGNORE INTO permission (id, code, resource, action, title, description) VALUES (` +
        `${quote(`perm:${perm.code}`)}, ${quote(perm.code)}, ${quote(perm.resource)}, ` +
        `${quote(perm.action)}, ${quote(perm.title)}, ${quoteOrNull(perm.description)});`
    );
  }

  for (const role of defaultRoles) {
    statements.push(
      `INSERT OR IGNORE INTO role (id, name, title, description, status, sort) VALUES (` +
        `${quote(`role:${role.name}`)}, ${quote(role.name)}, ${quote(role.title)}, ` +
        `${quoteOrNull(role.description)}, ${quote(role.status)}, ${role.sort ?? 0});`
    );
    for (const permission of role.permissions) {
      // Wildcards expand to the codes that exist, exactly like the local path
      // does — `admin.users.*` is a prefix, not a permission row of its own.
      const selector = permission.endsWith('.*')
        ? `code LIKE ${quote(`${permission.slice(0, -2)}.%`)}`
        : `code = ${quote(permission)}`;
      statements.push(
        `INSERT OR IGNORE INTO role_permission (id, role_id, permission_id) ` +
          `SELECT ${quote(`rp:${role.name}:`)} || code, ${quote(`role:${role.name}`)}, id ` +
          `FROM permission WHERE ${selector};`
      );
    }
  }

  executeSql(target, statements.join('\n'), 'rbac-init');
  console.log(
    `seeded ${defaultPermissions.length} permissions and ${defaultRoles.length} roles into ${target.name}`
  );
}

async function initializeRBAC() {
  console.log('Starting RBAC initialization...\n');

  const argv = process.argv.slice(2);
  if (argv.includes('--remote')) {
    const database = argv
      .find((arg) => arg.startsWith('--database='))
      ?.split('=')[1];
    if (argv.some((arg) => arg.startsWith('--admin-password='))) {
      console.error(
        '--admin-password is not supported with --remote: create the user through the app, then pnpm rbac:assign --remote'
      );
      process.exit(1);
    }
    seedRemote(database);
    return;
  }

  const provider = process.env.DATABASE_PROVIDER || 'sqlite';
  console.log(`Database provider: ${provider}\n`);

  const { db, close } = await createScriptDb();

  try {
    // 1. Create permissions
    console.log('Creating permissions...');
    const createdPermissions: Record<string, string> = {};

    for (const perm of defaultPermissions) {
      const [existing] = await db
        .select()
        .from(schema.permission)
        .where(eq(schema.permission.code, perm.code))
        .limit(1);
      if (existing) {
        createdPermissions[perm.code] = existing.id;
        console.log(`  [skip] ${perm.code}`);
      } else {
        const id = uuidv4();
        await db.insert(schema.permission).values({ id, ...perm });
        createdPermissions[perm.code] = id;
        console.log(`  [new]  ${perm.code}`);
      }
    }

    console.log(`\nPermissions: ${Object.keys(createdPermissions).length}\n`);

    // 2. Create roles and assign permissions
    console.log('Creating roles...');
    const createdRoles: Record<string, string> = {};

    for (const roleData of defaultRoles) {
      const [existingRole] = await db
        .select()
        .from(schema.role)
        .where(eq(schema.role.name, roleData.name))
        .limit(1);

      let roleId: string;
      if (existingRole) {
        roleId = existingRole.id;
        console.log(`  [skip] ${roleData.name}`);
      } else {
        roleId = uuidv4();
        await db.insert(schema.role).values({
          id: roleId,
          name: roleData.name,
          title: roleData.title,
          description: roleData.description,
          status: roleData.status,
          sort: roleData.sort,
        });
        console.log(`  [new]  ${roleData.name}`);
      }
      createdRoles[roleData.name] = roleId;

      // Clear and reassign permissions
      await db
        .delete(schema.rolePermission)
        .where(eq(schema.rolePermission.roleId, roleId));

      for (const permCode of roleData.permissions) {
        if (permCode.endsWith('.*')) {
          const prefix = permCode.slice(0, -2);
          const matchingPerms = Object.entries(createdPermissions)
            .filter(([code]) => code.startsWith(prefix + '.'))
            .map(([, id]) => id);
          for (const permId of matchingPerms) {
            await db.insert(schema.rolePermission).values({
              id: uuidv4(),
              roleId,
              permissionId: permId,
            });
          }
        } else {
          const permId = createdPermissions[permCode];
          if (permId) {
            await db.insert(schema.rolePermission).values({
              id: uuidv4(),
              roleId,
              permissionId: permId,
            });
          }
        }
      }
      console.log(
        `         -> assigned ${roleData.permissions.length} permissions`
      );
    }

    console.log(`\nRoles: ${Object.keys(createdRoles).length}\n`);

    // 3. Create admin user and/or assign super_admin role
    const args = process.argv.slice(2);
    const adminEmailArg = args.find((arg) => arg.startsWith('--admin-email='));
    const adminPasswordArg = args.find((arg) =>
      arg.startsWith('--admin-password=')
    );

    if (adminEmailArg) {
      const adminEmail = adminEmailArg.split('=')[1];
      const adminPassword = adminPasswordArg?.split('=')[1];

      let [adminUser] = await db
        .select()
        .from(schema.user)
        .where(eq(schema.user.email, adminEmail))
        .limit(1);

      if (!adminUser && adminPassword) {
        // Create user + account
        console.log(`Creating admin user: ${adminEmail}...`);
        const userId = uuidv4();
        const hashedPassword = await hashPassword(adminPassword);

        await db.insert(schema.user).values({
          id: userId,
          name: 'Admin',
          email: adminEmail,
          emailVerified: true,
        });

        await db.insert(schema.account).values({
          id: uuidv4(),
          accountId: userId,
          providerId: 'credential',
          userId,
          password: hashedPassword,
        });

        [adminUser] = await db
          .select()
          .from(schema.user)
          .where(eq(schema.user.id, userId))
          .limit(1);
        console.log(`  Created: ${adminEmail}`);
      } else if (!adminUser) {
        console.log(`  User not found: ${adminEmail}`);
        console.log(
          '  Add --admin-password=xxx to create the user automatically.'
        );
      }

      if (adminUser) {
        const superAdminRoleId = createdRoles['super_admin'];
        const [existing] = await db
          .select()
          .from(schema.userRole)
          .where(
            and(
              eq(schema.userRole.userId, adminUser.id),
              eq(schema.userRole.roleId, superAdminRoleId)
            )
          )
          .limit(1);

        if (!existing) {
          await db.insert(schema.userRole).values({
            id: uuidv4(),
            userId: adminUser.id,
            roleId: superAdminRoleId,
          });
          console.log(`  Done: ${adminEmail} is now super_admin`);
        } else {
          console.log(`  Already super_admin: ${adminEmail}`);
        }
      }
    } else {
      console.log('To create an admin user, run:');
      console.log(
        '  pnpm rbac:init --admin-email=admin@example.com --admin-password=your-password'
      );
    }

    console.log('\nRBAC initialization complete.');
  } finally {
    await close();
  }
}

initializeRBAC()
  .catch(console.error)
  .finally(() => process.exit(0));

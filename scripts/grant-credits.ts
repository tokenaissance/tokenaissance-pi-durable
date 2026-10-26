/**
 * Grant credits to one account.
 *
 * Usage:
 *   pnpm credits:grant --email=user@example.com --credits=100 --remote
 *   pnpm credits:grant --email=user@example.com --credits=100            # local DB
 *   pnpm credits:grant --email=user@example.com --credits=100 --expires-days=30 --remote
 *
 * Options:
 *   --email=<address>        required; the account to credit
 *   --credits=<n>            required; positive integer
 *   --description=<text>     default "Granted by support"
 *   --expires-days=<n>       default: no expiry
 *   --remote                 write to the deployed D1 through `wrangler d1 execute`
 *                            (the default writes the database DATABASE_URL points at)
 *
 * The row matches what `grant()` in src/modules/credits/service.ts writes, so the
 * FIFO consumption path treats it like any other grant. It deliberately does not go
 * through that service: the service needs the Worker's `db()` binding, and a D1
 * deployment has no local handle. The remote path is the same SQL, executed by
 * wrangler.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Args {
  email?: string;
  credits?: number;
  description: string;
  expiresDays?: number;
  remote: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (name: string) =>
    argv
      .find((arg) => arg.startsWith(`--${name}=`))
      ?.split('=')
      .slice(1)
      .join('=');

  const creditsRaw = get('credits');
  const credits = creditsRaw === undefined ? undefined : Number(creditsRaw);
  if (
    creditsRaw !== undefined &&
    (!Number.isInteger(credits) || (credits ?? 0) <= 0)
  ) {
    fail(`--credits must be a positive integer, got "${creditsRaw}"`);
  }

  const expiresRaw = get('expires-days');
  const expiresDays = expiresRaw === undefined ? undefined : Number(expiresRaw);
  if (
    expiresRaw !== undefined &&
    (!Number.isInteger(expiresDays) || (expiresDays ?? 0) <= 0)
  ) {
    fail(`--expires-days must be a positive integer, got "${expiresRaw}"`);
  }

  return {
    email: get('email'),
    credits,
    description: get('description') ?? 'Granted by support',
    expiresDays,
    remote: argv.includes('--remote'),
  };
}

function fail(message: string): never {
  console.error(`grant-credits: ${message}`);
  process.exit(1);
}

function usage(): never {
  console.log(`Usage:
  pnpm credits:grant --email=user@example.com --credits=100 --remote
  pnpm credits:grant --email=user@example.com --credits=100

Options: --email= --credits= [--description=] [--expires-days=] [--remote]`);
  process.exit(1);
}

/** The wrangler config's database_name and config path, read without a JSON5 parser. */
function wranglerTarget() {
  const config = process.env.WRANGLER_CONFIG ?? 'wrangler.jsonc';
  const source = readFileSync(config, 'utf8');
  const name = /"database_name"\s*:\s*"([^"]+)"/.exec(source)?.[1];
  if (!name) fail(`no database_name found in ${config}`);
  return { config, name, wrangler: process.env.WRANGLER ?? 'npx' };
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.email || !args.credits) usage();

  const email = args.email;
  const credits = args.credits;
  const description = args.description;
  const expiresAt = args.expiresDays
    ? Date.now() + args.expiresDays * 86_400_000
    : null;

  if (!args.remote) {
    await grantLocal({ email, credits, description, expiresAt });
    return;
  }
  grantRemote({ email, credits, description, expiresAt });
}

async function grantLocal(input: {
  email: string;
  credits: number;
  description: string;
  expiresAt: number | null;
}) {
  // Same three providers assign-role.ts supports, so the script works on any DB.
  const provider = process.env.DATABASE_PROVIDER || 'sqlite';
  const url = process.env.DATABASE_URL || 'file:data/local.db';
  const schema = await import('../src/config/db/schema');
  const { eq, and, sql } = await import('drizzle-orm');

  let db: any;
  let close = () => {};
  if (provider === 'postgres' || provider === 'postgresql') {
    const { drizzle } = await import('drizzle-orm/postgres-js');
    const postgres = (await import('postgres')).default;
    const client = postgres(url, { prepare: false, max: 1 });
    db = drizzle({ client });
    close = () => client.end();
  } else if (provider === 'mysql') {
    const { drizzle } = await import('drizzle-orm/mysql2');
    const mysql = await import('mysql2/promise');
    const connection = await mysql.createConnection(url);
    db = drizzle({ client: connection });
    close = () => connection.end();
  } else {
    const { createClient } = await import('@libsql/client');
    const { drizzle } = await import('drizzle-orm/libsql');
    db = drizzle({ client: createClient({ url }) });
  }

  try {
    const [user] = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, input.email))
      .limit(1);
    if (!user) fail(`user not found: ${input.email}`);

    await db.insert(schema.credit).values({
      id: randomUUID(),
      userId: user.id,
      userEmail: user.email ?? '',
      orderNo: '',
      subscriptionNo: '',
      transactionNo: String(Date.now()),
      transactionType: 'grant',
      transactionScene: 'gift',
      credits: input.credits,
      remainingCredits: input.credits,
      description: input.description,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      status: 'active',
    });

    const [row] = await db
      .select({
        total: sql`coalesce(sum(${schema.credit.remainingCredits}), 0)`,
      })
      .from(schema.credit)
      .where(
        and(
          eq(schema.credit.userId, user.id),
          eq(schema.credit.status, 'active')
        )
      );
    console.log(
      `granted ${input.credits} to ${input.email} — balance now ${row?.total ?? 0}`
    );
  } finally {
    await close();
  }
}

function grantRemote(input: {
  email: string;
  credits: number;
  description: string;
  expiresAt: number | null;
}) {
  const { config, name } = wranglerTarget();
  const dir = mkdtempSync(join(tmpdir(), 'grant-credits-'));

  /**
   * Run a SELECT and return its rows.
   *
   * `--command`, not `--file`: in file mode wrangler reports its own execution
   * summary inside `results` ("Total queries executed", …) instead of the query's
   * rows, which silently produced an undefined user id.
   */
  const query = (sql: string): Array<Record<string, unknown>> => {
    const output = execFileSync(
      'npx',
      [
        'wrangler',
        'd1',
        'execute',
        name,
        '--remote',
        '--config',
        config,
        '--json',
        '--command',
        sql,
      ],
      { encoding: 'utf8' }
    );
    const lines = output.split('\n');
    let start = -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].trim() === '[') {
        start = i;
        break;
      }
    }
    if (start < 0) fail('could not parse wrangler output');
    const parsed = JSON.parse(lines.slice(start).join('\n')) as Array<{
      results?: Array<Record<string, unknown>>;
    }>;
    return parsed[0]?.results ?? [];
  };

  /** Run a write from a file, so multi-line SQL stays readable. */
  const exec = (sql: string, label: string) => {
    const file = join(dir, `${label}.sql`);
    writeFileSync(file, sql);
    const output = execFileSync(
      'npx',
      [
        'wrangler',
        'd1',
        'execute',
        name,
        '--remote',
        '--config',
        config,
        '--file',
        file,
      ],
      { encoding: 'utf8' }
    );
    if (!/executed|Uploading complete|success/i.test(output)) {
      fail(`write failed: ${output.slice(-200)}`);
    }
  };

  const user = query(
    `select id from user where email = ${sqlString(input.email)} limit 1`
  )[0];
  if (!user?.id) fail(`user not found: ${input.email}`);

  const now = Date.now();
  exec(
    `insert into credit (id, user_id, user_email, order_no, subscription_no,
       transaction_no, transaction_type, transaction_scene, credits,
       remaining_credits, description, expires_at, status, created_at, updated_at)
     values (${sqlString(randomUUID())}, ${sqlString(String(user.id))},
       ${sqlString(input.email)}, '', '', ${sqlString(String(now))}, 'grant', 'gift',
       ${input.credits}, ${input.credits}, ${sqlString(input.description)},
       ${input.expiresAt ?? 'null'}, 'active', ${now}, ${now})`,
    'insert'
  );

  const balance = query(
    `select coalesce(sum(remaining_credits), 0) as total from credit
     where user_id = ${sqlString(String(user.id))} and status = 'active'`
  )[0];
  console.log(
    `granted ${input.credits} to ${input.email} (remote) — balance now ${balance?.total ?? '?'}`
  );
}

main().catch((error) =>
  fail(error instanceof Error ? error.message : String(error))
);

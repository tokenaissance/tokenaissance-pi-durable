/**
 * Remote D1 writes through `wrangler d1 execute`, the way `credits:grant`
 * already does them.
 *
 * Only scripts that never run inside a Worker need this: they cannot hold a D1
 * binding, so the only way to reach the deployed database is the wrangler CLI.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface D1Target {
  /** The database to talk to. */
  name: string;
  /** The wrangler config it came from, if any. */
  config?: string;
}

/**
 * Resolve the database name: an explicit `--database=<name>` wins, otherwise the
 * `database_name` in `WRANGLER_CONFIG` (default `wrangler.jsonc`).
 */
export function d1Target(explicit?: string): D1Target {
  if (explicit) return { name: explicit };
  const config = process.env.WRANGLER_CONFIG ?? 'wrangler.jsonc';
  let source: string;
  try {
    source = readFileSync(config, 'utf8');
  } catch {
    throw new Error(
      `no wrangler config at ${config} — pass --database=<name> or set WRANGLER_CONFIG`
    );
  }
  const name = /"database_name"\s*:\s*"([^"]+)"/.exec(source)?.[1];
  if (!name)
    throw new Error(`no database_name in ${config} — pass --database=<name>`);
  return { name, config };
}

/** SQL string literal, with quotes doubled. */
export function quote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** SQL literal for a possibly-absent value. */
export function quoteOrNull(value?: string | null): string {
  return value === undefined || value === null || value === ''
    ? 'NULL'
    : quote(value);
}

/**
 * Run a SELECT and return its rows.
 *
 * `--command`, not `--file`: in file mode wrangler reports its own execution
 * summary inside `results` instead of the query's rows.
 */
export function queryRows(
  target: D1Target,
  sql: string
): Array<Record<string, unknown>> {
  const output = execFileSync(
    'npx',
    [
      'wrangler',
      'd1',
      'execute',
      target.name,
      '--remote',
      ...(target.config ? ['--config', target.config] : []),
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
  if (start < 0)
    throw new Error(`could not parse wrangler output: ${output.slice(-300)}`);
  const parsed = JSON.parse(lines.slice(start).join('\n')) as Array<{
    results?: Array<Record<string, unknown>>;
  }>;
  return parsed[0]?.results ?? [];
}

/**
 * Run a batch of statements from a file, so multi-line SQL stays readable.
 * `--file` is fine for writes: nothing has to be read back out of `results`.
 */
export function executeSql(
  target: D1Target,
  sql: string,
  label = 'statement'
): void {
  const dir = mkdtempSync(join(tmpdir(), 'd1-'));
  const file = join(dir, `${label}.sql`);
  writeFileSync(file, sql);
  const output = execFileSync(
    'npx',
    [
      'wrangler',
      'd1',
      'execute',
      target.name,
      '--remote',
      ...(target.config ? ['--config', target.config] : []),
      '--file',
      file,
    ],
    { encoding: 'utf8' }
  );
  if (!/executed|Uploading complete|success/i.test(output)) {
    throw new Error(`write failed: ${output.slice(-300)}`);
  }
}

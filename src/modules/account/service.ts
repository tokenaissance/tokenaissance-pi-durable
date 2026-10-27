/**
 * Deleting an account, as far as the database is concerned.
 *
 * The worker half lives in the route: the agent object is asked to erase itself
 * first (`SessionGateway.purge`), because its conversation ids name the R2 prefixes
 * and after this runs those rows are gone. This module is the second half — every
 * row that carries the user id, in an order that satisfies the references between
 * the tables.
 *
 * Deleting the `user` row alone was the documented state until now: it removed
 * sign-in and left the account's `AgentSession` object holding every transcript.
 * See `docs/DATA_RETENTION.md`.
 */
import { eq } from 'drizzle-orm';

import { db } from '@/core/db';
import {
  account,
  aiTask,
  apikey,
  chat,
  credit,
  guestPost,
  order,
  post,
  session,
  subscription,
  ticket,
  user,
  userEvent,
  userInvite,
  userRole,
} from '@/config/db/schema';

/** Rows that reference the user, children first; `user` is deleted last. */
const TABLES = [
  account,
  session,
  apikey,
  userRole,
  userInvite,
  credit,
  order,
  subscription,
  chat,
  aiTask,
  ticket,
  guestPost,
  post,
  userEvent,
] as const;

/** Every row that names this user, gone. */
export async function deleteAccountRows(
  userId: string
): Promise<{ deleted: number; user: boolean }> {
  const database = db();
  let deleted = 0;

  for (const table of TABLES) {
    deleted += affected(
      await database.delete(table).where(eq(table.userId, userId))
    );
  }

  const removed = await database.delete(user).where(eq(user.id, userId));
  return { deleted, user: affected(removed) > 0 };
}

/**
 * How many rows a `delete` reported.
 *
 * Drizzle's shape differs by driver (D1 answers `meta.changes`, sqlite answers
 * `changes`), and the number only feeds a log line, so an unknown shape reads as
 * zero rather than throwing after the deletion already happened.
 */
function affected(result: unknown): number {
  const value = result as
    | { meta?: { changes?: number }; changes?: number; rowsAffected?: number }
    | undefined;
  // D1 answers `meta.changes`, libsql `rowsAffected`, better-sqlite3 `changes`.
  return value?.meta?.changes ?? value?.rowsAffected ?? value?.changes ?? 0;
}

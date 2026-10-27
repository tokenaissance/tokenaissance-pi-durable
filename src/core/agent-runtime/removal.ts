/**
 * What removing a conversation has to do, in order.
 *
 * This lives outside the Durable Object because the order is the whole point and it was
 * silently wrong once: `removeBackup` had been dropped by an edit, so a removed
 * conversation's files stayed in R2 and came back on the next prompt that touched the same
 * id. Nothing failed — deleting a prefix is not on any happy path — and only a real removal
 * noticed. With the steps injected, the order and the failure behaviour are testable.
 */

export interface RemovalSteps {
  /** Marks the conversation deleted before anything is torn down. */
  markDeleted(): Promise<void>;
  /** Deletes the conversation's R2 prefix. */
  removeBackup(): Promise<void>;
  /** Stops the container and clears the object's storage. */
  dispose(): Promise<void>;
}

export interface RemovalLog {
  (
    event: 'session.backup_remove_failed' | 'session.sandbox_dispose_failed',
    data: {
      sessionId: string;
      reason: string;
    }
  ): void;
}

/** Whether a conversation may be removed right now. */
export function removalRefusal(
  sessions: Array<{ id: string; busy?: boolean }>,
  sessionId: string
): 'busy' | null {
  const target = sessions.find((session) => session.id === sessionId);
  return target?.busy ? 'busy' : null;
}

/**
 * Runs the steps in order, and never lets a teardown failure keep the conversation on the
 * list: the marker is written first, so the transcript stays out of the list even when the
 * backup or the container cannot be reached.
 */
export async function performRemoval(
  sessionId: string,
  steps: RemovalSteps,
  log: RemovalLog
): Promise<void> {
  await steps.markDeleted();

  // Before the sandbox goes: disposing leaves the R2 prefix behind, and a later restore
  // would bring the files of a deleted conversation back.
  await steps.removeBackup().catch((error: unknown) => {
    log('session.backup_remove_failed', {
      sessionId,
      reason: error instanceof Error ? error.message : String(error),
    });
  });

  // A container's disk is ephemeral, so stopping it discards the workspace with it, and
  // clearing the object's storage lets the platform reclaim the Durable Object.
  await steps.dispose().catch((error: unknown) => {
    log('session.sandbox_dispose_failed', {
      sessionId,
      reason: error instanceof Error ? error.message : String(error),
    });
  });
}

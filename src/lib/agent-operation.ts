// The idempotency key a prompt was submitted with, remembered per conversation.
//
// The host dedupes a submission by its operationId, so the key has to outlive
// the page: after a lost 202, a reload that minted a new id would start a second
// run for the same prompt. `sessionStorage` gives exactly the right scope — one
// tab, one conversation — and survives the reload/retry this exists for.
//
// The functions take the storage as an argument so the policy is testable
// without a DOM; `browserOperationStorage()` is the only part that touches one.

export interface OperationStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface StoredOperation {
  operationId: string;
  /** The prompt this key belongs to; a different prompt mints a new key. */
  text: string;
  /** When the key was minted (epoch ms), for the reuse window. */
  at: number;
}

const KEY_PREFIX = 'agent:operation:';

/**
 * How long an unanswered submission stays a retry key.
 *
 * A run that ends is forgotten explicitly (`forgetSubmission`), so this window
 * only covers a tab that was closed before it saw the run end. It has to stay
 * short: the host dedupes forever, and after the window sending the same prompt
 * again ("continue") must be a new request, not a replay of the old receipt.
 */
export const OPERATION_REUSE_MS = 10 * 60 * 1000;

export function operationStorageKey(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`;
}

function readOperation(
  storage: OperationStorage | null,
  sessionId: string
): StoredOperation | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(operationStorageKey(sessionId));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredOperation>;
    if (
      typeof parsed.operationId !== 'string' ||
      !parsed.operationId ||
      typeof parsed.text !== 'string' ||
      typeof parsed.at !== 'number'
    ) {
      return null;
    }
    return {
      operationId: parsed.operationId,
      text: parsed.text,
      at: parsed.at,
    };
  } catch {
    // A truncated or hand-edited value is not a reason to fail a submit.
    return null;
  }
}

/** The key to resubmit `text` with, when one is still a valid retry key. */
export function recallSubmission(
  storage: OperationStorage | null,
  sessionId: string,
  text: string,
  now = Date.now()
): string | null {
  const stored = readOperation(storage, sessionId);
  if (!stored || stored.text !== text) return null;
  const age = now - stored.at;
  // A clock that moved backwards must not turn a stale key into a fresh one.
  if (age < 0 || age > OPERATION_REUSE_MS) return null;
  return stored.operationId;
}

/**
 * The operationId for a submit: the stored one when this is a retry of the same
 * prompt, otherwise a freshly minted key that is stored before the request goes
 * out (so a reload in between still finds it).
 */
export function beginSubmission(options: {
  storage: OperationStorage | null;
  sessionId: string;
  text: string;
  mint: () => string;
  now?: number;
}): { operationId: string; reused: boolean } {
  const { storage, sessionId, text, mint } = options;
  const now = options.now ?? Date.now();
  const existing = recallSubmission(storage, sessionId, text, now);
  if (existing) return { operationId: existing, reused: true };

  const operationId = mint();
  if (storage) {
    try {
      storage.setItem(
        operationStorageKey(sessionId),
        JSON.stringify({ operationId, text, at: now } satisfies StoredOperation)
      );
    } catch {
      // Storage full or blocked: losing the key degrades to the previous
      // behaviour (a retry may not dedupe); it must never fail the submit.
    }
  }
  return { operationId, reused: false };
}

/**
 * Drop the stored key once the run it started has ended, because the next send
 * is a new request, not a retry. Passing `operationId` makes the removal safe
 * against a newer submission having replaced the key in the meantime.
 */
export function forgetSubmission(
  storage: OperationStorage | null,
  sessionId: string,
  operationId?: string
): void {
  if (!storage) return;
  if (operationId !== undefined) {
    const stored = readOperation(storage, sessionId);
    if (!stored || stored.operationId !== operationId) return;
  }
  try {
    storage.removeItem(operationStorageKey(sessionId));
  } catch {
    // Nothing to recover: the key expires by its reuse window anyway.
  }
}

/** `sessionStorage` when the browser exposes it; null during SSR or when blocked. */
export function browserOperationStorage(): OperationStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

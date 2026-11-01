import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  or,
  sql,
  sum,
} from 'drizzle-orm';

import { db } from '@/core/db';
import {
  atomic,
  AtomicGuardError,
  guard,
  type AtomicStep,
} from '@/core/db/atomic';
import { credit } from '@/config/db/schema';
import { getSnowId, getUuid } from '@/lib/hash';

// --- Enums ---

export enum CreditStatus {
  ACTIVE = 'active',
  EXPIRED = 'expired',
  DELETED = 'deleted',
}

export enum CreditTransactionType {
  GRANT = 'grant',
  CONSUME = 'consume',
}

export enum CreditTransactionScene {
  PAYMENT = 'payment',
  SUBSCRIPTION = 'subscription',
  RENEWAL = 'renewal',
  GIFT = 'gift',
  REWARD = 'reward',
  REFUND = 'refund',
}

type NewCredit = typeof credit.$inferInsert;
type CreditRow = typeof credit.$inferSelect;

// --- Expiration ---

export function calculateCreditExpirationTime(params: {
  creditsValidDays: number;
  currentPeriodEnd?: Date;
}): Date | null {
  const { creditsValidDays, currentPeriodEnd } = params;

  if (!creditsValidDays || creditsValidDays <= 0) {
    return null; // never expires
  }

  if (currentPeriodEnd) {
    return new Date(currentPeriodEnd.getTime());
  }

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + creditsValidDays);
  return expiresAt;
}

function validCreditConditions(userId: string) {
  const now = new Date();
  return and(
    eq(credit.userId, userId),
    eq(credit.transactionType, CreditTransactionType.GRANT),
    eq(credit.status, CreditStatus.ACTIVE),
    gt(credit.remainingCredits, 0),
    or(isNull(credit.expiresAt), gt(credit.expiresAt, now))
  );
}

// --- Balance ---

export async function getBalance(userId: string): Promise<number> {
  const [result] = await db()
    .select({ total: sum(credit.remainingCredits) })
    .from(credit)
    .where(validCreditConditions(userId));

  return parseInt(result?.total || '0');
}

// --- Grant ---

/**
 * One ledger row by its ledger key, or undefined.
 *
 * `transaction_no` is unique, so a caller that supplies a stable key makes a
 * replay find the first write instead of granting or debiting twice.
 */
export async function getCreditByTransactionNo(transactionNo: string) {
  const [row] = await db()
    .select()
    .from(credit)
    .where(eq(credit.transactionNo, transactionNo))
    .limit(1);
  return row;
}

export async function grant(params: {
  userId: string;
  userEmail?: string;
  credits: number;
  description?: string;
  orderNo?: string;
  subscriptionNo?: string;
  scene?: string;
  expiresAt?: Date | null;
  /** Stable ledger key; a replay returns the first row instead of granting again. */
  transactionNo?: string;
}): Promise<NewCredit> {
  if (params.transactionNo) {
    const existing = await getCreditByTransactionNo(params.transactionNo);
    if (existing) return existing;
  }

  const newCredit: NewCredit = {
    id: getUuid(),
    userId: params.userId,
    userEmail: params.userEmail || '',
    transactionNo: params.transactionNo ?? getSnowId(),
    transactionType: CreditTransactionType.GRANT,
    transactionScene: params.scene || CreditTransactionScene.GIFT,
    credits: params.credits,
    remainingCredits: params.credits,
    status: CreditStatus.ACTIVE,
    description: params.description || 'Grant credit',
    orderNo: params.orderNo || '',
    subscriptionNo: params.subscriptionNo || '',
    expiresAt: params.expiresAt !== undefined ? params.expiresAt : null,
  };

  try {
    await db().insert(credit).values(newCredit);
  } catch (error) {
    // The pre-check and the insert are two round trips: a concurrent replay can
    // slip between them. The unique key is the real claim — the loser reads the
    // winner's row and reports success without touching the balance twice.
    if (params.transactionNo) {
      const existing = await getCreditByTransactionNo(params.transactionNo);
      if (existing) return existing;
    }
    throw error;
  }
  return newCredit;
}

// --- Consume (FIFO) ---

/**
 * Guards: none of these grants went negative (a concurrent spend got there
 * first). Chunked because D1 binds at most 100 parameters per statement.
 */
function grantsStayNonNegative(ids: string[]) {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 90) chunks.push(ids.slice(i, i + 90));
  return chunks.map((chunk) =>
    guard({
      table: credit,
      column: 'userId',
      where: inArray(credit.id, chunk),
      require: gte(credit.remainingCredits, 0),
      message: 'Insufficient credits',
    })
  );
}

/**
 * Plan a FIFO consumption without writing anything: returns the steps for
 * `atomic()` (so callers can bundle them with their own writes, as ai-tasks
 * does) plus the consumption record, or null when the balance is too low.
 * Decrements are relative and followed by a non-negative guard, so a
 * concurrent spend makes the whole atomic write fail instead of overdrawing.
 */
export async function planConsume(params: {
  userId: string;
  userEmail?: string;
  credits: number;
  scene?: string;
  description?: string;
  metadata?: string;
  /** Stable ledger key for the consumption row. */
  transactionNo?: string;
}): Promise<{
  consumedCredit: NewCredit;
  steps: (q: any) => AtomicStep[];
} | null> {
  const {
    userId,
    userEmail,
    credits: amount,
    scene,
    description,
    metadata,
  } = params;
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error('Credits to consume must be a positive integer');
  }

  const grants: (typeof credit.$inferSelect)[] = await db()
    .select()
    .from(credit)
    .where(validCreditConditions(userId))
    .orderBy(asc(credit.expiresAt))
    .limit(10_000);

  let remainingToConsume = amount;
  const consumedItems: {
    creditId: string;
    transactionNo: string;
    creditsConsumed: number;
    creditsBefore: number;
    creditsAfter: number;
  }[] = [];
  for (const item of grants) {
    if (remainingToConsume <= 0) break;
    const toConsume = Math.min(remainingToConsume, item.remainingCredits);
    consumedItems.push({
      creditId: item.id,
      transactionNo: item.transactionNo,
      creditsConsumed: toConsume,
      creditsBefore: item.remainingCredits,
      creditsAfter: item.remainingCredits - toConsume,
    });
    remainingToConsume -= toConsume;
  }
  if (remainingToConsume > 0) return null;

  const consumedCredit: NewCredit = {
    id: getUuid(),
    userId,
    userEmail: userEmail || '',
    transactionNo: params.transactionNo ?? getSnowId(),
    transactionType: CreditTransactionType.CONSUME,
    transactionScene: scene || '',
    status: CreditStatus.ACTIVE,
    description: description || '',
    credits: -amount,
    remainingCredits: 0,
    consumedDetail: JSON.stringify(consumedItems),
    metadata: metadata || '',
  };

  return {
    consumedCredit,
    steps: (q) => [
      ...consumedItems.map((item) =>
        q
          .update(credit)
          .set({
            remainingCredits: sql`${credit.remainingCredits} - ${item.creditsConsumed}`,
          })
          .where(eq(credit.id, item.creditId))
      ),
      ...grantsStayNonNegative(consumedItems.map((i) => i.creditId)),
      q.insert(credit).values(consumedCredit),
    ],
  };
}

/**
 * True when `row` is the charge a replay must not repeat: the caller's own
 * debit, still active. A revoked debit (`DELETED`) is a refund record, not a
 * charge — a retried submit after a refund has to debit again.
 */
function isActiveCharge(row: CreditRow, userId: string): boolean {
  return (
    row.status === CreditStatus.ACTIVE &&
    row.userId === userId &&
    row.transactionType === CreditTransactionType.CONSUME
  );
}

/** True when `row` is the caller's own debit that a refund revoked. */
function isRevokedCharge(row: CreditRow, userId: string): boolean {
  return (
    row.status === CreditStatus.DELETED &&
    row.userId === userId &&
    row.transactionType === CreditTransactionType.CONSUME
  );
}

/**
 * The key a revoked row keeps after the live debit reclaims the ledger key.
 * Derived from the row id, so only one conditional update can move the row off
 * `transactionNo`; a replay that loses the update then loses the insert's
 * unique claim and reports a duplicate.
 */
function revokedLedgerKey(transactionNo: string, id: string): string {
  return `${transactionNo}:revoked:${id}`;
}

/**
 * Retries when a concurrent spend wins the race, then gives up as insufficient.
 *
 * With a `transactionNo`, the call is idempotent: a replay finds the existing
 * ledger row (before the write, or after the unique violation a race produces)
 * and returns `{ success: true, duplicate: true }` without debiting again.
 *
 * A row revoked for a refund (`DELETED`) is the exception: it records that the
 * earlier debit was given back, so the replay must debit again. The revoked row
 * gives up the unique key in the same write, and the insert below claims it.
 */
export async function consume(params: {
  userId: string;
  userEmail?: string;
  credits: number;
  scene?: string;
  description?: string;
  metadata?: string;
  /** Stable ledger key; a replay debits once. */
  transactionNo?: string;
}): Promise<{
  success: boolean;
  consumedCredit?: NewCredit;
  duplicate?: boolean;
}> {
  for (let attempt = 0; attempt < 3; attempt++) {
    // Only an active consumption of this user is "already charged". The key
    // also names revoked debits and other ledger rows, which are not charges.
    let revoked: CreditRow | undefined;
    if (params.transactionNo) {
      const existing = await getCreditByTransactionNo(params.transactionNo);
      if (existing) {
        if (isActiveCharge(existing, params.userId)) {
          return { success: true, duplicate: true };
        }
        if (!isRevokedCharge(existing, params.userId)) {
          // Another tenant's row, a grant, or an expired debit already owns the
          // key. Refuse: reporting success would hand out a free debit.
          throw new Error(
            `transaction number already used: ${params.transactionNo}`
          );
        }
        revoked = existing;
      }
    }

    const plan = await planConsume(params);
    if (!plan) return { success: false };
    try {
      await atomic((q) => [
        // The revoked debit still holds the unique key; free it atomically with
        // the new claim. Conditional so two replays cannot both move it: the
        // loser's insert hits the unique key and is read back as a duplicate.
        revoked &&
          q
            .update(credit)
            .set({
              transactionNo: revokedLedgerKey(
                params.transactionNo!,
                revoked.id
              ),
            })
            .where(
              and(
                eq(credit.id, revoked.id),
                eq(credit.transactionNo, params.transactionNo!),
                eq(credit.status, CreditStatus.DELETED)
              )
            ),
        ...plan.steps(q),
      ]);
      return { success: true, consumedCredit: plan.consumedCredit };
    } catch (error) {
      if (error instanceof AtomicGuardError) continue;
      // The insert's unique transaction_no is the claim. A concurrent replay
      // loses here; reading the winner's row proves the debit already happened,
      // and the failed batch wrote nothing.
      if (params.transactionNo) {
        const existing = await getCreditByTransactionNo(params.transactionNo);
        if (existing && isActiveCharge(existing, params.userId)) {
          return { success: true, duplicate: true };
        }
        // A concurrent revoke left the key on a revoked row: retry so the next
        // attempt frees it, instead of reporting a charge that is not there.
        if (existing && isRevokedCharge(existing, params.userId)) continue;
      }
      throw error;
    }
  }
  return { success: false };
}

// --- Deduct for a refunded order ---

/**
 * Plan clawing back up to `credits` for a refunded order. Takes the order's
 * own unspent grant first, then other valid grants (FIFO). Never drives the
 * balance below zero — `deducted` is how many credits will actually come off.
 */
export async function planDeductForRefund(params: {
  userId: string;
  userEmail?: string;
  orderNo: string;
  credits: number;
  description?: string;
}): Promise<{ deducted: number; steps: (q: any) => AtomicStep[] }> {
  const { userId, userEmail, orderNo, credits: amount, description } = params;
  if (!amount || amount <= 0) return { deducted: 0, steps: () => [] };

  const grants: (typeof credit.$inferSelect)[] = await db()
    .select()
    .from(credit)
    .where(validCreditConditions(userId))
    .orderBy(
      sql`case when ${credit.orderNo} = ${orderNo} then 0 else 1 end`,
      asc(credit.expiresAt)
    );

  let remainingToDeduct = amount;
  const consumedItems: {
    creditId: string;
    transactionNo: string;
    creditsConsumed: number;
    creditsBefore: number;
    creditsAfter: number;
  }[] = [];
  for (const item of grants) {
    if (remainingToDeduct <= 0) break;
    const toDeduct = Math.min(remainingToDeduct, item.remainingCredits);
    consumedItems.push({
      creditId: item.id,
      transactionNo: item.transactionNo,
      creditsConsumed: toDeduct,
      creditsBefore: item.remainingCredits,
      creditsAfter: item.remainingCredits - toDeduct,
    });
    remainingToDeduct -= toDeduct;
  }

  const deducted = amount - remainingToDeduct;
  if (deducted === 0) return { deducted: 0, steps: () => [] };

  return {
    deducted,
    steps: (q) => [
      ...consumedItems.map((item) =>
        q
          .update(credit)
          .set({
            remainingCredits: sql`${credit.remainingCredits} - ${item.creditsConsumed}`,
          })
          .where(eq(credit.id, item.creditId))
      ),
      ...grantsStayNonNegative(consumedItems.map((i) => i.creditId)),
      q.insert(credit).values({
        id: getUuid(),
        userId,
        userEmail: userEmail || '',
        orderNo,
        transactionNo: getSnowId(),
        transactionType: CreditTransactionType.CONSUME,
        transactionScene: CreditTransactionScene.REFUND,
        status: CreditStatus.ACTIVE,
        description: description || 'Refund deduct',
        credits: -deducted,
        remainingCredits: 0,
        consumedDetail: JSON.stringify(consumedItems),
      } satisfies NewCredit),
    ],
  };
}

// --- Revoke (restore credits from a consumed record) ---

/** Reverse a consumption identified by its own row id (e.g. a failed AI task). */
export async function revokeConsumption(consumeCreditId: string) {
  const [consumeRecord] = await db()
    .select()
    .from(credit)
    .where(
      and(
        eq(credit.id, consumeCreditId),
        eq(credit.transactionType, CreditTransactionType.CONSUME),
        eq(credit.status, CreditStatus.ACTIVE)
      )
    )
    .limit(1);

  if (!consumeRecord || !consumeRecord.consumedDetail) return;

  const items: { creditId: string; creditsConsumed: number }[] = JSON.parse(
    consumeRecord.consumedDetail
  );

  try {
    await atomic((q) => [
      // Claim the consumption record first: a retried or concurrent revoke
      // (e.g. a provider's failure callback delivered twice) must restore once.
      guard({
        table: credit,
        column: 'userId',
        where: eq(credit.id, consumeCreditId),
        require: eq(credit.status, CreditStatus.ACTIVE),
        message: 'Already revoked',
      }),
      q
        .update(credit)
        .set({ status: CreditStatus.DELETED })
        .where(eq(credit.id, consumeCreditId)),
      // Atomic increment per source grant — no read-modify-write race.
      ...items.map((item) =>
        q
          .update(credit)
          .set({
            remainingCredits: sql`${credit.remainingCredits} + ${item.creditsConsumed}`,
          })
          .where(eq(credit.id, item.creditId))
      ),
    ]);
  } catch (error) {
    if (error instanceof AtomicGuardError) return; // already revoked
    throw error;
  }
}

/** One entry of a consumption row's `consumed_detail`: a grant and what left it. */
interface ConsumedItem {
  creditId: string;
  creditsConsumed: number;
}

/**
 * Parse `consumed_detail` defensively. The column is written by this module, but
 * a corrupt row must fall back to a plain refund grant, never throw and never
 * restore credits to a grant it cannot name.
 */
function parseConsumedItems(raw: string | null | undefined): ConsumedItem[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ConsumedItem =>
        !!item &&
        typeof item === 'object' &&
        typeof (item as ConsumedItem).creditId === 'string' &&
        Number.isFinite((item as ConsumedItem).creditsConsumed) &&
        (item as ConsumedItem).creditsConsumed > 0
    );
  } catch {
    return [];
  }
}

/**
 * Reverse a debit, at most once.
 *
 * `transactionNo` is the refund's own ledger key; `debitTransactionNo` names
 * the debit being reversed. When that row is readable, still active and
 * completely reversed, the grants it consumed get exactly their credits back
 * and the debit row is marked revoked as the claim — so a refund never invents
 * credits without a debit behind them. When the debit's detail is unavailable
 * (or only part of it is being reversed), a refund `grant` row under
 * `transactionNo` credits the same amount instead.
 *
 * `credits` never exceeds the original debit: a readable debit row caps it at
 * its own amount. A replay is a no-op, whether it finds the refund row or an
 * already-revoked debit.
 */
export async function revoke(params: {
  userId: string;
  credits: number;
  transactionNo: string;
  /** Ledger key of the debit being reversed, when the caller knows it. */
  debitTransactionNo?: string;
  userEmail?: string;
  description?: string;
}): Promise<{ revoked: number; duplicate?: boolean }> {
  const requested = Number.isFinite(params.credits)
    ? Math.max(0, Math.floor(params.credits))
    : 0;
  if (requested <= 0) return { revoked: 0 };

  // The refund's own key: a replay reads the first refund instead of writing a
  // second one. Checked before the debit, so a recorded refund survives a debit
  // row that later becomes unreadable.
  const refundRow = await getCreditByTransactionNo(params.transactionNo);
  if (refundRow) {
    return { revoked: Math.max(0, refundRow.credits), duplicate: true };
  }

  const debit = params.debitTransactionNo
    ? await getCreditByTransactionNo(params.debitTransactionNo)
    : undefined;
  if (params.debitTransactionNo) {
    // A named debit that is missing, belongs to someone else, or is not a
    // consumption cannot be reversed: refusing beats minting credits.
    if (
      !debit ||
      debit.userId !== params.userId ||
      debit.transactionType !== CreditTransactionType.CONSUME
    ) {
      return { revoked: 0 };
    }
    // Already revoked by an earlier call (or a concurrent one that committed
    // first): there is nothing left to restore.
    if (debit.status !== CreditStatus.ACTIVE) {
      return { revoked: 0, duplicate: true };
    }
  }

  const debitTotal = debit ? Math.abs(debit.credits) : requested;
  const amount = Math.min(requested, debitTotal);
  if (amount <= 0) return { revoked: 0 };

  const items = parseConsumedItems(debit?.consumedDetail);
  const consumed = items.reduce((sum, item) => sum + item.creditsConsumed, 0);
  // Only a full, readable reversal restores the source grants in place; a
  // partial one (or a detail that does not add up to the debit) falls through
  // to the refund row, which returns exactly `amount` and never more.
  if (debit && items.length > 0 && consumed === amount) {
    try {
      await atomic((q) => [
        // Claim the debit first: the status guard is what makes a replay (or a
        // concurrent duplicate) restore nothing.
        guard({
          table: credit,
          column: 'userId',
          where: eq(credit.id, debit.id),
          require: eq(credit.status, CreditStatus.ACTIVE),
          message: 'Already revoked',
        }),
        q
          .update(credit)
          .set({ status: CreditStatus.DELETED })
          .where(eq(credit.id, debit.id)),
        // Relative increments: no read-modify-write on the balances.
        ...items.map((item) =>
          q
            .update(credit)
            .set({
              remainingCredits: sql`${credit.remainingCredits} + ${item.creditsConsumed}`,
            })
            .where(
              and(
                eq(credit.id, item.creditId),
                eq(credit.userId, params.userId)
              )
            )
        ),
      ]);
      return { revoked: consumed };
    } catch (error) {
      if (error instanceof AtomicGuardError) {
        return { revoked: 0, duplicate: true }; // already revoked
      }
      throw error;
    }
  }

  // No readable detail (or a partial reversal): record the refund as its own
  // grant, keyed by `transactionNo`, so the ledger shows where the credits came
  // from and a repeat cannot add them twice.
  await grant({
    userId: params.userId,
    userEmail: params.userEmail,
    credits: amount,
    scene: CreditTransactionScene.REFUND,
    description: params.description || 'Refund',
    transactionNo: params.transactionNo,
  });
  return { revoked: amount };
}

/**
 * Record a settlement that charged nothing but still has a plan to echo.
 *
 * A run that cannot pay its remainder records a shortfall instead of a debit,
 * and a retry must read that same plan back: pricing it again against a
 * balance the customer may have topped up since would charge one operation
 * twice. The row is a zero-credit consumption — it cannot move the balance —
 * and its unique `transaction_no` is the settlement's claim.
 */
export async function recordSettlement(params: {
  userId: string;
  userEmail?: string;
  transactionNo: string;
  scene?: string;
  description?: string;
  metadata?: string;
}): Promise<NewCredit> {
  const existing = await getCreditByTransactionNo(params.transactionNo);
  if (existing) return existing;

  const row: NewCredit = {
    id: getUuid(),
    userId: params.userId,
    userEmail: params.userEmail || '',
    transactionNo: params.transactionNo,
    transactionType: CreditTransactionType.CONSUME,
    transactionScene: params.scene || '',
    status: CreditStatus.ACTIVE,
    description: params.description || '',
    credits: 0,
    remainingCredits: 0,
    consumedDetail: '[]',
    metadata: params.metadata || '',
  };

  try {
    await db().insert(credit).values(row);
  } catch (error) {
    // The unique key is the claim: a concurrent settlement wrote first, and
    // its plan is the one a replay must echo.
    const raced = await getCreditByTransactionNo(params.transactionNo);
    if (raced) return raced;
    throw error;
  }
  return row;
}

// --- Auto-grant for new user ---

export async function grantForNewUser(params: {
  userId: string;
  userEmail?: string;
  configs: Record<string, string>;
}) {
  const { userId, userEmail, configs } = params;

  if (configs.initial_credits_enabled !== 'true') return;

  const credits = parseInt(configs.initial_credits_amount) || 0;
  if (credits <= 0) return;

  const validDays = parseInt(configs.initial_credits_valid_days) || 0;
  const description = configs.initial_credits_description || 'Initial credits';

  const expiresAt = calculateCreditExpirationTime({
    creditsValidDays: validDays,
  });

  return grant({
    userId,
    userEmail,
    credits,
    description,
    scene: CreditTransactionScene.GIFT,
    expiresAt,
  });
}

// --- History ---

export async function getHistory(userId: string, limit = 50) {
  return db()
    .select()
    .from(credit)
    .where(and(eq(credit.userId, userId), isNull(credit.deletedAt)))
    .orderBy(desc(credit.createdAt))
    .limit(limit);
}

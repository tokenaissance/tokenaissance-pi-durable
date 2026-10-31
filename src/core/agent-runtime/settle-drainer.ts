/**
 * Settlement drainer (Frameworks & Drivers layer).
 *
 * A settlement that could not be delivered is written to the object's storage
 * as `settle-intent:{operationId}` and drained here. The drain rides the
 * `Lifecycle` alarm — the same alarm PiHarness already uses — never
 * `waitUntil`, so a failed POST survives eviction and a deploy.
 *
 * Backoff: one minute, doubling, capped at one hour. After 24 hours a retryable
 * failure is surrendered and logged (`agent_settle_surrendered`): the
 * customer's run happened, and a charge no one can deliver must be visible to
 * an operator rather than retried forever. A *non-retryable* failure is not
 * retried at all: the server refused the intent itself, so the first refusal is
 * logged (`agent_settle_refused`) and dropped. That is the deadline rule —
 * retryable = 24h from the first failure, non-retryable = one attempt.
 *
 * The closures are supplied by the composition root because the runtime
 * owns the intent format:
 * - `flush(operationId)` posts the stored intent and reports whether it was
 *   accepted, and whether a failure may succeed on a retry.
 * - `list()` returns the ids of intents still on disk.
 * - `drop(operationId)` deletes a surrendered intent.
 * - `recoverPending()` (optional) turns a durable "run ended, not yet priced"
 *   marker into an intent. It exists because `submit` hands settlement to
 *   `waitUntil`, so an eviction between `run_end` and the intent write used to
 *   lose the charge; the runtime owns the marker format, the drainer only knows
 *   to call it before listing.
 *
 * onStart re-queues every surviving intent instead of posting inline: startup
 * holds `blockConcurrencyWhile` and resets the object after 30 seconds, so a
 * slow network call there would take the whole object down. `recoverPending` is
 * held to the same rule: it may read local state and write intents, never POST.
 */

import { logAgent } from '@/server/agent/telemetry';
import {
  LifecycleCapability,
  type LifecycleJobContext,
  type LifecycleJobOutcome,
} from 'agents/lifecycle';

import type { SettleResult } from '@/modules/agent/ports/settle';

export interface SettleDrainerPorts {
  /** Post one stored intent; `ok` only when the Worker accepted it (2xx). */
  flush(operationId: string): Promise<SettleResult>;
  /** Ids of `settle-intent:*` records still on disk. */
  list(): Promise<string[]>;
  /** Remove a surrendered intent so startup recovery cannot retry it past the deadline. */
  drop(operationId: string): Promise<void>;
  /**
   * Optional startup repair for an operation whose run ended but whose intent
   * never landed (the isolate was evicted first). Writes the missing intent and
   * nothing else: this runs under `blockConcurrencyWhile`, so no network calls.
   */
  recoverPending?(): Promise<void>;
}

const INITIAL_DELAY_MS = 60_000;
const MAX_DELAY_MS = 60 * 60_000;
const DEADLINE_MS = 24 * 60 * 60_000;

/** One durable job per intent; re-pushing the id replaces its due time. */
const JOB_FN = 'flush';
const jobId = (operationId: string) => `settle:${operationId}`;
const stateKey = (operationId: string) => `settle-retry:${operationId}`;

interface RetryState {
  /** When the intent first failed; the 24h deadline is measured from here. */
  firstAt: number;
  attempts: number;
}

export class SettleDrainer extends LifecycleCapability {
  static readonly ID = 'agent-settle';

  constructor(private readonly ports: SettleDrainerPorts) {
    super(SettleDrainer.ID);
  }

  /** Recover intents that were on disk when the object last stopped. */
  async onStart(): Promise<void> {
    // Before listing: a marker whose run ended but whose intent never landed
    // becomes an intent here, so the loop below schedules it like any other.
    // A failure must not block the intents that are already on disk.
    if (this.ports.recoverPending) {
      await this.ports.recoverPending().catch(() => {});
    }
    for (const operationId of await this.ports.list().catch(() => [])) {
      const state = await this.state(operationId);
      await this.schedule(operationId, state ?? this.fresh(), 0);
    }
  }

  /** Queue a newly failed settlement; called by the composition root. */
  async enqueue(operationId: string): Promise<void> {
    const state = await this.state(operationId);
    await this.schedule(operationId, state ?? this.fresh(), 0);
  }

  async onJob({ job }: LifecycleJobContext): Promise<LifecycleJobOutcome> {
    const operationId = (job.payload as { operationId?: string } | undefined)
      ?.operationId;
    if (!operationId) return;

    const state = (await this.state(operationId)) ?? this.fresh();
    const result = await this.ports
      .flush(operationId)
      // A closure that throws is transport trouble, not a refusal.
      .catch(
        (error: unknown): SettleResult => ({
          ok: false,
          retryable: true,
          reason: error instanceof Error ? error.message : String(error),
        })
      );
    if (result.ok) {
      await this.lifecycle.storage.delete(stateKey(operationId));
      return;
    }

    const attempts = state.attempts + 1;
    if (!result.retryable) {
      // The server refused this intent, so a retry cannot change the answer.
      // Log it once and drop it: keeping it would make every future `onStart`
      // list it again, which is the "retried forever" this flag exists to stop.
      await this.ports.drop(operationId).catch(() => {});
      await this.lifecycle.storage.delete(stateKey(operationId));
      logAgent('agent_settle_refused', {
        operationId,
        attempts,
        reason: result.reason,
      });
      return;
    }

    const delay = Math.min(
      MAX_DELAY_MS,
      INITIAL_DELAY_MS * 2 ** Math.min(attempts - 1, 20)
    );
    const nextAt = Date.now() + delay;
    if (nextAt - state.firstAt >= DEADLINE_MS) {
      // Giving up is a fact an operator must see: the run was never charged.
      // The intent goes with the retry state, otherwise `onStart` lists it again
      // after the next eviction and retries past the deadline forever.
      await this.ports.drop(operationId).catch(() => {});
      await this.lifecycle.storage.delete(stateKey(operationId));
      logAgent('agent_settle_surrendered', {
        operationId,
        attempts,
        waitedMs: Date.now() - state.firstAt,
      });
      return;
    }

    await this.lifecycle.storage.put(stateKey(operationId), {
      firstAt: state.firstAt,
      attempts,
    } satisfies RetryState);
    return { rescheduleAt: nextAt };
  }

  private fresh(): RetryState {
    return { firstAt: Date.now(), attempts: 0 };
  }

  private async state(operationId: string): Promise<RetryState | undefined> {
    return this.lifecycle.storage.get<RetryState>(stateKey(operationId));
  }

  private async schedule(
    operationId: string,
    state: RetryState,
    delayMs: number
  ): Promise<void> {
    await this.lifecycle.storage.put(stateKey(operationId), state);
    await this.lifecycle.jobs.push({
      id: jobId(operationId),
      fn: JOB_FN,
      time: Date.now() + delayMs,
      payload: { operationId },
    });
  }
}

/**
 * In-process job queue. The ONLY writer is `routes/dispatch.ts` — there is
 * no periodic polling. The work execution loop (`workers/tick.ts`) drains
 * this queue; failures schedule a retry with backoff via a timer.
 *
 * Dedupe is by LIVE `jobId`: a job is live from the moment it is accepted
 * until `markDone`, including while it waits on a retry timer. A push for a
 * live job no-ops, whoever sent it (enqueue, sweep or boot reconciliation).
 * Once the job is done the same id is accepted again, because a push the
 * dashboard still sends means the DB row never reached a terminal state.
 */

import { log } from "../log.js";

const logv = log.child({ module: "dispatch-queue" });

export interface DispatchJob {
  jobId: string;
  paymentId: string;
  attempts: number;
  maxAttempts: number;
  /** Epoch ms of the job's FIRST execution attempt — the retry deadline
   * is measured from here, not from each attempt. Set by tick.ts. */
  firstStartedAtMs?: number;
}

interface QueueState {
  /** Jobs ready to be picked up by the executor. */
  pending: DispatchJob[];
  /** Job-ids currently being executed or waiting on a retry timer. */
  inFlight: Set<string>;
  /** Job-ids accepted and not yet done: pending + inFlight (see above). */
  live: Set<string>;
  /** Per-job retry timers (so they can be cancelled on shutdown). */
  retryTimers: Map<string, NodeJS.Timeout>;
  /** Is the executor running? (prevents concurrent drain). */
  draining: boolean;
  /** Resolver for the drain promise so callers can `await` it. */
  drainWaiters: Array<() => void>;
}

const state: QueueState = {
  pending: [],
  inFlight: new Set(),
  live: new Set(),
  retryTimers: new Map(),
  draining: false,
  drainWaiters: [],
};

/**
 * Enqueue a job. Returns `{accepted: true, deduped: true}` (caller treats it
 * as success) when this worker already holds the job.
 */
export function enqueueLocal(
  job: DispatchJob,
): { accepted: true; deduped: boolean } {
  if (state.live.has(job.jobId)) {
    return { accepted: true, deduped: true };
  }
  state.live.add(job.jobId);
  state.pending.push(job);
  notifyWaiters();
  return { accepted: true, deduped: false };
}

/** Pop the next job to execute, or `null` if empty. */
export function takeNext(): DispatchJob | null {
  const job = state.pending.shift() ?? null;
  if (job) state.inFlight.add(job.jobId);
  return job;
}

/** Mark a job as done (successfully or terminally); its id can be pushed again. */
export function markDone(jobId: string): void {
  state.inFlight.delete(jobId);
  state.live.delete(jobId);
}

/** Number of jobs waiting. Exported for `/health`. */
export function pendingCount(): number {
  return state.pending.length;
}

/** Number of jobs currently being executed. */
export function inFlightCount(): number {
  return state.inFlight.size;
}

/** Cancel any pending retry timers — call on worker shutdown. */
export function cancelAllRetries(): void {
  for (const t of state.retryTimers.values()) clearTimeout(t);
  state.retryTimers.clear();
}

/**
 * Schedule a retry. Pure: this is just bookkeeping around `setTimeout`.
 * `delayMs` is computed by the caller (exponential backoff, etc.).
 *
 * The job stays live while it waits, so a sweep push can't start a second
 * copy; the timer re-queues it directly instead of going through dedupe.
 */
export function scheduleRetry(job: DispatchJob, delayMs: number): void {
  const t = setTimeout(() => {
    state.retryTimers.delete(job.jobId);
    state.inFlight.delete(job.jobId); // free the slot before re-queueing
    state.pending.push(job);
    notifyWaiters();
  }, delayMs);
  state.retryTimers.set(job.jobId, t);
  logv.debug(`scheduled retry jobId=${job.jobId} attempts=${job.attempts} in ${delayMs}ms`);
}

/**
 * Drain the queue: returns a promise that resolves the next time a job
 * is available OR the queue is already non-empty right now. Used by the
 * executor loop so it doesn't need to spin on `setInterval`.
 */
export function nextAvailable(): Promise<void> {
  if (state.pending.length > 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    state.drainWaiters.push(resolve);
  });
}

function notifyWaiters(): void {
  const waiters = state.drainWaiters.splice(0);
  for (const w of waiters) w();
}

/** Test-only: reset internal state. */
export function _resetForTests(): void {
  cancelAllRetries();
  state.pending.length = 0;
  state.inFlight.clear();
  state.live.clear();
  state.drainWaiters.length = 0;
  state.draining = false;
}
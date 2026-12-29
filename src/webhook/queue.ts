/**
 * In-process webhook delivery queue. Same push model as the verifier queue:
 * the dashboard pushes a delivery id, this worker claims that row, sends it
 * and posts the outcome back. No polling.
 *
 * Retries after a failed attempt run on a local timer at the `nextAttemptAt`
 * we reported. Everything held here is also a row in the dashboard's
 * `WebhookDelivery` table, so if this process dies the dashboard's sweep
 * re-pushes whatever is due.
 *
 * Delivery is at-least-once: merchants dedupe on `x-pygate-delivery-id`.
 */
import { claimWebhookDelivery } from "../dashboard-client.js";
import { log } from "../log.js";
import { settleWithin } from "../settle.js";
import { deliverWebhook } from "./deliver.js";

const logv = log.child({ module: "webhook-queue" });

/** Deliveries are network-bound, but one slow merchant must not hog sockets. */
const MAX_CONCURRENT = Math.max(1, Number(process.env.WEBHOOK_MAX_CONCURRENCY ?? 5));

const pending: string[] = [];
/** Queued, sending, or waiting on a retry timer. A push for these no-ops. */
const live = new Set<string>();
const retryTimers = new Map<string, NodeJS.Timeout>();
const running = new Set<Promise<void>>();
let stopping = false;

export function enqueueWebhook(deliveryId: string): { deduped: boolean } {
  if (live.has(deliveryId)) return { deduped: true };
  live.add(deliveryId);
  pending.push(deliveryId);
  pump();
  return { deduped: false };
}

function pump(): void {
  while (!stopping && running.size < MAX_CONCURRENT) {
    const deliveryId = pending.shift();
    if (deliveryId === undefined) return;
    const task = runOne(deliveryId).finally(() => {
      running.delete(task);
      pump();
    });
    running.add(task);
  }
}

async function runOne(deliveryId: string): Promise<void> {
  let retryAt: Date | null = null;
  try {
    const claim = await claimWebhookDelivery(deliveryId);
    if (!claim) {
      logv.info(`delivery ${deliveryId} is no longer pending, nothing to send`);
      return;
    }
    const outcome = await deliverWebhook({ claim });
    retryAt = outcome.nextAttemptAt ?? null;
  } catch (err) {
    // The claim or the outcome report failed. The row is still PENDING or
    // PROCESSING on the dashboard, so the sweep picks it up.
    logv.error(
      `delivery ${deliveryId} could not be completed: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (retryAt && !stopping) scheduleRetry(deliveryId, retryAt);
    else live.delete(deliveryId);
  }
}

function scheduleRetry(deliveryId: string, at: Date): void {
  const timer = setTimeout(() => {
    retryTimers.delete(deliveryId);
    pending.push(deliveryId);
    pump();
  }, Math.max(0, at.getTime() - Date.now()));
  retryTimers.set(deliveryId, timer);
}

/**
 * Stop starting deliveries and wait up to `graceMs` for the ones being sent.
 * Returns how many were still running when the grace period ended.
 */
export async function drainWebhooks(graceMs: number): Promise<number> {
  stopping = true;
  for (const t of retryTimers.values()) clearTimeout(t);
  retryTimers.clear();
  await settleWithin([...running], graceMs);
  return running.size;
}

/** Test-only: reset internal state. */
export function _resetForTests(): void {
  for (const t of retryTimers.values()) clearTimeout(t);
  retryTimers.clear();
  pending.length = 0;
  live.clear();
  running.clear();
  stopping = false;
}

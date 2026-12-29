/**
 * Tests for the in-memory dispatch queue.
 *
 * Goal: pin the contract that makes the push-only architecture safe:
 *   - Duplicate pushes are deduped (no double-execution).
 *   - The executor wakes only when work arrives (no busy-wait).
 *   - Retry timers correctly release in-flight slots before re-enqueueing.
 */
import { describe, expect, it, beforeEach } from "vitest";
import {
  _resetForTests,
  enqueueLocal,
  inFlightCount,
  markDone,
  nextAvailable,
  pendingCount,
  scheduleRetry,
  takeNext,
  type DispatchJob,
} from "../src/workers/dispatch-queue.js";

function makeJob(overrides: Partial<DispatchJob> = {}): DispatchJob {
  return {
    jobId: "job-1",
    paymentId: "pay-1",
    attempts: 0,
    maxAttempts: 3,
    ...overrides,
  };
}

beforeEach(() => {
  _resetForTests();
});

describe("enqueueLocal", () => {
  it("accepts a fresh job and reports deduped=false", () => {
    const r = enqueueLocal(makeJob());
    expect(r).toEqual({ accepted: true, deduped: false });
    expect(pendingCount()).toBe(1);
  });

  it("dedupes a job that is queued, running or waiting to retry", () => {
    enqueueLocal(makeJob());
    expect(enqueueLocal(makeJob()).deduped).toBe(true); // queued
    takeNext();
    expect(enqueueLocal(makeJob()).deduped).toBe(true); // running
    scheduleRetry(makeJob({ attempts: 1 }), 60_000);
    expect(enqueueLocal(makeJob()).deduped).toBe(true); // waiting to retry
    expect(pendingCount()).toBe(0);
  });

  it("accepts the same job again once it is done, so a sweep can recover it", () => {
    enqueueLocal(makeJob());
    takeNext();
    markDone("job-1");
    expect(enqueueLocal(makeJob({ attempts: 1 })).deduped).toBe(false);
    expect(pendingCount()).toBe(1);
  });

  it("treats different job ids as distinct jobs", () => {
    enqueueLocal(makeJob({ jobId: "j-1" }));
    enqueueLocal(makeJob({ jobId: "j-2" }));
    expect(pendingCount()).toBe(2);
  });
});

describe("takeNext + markDone", () => {
  it("pops the next job and marks it in-flight", () => {
    enqueueLocal(makeJob({ jobId: "a" }));
    enqueueLocal(makeJob({ jobId: "b" }));
    const first = takeNext();
    expect(first?.jobId).toBe("a");
    expect(inFlightCount()).toBe(1);
    expect(pendingCount()).toBe(1);
    markDone("a");
    expect(inFlightCount()).toBe(0);
  });

  it("returns null when the queue is empty", () => {
    expect(takeNext()).toBeNull();
  });
});

describe("nextAvailable", () => {
  it("resolves immediately if work is already queued", async () => {
    enqueueLocal(makeJob());
    await expect(nextAvailable()).resolves.toBeUndefined();
  });

  it("wakes the executor when a push arrives", async () => {
    const waiter = nextAvailable();
    // Simulate the dispatch router pushing a job.
    setTimeout(() => enqueueLocal(makeJob({ jobId: "wake" })), 5);
    const start = Date.now();
    await waiter;
    expect(Date.now() - start).toBeLessThan(500);
    expect(pendingCount()).toBe(1);
  });
});

describe("scheduleRetry", () => {
  it("re-enqueues the job after the timer fires", async () => {
    const job = makeJob({ jobId: "retry-1", attempts: 1 });
    enqueueLocal(job);
    takeNext();
    expect(inFlightCount()).toBe(1);

    scheduleRetry({ ...job, attempts: 2 }, 10);
    await new Promise((r) => setTimeout(r, 50));
    expect(pendingCount()).toBe(1);
    // inFlight must be released before the re-enqueue, otherwise the
    // executor would never re-execute it.
    expect(inFlightCount()).toBe(0);
  });
});
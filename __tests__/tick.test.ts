/** Executor behaviour that decides whether a job can get lost. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/dashboard-client.js", () => ({
  postVerifierFail: vi.fn(),
  postVerifierRetry: vi.fn(),
}));
vi.mock("../src/verifier/run.js", () => ({ runVerifierJob: vi.fn() }));

import { postVerifierFail, postVerifierRetry } from "../src/dashboard-client.js";
import { runVerifierJob } from "../src/verifier/run.js";
import {
  _resetForTests,
  enqueueLocal,
  inFlightCount,
  pendingCount,
} from "../src/workers/dispatch-queue.js";
import { drainWorkers, startWorkers } from "../src/workers/tick.js";

const run = vi.mocked(runVerifierJob);
const job = { jobId: "j1", paymentId: "p1", attempts: 0, maxAttempts: 3 };
const done = { result: { status: "SKIPPED", reason: "" }, autoApproved: false } as const;

beforeEach(() => {
  vi.resetAllMocks();
  _resetForTests();
  startWorkers();
});
afterEach(() => drainWorkers(0));

describe("drainWorkers", () => {
  it("waits for the running job and leaves queued ones unstarted", async () => {
    let finish!: () => void;
    run.mockImplementation(() => new Promise((r) => (finish = () => r(done))));
    enqueueLocal(job);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

    let left: number | undefined;
    const drained = drainWorkers(5_000).then((n) => (left = n));
    enqueueLocal({ ...job, jobId: "j2" });
    await new Promise((r) => setTimeout(r, 30));
    expect(left).toBeUndefined();

    finish();
    await drained;
    expect(left).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("gives up after the grace period and reports what was cut off", async () => {
    run.mockImplementation(() => new Promise(() => {}));
    enqueueLocal(job);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await expect(drainWorkers(20)).resolves.toBe(1);
  });
});

describe("failed jobs", () => {
  it("keeps the job for a local retry while the budget lasts", async () => {
    run.mockRejectedValue(new Error("bank down"));
    vi.mocked(postVerifierRetry).mockResolvedValue({ ok: true, terminal: false });
    enqueueLocal(job);
    await vi.waitFor(() => expect(postVerifierRetry).toHaveBeenCalled());
    expect(enqueueLocal(job).deduped).toBe(true);
  });

  it("stops when the dashboard says the budget is spent", async () => {
    run.mockRejectedValue(new Error("bank down"));
    vi.mocked(postVerifierRetry).mockResolvedValue({ ok: true, terminal: true });
    enqueueLocal(job);
    await vi.waitFor(() => expect(postVerifierRetry).toHaveBeenCalled());
    await vi.waitFor(() => expect(inFlightCount()).toBe(0));
    expect(pendingCount()).toBe(0);
    expect(postVerifierFail).not.toHaveBeenCalled();
  });
});

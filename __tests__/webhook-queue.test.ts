/** Merchant webhook sending: what goes out, and when it is retried. */
import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/dashboard-client.js", () => ({
  claimWebhookDelivery: vi.fn(),
  postWebhookResult: vi.fn(),
}));

import { claimWebhookDelivery, postWebhookResult } from "../src/dashboard-client.js";
import { _resetForTests, drainWebhooks, enqueueWebhook } from "../src/webhook/queue.js";

const claim = vi.mocked(claimWebhookDelivery);
const report = vi.mocked(postWebhookResult);
const fetchMock = vi.fn<typeof fetch>();

const payload = JSON.stringify({ orderId: "ord_1", status: "APPROVED" });
const hmac = (secret: string) => createHmac("sha256", secret).update(payload).digest("hex");
const row = {
  deliveryId: "dly_1",
  paymentId: "pay_1",
  webhookId: null,
  url: "https://merchant.test/hook",
  payload,
  signature: `sha256=${hmac("api-key")}`,
  idempotencyKey: "k",
  attempt: 0,
  maxAttempts: 4,
  webhookUrl: null,
  webhookSigningSecret: null,
};
const sentHeaders = () => new Headers(fetchMock.mock.calls[0]![1]!.headers);

beforeEach(() => {
  vi.resetAllMocks();
  _resetForTests();
  vi.stubGlobal("fetch", fetchMock);
  claim.mockResolvedValue(row);
  report.mockResolvedValue({ ok: true });
  fetchMock.mockImplementation(async () => new Response("ok"));
});
// All test files share one process, so give the real fetch back.
afterAll(() => vi.unstubAllGlobals());

afterEach(() => {
  vi.useRealTimers();
  _resetForTests();
});

describe("sending", () => {
  it("sends the claimed delivery once and reports DONE", async () => {
    expect(enqueueWebhook("dly_1").deduped).toBe(false);
    expect(enqueueWebhook("dly_1").deduped).toBe(true);
    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        "dly_1",
        expect.objectContaining({ finalStatus: "DONE", statusCode: 200, attempt: 1 }),
      ),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(row.url);
    expect(sentHeaders().get("x-pygate-signature")).toBe(row.signature);
    expect(sentHeaders().get("x-pygate-delivery-id")).toBe("dly_1");
  });

  it("adds the sha256= prefix to rows stored without it", async () => {
    claim.mockResolvedValue({ ...row, signature: hmac("api-key") });
    enqueueWebhook("dly_1");
    await vi.waitFor(() => expect(report).toHaveBeenCalled());
    expect(sentHeaders().get("x-pygate-signature")).toBe(`sha256=${hmac("api-key")}`);
  });

  it("signs subscription deliveries with the subscription's current secret", async () => {
    claim.mockResolvedValue({
      ...row,
      webhookId: "wh_1",
      webhookUrl: "https://merchant.test/sub",
      webhookSigningSecret: "whsec_new",
    });
    enqueueWebhook("dly_1");
    await vi.waitFor(() => expect(report).toHaveBeenCalled());
    expect(sentHeaders().get("x-pygate-signature")).toBe(`sha256=${hmac("whsec_new")}`);
  });

  it("never follows a redirect", async () => {
    enqueueWebhook("dly_1");
    await vi.waitFor(() => expect(report).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]![1]!.redirect).toBe("manual");
  });

  it("sends nothing when the row is no longer pending", async () => {
    claim.mockResolvedValue(null);
    enqueueWebhook("dly_1");
    await vi.waitFor(() => expect(enqueueWebhook("dly_1").deduped).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("failures", () => {
  it("retries on its own after 5s, and a sweep push meanwhile is a no-op", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(async () => new Response("no", { status: 500 }));
    enqueueWebhook("dly_1");
    await vi.advanceTimersByTimeAsync(4_900);
    expect(report).toHaveBeenLastCalledWith(
      "dly_1",
      expect.objectContaining({ finalStatus: "PENDING", statusCode: 500, attempt: 1 }),
    );
    expect(enqueueWebhook("dly_1").deduped).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    claim.mockResolvedValue({ ...row, attempt: 1 });
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith(
      "dly_1",
      expect.objectContaining({ finalStatus: "DONE", attempt: 2 }),
    );
  });

  it("dead-letters after the last attempt", async () => {
    claim.mockResolvedValue({ ...row, attempt: 3 });
    fetchMock.mockImplementation(async () => new Response("no", { status: 500 }));
    enqueueWebhook("dly_1");
    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        "dly_1",
        expect.objectContaining({ finalStatus: "DEAD_LETTER", attempt: 4 }),
      ),
    );
  });

  it("lets the sweep push it again when the outcome can't be reported", async () => {
    report.mockRejectedValue(new Error("dashboard down"));
    enqueueWebhook("dly_1");
    await vi.waitFor(() => expect(enqueueWebhook("dly_1").deduped).toBe(false));
  });
});

it("drain waits for the webhook being sent", async () => {
  let respond!: () => void;
  fetchMock.mockImplementation(
    () => new Promise((r) => (respond = () => r(new Response("ok")))),
  );
  enqueueWebhook("dly_1");
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const drained = drainWebhooks(5_000);
  respond();
  await expect(drained).resolves.toBe(0);
  expect(report).toHaveBeenCalledWith("dly_1", expect.objectContaining({ finalStatus: "DONE" }));
});

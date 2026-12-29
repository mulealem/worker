/**
 * The claim calls answer 200 with a row or 204 with nothing. Treating the 200
 * as a failure loses the job: the dashboard has already marked it PROCESSING.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

let client: typeof import("../src/dashboard-client.js");
const fetchMock = vi.fn<typeof fetch>();

beforeAll(async () => {
  process.env.DASHBOARD_URL = "http://dashboard.test";
  process.env.WORKER_API_TOKEN = "t".repeat(32);
  vi.stubGlobal("fetch", fetchMock);
  client = await import("../src/dashboard-client.js");
});

afterEach(() => fetchMock.mockReset());
// All test files share one process, so give the real fetch back.
afterAll(() => vi.unstubAllGlobals());

const claims = [
  {
    name: "claimNextVerifierJob",
    call: () => client.claimNextVerifierJob(),
    url: "http://dashboard.test/api/internal/worker/verifier-jobs/claim",
  },
  {
    name: "claimWebhookDelivery",
    call: () => client.claimWebhookDelivery("dly 1"),
    url: "http://dashboard.test/api/internal/worker/webhook-deliveries/claim?id=dly%201",
  },
];

describe.each(claims)("$name", ({ call, url }) => {
  it("returns the claimed row on 200", async () => {
    fetchMock.mockResolvedValue(Response.json({ jobId: "j1" }));
    await expect(call()).resolves.toEqual({ jobId: "j1" });
    expect(fetchMock.mock.calls[0]![0]).toBe(url);
  });

  it("returns null on 204", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(call()).resolves.toBeNull();
  });

  it("still throws on a real error", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));
    await expect(call()).rejects.toMatchObject({ status: 500 });
  });
});

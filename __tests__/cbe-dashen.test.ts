/**
 * CBE and Dashen at the addresses they moved to in December 2026. The receipts
 * are made up; their layout follows the cheki project's fixtures (MIT).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findBankUrl } from "../lib/verifier/detector.js";
import { fetchCbeApi } from "../lib/verifier/fetcher.js";
import { addisDateTime } from "../lib/verifier/parsers/base.js";
import { parseCbeFromApiJson } from "../lib/verifier/parsers/cbe.js";
import { parseDashenFromHtml, parseDashenFromUrl } from "../lib/verifier/parsers/dashen.js";
import { _resetProviderPoolsForTests } from "../lib/verifier/providers.js";
import { _resetRelaysForTests, getSharedRelayStats } from "../lib/verifier/relays.js";
import { runSmartVerify } from "../lib/verifier/universal.js";

const CBE_LINK = "https://mbreciept.cbe.com.et/v2-hSampleReceipt01";
const DASHEN_REF = "B22WDTI000000001";
const DASHEN_URL = `https://receipts.dashenbanksc.com/receipt/${DASHEN_REF}`;

const cbeReceipt = (payment: Record<string, unknown> = {}) => ({
  payment: {
    payer: "Sample Payer",
    payerAccount: "1****1685",
    receiver: "Sample Shop",
    receiverAccount: "1****6171",
    amount: "20,000.50 ETB",
    dateTime: "5/20/2026, 7:29:00 PM",
    referenceNo: "FT26SAMPLE01",
    reason: "Order 1042",
    commission: "0.50",
    vatOnCommission: "0.08",
    totalDebited: "20,001.08 ETB",
    status: "COMPLETED",
    ...payment,
  },
});
const CBE_NO_RECEIPT = JSON.stringify({
  error: true,
  statusCode: 502,
  message: "Could not retrieve the transaction. Please try again later.",
});

const DASHEN_HTML = `<html><head><title>Receipt</title><script>var x = "Sender Name: nobody";</script></head><body>
  <h1>Dashen Bank Super App Electronic Value Added Tax Receipt</h1>
  <div><span>Sender Name:</span><span>Sample Payer</span></div>
  <div><span>Sender Account Number:</span><span>2912******911</span></div>
  <div><span>Transaction Channel:</span><span>Dashen Bank Super App</span></div>
  <div><span>Service Type:</span><span>Within Dashen Transfer</span></div>
  <div><span>Narrative:</span><span>Order 1042</span></div>
  <div><span>Receiver Name:</span><span>Total Sample Trading Plc &amp; Co</span></div>
  <div><span>Instituton Name:</span><span>Dashen Bank Sc</span></div>
  <div><span>Receiver Account Number:</span><span>7900000007911</span></div>
  <div><span>Transaction Reference:</span><span>${DASHEN_REF}</span></div>
  <div><span>Transfer Reference:</span><span>WDTI0000000000000000001</span></div>
  <div><span>Transaction Date:</span><span>Jun 11, 2026, 08:45:50 pm</span></div>
  <div>Transaction Details</div><div>Transaction Amount ETB 20,475.00</div>
  <div>Service Charge ETB 1.00</div><div>VAT (15%): ETB 0.15</div><div>Total ETB 20,476.15</div></body></html>`;

/** Answers every outgoing request and records which bank address it was for. */
function stubNetwork(answer: (bankUrl: string) => Response): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input);
    const relayed = url.match(/\/relay\/([\w-]+)$/)?.[1];
    const bankUrl = relayed ? Buffer.from(relayed, "base64url").toString("utf8") : url;
    asked.push(bankUrl);
    return answer(bankUrl);
  });
  return asked;
}

beforeEach(() => {
  vi.stubEnv("RELAYS", "https://r1.test|k,https://r2.test|k");
  vi.stubEnv("RELAYS_FILE", "");
  vi.stubEnv("RETRY_DELAY_MS", "1");
  _resetRelaysForTests();
  _resetProviderPoolsForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetRelaysForTests();
  _resetProviderPoolsForTests();
});

describe("CBE", () => {
  it("reads the receipt from the new address", async () => {
    const asked = stubNetwork(() => Response.json(cbeReceipt()));
    const { json, raw } = await fetchCbeApi(CBE_LINK);
    expect(asked).toEqual(["https://mbreciept.cbe.com.et/api/receipt/v2-hSampleReceipt01"]);

    expect(parseCbeFromApiJson(json, CBE_LINK, raw)).toMatchObject({
      referenceId: "FT26SAMPLE01",
      amount: 20000.5,
      paymentDate: "2026-05-20T16:29:00.000Z",
      payerName: "Sample Payer",
      receiverName: "Sample Shop",
      receiverAccount: "1****6171",
      narrative: "Order 1042",
      serviceFee: 0.5,
      vat: 0.08,
      totalPaid: 20001.08,
    });
  });

  // Depending on its version a relay passes the bank's 502 on, or answers 200
  // and puts it in a header.
  it.each([
    ["passes on", () => new Response(CBE_NO_RECEIPT, { status: 502 })],
    ["wraps", () => new Response(CBE_NO_RECEIPT, { headers: { "x-upstream-status": "502" } })],
  ])("asks once and blames no relay when the relay %s CBE's 'no receipt'", async (_how, answer) => {
    const asked = stubNetwork(answer);
    for (let i = 0; i < 10; i += 1) {
      await expect(fetchCbeApi(CBE_LINK)).rejects.toThrow("CBE did not return this receipt");
    }
    expect(asked).toHaveLength(10);
    for (const relay of getSharedRelayStats() ?? []) {
      expect(relay).toMatchObject({ totalFailures: 0, circuitOpenUntilMs: null });
    }
  });

  it("still retries on another relay when one is really broken", async () => {
    let calls = 0;
    const asked = stubNetwork(() => {
      calls += 1;
      return calls === 1 ? new Response("<h1>502 Bad Gateway</h1>", { status: 502 }) : Response.json(cbeReceipt());
    });
    await expect(fetchCbeApi(CBE_LINK)).resolves.toBeDefined();
    expect(asked).toHaveLength(2);
  });

  it("refuses a web page sent instead of a receipt", async () => {
    stubNetwork(() => new Response("<html>Request Rejected</html>"));
    await expect(fetchCbeApi(CBE_LINK)).rejects.toThrow("web page instead of a receipt");
  });

  it("refuses payments that aren't completed, and answers with no receipt", () => {
    const parse = (body: unknown) => () => parseCbeFromApiJson(body, CBE_LINK);
    expect(parse(cbeReceipt({ status: "PENDING" }))).toThrow("PENDING");
    expect(parse(cbeReceipt({ status: "FAILED" }))).toThrow("FAILED");
    expect(parse(cbeReceipt({ thirdPartyStatus: "REJECTED" }))).toThrow("REJECTED");
    expect(parse(cbeReceipt({ thirdPartyStatus: "SUCCESS" }))).not.toThrow();
    for (const body of [null, {}, [], { payment: {} }, { id: "FT26OLDSHAPE" }]) {
      expect(parse(body)).toThrow("format may have changed");
    }
  });
});

describe("Dashen", () => {
  it("reads every field without running into the next one", () => {
    expect(parseDashenFromHtml(DASHEN_HTML, DASHEN_URL)).toMatchObject({
      referenceId: DASHEN_REF,
      amount: 20475,
      paymentDate: "2026-06-11T17:45:50.000Z",
      payerName: "Sample Payer",
      payerAccount: "2912******911",
      receiverName: "Total Sample Trading Plc & Co",
      receiverAccount: "7900000007911",
      receiverBank: "Dashen Bank Sc",
      narrative: "Order 1042",
      serviceFee: 1,
      vat: 0.15,
      totalPaid: 20476.15,
    });
  });

  it.each([DASHEN_REF, DASHEN_REF.toLowerCase(), DASHEN_URL, `https://receipt.dashensuperapp.com/receipt/${DASHEN_REF}`])(
    "looks up %s at the new address",
    async (input) => {
      const asked = stubNetwork(() => new Response(DASHEN_HTML));
      const data = await parseDashenFromUrl(input);
      expect(asked).toEqual([DASHEN_URL]);
      expect(data).toMatchObject({ referenceId: DASHEN_REF, sourceUrl: DASHEN_URL });
    },
  );

  it("says so when there is no such receipt, or a different one comes back", async () => {
    stubNetwork(() => Response.json({ statusCode: 400, message: "Transaction not found" }, { status: 400 }));
    await expect(parseDashenFromUrl(DASHEN_REF)).rejects.toMatchObject({ status: 404, message: expect.stringContaining("FT Ref") });
    stubNetwork(() => new Response(DASHEN_HTML));
    await expect(parseDashenFromUrl("B22WDTI000000002")).rejects.toThrow("different receipt");
  });

  it("reads the reference out of the receipt's QR code", () => {
    const qr = "superappreceipt_e49f6442b9980cc18cdd826f93975c72.0123456789abcdef0123456789abcdef";
    expect(findBankUrl(qr)).toEqual({ url: "https://receipts.dashenbanksc.com/receipt/B22WDTI00SAMPLE1", provider: "dashen" });
    expect(findBankUrl(qr.replace("e49f", "0000"))).toBeNull();
  });

  it("sends a bare FT Ref to Dashen, not CBE", async () => {
    stubNetwork(() => new Response(DASHEN_HTML));
    await expect(runSmartVerify({ reference: DASHEN_REF })).resolves.toMatchObject({ ok: true, provider: "dashen" });
  });
});

describe("addisDateTime", () => {
  it.each([
    ["5/20/2026, 7:29:00 PM", "2026-05-20T16:29:00.000Z"],
    ["Oct 3, 2026, 9:05 AM", "2026-10-03T06:05:00.000Z"],
    ["Oct 3, 2026, 9:05\u202fAM", "2026-10-03T06:05:00.000Z"],
    ["1/1/2026, 12:30:00 AM", "2025-12-31T21:30:00.000Z"],
    ["12/29/2026, 12:00:00 PM", "2026-12-29T09:00:00.000Z"],
    ["sometime last week", "sometime last week"],
    ["", null],
  ])("%s", (raw, expected) => expect(addisDateTime(raw)).toBe(expected));
});

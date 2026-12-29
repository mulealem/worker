/**
 * Dashen Bank receipt parser.
 *
 * Receipts are web pages at `https://receipts.dashenbanksc.com/receipt/{FT Ref}`.
 * The old PDF address, receipt.dashensuperapp.com, is dead. Page layout checked
 * against the cheki project (MIT):
 * https://github.com/1RB/cheki/blob/main/src/lib/parsers/dashen.ts
 */

import * as cheerio from "cheerio";
import { fetchHtml } from "../fetcher.js";
import { TransportError } from "../transport.js";
import { addisDateTime, emptyReceipt, parseAmount } from "./base.js";
import type { ReceiptData } from "../types.js";
import { log } from "../../log.js";
const logv = log.child({ module: "parser.dashen" });

/** The FT Ref, e.g. B22WDTI000000001. Not the longer "Transaction Ref" the app also shows. */
export const DASHEN_REFERENCE_RE = /^[A-Z]\d{2}[A-Z]{4}[A-Z0-9]{9}$/i;

/**
 * Every label on the page. A field ends where the next label starts, so none
 * can swallow the ones after it. "Instituton" is the bank's own spelling.
 */
const LABEL_RE = new RegExp(
  "(Sender Name|Sender Account Number|Transaction Channel|Service Type|Narrative|Receiver Name|Beneficiary Bank Name" +
    "|Institution Name|Instituton Name|Receiver Account Number|Transaction Reference|Transfer Reference|Transaction Date):" +
    "|(Transaction Details)" +
    // Only before an amount: a shop can be called "Total".
    "|(Transaction Amount|Service Charge|Excise Tax \\(15%\\)|DRRF Fee|VAT \\(15%\\)|Penalty Fee|Income Tax Fee|Tax|Interest Fee" +
    "|Stamp Duty|Discount Amount|Total):?(?=\\s*ETB)",
  "g",
);

export function parseDashenFromHtml(html: string, sourceUrl: string): ReceiptData {
  const $ = cheerio.load(html);
  $("script, style").remove();
  const text = $("body").text().replace(/\s+/g, " ");

  const fields: Record<string, string> = {};
  const labels = [...text.matchAll(LABEL_RE)];
  labels.forEach((label, i) => {
    const name = label[1] ?? label[2] ?? label[3];
    const value = text.slice(label.index + label[0].length, labels[i + 1]?.index).trim();
    if (value && !(name in fields)) fields[name] = value;
  });

  const data = emptyReceipt("dashen", sourceUrl);
  data.referenceId     = fields["Transaction Reference"]?.split(" ")[0] ?? "";
  data.payerName       = fields["Sender Name"] ?? null;
  data.payerAccount    = fields["Sender Account Number"] ?? null;
  data.receiverName    = fields["Receiver Name"] ?? null;
  data.receiverAccount = fields["Receiver Account Number"] ?? null;
  data.receiverBank    = fields["Beneficiary Bank Name"] ?? fields["Institution Name"] ?? fields["Instituton Name"] ?? null;
  data.transactionType = fields["Transaction Channel"] ?? null;
  data.paymentMode     = fields["Service Type"] ?? null;
  data.narrative       = fields["Narrative"] ?? null;
  data.paymentDate     = addisDateTime(fields["Transaction Date"]);
  data.amount          = parseAmount(fields["Transaction Amount"]);
  data.serviceFee      = parseAmount(fields["Service Charge"]);
  data.vat             = parseAmount(fields["VAT (15%)"]);
  data.totalPaid       = parseAmount(fields["Total"]);
  return data;
}

/** Takes a receipt link (old or new address) or a bare FT Ref. */
export async function parseDashenFromUrl(urlOrReference: string): Promise<ReceiptData> {
  const reference = decodeURIComponent(
    urlOrReference.trim().replace(/[?#].*$/, "").split("/").filter(Boolean).pop() ?? "",
  ).toUpperCase();
  const url = `https://receipts.dashenbanksc.com/receipt/${encodeURIComponent(reference)}`;

  let html: string;
  try {
    html = await fetchHtml(url, "dashen");
  } catch (err) {
    // Dashen says "Transaction not found" with HTTP 400.
    if (err instanceof TransportError && (err.status === 400 || err.status === 404)) {
      throw new TransportError(
        "STATUS_4XX",
        "Dashen has no receipt for this reference. Use the 16-character FT Ref, not the longer Transaction Ref.",
        { status: 404, retryable: false, cause: err },
      );
    }
    throw err;
  }

  const data = parseDashenFromHtml(html, url);
  logv.info(
    `[verifier] parseDashen.url done refId=${data.referenceId || "<empty>"} amount=${data.amount ?? "<null>"}`,
  );
  if (data.referenceId && data.referenceId.toUpperCase() !== reference) {
    throw new Error(`Dashen returned a different receipt (${data.referenceId}) than the one asked for.`);
  }
  return data;
}

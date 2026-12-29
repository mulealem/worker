/**
 * CBE receipt parser.
 *
 * The QR code on a CBE receipt holds `https://mbreciept.cbe.com.et/{token}`.
 * `fetchCbeApi` reads the receipt behind it as JSON, and this maps that into
 * `ReceiptData`. Response layout checked against the cheki project (MIT):
 * https://github.com/1RB/cheki/blob/main/src/lib/parsers/cbe.ts
 */

import { addisDateTime, emptyReceipt, parseAmount } from "./base.js";
import type { ReceiptData } from "../types.js";
import { log } from "../../log.js";
const logv = log.child({ module: "parser.cbe" });

type Json = Record<string, unknown>;

function object(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function text(value: unknown): string | null {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** CBE's answer when it won't return a receipt. It comes with HTTP 502. */
export function isCbeNoReceipt(body: string): boolean {
  return body.length < 2_000 && /"error"\s*:\s*true/.test(body) && /could not retrieve the transaction/i.test(body);
}

/** Null when CBE lists the payment as completed, otherwise the status it gives. */
function unfinishedStatus(payment: Json): string | null {
  const status = text(payment.status)?.toUpperCase() ?? null;
  // Set on transfers to other banks, which can fail after CBE's own part succeeds.
  const otherSide = text(payment.thirdPartyStatus)?.toUpperCase() ?? null;
  if (status === "FAILED" || text(payment.statusDesc)?.toUpperCase() === "FAILURE") return "FAILED";
  if (otherSide) return otherSide === "SUCCESS" ? null : otherSide;
  return status === null || status === "COMPLETED" ? null : status;
}

/** Throws when the answer isn't a receipt for a completed payment. */
export function parseCbeFromApiJson(
  payload: unknown,
  sourceUrl: string,
  raw?: string,
): ReceiptData {
  const payment = object(object(payload)?.payment);
  const referenceId = text(payment?.referenceNo);
  if (!payment || !referenceId) {
    throw new Error("CBE's answer has no receipt in it. Its format may have changed.");
  }
  const unfinished = unfinishedStatus(payment);
  if (unfinished) {
    throw new Error(`CBE has this receipt but does not list the payment as completed (${unfinished}).`);
  }

  const otherBank = object(payment.otherBank);
  const data = emptyReceipt("cbe", sourceUrl);
  data.referenceId     = referenceId;
  data.payerName       = text(payment.payer);
  data.payerAccount    = text(payment.payerAccount);
  data.receiverName    = text(payment.receiver) ?? text(otherBank?.accountHolderName)
                       ?? text(object(payment.merchant)?.merchantName) ?? text(object(payment.billPayment)?.payeeName);
  data.receiverAccount = text(payment.receiverAccount) ?? text(otherBank?.accountNumber);
  data.amount          = parseAmount(text(payment.amount));
  data.paymentDate     = addisDateTime(text(payment.dateTime));
  data.narrative       = text(payment.reason);
  data.transactionType = text(payment.platformTransactionType);
  data.serviceFee      = parseAmount(text(payment.commission));
  data.vat             = parseAmount(text(payment.vatOnCommission));
  data.totalPaid       = parseAmount(text(payment.totalDebited));
  if (raw) data.rawResponse = raw;

  logv.info(`[verifier] parseCbe.apiJson done refId=${referenceId} amount=${data.amount ?? "<null>"}`);
  return data;
}

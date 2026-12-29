/**
 * Provider detection.
 *
 * Strict allowlist: only these hostnames are ever fetched (SSRF protection).
 * `detectProvider(url)` returns the matching Provider or throws if the host
 * is not on the list.
 */

import { Buffer } from "node:buffer";
import type { Provider } from "./types.js";

export const ALLOWED_HOSTS: Record<string, Provider> = {
  "mbreciept.cbe.com.et": "cbe",
  "mb.cbe.com.et": "cbe",
  "receipts.dashenbanksc.com": "dashen",
  // Dashen's old address. It is dead, but old links still name the receipt.
  "receipt.dashensuperapp.com": "dashen",
  "awashpay.awashbank.com": "awash",
  "cs.bankofabyssinia.com": "boa",
  "share.zemenbank.com": "zemen",
  "transactioninfo.ethiotelecom.et": "telebirr",
  "cbepay1.cbe.com.et": "cbe-birr",
};

/** Hosts the verifier is allowed to talk to. Used to filter URLs scraped from SMS. */
export const ALLOWED_HOST_NAMES = Object.keys(ALLOWED_HOSTS);

export function detectProvider(url: string): Provider {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Only HTTPS URLs are accepted, got: ${parsed.protocol}`);
  }
  const host = parsed.hostname;
  const provider = ALLOWED_HOSTS[host];
  if (!provider) {
    throw new Error(
      `Host ${host} is not supported. Supported hosts: ${ALLOWED_HOST_NAMES.join(", ")}`,
    );
  }
  return provider;
}

const DASHEN_QR_RE = /superappreceipt_([0-9a-f]{32})\.[0-9a-f]{32}/i;
const DASHEN_QR_MASK = Buffer.from("a6ad5615fdcc45f1bc8ec322c3db1943", "hex");

/**
 * Dashen's receipt QR holds a masked reference instead of a link. Returns the
 * link it stands for, or null. The QR proves nothing by itself: the receipt is
 * still fetched from the bank.
 *
 * Format: https://github.com/1RB/cheki/blob/main/docs/dashen-qr.md (MIT)
 */
export function dashenQrToUrl(text: string): string | null {
  const masked = text.match(DASHEN_QR_RE)?.[1];
  if (!masked) return null;
  const bytes = Buffer.from(masked, "hex").map((b, i) => b ^ DASHEN_QR_MASK[i]);
  const reference = Buffer.from(bytes).toString("latin1").toUpperCase();
  return /^[A-Z0-9]{16}$/.test(reference) ? `https://receipts.dashenbanksc.com/receipt/${reference}` : null;
}

/**
 * Detect a known-bank URL anywhere in a free-text blob (SMS body or OCR output).
 * Returns the first matching URL or null. Walks the input left-to-right so the
 * first URL wins, which is what the customer pasted / the OCR found first.
 */
export function findBankUrl(text: string): { url: string; provider: Provider } | null {
  const dashenUrl = dashenQrToUrl(text);
  if (dashenUrl) return { url: dashenUrl, provider: "dashen" };

  // Match http(s)://... greedily up to the first whitespace/quote/angle-bracket.
  const urlRe = /https:\/\/[^\s"'<>)\]}]+/gi;
  const matches = text.match(urlRe);
  if (!matches) return null;

  for (const raw of matches) {
    // Strip trailing punctuation that's commonly glued on by SMS templates.
    const url = raw.replace(/[.,;:!?)]+$/, "");
    try {
      const provider = detectProvider(url);
      return { url, provider };
    } catch {
      // Host not allow-listed — keep scanning for a known one.
    }
  }
  return null;
}

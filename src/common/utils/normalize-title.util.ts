const PREFIX_PATTERNS: RegExp[] = [
  /^SQ\s?\*\s*/i,
  /^SQUARE\s?\*\s*/i,
  /^TST\*\s*/i,
  /^PAYPAL\s?\*\s*/i,
  /^POS\s+/i,
];

const TRAILING_REFERENCE_CODE = /\s+#?\d{4,}$/;

// Masked card numbers in POS / card lines, e.g. "4567XXXXXXXX1234", "XXXX1234".
const MASKED_CARD = /\b\d{0,6}[X*]{4,}\d{2,4}\b/gi;

// Segments of an Indian UPI narration that are never the merchant.
const UPI_NOISE_SEGMENT = /^(UPI|DR|CR|P2A|P2M|PAYMENT|PAY|COLLECT|NA|UPIINTENT|UPI INTENT)$/i;
// IFSC-style 4-letter bank codes that appear in UPI lines (YESB, HDFC, SBIN...).
const BANK_CODE = /^[A-Z]{4}$/;

/**
 * "UPI/DR/412345678901/SWIGGY/YESB/swiggy@yes/Payment" -> "SWIGGY".
 * Returns null when no sensible merchant segment is found (the caller keeps
 * the original title, and it may then go to the AI fallback).
 */
function extractUpiMerchant(title: string): string | null {
  if (!/^UPI[/\-]/i.test(title)) return null;
  const segments = title
    .split(/[/\-]/)
    .map((s) => s.trim())
    .filter(Boolean);
  // Only real bank narrations (UPI/DR/<ref>/...); a typed "UPI-Rent" stays as is.
  if (segments.length < 4 || !segments.some((s) => /^\d{6,}$/.test(s))) return null;
  const merchant = segments.find(
    (s) =>
      !UPI_NOISE_SEGMENT.test(s) &&
      !/^\d+$/.test(s) &&
      !s.includes('@') &&
      !BANK_CODE.test(s) &&
      /[A-Za-z]{3,}/.test(s),
  );
  return merchant || null;
}

export function normalizeTransactionTitle(raw: string): string {
  if (!raw) return raw;

  let title = raw.trim();
  title = extractUpiMerchant(title) ?? title;
  for (const pattern of PREFIX_PATTERNS) {
    title = title.replace(pattern, '');
  }
  title = title.replace(MASKED_CARD, ' ');
  title = title.replace(TRAILING_REFERENCE_CODE, '');
  title = title.replace(/\s+/g, ' ').trim();

  // Never return an empty title because the rules stripped everything.
  return title || raw.trim();
}

/**
 * Whether a title (already rule-normalized) still looks like raw bank text
 * rather than a merchant name a person would write. Only these go to the AI
 * fallback, so clean typed titles never cost a Gemini call.
 */
export function isNoisyTitle(title: string): boolean {
  if (!title) return false;
  if (title.length > 40) return true;
  if (/\d{5,}/.test(title)) return true; // reference / account numbers
  if (/[/@|_*]/.test(title)) return true; // narration separators, UPI ids
  if (/^(NEFT|IMPS|RTGS|ACH|NACH|ECS|BIL|BBPS|INB|MMT)\b/i.test(title)) return true;
  const letters = title.replace(/[^A-Za-z]/g, '');
  // Long ALL-CAPS strings ("AMAZON PAY INDIA PRIVATE LTD BANGALORE")
  if (letters.length >= 18 && letters === letters.toUpperCase()) return true;
  return false;
}

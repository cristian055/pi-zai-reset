/**
 * Detection of Z.ai / GLM Coding Plan quota exhaustion.
 *
 * Codes mirror ZCode's `GLM_QUOTA_BANNER_BUSINESS_CODES`
 * (`packages/ui/src/lib/providerBusinessError.ts`), where `1005` means the quota is
 * insufficient. `1302`/`1305` are retryable rate limits and never trigger a reset.
 */

export type ResetType = "FIVE_HOUR" | "WEEK";

export interface QuotaSignal {
  code: string;
  /** `FIVE_HOUR` only when the five-hour window itself is exhausted. */
  suggestedResetType: ResetType | null;
}

export interface QuotaDetectionInput {
  status?: number | undefined;
  body?: unknown;
  message?: string | undefined;
}

const FIVE_HOUR_CODES = new Set(["1308"]);
const QUOTA_CODES = new Set([
  "1005", "1308", "1309", "1310", "1311", "1313", "1314",
  "1315", "1316", "1317", "1318", "1319", "1320", "1321",
]);
/** Retryable rate limits: the request may succeed again without a reset. */
const RATE_LIMIT_CODES = new Set(["1302", "1305"]);
const QUOTA_PHRASES = ["insufficient_quota", "quota exceeded", "exceed quota limit", "exceed limit"];

export function detectQuotaExhaustion(input: QuotaDetectionInput): QuotaSignal | null {
  const codes = readCodes(input.body);
  for (const match of input.message?.matchAll(/\b\d{4}\b/gu) ?? []) codes.push(match[0]);

  for (const code of codes) {
    if (RATE_LIMIT_CODES.has(code)) continue;
    if (QUOTA_CODES.has(code)) return { code, suggestedResetType: FIVE_HOUR_CODES.has(code) ? "FIVE_HOUR" : null };
  }

  if (input.status === 429) return null; // throttling, not exhaustion

  const text = `${input.message ?? ""} ${readBodyText(input.body)}`.toLowerCase();
  return QUOTA_PHRASES.some((phrase) => text.includes(phrase)) ? { code: "1005", suggestedResetType: null } : null;
}

function readCodes(body: unknown): string[] {
  const codes: string[] = [];
  const collect = (value: unknown, depth: number): void => {
    if (depth > 3) return;
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value).trim();
      if (/^\d{4}$/u.test(text)) codes.push(text);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    for (const key of ["code", "error", "data", "cause"]) if (key in record) collect(record[key], depth + 1);
  };
  collect(body, 0);
  return codes;
}

function readBodyText(body: unknown): string {
  if (body === undefined) return "";
  if (typeof body === "string") return body;
  try {
    return JSON.stringify(body) ?? "";
  } catch {
    return "";
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

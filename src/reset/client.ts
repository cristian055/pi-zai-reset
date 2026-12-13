/**
 * HTTP client for ZCode's four coding-plan reset endpoints, verified against
 * `packages/services/src/usage-stats/providers/bigmodelUsageQuotaProvider.ts`.
 *
 * Envelope is `{ code, msg?, data? }` with `code === 0` for success. `msg` is never
 * read: only stable codes are reported and messages are scrubbed of session tokens.
 */

import { URL } from "node:url";

import { redactSecrets } from "../auth/oauth-client.ts";
import type { ZaiSession } from "../auth/token-store.ts";
import type { ResetType } from "./quota-detector.ts";

export const DEFAULT_RESET_BASE_ORIGIN = "https://zcode.z.ai";
export const RESET_BASE_PATH = "/api/v1/coding-plan/reset";
export const DEFAULT_RESET_TIMEOUT_MS = 15_000;
export const ZCODE_BASE_URL_ENV = "ZCODE_BASE_URL";

const API_ERROR_PREFIX = "coding_plan_reset_api_error";
const OPPORTUNITY_THROTTLED = "coding_plan_reset_opportunity_throttled";
const INVALID_RESPONSE = "coding_plan_reset_invalid_response";
const INVALID_BASE_URL = "coding_plan_reset_invalid_base_url";
const INVALID_IDEMPOTENCY_KEY = "coding_plan_reset_invalid_idempotency_key";
const OPPORTUNITY_DENIED_CODE = 3301;
/** Upstream limit for `idempotency_key` values. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 64;
/** Plain HTTP is accepted only when the token traffic never leaves this machine. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** Parsed JSON at the HTTP boundary, narrowed with `asRecord` before any field is read. */
export type JsonPayload = string | number | boolean | null | JsonPayload[] | { [key: string]: JsonPayload };

/** The subset of a fetch response this client reads. */
export interface ResetFetchResponse { readonly status: number; text(): Promise<string> }

export interface ResetFetchInit { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal: AbortSignal }

/** `fetch` and the test double share this shape; tests return a real `Response`. */
export type ResetFetch = (url: string, init: ResetFetchInit) => Promise<ResetFetchResponse>;

export class ZaiResetError extends Error {
  readonly code: string;

  constructor(code: string, secrets: readonly (string | undefined)[] = []) {
    super(redactSecrets(`Z.ai reset request failed: ${code}`, secrets));
    this.name = "ZaiResetError";
    this.code = code;
  }
}

export interface ResetWindow { expireAt: number }
export interface ResetOpportunity { granted: boolean; nextTryAt: number | null }
export interface UseResetInput { idempotencyKey: string; resetType: ResetType }
export interface ResetStatus {
  availableFiveHourResets: ResetWindow[];
  availableWeekResets: ResetWindow[];
  latestFiveHourResetHistory: { usedAt: number } | null;
  latestWeekResetHistory: { usedAt: number } | null;
  hasUnreadHistory: boolean;
}

export interface ResetClient {
  status(session: ZaiSession): Promise<ResetStatus>;
  opportunity(session: ZaiSession, idempotencyKey: string): Promise<ResetOpportunity>;
  use(session: ZaiSession, input: UseResetInput): Promise<{ used: true }>;
  markHistoryRead(session: ZaiSession): Promise<void>;
}

export interface ResetClientOptions {
  baseUrl?: string | undefined;
  fetchImpl?: ResetFetch | undefined;
  timeoutMs?: number | undefined;
  env?: Record<string, string | undefined> | undefined;
}

interface CallResult { httpStatus: number; payload: JsonPayload; secrets: string[] }
export function createResetClient(options: ResetClientOptions = {}): ResetClient {
  const env = options.env ?? process.env;
  const baseUrl = requireSecureBaseUrl((options.baseUrl ?? env[ZCODE_BASE_URL_ENV] ?? DEFAULT_RESET_BASE_ORIGIN).trim().replace(/\/+$/u, ""));
  // SAFETY: Node's global fetch implements exactly `method`/`headers`/`body`/`signal`
  // and a response exposing `status` and `text()`; only those members are used.
  const nodeFetch = fetch as unknown as ResetFetch;
  const fetchImpl: ResetFetch = options.fetchImpl ?? nodeFetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESET_TIMEOUT_MS;

  async function call(
    session: ZaiSession,
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; targetScope: boolean },
  ): Promise<CallResult> {
    const secrets = [session.zcodeJwtToken, session.accessToken];
    if (!session.zcodeJwtToken.trim() || !session.accessToken.trim()) throw new ZaiResetError("not_logged_in", secrets);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${session.zcodeJwtToken}`,
      "X-Bigmodel-Authorization": session.accessToken,
    };
    if (init.targetScope) headers["Bigmodel-Target-Type"] = "PERSONAL";
    if (init.body !== undefined) headers["content-type"] = "application/json";

    let response: ResetFetchResponse;
    try {
      response = await fetchImpl(`${baseUrl}${RESET_BASE_PATH}${path}`, {
        method: init.method,
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ZaiResetError(isTimeout(error) ? "timeout" : "network", secrets);
    }

    return { httpStatus: response.status, payload: parseJson(await response.text().catch(() => "")), secrets };
  }

  return {
    async status(session) {
      const result = await call(session, "/status", { method: "GET", targetScope: true });
      return parseStatus(readEnvelopeData(result), result.secrets);
    },

    async opportunity(session, idempotencyKey) {
      requireIdempotencyKey(idempotencyKey);
      const result = await call(session, "/opportunity", { method: "POST", body: { idempotency_key: idempotencyKey }, targetScope: true });
      // ZCode answers with a bare HTTP 429 when requests are too frequent.
      if (result.httpStatus === 429) throw new ZaiResetError(OPPORTUNITY_THROTTLED, result.secrets);

      const envelope = asRecord(result.payload);
      if (envelope?.code === OPPORTUNITY_DENIED_CODE) {
        const nextTryAt = asRecord(envelope.data)?.next_try_at;
        if (typeof nextTryAt === "number" && Number.isFinite(nextTryAt) && nextTryAt > 0) return { granted: false, nextTryAt };
        throw new ZaiResetError(INVALID_RESPONSE, result.secrets);
      }
      if (asRecord(readEnvelopeData(result))?.granted !== true) throw new ZaiResetError(INVALID_RESPONSE, result.secrets);
      return { granted: true, nextTryAt: null };
    },

    async use(session, input) {
      requireIdempotencyKey(input.idempotencyKey);
      const result = await call(session, "/use", { method: "POST", body: { idempotency_key: input.idempotencyKey, reset_type: input.resetType }, targetScope: true });
      if (asRecord(readEnvelopeData(result))?.used !== true) throw new ZaiResetError(INVALID_RESPONSE, result.secrets);
      return { used: true };
    },

    async markHistoryRead(session) {
      // `history/read` authenticates the credential but tracks a user-wide cursor,
      // so it omits the target-scope headers.
      readEnvelopeData(await call(session, "/history/read", { method: "POST", targetScope: false }));
    },
  };
}

function readEnvelopeData(result: CallResult): JsonPayload | undefined {
  const envelope = asRecord(result.payload);
  const code = typeof envelope?.code === "number" ? envelope.code : undefined;
  const ok = result.httpStatus >= 200 && result.httpStatus < 300;

  // Non-2xx responses still carry the stable code; `msg` is never a branch input.
  if (code === undefined) throw new ZaiResetError(ok ? INVALID_RESPONSE : `${API_ERROR_PREFIX}:${result.httpStatus}`, result.secrets);
  if (code !== 0) throw new ZaiResetError(`${API_ERROR_PREFIX}:${code}`, result.secrets);
  if (!ok) throw new ZaiResetError(`${API_ERROR_PREFIX}:${result.httpStatus}`, result.secrets);
  return envelope?.data;
}

function requireSecureBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    // WHATWG `hostname` keeps the brackets around IPv6 literals.
    const loopback = LOOPBACK_HOSTS.has(url.hostname.replace(/^\[(.*)\]$/u, "$1"));
    if (url.protocol === "https:" || loopback) return value;
  } catch {
    // A base URL that does not parse is never usable.
  }
  throw new ZaiResetError(INVALID_BASE_URL);
}

/** Upstream rule: non-empty and at most 64 characters. */
function requireIdempotencyKey(value: string): void {
  if (value.length === 0 || value.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw new ZaiResetError(INVALID_IDEMPOTENCY_KEY);
}

function parseStatus(value: JsonPayload | undefined, secrets: string[]): ResetStatus {
  const data = asRecord(value);
  const fiveHour = readWindows(data?.available_five_hour_resets);
  const week = readWindows(data?.available_week_resets);
  const fiveHourHistory = readHistory(data?.latest_five_hour_reset_history);
  const weekHistory = readHistory(data?.latest_week_reset_history);
  const hasUnreadHistory = data?.has_unread_history;
  if (!fiveHour || !week || fiveHourHistory === undefined || weekHistory === undefined || typeof hasUnreadHistory !== "boolean") {
    throw new ZaiResetError(INVALID_RESPONSE, secrets);
  }
  return {
    availableFiveHourResets: fiveHour,
    availableWeekResets: week,
    latestFiveHourResetHistory: fiveHourHistory,
    latestWeekResetHistory: weekHistory,
    hasUnreadHistory,
  };
}

function readWindows(value: unknown): ResetWindow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const windows = value.map((item) => asRecord(item)?.expire_at);
  const valid = windows.every((expireAt) => typeof expireAt === "number" && Number.isFinite(expireAt) && expireAt > 0);
  return valid ? windows.map((expireAt) => ({ expireAt: expireAt as number })) : undefined;
}

function readHistory(value: unknown): { usedAt: number } | null | undefined {
  if (value === null) return null;
  const usedAt = asRecord(value)?.used_at;
  return typeof usedAt === "number" && Number.isFinite(usedAt) && usedAt > 0 ? { usedAt } : undefined;
}

function isTimeout(error: unknown): boolean {
  const errorName = asRecord(error)?.name;
  return errorName === "TimeoutError" || errorName === "AbortError";
}

function parseJson(text: string): JsonPayload {
  if (!text.trim()) return null;
  try { return JSON.parse(text) as JsonPayload; } catch { return null; }
}

function asRecord(value: unknown): Record<string, JsonPayload> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, JsonPayload>) : undefined;
}

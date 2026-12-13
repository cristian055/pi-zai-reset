import { randomBytes } from "node:crypto";

/**
 * ZCode CLI browser login (verified against
 * `apps/zcode-cli/packages/adapters/src/auth/cli-oauth.ts` and
 * `apps/zcode-cli/packages/bootstrap/src/auth-login.ts`).
 *
 * The `access_token` inside the polled `data.zai` block is still a Z.AI OAuth token.
 * ZCode exchanges it at `POST https://api.z.ai/api/auth/z/login` with `{ token }`
 * before persisting, because the business API only accepts the returned platform
 * token (`X-Bigmodel-Authorization`). `waitForCliOAuthLogin` performs that exchange
 * for the `zai` provider and returns both tokens.
 */

export const DEFAULT_CLI_OAUTH_BASE_URL = "https://zcode.z.ai/api/v1";
export const DEFAULT_ZAI_LOGIN_URL = "https://api.z.ai/api/auth/z/login";
/** Server code for an invalid, mismatched or expired CLI OAuth flow (returned with HTTP 400). */
export const CLI_OAUTH_INVALID_FLOW_CODE = 3004;

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1_000;
const MIN_POLL_INTERVAL_MS = 1_000;
const REDACTED = "[redacted]";

export type CliOAuthProviderId = "zai" | "bigmodel";

export type CliOAuthErrorReason =
  | "invalid_input"
  | "invalid_init"
  | "invalid_poll"
  | "envelope"
  | "business"
  | "http"
  | "expired"
  | "failed"
  | "aborted"
  | "timeout"
  | "network"
  | "exchange";

export interface FetchLikeResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export interface FetchLikeInit {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly signal: AbortSignal;
}

export type FetchLike = (url: string, init: FetchLikeInit) => Promise<FetchLikeResponse>;

/** Parsed JSON at a network boundary; narrowed with `asRecord` before any field is read. */
export type JsonValue =
  | JsonObject
  | readonly JsonValue[]
  | string
  | number
  | boolean
  | null;

export type JsonObject = Record<string, unknown>;

export interface CliOAuthErrorDetails {
  reason: CliOAuthErrorReason;
  httpStatus?: number | undefined;
  businessCode?: number | undefined;
  secrets?: readonly (string | undefined)[] | undefined;
}

export class CliOAuthError extends Error {
  readonly reason: CliOAuthErrorReason;
  readonly httpStatus: number | undefined;
  readonly businessCode: number | undefined;
  readonly expired: boolean;

  constructor(message: string, details: CliOAuthErrorDetails) {
    super(redactSecrets(message, details.secrets ?? []));
    this.name = "CliOAuthError";
    this.reason = details.reason;
    this.httpStatus = details.httpStatus;
    this.businessCode = details.businessCode;
    this.expired =
      details.reason === "expired" || details.businessCode === CLI_OAUTH_INVALID_FLOW_CODE;
  }
}

export interface CliOAuthUser {
  user_id: string;
  name?: string;
  email?: string;
  avatar?: string;
}

export interface CliOAuthInitData {
  flow_id: string;
  authorize_url: string;
  expires_at: number;
  poll_interval_sec: number;
  /** Server clock in Unix seconds; used to measure the flow lifetime without trusting the local clock. */
  server_time?: number;
}

export interface CliOAuthPendingData {
  status: "pending";
}

export interface CliOAuthFailedData {
  status: "failed";
}

export interface CliOAuthReadyData {
  status: "ready";
  /** ZCode JWT (`data.token`), sent as `Authorization: Bearer`. */
  token: string;
  /** Provider OAuth token (`data.zai.access_token`); not the business token until exchanged. */
  accessToken: string;
  providerId: CliOAuthProviderId;
  user: CliOAuthUser;
  refreshToken?: string;
}

export type CliOAuthPollData = CliOAuthFailedData | CliOAuthPendingData | CliOAuthReadyData;

export interface CliOAuthRequestOptions {
  baseUrl?: string | undefined;
  provider?: CliOAuthProviderId | undefined;
  fetchImpl?: FetchLike | undefined;
}

export interface InitCliOAuthOptions extends CliOAuthRequestOptions {
  pollToken: string;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface PollCliOAuthOptions extends CliOAuthRequestOptions {
  flowId: string;
  pollToken: string;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface ExchangeZaiBusinessTokenOptions {
  oauthAccessToken: string;
  loginUrl?: string | undefined;
  fetchImpl?: FetchLike | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface WaitForCliOAuthLoginOptions extends CliOAuthRequestOptions {
  pollToken?: string | undefined;
  /** Overall login budget; each request also has its own bounded timeout. */
  timeoutMs?: number | undefined;
  loginUrl?: string | undefined;
  signal?: AbortSignal | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number, signal: AbortSignal | undefined) => Promise<void>) | undefined;
  onAuthorizeUrl?: ((data: CliOAuthInitData) => void | Promise<void>) | undefined;
}

export interface CliOAuthEnvelope {
  code: number;
  data: unknown;
}

export interface ZaiLoginResult {
  providerId: CliOAuthProviderId;
  /** ZCode JWT used as `Authorization: Bearer`. */
  zcodeJwtToken: string;
  /** Business token used as `X-Bigmodel-Authorization` (exchanged for the `zai` provider). */
  accessToken: string;
  user: CliOAuthUser;
  flowId: string;
  expiresAt: number;
}

/** 32 random bytes, hex encoded: the bearer secret that ties poll requests to one login flow. */
export function createPollToken(): string {
  return randomBytes(32).toString("hex");
}

/** Removes every known credential from a message before it can reach a log or a user. */
export function redactSecrets(
  message: string,
  secrets: readonly (string | undefined | null)[],
): string {
  const unique = [
    ...new Set(
      secrets.filter(
        (secret): secret is string => typeof secret === "string" && secret.trim().length >= 4,
      ),
    ),
  ].sort((left, right) => right.length - left.length);

  let output = message;
  for (const secret of unique) output = output.split(secret).join(REDACTED);
  return output;
}

export async function initCliOAuth(options: InitCliOAuthOptions): Promise<CliOAuthInitData> {
  const secrets = [options.pollToken];
  const pollToken = requireNonEmpty(options.pollToken, "A poll token is required for login.", secrets);
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const provider = options.provider ?? "zai";

  const response = await requestJson({
    url: `${baseUrl}/oauth/cli/init`,
    method: "POST",
    headers: { Authorization: `Bearer ${pollToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ provider }),
    fetchImpl: resolveFetch(options.fetchImpl),
    timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    signal: options.signal,
    secrets,
  });

  return parseInitData(readEnvelopeData(response, secrets), secrets);
}

export async function pollCliOAuth(options: PollCliOAuthOptions): Promise<CliOAuthPollData> {
  const secrets = [options.pollToken];
  const pollToken = requireNonEmpty(options.pollToken, "A poll token is required for login.", secrets);
  const flowId = requireNonEmpty(options.flowId, "A login flow id is required.", secrets);
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const provider = options.provider ?? "zai";

  const response = await requestJson({
    url: `${baseUrl}/oauth/cli/poll/${encodeURIComponent(flowId)}`,
    method: "GET",
    headers: { Authorization: `Bearer ${pollToken}` },
    fetchImpl: resolveFetch(options.fetchImpl),
    timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    signal: options.signal,
    secrets,
  });

  return parsePollData(readEnvelopeData(response, secrets), provider, secrets);
}

/**
 * Exchanges a Z.AI OAuth token for the platform (business) token accepted by the
 * business API, exactly as ZCode does before persisting credentials.
 */
export async function exchangeZaiBusinessToken(
  options: ExchangeZaiBusinessTokenOptions,
): Promise<string> {
  const secrets = [options.oauthAccessToken];
  const oauthAccessToken = requireNonEmpty(
    options.oauthAccessToken,
    "A Z.ai OAuth token is required.",
    secrets,
  );

  const response = await requestJson({
    url: options.loginUrl ?? DEFAULT_ZAI_LOGIN_URL,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: oauthAccessToken }),
    fetchImpl: resolveFetch(options.fetchImpl),
    timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    signal: options.signal,
    secrets,
  });

  const body = asRecord(response.body);
  const data = asRecord(body?.data);
  const token = readNonEmpty(data?.access_token) ?? readNonEmpty(data?.accessToken);
  if (
    response.status < 200 ||
    response.status >= 300 ||
    body?.success === false ||
    !isSuccessCode(body?.code) ||
    !token
  ) {
    throw new CliOAuthError("Z.ai business token exchange failed. Please log in again.", {
      reason: "exchange",
      httpStatus: response.status,
      businessCode: typeof body?.code === "number" ? body.code : undefined,
      secrets,
    });
  }

  return token;
}

export async function waitForCliOAuthLogin(
  options: WaitForCliOAuthLoginOptions = {},
): Promise<ZaiLoginResult> {
  const pollToken = options.pollToken ?? createPollToken();
  const secrets = [pollToken];
  const provider = options.provider ?? "zai";
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const signal = options.signal;

  throwIfAborted(signal, secrets);

  const initData = await initCliOAuth({
    baseUrl: options.baseUrl,
    provider,
    pollToken,
    fetchImpl: options.fetchImpl,
    signal,
  });

  await options.onAuthorizeUrl?.(initData);
  throwIfAborted(signal, secrets);

  const startedAt = now();
  const serverNowMs = initData.server_time === undefined ? startedAt : initData.server_time * 1_000;
  const flowLifetimeMs = initData.expires_at * 1_000 - serverNowMs;
  const deadlineMs = Math.min(startedAt + (options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS), startedAt + flowLifetimeMs);
  const pollIntervalMs = Math.max(MIN_POLL_INTERVAL_MS, initData.poll_interval_sec * 1_000);

  while (now() < deadlineMs) {
    throwIfAborted(signal, secrets);

    let polled: CliOAuthPollData | null = null;
    try {
      polled = await pollCliOAuth({
        baseUrl: options.baseUrl,
        provider,
        flowId: initData.flow_id,
        pollToken,
        fetchImpl: options.fetchImpl,
        signal,
      });
    } catch (error) {
      throwIfAborted(signal, secrets);
      if (error instanceof CliOAuthError && error.expired) throw expiredLoginError(secrets);
      if (!(error instanceof CliOAuthError) || !isTransient(error)) throw error;
      // Transient failures (network, timeout, 408/429/5xx) retry at the server interval.
    }

    throwIfAborted(signal, secrets);

    if (polled?.status === "ready") {
      const ready = polled;
      const accessToken =
        provider === "zai"
          ? await exchangeZaiBusinessToken({
              oauthAccessToken: ready.accessToken,
              loginUrl: options.loginUrl,
              fetchImpl: options.fetchImpl,
              signal,
            })
          : ready.accessToken;

      return {
        providerId: provider,
        zcodeJwtToken: ready.token,
        accessToken,
        user: ready.user,
        flowId: initData.flow_id,
        expiresAt: initData.expires_at,
      };
    }

    if (polled?.status === "failed") {
      throw new CliOAuthError("Z.ai authorization failed. Please retry login.", {
        reason: "failed",
        secrets,
      });
    }

    if (now() >= deadlineMs) break;
    await sleepWithAbort(sleep, Math.min(pollIntervalMs, deadlineMs - now()), signal, secrets);
  }

  throw expiredLoginError(secrets);
}

interface RequestInput {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  fetchImpl: FetchLike;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  secrets: readonly (string | undefined)[];
}

interface RequestOutput {
  status: number;
  body: JsonValue;
}

async function requestJson(input: RequestInput): Promise<RequestOutput> {
  throwIfAborted(input.signal, input.secrets);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  const forwardAbort = () => controller.abort();
  input.signal?.addEventListener("abort", forwardAbort, { once: true });

  try {
    const response = await input.fetchImpl(input.url, {
      method: input.method,
      headers: input.headers,
      ...(input.body === undefined ? {} : { body: input.body }),
      signal: controller.signal,
    });
    return { status: response.status, body: parseJsonOrNull(await response.text()) };
  } catch (error) {
    if (error instanceof CliOAuthError) throw error;
    throwIfAborted(input.signal, input.secrets);
    if (controller.signal.aborted) {
      throw new CliOAuthError("Z.ai login request timed out.", {
        reason: "timeout",
        secrets: input.secrets,
      });
    }
    throw new CliOAuthError("Z.ai login request failed.", {
      reason: "network",
      secrets: input.secrets,
    });
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", forwardAbort);
  }
}

function readEnvelopeData(
  response: RequestOutput,
  secrets: readonly (string | undefined)[],
): CliOAuthEnvelope {
  const envelope = asRecord(response.body);
  const businessCode = typeof envelope?.code === "number" ? envelope.code : undefined;

  if (response.status < 200 || response.status >= 300) {
    throw new CliOAuthError(
      businessCode === CLI_OAUTH_INVALID_FLOW_CODE
        ? "Z.ai login flow expired. Please retry login."
        : "Z.ai login request was rejected by the server.",
      {
        reason: businessCode === CLI_OAUTH_INVALID_FLOW_CODE ? "expired" : "http",
        httpStatus: response.status,
        businessCode,
        secrets,
      },
    );
  }

  if (!envelope || businessCode === undefined) {
    throw new CliOAuthError("Z.ai login server returned an invalid response.", {
      reason: "envelope",
      httpStatus: response.status,
      secrets,
    });
  }

  // The server `msg` is never surfaced: it can echo request credentials.
  if (businessCode !== 0) {
    throw new CliOAuthError("Z.ai login server rejected the request.", {
      reason: "business",
      httpStatus: response.status,
      businessCode,
      secrets,
    });
  }

  return { code: businessCode, data: envelope.data };
}

function parseInitData(
  envelope: CliOAuthEnvelope,
  secrets: readonly (string | undefined)[],
): CliOAuthInitData {
  const data = asRecord(envelope.data);
  const flowId = readNonEmpty(data?.flow_id);
  const authorizeUrl = readNonEmpty(data?.authorize_url);
  const expiresAt = data?.expires_at;
  const pollIntervalSec = data?.poll_interval_sec;

  if (
    !flowId ||
    !authorizeUrl ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= 0 ||
    typeof pollIntervalSec !== "number" ||
    !Number.isFinite(pollIntervalSec) ||
    pollIntervalSec < 1
  ) {
    throw invalidInitError(secrets);
  }

  let protocol: string;
  try {
    protocol = new URL(authorizeUrl).protocol;
  } catch {
    throw invalidInitError(secrets);
  }
  if (protocol !== "https:") throw invalidInitError(secrets);

  const serverTime = data?.server_time;
  return {
    flow_id: flowId,
    authorize_url: authorizeUrl,
    expires_at: expiresAt,
    poll_interval_sec: pollIntervalSec,
    ...(typeof serverTime === "number" && Number.isFinite(serverTime) && serverTime > 0
      ? { server_time: serverTime }
      : {}),
  };
}

function parsePollData(
  envelope: CliOAuthEnvelope,
  provider: CliOAuthProviderId,
  secrets: readonly (string | undefined)[],
): CliOAuthPollData {
  const data = asRecord(envelope.data);
  const status = data?.status;

  if (status === "pending") return { status: "pending" };
  if (status === "failed") return { status: "failed" };
  if (status !== "ready" || !data) throw invalidPollError(secrets);

  const user = asRecord(data.user);
  const providerBlock = asRecord(data[provider]);
  const token = readNonEmpty(data.token);
  const userId = readNonEmpty(user?.user_id);
  const accessToken =
    readNonEmpty(providerBlock?.access_token) ?? readNonEmpty(providerBlock?.accessToken);
  const refreshToken =
    readNonEmpty(providerBlock?.refresh_token) ?? readNonEmpty(providerBlock?.refreshToken);

  if (!token || !userId || !accessToken) throw invalidPollError(secrets);

  const name = readNonEmpty(user?.name);
  const email = readNonEmpty(user?.email);
  const avatar = readNonEmpty(user?.avatar);

  return {
    status: "ready",
    token,
    accessToken,
    providerId: provider,
    user: {
      user_id: userId,
      ...(name === undefined ? {} : { name }),
      ...(email === undefined ? {} : { email }),
      ...(avatar === undefined ? {} : { avatar }),
    },
    ...(refreshToken === undefined ? {} : { refreshToken }),
  };
}

function invalidInitError(secrets: readonly (string | undefined)[]): CliOAuthError {
  return new CliOAuthError("Z.ai login server returned an invalid authorization response.", {
    reason: "invalid_init",
    secrets,
  });
}

function invalidPollError(secrets: readonly (string | undefined)[]): CliOAuthError {
  return new CliOAuthError("Z.ai login server returned an invalid login status.", {
    reason: "invalid_poll",
    secrets,
  });
}

function expiredLoginError(secrets: readonly (string | undefined)[]): CliOAuthError {
  return new CliOAuthError("Z.ai login expired. Please retry login.", {
    reason: "expired",
    secrets,
  });
}

function isTransient(error: CliOAuthError): boolean {
  if (error.reason === "network" || error.reason === "timeout") return true;
  const status = error.httpStatus;
  // Mirrors ZCode: only 408/429/5xx are retried; everything else ends the flow.
  return status === 408 || status === 429 || (status !== undefined && status >= 500);
}

function isSuccessCode(code: unknown): boolean {
  return code === undefined || code === null || code === 0 || code === 200 || code === "0" || code === "200";
}

function requireNonEmpty(
  value: string,
  message: string,
  secrets: readonly (string | undefined)[],
): string {
  const trimmed = value.trim();
  if (!trimmed) throw new CliOAuthError(message, { reason: "invalid_input", secrets });
  return trimmed;
}

function throwIfAborted(
  signal: AbortSignal | undefined,
  secrets: readonly (string | undefined)[],
): void {
  if (signal?.aborted) {
    throw new CliOAuthError("Z.ai login was aborted.", { reason: "aborted", secrets });
  }
}

async function sleepWithAbort(
  sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
  secrets: readonly (string | undefined)[],
): Promise<void> {
  try {
    await sleep(ms, signal);
  } catch (error) {
    throwIfAborted(signal, secrets);
    throw error;
  }
}

function defaultSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      reject(new Error("aborted"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  return (baseUrl ?? DEFAULT_CLI_OAUTH_BASE_URL).trim().replace(/\/+$/u, "");
}

function resolveFetch(fetchImpl: FetchLike | undefined): FetchLike {
  if (fetchImpl) return fetchImpl;
  return (url, init) => fetch(url, init);
}

function parseJsonOrNull(text: string): JsonValue {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

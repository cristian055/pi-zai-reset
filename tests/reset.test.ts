import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createZaiResetExtension } from "../src/extension.ts";
import { ZaiResetError, createResetClient, type ResetFetch, type ResetFetchResponse } from "../src/reset/client.ts";
import { detectQuotaExhaustion } from "../src/reset/quota-detector.ts";

const BASE_URL = "https://zcode.test";
const RESET_PATH = `${BASE_URL}/api/v1/coding-plan/reset`;
const ZCODE_JWT = "zcode-jwt-value";
const BUSINESS_TOKEN = "business-access-value";
const EXPIRE_AT = 1_700_000_000_000;
const USED_AT = 1_700_000_100_000;
// SAFETY: Node exposes the global `Response` constructor, but its type name is not
// resolvable in this workspace's type environment, so it is read from `globalThis`.
const ResponseCtor = (globalThis as unknown as { Response: new (body: string, init?: { status?: number }) => ResetFetchResponse }).Response;

const SESSION = {
  version: 1 as const,
  providerId: "zai" as const,
  zcodeJwtToken: ZCODE_JWT,
  accessToken: BUSINESS_TOKEN,
  user: { userId: "user-1", name: "Ada" },
  savedAt: new Date(0).toISOString(),
};

interface FakeCall { url: string; method: string; headers: Record<string, string>; body: string | undefined }
type Handler = (event: never, ctx: never) => unknown;
type Callable = (event: unknown, ctx: unknown) => unknown;

function statusData(usedAt: number | null = null): unknown {
  return {
    available_five_hour_resets: [{ expire_at: EXPIRE_AT }],
    available_week_resets: [],
    latest_five_hour_reset_history: usedAt === null ? null : { used_at: usedAt },
    latest_week_reset_history: null,
    has_unread_history: false,
  };
}

function jsonResponse(body: unknown, status = 200): ResetFetchResponse {
  return new ResponseCtor(JSON.stringify(body), { status });
}

function createFakeFetch(reply: (call: FakeCall) => ResetFetchResponse): { calls: FakeCall[]; fetchImpl: ResetFetch } {
  const calls: FakeCall[] = [];
  const fetchImpl: ResetFetch = async (url, init) => {
    const call: FakeCall = { url, method: init.method, headers: init.headers, body: init.body };
    calls.push(call);
    return reply(call);
  };
  return { calls, fetchImpl };
}

describe("quota detector", () => {
  it("maps business code 1308 to a five-hour reset", () => {
    assert.equal(detectQuotaExhaustion({ body: { code: 1308 } })?.suggestedResetType, "FIVE_HOUR");
  });
  it("ignores retryable rate limits", () => {
    assert.equal(detectQuotaExhaustion({ status: 429, body: { code: 1302 } }), null);
  });
  it("detects quota phrases in messages", () => {
    assert.ok(detectQuotaExhaustion({ message: "provider error: quota exceeded" }));
  });
});

describe("reset client", () => {
  it("calls /status with Personal headers and no body", async () => {
    const { calls, fetchImpl } = createFakeFetch(() => jsonResponse({ code: 0, data: statusData() }));
    await createResetClient({ baseUrl: BASE_URL, fetchImpl }).status(SESSION);
    assert.equal(calls[0]?.url, `${RESET_PATH}/status`);
    assert.equal(calls[0]?.method, "GET");
    assert.equal(calls[0]?.headers.Authorization, `Bearer ${ZCODE_JWT}`);
    assert.equal(calls[0]?.headers["X-Bigmodel-Authorization"], BUSINESS_TOKEN);
    assert.equal(calls[0]?.headers["Bigmodel-Target-Type"], "PERSONAL");
    assert.equal(calls[0]?.body, undefined);
  });
  it("posts /use with the idempotency key and reset type", async () => {
    const { calls, fetchImpl } = createFakeFetch(() => jsonResponse({ code: 0, data: { used: true } }));
    await createResetClient({ baseUrl: BASE_URL, fetchImpl }).use(SESSION, { idempotencyKey: "key-1", resetType: "FIVE_HOUR" });
    assert.equal(calls[0]?.url, `${RESET_PATH}/use`);
    assert.equal(calls[0]?.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]?.body ?? "null"), { idempotency_key: "key-1", reset_type: "FIVE_HOUR" });
  });
  it("returns next_try_at from a 3301 denial", async () => {
    const { fetchImpl } = createFakeFetch(() => jsonResponse({ code: 3301, data: { granted: false, next_try_at: EXPIRE_AT } }));
    assert.deepEqual(await createResetClient({ baseUrl: BASE_URL, fetchImpl }).opportunity(SESSION, "key-1"), { granted: false, nextTryAt: EXPIRE_AT });
  });
  it("maps a bare HTTP 429 to a throttle", async () => {
    const { fetchImpl } = createFakeFetch(() => jsonResponse({}, 429));
    await assert.rejects(createResetClient({ baseUrl: BASE_URL, fetchImpl }).opportunity(SESSION, "key-1"), (error: unknown) => error instanceof ZaiResetError && error.code === "coding_plan_reset_opportunity_throttled");
  });
  it("reports a stable API error code without leaking tokens", async () => {
    const { fetchImpl } = createFakeFetch(() => jsonResponse({ code: 3101, msg: "denied" }, 403));
    await assert.rejects(createResetClient({ baseUrl: BASE_URL, fetchImpl }).status(SESSION), (error: unknown) => {
      assert.ok(error instanceof ZaiResetError);
      assert.ok(error.message.includes("coding_plan_reset_api_error:3101"));
      assert.ok(!error.message.includes(ZCODE_JWT) && !error.message.includes(BUSINESS_TOKEN));
      return true;
    });
  });
});

describe("extension wiring", () => {
  async function runSettled(select: (options: string[]) => string | undefined) {
    const commands: string[] = [];
    const handlers = new Map<string, Handler>();
    const messages: { content: string; triggerTurn: boolean }[] = [];
    let useCount = 0;
    const { calls, fetchImpl } = createFakeFetch((call) => {
      if (call.url === `${RESET_PATH}/status`) return jsonResponse({ code: 0, data: statusData(useCount > 0 ? USED_AT : null) });
      if (call.url === `${RESET_PATH}/use`) {
        useCount += 1;
        return jsonResponse({ code: 0, data: { used: true } });
      }
      return jsonResponse({ code: 0, data: {} });
    });
    const ctx = {
      hasUI: true,
      model: { provider: "zai" },
      ui: { notify: (text: string) => void text, select: async (_title: string, options: string[]) => select(options) },
    };
    const pi = {
      registerCommand: (name: string) => commands.push(name),
      // Handlers are heterogeneous by design; the registry is driven directly below.
      on: (event: string, handler: Handler) => { handlers.set(event, handler as Callable); },
      sendMessage: (message: { content: string }, options?: { triggerTurn?: boolean }) => {
        messages.push({ content: message.content, triggerTurn: options?.triggerTurn === true });
      },
    };
    const emit = async (event: string, payload: unknown): Promise<void> => {
      const handler = handlers.get(event) as Callable | undefined;
      await handler?.(payload, ctx);
    };
    createZaiResetExtension({
      clientFactory: () => createResetClient({ baseUrl: BASE_URL, fetchImpl }),
      loadSession: async () => SESSION,
      saveSession: async () => SESSION,
      clearSession: async () => true,
      now: () => 1_000,
      uuid: () => "uuid-1",
    })(pi);
    await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "insufficient_quota" }] });
    await emit("agent_settled", { aborted: false });
    return { calls, commands, messages, useCount };
  }

  it("registers the four commands", async () => {
    const { commands } = await runSettled(() => "Not now");
    assert.deepEqual(commands.sort(), ["zai-login", "zai-logout", "zai-reset", "zai-status"]);
  });
  it("does not spend a reset when the user declines", async () => {
    const { calls, messages, useCount } = await runSettled(() => "Not now");
    assert.equal(useCount, 0);
    assert.ok(!calls.some((call) => call.url.endsWith("/use")));
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.triggerTurn, false);
    assert.ok(messages[0]?.content.includes("/zai-reset"));
  });
  it("spends exactly one reset and resumes the task when confirmed", async () => {
    const { calls, messages, useCount } = await runSettled((options) => options.find((option) => option.startsWith("FIVE_HOUR")));
    assert.equal(useCount, 1);
    const useCall = calls.find((call) => call.url.endsWith("/use"));
    assert.deepEqual(JSON.parse(useCall?.body ?? "null"), { idempotency_key: "uuid-1", reset_type: "FIVE_HOUR" });
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.triggerTurn, true);
    assert.ok(messages[0]?.content.includes("Z.ai quota reset applied (FIVE_HOUR)"));
  });
});

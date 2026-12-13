import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ZaiResetError, createResetClient, type ResetFetch, type ResetFetchResponse } from "../src/reset/client.ts";
import { createResetService, type ResetService } from "../src/reset/service.ts";

const BASE_URL = "https://zcode.test";
const USED_AT = 1_700_000_100_000;
// SAFETY: the global `Response` is not typed in this workspace; only `status` and
// `text()` are read from it, so it is taken from `globalThis`.
const ResponseCtor = (globalThis as unknown as { Response: new (body: string) => ResetFetchResponse }).Response;
const SESSION = { version: 1 as const, providerId: "zai" as const, zcodeJwtToken: "jwt-value", accessToken: "access-value", user: { userId: "user-1" }, savedAt: new Date(0).toISOString() };

const json = (body: unknown): ResetFetchResponse => new ResponseCtor(JSON.stringify(body));
const sentKey = (init: { body?: string }): string => (JSON.parse(init.body ?? "null") as { idempotency_key: string }).idempotency_key;

function statusBody(usedAt: number | null): unknown {
  return { available_five_hour_resets: [{ expire_at: 1_700_000_000_000 }], available_week_resets: [], latest_five_hour_reset_history: usedAt === null ? null : { used_at: usedAt }, latest_week_reset_history: null, has_unread_history: false };
}

/** Fake transport: `/status` reads `usedAtOf()`, `/use` records its key then runs `onUse`. */
function serviceWith(usedAtOf: () => number | null, keys: string[], uuidSeq: string[], onUse: (call: number) => void): ResetService {
  const fetchImpl: ResetFetch = async (url, init) => {
    if (!url.endsWith("/use")) return json({ code: 0, data: statusBody(usedAtOf()) });
    keys.push(sentKey(init));
    onUse(keys.length);
    return json({ code: 0, data: { used: true } });
  };
  let next = 0;
  return createResetService({ client: createResetClient({ baseUrl: BASE_URL, fetchImpl }), loadSession: async () => SESSION, now: () => 1_000, uuid: () => uuidSeq[next++] ?? "extra-key" });
}

describe("idempotency across retries", () => {
  it("reuses the key for a retry after a lost response", async () => {
    const state = { usedAt: null as number | null };
    const keys: string[] = [];
    const service = serviceWith(() => state.usedAt, keys, ["key-1", "key-2"], (call) => {
      if (call === 1) throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
      state.usedAt = USED_AT;
    });

    await assert.rejects(service.useReset("FIVE_HOUR"), (error: unknown) => error instanceof ZaiResetError && error.code === "timeout");
    assert.equal((await service.useReset("FIVE_HOUR")).confirmed, true);
    assert.deepEqual(keys, ["key-1", "key-1"]);
  });

  it("issues a fresh key once a reset is confirmed", async () => {
    const state = { usedAt: null as number | null };
    const keys: string[] = [];
    const service = serviceWith(() => state.usedAt, keys, ["key-1", "key-2"], (call) => { state.usedAt = USED_AT + call; });

    assert.equal((await service.useReset("FIVE_HOUR")).confirmed, true);
    assert.equal((await service.useReset("FIVE_HOUR")).confirmed, true);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
  });
});

describe("transport guard", () => {
  const fetchImpl: ResetFetch = async () => json({ code: 0, data: {} });

  it("refuses plain HTTP unless the host is loopback", () => {
    const invalidUrl = (error: unknown): boolean =>
      error instanceof ZaiResetError && error.code === "coding_plan_reset_invalid_base_url" && !error.message.includes("s3cret");

    assert.throws(() => createResetClient({ baseUrl: "http://zcode.test", fetchImpl }), invalidUrl);
    assert.throws(() => createResetClient({ baseUrl: "http://user:s3cret@zcode.test", fetchImpl }), invalidUrl);
    for (const baseUrl of ["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"]) {
      assert.doesNotThrow(() => createResetClient({ baseUrl, fetchImpl }));
    }
  });

  it("refuses empty and over-long idempotency keys", async () => {
    const calls: string[] = [];
    const client = createResetClient({ baseUrl: BASE_URL, fetchImpl: async (url) => { calls.push(url); return json({ code: 0, data: { used: true } }); } });
    const invalidKey = (error: unknown): boolean => error instanceof ZaiResetError && error.code === "coding_plan_reset_invalid_idempotency_key";

    await assert.rejects(client.use(SESSION, { idempotencyKey: "", resetType: "FIVE_HOUR" }), invalidKey);
    await assert.rejects(client.use(SESSION, { idempotencyKey: "k".repeat(65), resetType: "WEEK" }), invalidKey);
    assert.equal(calls.length, 0);
    await client.use(SESSION, { idempotencyKey: "k".repeat(64), resetType: "WEEK" });
    assert.equal(calls.length, 1);
  });
});

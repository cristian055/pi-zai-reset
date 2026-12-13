/**
 * Glue between the reset HTTP client and the Pi extension: session gating,
 * opportunity cooldown, and `/use` reconciliation.
 *
 * The server status is the only authority for completion: a reset counts as
 * applied once `latest_*_reset_history.used_at` changes.
 */

import { randomUUID } from "node:crypto";

import type { ZaiSession } from "../auth/token-store.ts";
import { ZaiResetError, type ResetClient, type ResetOpportunity, type ResetStatus } from "./client.ts";
import type { ResetType } from "./quota-detector.ts";

/** Reconciliation schedule after `/use`, as verified in the ZCode client spec. */
export const RECONCILE_DELAYS_MS = [0, 250, 750, 1_500] as const;
export const OPPORTUNITY_THROTTLE_MS = 10 * 60 * 1_000;
/** Window in which a manual retry of the same attempt reuses its idempotency key. */
export const ATTEMPT_REUSE_MS = 10 * 60 * 1_000;

/** A `/use` whose outcome is still unknown; retrying it must reuse the same key. */
interface UseAttempt { idempotencyKey: string; baselineUsedAt: number; at: number }

export interface ResetService {
  getStatus(): Promise<ResetStatus>;
  refreshOpportunityIfNeeded(status: ResetStatus): Promise<ResetOpportunity | null>;
  useReset(resetType: ResetType): Promise<{ used: true; confirmed: boolean }>;
}

export interface ResetServiceDeps {
  client: ResetClient;
  loadSession: () => Promise<ZaiSession | null>;
  now?: (() => number) | undefined;
  uuid?: (() => string) | undefined;
}

export function hasAvailableResets(status: ResetStatus): boolean {
  return status.availableFiveHourResets.length > 0 || status.availableWeekResets.length > 0;
}

export function createResetService(deps: ResetServiceDeps): ResetService {
  const now = deps.now ?? Date.now;
  const uuid = deps.uuid ?? (() => randomUUID());
  /** Earliest moment `/opportunity` may be attempted again. */
  let nextTryAt = 0;
  /** Last `/use` attempt per reset type, kept until a reset is confirmed. */
  const attempts = new Map<ResetType, UseAttempt>();

  async function requireSession(): Promise<ZaiSession> {
    const session = await deps.loadSession();
    if (!session) throw new ZaiResetError("not_logged_in");
    return session;
  }

  async function getStatus(): Promise<ResetStatus> {
    return deps.client.status(await requireSession());
  }

  async function refreshOpportunityIfNeeded(status: ResetStatus): Promise<ResetOpportunity | null> {
    if (hasAvailableResets(status) || now() < nextTryAt) return null;

    const session = await requireSession();
    try {
      const opportunity = await deps.client.opportunity(session, uuid());
      if (!opportunity.granted) {
        nextTryAt = opportunity.nextTryAt ?? now() + OPPORTUNITY_THROTTLE_MS;
      }
      return opportunity;
    } catch (error) {
      if (error instanceof ZaiResetError && error.code === "coding_plan_reset_opportunity_throttled") {
        nextTryAt = now() + OPPORTUNITY_THROTTLE_MS;
      }
      throw error;
    }
  }

  async function useReset(resetType: ResetType): Promise<{ used: true; confirmed: boolean }> {
    const session = await requireSession();
    const baseline = usedAtFor(await deps.client.status(session), resetType);

    // One `/use` per call. Reusing the key of an unconfirmed attempt means a manual
    // retry after a lost response cannot spend a second reset.
    const idempotencyKey = attemptKey(resetType, baseline);
    await deps.client.use(session, { idempotencyKey, resetType });

    let confirmed = false;
    for (const delay of RECONCILE_DELAYS_MS) {
      if (delay > 0) await sleep(delay);
      const current = await readStatusSafely(session);
      if (current && usedAtFor(current, resetType) !== baseline) {
        attempts.delete(resetType);
        confirmed = true;
        if (current.hasUnreadHistory) {
          await deps.client.markHistoryRead(session).catch(() => undefined);
        }
        break;
      }
    }

    return { used: true, confirmed };
  }

  /** The same key while the attempt is young and the server baseline is unchanged. */
  function attemptKey(resetType: ResetType, baselineUsedAt: number): string {
    const remembered = attempts.get(resetType);
    if (remembered && now() - remembered.at < ATTEMPT_REUSE_MS && remembered.baselineUsedAt === baselineUsedAt) {
      return remembered.idempotencyKey;
    }
    const idempotencyKey = uuid();
    attempts.set(resetType, { idempotencyKey, baselineUsedAt, at: now() });
    return idempotencyKey;
  }

  async function readStatusSafely(session: ZaiSession): Promise<ResetStatus | null> {
    // A reconcile read failure must not turn a successful `/use` into an error.
    try {
      return await deps.client.status(session);
    } catch {
      return null;
    }
  }

  return { getStatus, refreshOpportunityIfNeeded, useReset };
}

function usedAtFor(status: ResetStatus, resetType: ResetType): number {
  const history =
    resetType === "FIVE_HOUR" ? status.latestFiveHourResetHistory : status.latestWeekResetHistory;
  return history?.usedAt ?? 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

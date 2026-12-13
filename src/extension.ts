/** Pi extension entrypoint for Z.ai (GLM Coding Plan) quota resets. Acts only for
 * `zai`-family providers and GLM model ids; a quota signal is held until the run
 * settles, and `/use` runs only after the user explicitly picks a reset. */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { waitForCliOAuthLogin, type CliOAuthInitData, type ZaiLoginResult } from "./auth/oauth-client.ts";
import { clearSession, loadSession, saveSession, type ZaiSession, type ZaiSessionInput } from "./auth/token-store.ts";
import { createResetClient, type ResetClient, type ResetStatus } from "./reset/client.ts";
import { detectQuotaExhaustion, type ResetType } from "./reset/quota-detector.ts";
import { createResetService, hasAvailableResets } from "./reset/service.ts";

const PROVIDER_ID = "zai";
const PROVIDER_IDS = new Set([PROVIDER_ID, "zai-coding-cn"]);
const GLM_MODEL_PREFIX = "glm";
const NOT_NOW = "Not now";
const MESSAGE_TYPE = "zai-reset";
const NEEDS_LOGIN = "Run /zai-login first.";
/** Ignore fresh quota signals after a reset so a slow server refresh cannot re-prompt. */
const RESET_SUPPRESSION_MS = 2 * 60 * 1_000;

export interface ZaiResetUi { notify(message: string, type?: "info" | "warning" | "error"): void; select(title: string, options: string[]): Promise<string | undefined> }

/** The slice of `ExtensionContext` this extension reads. */
export interface ZaiResetContext { hasUI: boolean; model: { provider?: string | undefined; id?: string | undefined } | undefined; ui: ZaiResetUi }

/** The slice of `ExtensionAPI` this extension uses; see the file header note on local signatures. */
export interface ZaiResetPiApi {
  registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: ZaiResetContext) => Promise<void> | void }): void;
  on(event: "after_provider_response", handler: (event: { status: number }, ctx: ZaiResetContext) => void): void;
  on(event: "agent_end", handler: (event: { messages: unknown[] }, ctx: ZaiResetContext) => void): void;
  on(event: "turn_start", handler: (event: { turnIndex: number }, ctx: ZaiResetContext) => void): void;
  on(event: "agent_settled", handler: (event: { aborted: boolean }, ctx: ZaiResetContext) => void): void;
  sendMessage(message: { customType: string; content: string; display?: boolean }, options?: { triggerTurn?: boolean }): void;
}

export interface ZaiResetExtensionDeps {
  clientFactory?: (() => ResetClient) | undefined;
  loadSession?: (() => Promise<ZaiSession | null>) | undefined;
  saveSession?: ((input: ZaiSessionInput) => Promise<ZaiSession>) | undefined;
  clearSession?: (() => Promise<boolean>) | undefined;
  login?: ((options: { onAuthorizeUrl: (data: CliOAuthInitData) => void }) => Promise<ZaiLoginResult>) | undefined;
  openUrl?: ((url: string) => void) | undefined;
  now?: (() => number) | undefined;
  uuid?: (() => string) | undefined;
}

export function createZaiResetExtension(deps: ZaiResetExtensionDeps = {}) {
  return function zaiResetExtension(pi: ZaiResetPiApi): void {
    const now = deps.now ?? Date.now;
    const loadStoredSession = deps.loadSession ?? (() => loadSession());
    const storeSession = deps.saveSession ?? ((input: ZaiSessionInput) => saveSession(input));
    const clearStoredSession = deps.clearSession ?? (() => clearSession());
    const login = deps.login ?? ((options: { onAuthorizeUrl: (data: CliOAuthInitData) => void }) => waitForCliOAuthLogin(options));
    const openUrl = deps.openUrl ?? openInBrowser;
    const service = createResetService({ client: (deps.clientFactory ?? (() => createResetClient()))(), loadSession: loadStoredSession, now, uuid: deps.uuid ?? (() => randomUUID()) });
    /** Quota code detected during the current run; consumed once handled. */
    let pendingCode: string | null = null;
    let declined = false;
    let suppressUntil = 0;
    let prompting = false;

    function observe(ctx: ZaiResetContext, input: { status?: number; message?: string }): void {
      if (!isZaiModel(ctx)) return;
      const signal = detectQuotaExhaustion(input);
      if (signal) pendingCode = signal.code;
    }

    function sendHint(content: string): void {
      pi.sendMessage({ customType: MESSAGE_TYPE, content, display: true });
    }

    function availableChoices(status: ResetStatus): { type: ResetType; label: string }[] {
      const groups: { type: ResetType; windows: { expireAt: number }[] }[] = [
        { type: "FIVE_HOUR", windows: status.availableFiveHourResets },
        { type: "WEEK", windows: status.availableWeekResets },
      ];
      return groups
        .filter((group) => group.windows.length > 0)
        .map((group) => ({ type: group.type, label: describeWindow(group.type, group.windows) }));
    }

    /** Session-gated status for every flow; failures are notified before returning null. */
    async function prepare(ctx: ZaiResetContext): Promise<{ session: ZaiSession; status: ResetStatus } | null> {
      try {
        const session = await loadStoredSession();
        if (!session) {
          ctx.ui.notify(NEEDS_LOGIN, "warning");
          return null;
        }
        const status = await service.getStatus();
        if (hasAvailableResets(status)) return { session, status };
        try {
          const opportunity = await service.refreshOpportunityIfNeeded(status);
          return { session, status: opportunity?.granted ? await service.getStatus() : status };
        } catch {
          // A throttled opportunity request must not hide the status we already have.
          return { session, status };
        }
      } catch (error) {
        ctx.ui.notify(describeZaiError(error), "error");
        return null;
      }
    }

    async function askForReset(ctx: ZaiResetContext, status: ResetStatus, title: string): Promise<ResetType | null> {
      const choices = availableChoices(status);
      if (choices.length === 0) {
        ctx.ui.notify("No Z.ai quota resets are available right now.", "info");
        return null;
      }
      const selected = await ctx.ui.select(title, [...choices.map((choice) => choice.label), NOT_NOW]);
      return choices.find((choice) => choice.label === selected)?.type ?? null;
    }

    async function useReset(resetType: ResetType, ctx: ZaiResetContext): Promise<void> {
      const result = await service.useReset(resetType);
      const detail = result.confirmed ? "applied" : "accepted; the server has not reported it yet";
      ctx.ui.notify(`Z.ai ${resetType} reset ${detail}.`, "info");
    }

    async function handleSettled(ctx: ZaiResetContext): Promise<void> {
      if (prompting || pendingCode === null) return;
      if (!isZaiModel(ctx) || declined || now() < suppressUntil) {
        pendingCode = null;
        return;
      }
      const code = pendingCode;
      pendingCode = null;
      if (!ctx.hasUI) {
        sendHint(`Z.ai quota exhausted (${code}). Run /zai-reset to apply a quota reset.`);
        return;
      }

      prompting = true;
      try {
        const prepared = await prepare(ctx);
        if (!prepared) {
          sendHint("Z.ai quota is exhausted but no reset is ready. Run /zai-login, then /zai-reset.");
          return;
        }
        const resetType = await askForReset(ctx, prepared.status, `Z.ai quota exhausted (${code}) — use a reset now?`);
        if (!resetType) {
          declined = true;
          sendHint("No reset was applied. Run /zai-reset whenever you want to spend one.");
          return;
        }
        await useReset(resetType, ctx);
        suppressUntil = now() + RESET_SUPPRESSION_MS;
        const content = `Z.ai quota reset applied (${resetType}). Continuing the interrupted task.`;
        pi.sendMessage({ customType: MESSAGE_TYPE, content, display: true }, { triggerTurn: true });
      } catch (error) {
        ctx.ui.notify(describeZaiError(error), "error");
      } finally {
        prompting = false;
      }
    }

    pi.registerCommand("zai-login", {
      description: "Log in to Z.ai (ZCode) and store the session locally",
      handler: async (_args, ctx) => {
        ctx.ui.notify("Starting Z.ai login…", "info");
        // Fire-and-forget: the Pi UI must stay usable while the browser flow polls.
        void login({
          onAuthorizeUrl: (data) => {
            ctx.ui.notify(`Authorize Z.ai in the browser:\n${data.authorize_url}`, "info");
            openUrl(data.authorize_url);
          },
        })
          .then(async (result) => {
            const saved = await storeSession(toSessionInput(result));
            ctx.ui.notify(`Logged in to Z.ai as ${sessionLabel(saved)}.`, "info");
          })
          .catch((error: unknown) => ctx.ui.notify(describeZaiError(error), "error"));
      },
    });

    pi.registerCommand("zai-status", {
      description: "Show the Z.ai session and available quota resets",
      handler: async (_args, ctx) => {
        const prepared = await prepare(ctx);
        if (!prepared) return;
        const lines = availableChoices(prepared.status).map((choice) => choice.label);
        const availability = lines.length > 0 ? lines : ["No quota resets available."];
        ctx.ui.notify([`Z.ai session: ${sessionLabel(prepared.session)}`, ...availability].join("\n"), "info");
      },
    });

    pi.registerCommand("zai-reset", {
      description: "Use an available Z.ai quota reset",
      handler: async (_args, ctx) => {
        const prepared = await prepare(ctx);
        if (!prepared) return;
        try {
          const resetType = await askForReset(ctx, prepared.status, "Choose a Z.ai reset to use");
          if (!resetType) {
            ctx.ui.notify("No reset applied.", "info");
            return;
          }
          await useReset(resetType, ctx);
          suppressUntil = now() + RESET_SUPPRESSION_MS;
        } catch (error) {
          ctx.ui.notify(describeZaiError(error), "error");
        }
      },
    });

    pi.registerCommand("zai-logout", {
      description: "Forget the stored Z.ai session",
      handler: async (_args, ctx) => {
        try {
          const removed = await clearStoredSession();
          ctx.ui.notify(removed ? "Logged out of Z.ai." : "No Z.ai session was stored.", "info");
        } catch (error) {
          ctx.ui.notify(describeZaiError(error), "error");
        }
      },
    });

    pi.on("after_provider_response", (event, ctx) => observe(ctx, { status: event.status }));

    // `after_provider_response` carries no body, so quota codes returned inside an
    // error response or a 200 stream are read from the failed assistant message.
    pi.on("agent_end", (event, ctx) => {
      for (const message of event.messages) {
        const errorMessage = readAssistantError(message);
        if (errorMessage) observe(ctx, { message: errorMessage });
      }
    });

    pi.on("turn_start", () => { declined = false; pendingCode = null; });

    pi.on("agent_settled", async (event, ctx) => {
      // A user abort is a decision, not a quota event: drop the signal silently.
      if (event.aborted) {
        pendingCode = null;
        return;
      }
      await handleSettled(ctx);
    });
  };
}

function isZaiModel(ctx: ZaiResetContext): boolean {
  const model = ctx.model;
  if (!model) return false;
  if (model.provider !== undefined && PROVIDER_IDS.has(model.provider)) return true;
  return typeof model.id === "string" && model.id.trim().toLowerCase().startsWith(GLM_MODEL_PREFIX);
}

function describeWindow(type: ResetType, windows: { expireAt: number }[]): string {
  const earliest = formatTime(Math.min(...windows.map((window) => window.expireAt)));
  return `${type} reset — ${windows.length} available, earliest expires ${earliest}`;
}

function toSessionInput(result: ZaiLoginResult): ZaiSessionInput {
  return {
    zcodeJwtToken: result.zcodeJwtToken,
    accessToken: result.accessToken,
    user: {
      userId: result.user.user_id,
      ...(result.user.name ? { name: result.user.name } : {}),
      ...(result.user.email ? { email: result.user.email } : {}),
      ...(result.user.avatar ? { avatar: result.user.avatar } : {}),
    },
  };
}

function sessionLabel(session: ZaiSession): string {
  return session.user.email ?? session.user.name ?? session.user.userId;
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function readAssistantError(message: unknown): string | undefined {
  const record = asRecord(message);
  if (record?.role !== "assistant" || record.stopReason !== "error") return undefined;
  const errorMessage = record.errorMessage;
  return typeof errorMessage === "string" && errorMessage.trim() ? errorMessage : undefined;
}

/** Reports a stable code only; never the server `msg` and never a token. */
function describeZaiError(error: unknown): string {
  const code = errorCode(error);
  if (code === "not_logged_in" || code.endsWith(":401") || code.endsWith(":3101")) return "Z.ai session is missing or expired. Run /zai-login again.";
  if (code === "expired" || code === "failed" || code === "invalid_init") return "Z.ai login failed or expired. Run /zai-login again.";
  return `Z.ai request failed (${code}).`;
}

function errorCode(error: unknown): string {
  const record = asRecord(error);
  if (typeof record?.code === "string") return record.code;
  if (typeof record?.reason === "string") return record.reason;
  return "unknown_error";
}

function openInBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Opening the browser is best effort; the URL is always printed as well.
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/**
 * Local session store for the Z.ai login.
 *
 * The session lives in `~/.pi/agent/zai-reset/session.json` (overridable with
 * `ZAI_RESET_SESSION_FILE` or an explicit `filePath`), inside a `0o700` directory,
 * written atomically with `0o600` permissions. ZCode's own credential store is
 * never read or decrypted.
 */

export const ZAI_RESET_SESSION_FILE_ENV = "ZAI_RESET_SESSION_FILE";
export const ZAI_SESSION_VERSION = 1;
export const ZAI_SESSION_PROVIDER_ID = "zai";

const DEFAULT_SESSION_FILE = join(".pi", "agent", "zai-reset", "session.json");
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export type ZaiSessionErrorCode = "invalid_session" | "invalid_session_file" | "io_failed";

export class ZaiSessionError extends Error {
  readonly code: ZaiSessionErrorCode;

  constructor(message: string, code: ZaiSessionErrorCode) {
    super(message);
    this.name = "ZaiSessionError";
    this.code = code;
  }
}

export interface ZaiSessionUser {
  userId: string;
  name?: string;
  email?: string;
  avatar?: string;
}

export interface ZaiSession {
  version: 1;
  providerId: "zai";
  /** ZCode JWT: `Authorization: Bearer`. */
  zcodeJwtToken: string;
  /** Z.ai business token: `X-Bigmodel-Authorization`. */
  accessToken: string;
  user: ZaiSessionUser;
  savedAt: string;
}

export interface ZaiSessionInput {
  zcodeJwtToken: string;
  accessToken: string;
  user: ZaiSessionUser;
}

export interface SessionStoreOptions {
  filePath?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
}

export function resolveSessionFilePath(options: SessionStoreOptions = {}): string {
  if (options.filePath?.trim()) return options.filePath.trim();

  const fromEnv = (options.env ?? process.env)[ZAI_RESET_SESSION_FILE_ENV]?.trim();
  if (fromEnv) return fromEnv;

  return join(homedir(), DEFAULT_SESSION_FILE);
}

export async function loadSession(options: SessionStoreOptions = {}): Promise<ZaiSession | null> {
  const filePath = resolveSessionFilePath(options);

  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") return null;
    throw new ZaiSessionError(`Could not read the Z.ai session file at ${filePath}.`, "io_failed");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new ZaiSessionError(`Z.ai session file is not valid JSON: ${filePath}`, "invalid_session_file");
  }

  return parseSession(parsed, "invalid_session_file");
}

export async function saveSession(
  input: ZaiSessionInput,
  options: SessionStoreOptions = {},
): Promise<ZaiSession> {
  const filePath = resolveSessionFilePath(options);
  const session = parseSession(
    {
      version: ZAI_SESSION_VERSION,
      providerId: ZAI_SESSION_PROVIDER_ID,
      zcodeJwtToken: input.zcodeJwtToken,
      accessToken: input.accessToken,
      user: input.user,
      savedAt: new Date().toISOString(),
    },
    "invalid_session",
  );

  const directory = dirname(filePath);
  const temporaryPath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  try {
    await mkdir(directory, { recursive: true, mode: PRIVATE_DIR_MODE });
    await chmod(directory, PRIVATE_DIR_MODE);
    await writeFile(temporaryPath, `${JSON.stringify(session)}\n`, { mode: PRIVATE_FILE_MODE });
    await chmod(temporaryPath, PRIVATE_FILE_MODE);
    await rename(temporaryPath, filePath);
  } catch {
    // Best-effort cleanup must not mask the original write failure.
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw new ZaiSessionError(`Could not write the Z.ai session file at ${filePath}.`, "io_failed");
  }

  return session;
}

/** Returns true when a session file was removed, false when none existed. */
export async function clearSession(options: SessionStoreOptions = {}): Promise<boolean> {
  const filePath = resolveSessionFilePath(options);

  try {
    await unlink(filePath);
    return true;
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") return false;
    throw new ZaiSessionError(`Could not remove the Z.ai session file at ${filePath}.`, "io_failed");
  }
}

function parseSession(value: unknown, code: ZaiSessionErrorCode): ZaiSession {
  const record = asRecord(value);

  if (!record || record.version !== ZAI_SESSION_VERSION || record.providerId !== ZAI_SESSION_PROVIDER_ID) {
    throw new ZaiSessionError("Stored Z.ai session has an unsupported format.", code);
  }

  const zcodeJwtToken = readText(record.zcodeJwtToken);
  const accessToken = readText(record.accessToken);
  const user = asRecord(record.user);
  const userId = readText(user?.userId);
  const savedAt = readText(record.savedAt);

  if (
    !zcodeJwtToken ||
    !accessToken ||
    !user ||
    !userId ||
    !savedAt ||
    Number.isNaN(Date.parse(savedAt))
  ) {
    throw new ZaiSessionError("Stored Z.ai session is incomplete.", code);
  }

  const name = readText(user.name);
  const email = readText(user.email);
  const avatar = readText(user.avatar);

  return {
    version: ZAI_SESSION_VERSION,
    providerId: ZAI_SESSION_PROVIDER_ID,
    zcodeJwtToken,
    accessToken,
    user: {
      userId,
      ...(name === undefined ? {} : { name }),
      ...(email === undefined ? {} : { email }),
      ...(avatar === undefined ? {} : { avatar }),
    },
    savedAt,
  };
}

function readErrorCode(error: unknown): string | undefined {
  return asRecord(error)?.code as string | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

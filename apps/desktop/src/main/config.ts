import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { z } from "zod";

import { LANGUAGES } from "../i18n/language.js";
import { isUploadUrl } from "./diagnostics-upload.js";
import type { Logger } from "./log.js";

const workspaceGrant = z.object({
  grantId: z.string().min(1),
  path: z.string().min(1),
  label: z.string(),
  access: z.enum(["read_write", "read_only"]),
  createdAt: z.string(),
});
export type WorkspaceGrant = z.infer<typeof workspaceGrant>;

const savedEnrollment = z.object({
  computerId: z.string().min(1),
  tenantId: z.string().min(1).optional(),
  ownerActorId: z.string().min(1).optional(),
});
export type SavedEnrollment = z.infer<typeof savedEnrollment>;

export const IMESSAGE_HANDLES_MAX = 10;

export class IMessageHandlesError extends Error {
  constructor(
    readonly code: "invalid_handle" | "too_many_handles",
    message: string,
  ) {
    super(message);
    this.name = "IMessageHandlesError";
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PUNCTUATION = /[\s\-().]/g;
const E164 = /^\+\d{6,15}$/;

// One iMessage handle in the form senders are compared in: an email
// lowercased, a phone number as `+` and digits. Undefined when it is neither.
export function normalizeIMessageHandle(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.includes("@"))
    return EMAIL.test(trimmed) ? trimmed.toLowerCase() : undefined;
  const phone = trimmed.replace(PHONE_PUNCTUATION, "");
  return E164.test(phone) ? phone : undefined;
}

// Normalized and deduplicated in order; throws on the first invalid handle
// or when more than IMESSAGE_HANDLES_MAX remain.
export function normalizeIMessageHandles(values: readonly string[]): string[] {
  const handles: string[] = [];
  for (const value of values) {
    const handle = normalizeIMessageHandle(value);
    if (!handle)
      throw new IMessageHandlesError(
        "invalid_handle",
        `"${value.trim()}" is not a phone number with country code (+...) or an email address.`,
      );
    if (!handles.includes(handle)) handles.push(handle);
  }
  if (handles.length > IMESSAGE_HANDLES_MAX)
    throw new IMessageHandlesError(
      "too_many_handles",
      `Add at most ${IMESSAGE_HANDLES_MAX} phone numbers or emails.`,
    );
  return handles;
}

// A damaged iMessage block resets only itself: a failure anywhere else in
// the config falls back to every default, which would drop the enrollment.
const imessageSettings = z
  .object({
    enabled: z.boolean().default(false),
    // The person's own phone numbers and Apple ID emails, normalized.
    handles: z.array(z.string()).max(IMESSAGE_HANDLES_MAX).default([]),
    // Whether the person pressed Allow once, so checking Messages may prompt.
    automationAsked: z.boolean().default(false),
  })
  .catch({ enabled: false, handles: [], automationAsked: false });

// Non-secret desktop settings. The Gateway credential is kept apart
// (computer-credential.ts). Keys of older versions, such as sandboxMode,
// are dropped on read.
const desktopConfig = z.object({
  serverUrl: z.string().url().optional(),
  // Whether serverUrl points to a local server installed by this app, used to
  // detect an orphaned local config when the installation home is missing.
  localServer: z.boolean().optional(),
  displayName: z.string().optional(),
  computerId: z.string().optional(),
  tenantId: z.string().optional(),
  ownerActorId: z.string().optional(),
  // The Daemon ID the active enrollment named; an enrollment that named none
  // or another one is renewed once at start.
  daemonId: z.string().optional(),
  // Previous enrollments by server origin so re-enrolling after a local reset
  // or server switch renews the same Computer ID for the same account.
  savedEnrollments: z.record(z.string(), savedEnrollment).optional(),
  workspaceGrants: z.array(workspaceGrant).default([]),
  // The language the Web client last chose, which the shell's own text
  // follows; unset until the person chooses one (language.ts). A value
  // this version does not offer is dropped, not the whole file.
  language: z.enum(LANGUAGES).optional().catch(undefined),
  // Always-on mode: keep the system awake even when idle.
  preventSleep: z.boolean().default(false),
  // macOS permissions whose system prompt was shown once.
  permissionsAsked: z.array(z.enum(["folders", "automation"])).default([]),
  imessage: imessageSettings.default({
    enabled: false,
    handles: [],
    automationAsked: false,
  }),
  // The AI runtime the local server's installer set up: its executables
  // (LINGER_<RUNTIME>_PATH) and profiles (CODEX_HOME, CLAUDE_CONFIG_DIR,
  // PI_CODING_AGENT_DIR). The Computer daemon runs with them.
  runtimeEnvironment: z.record(z.string(), z.string()).optional(),
  // The runtime the person chose in that installation; the daemon marks it
  // so TeamHub places Another Me on it. A value this version does not offer
  // is dropped, not the whole file.
  preferredRuntime: z
    .enum(["codex", "claude", "pi", "antigravity"])
    .optional()
    .catch(undefined),
  // The backup of the earlier Simplex app's data that the local server
  // already told about and enrolled this computer again for.
  legacyBackup: z.string().optional(),
  // Releases URL of the update feed, for a deployment that publishes its own
  // releases (update-manifest.ts); GitHub's simplexai-labs/linger when unset.
  // A value that is not a URL is dropped rather than resetting the file.
  updateFeedUrl: z.string().url().optional().catch(undefined),
  // V2 incremental update channel (stable / beta / canary).
  updateChannel: z
    .enum(["stable", "beta", "canary"])
    .default("stable")
    .catch("stable"),
  // Stable anonymous identifier used for deterministic rollout bucketing (0..99).
  installId: z.string().min(1).max(128).optional().catch(undefined),
  // Last app version whose What's New release notes were acknowledged by the user.
  lastSeenChangelogVersion: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .catch(undefined),
  // Where Send Diagnostics uploads to (docs/diagnostics-upload.md); set by
  // hand for a self-hosted receiver. An invalid value is dropped, not the
  // whole file.
  diagnosticsUploadUrl: z
    .string()
    .refine(isUploadUrl)
    .optional()
    .catch(undefined),
  // Optional self-hosted/dev override for one-time anonymous setup telemetry
  // (docs/setup-telemetry.md). Invalid values are dropped safely.
  setupTelemetryUrl: z.string().refine(isUploadUrl).optional().catch(undefined),
  // App version recorded on first launch so the one-time anonymous setup
  // telemetry prompt never triggers on first install and only becomes eligible
  // after a subsequent update.
  setupTelemetryBaselineVersion: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .catch(undefined),
  // Permanently set to true as soon as the user interacts with the one-time
  // setup telemetry prompt (Share, No thanks, Close, Esc, or backdrop).
  setupTelemetryPrompted: z.boolean().optional().catch(undefined),
  // Persisted when a Windows NVIDIA driver update requires a reboot, so the
  // next launch after reboot can auto-recheck local models and surface a ready
  // notice for the model the person tried to unlock.
  pendingDriverUpdate: z
    .object({
      targetVersion: z.string().min(1),
      resumeModelId: z.string().optional(),
      updatedAt: z.string().min(1),
    })
    .optional()
    .catch(undefined),
  window: z
    .object({
      x: z.number().int(),
      y: z.number().int(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .optional(),
});
export type DesktopConfig = z.infer<typeof desktopConfig>;

/**
 * Effective custom V2 update feed URL from environment override or config.
 * Kept inside the config boundary so callers do not read raw `process.env`.
 */
export function configuredUpdateFeedUrl(
  config: Pick<DesktopConfig, "updateFeedUrl">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return (
    env.LINGER_UPDATE_FEED_URL?.trim() || config.updateFeedUrl || undefined
  );
}

/**
 * Whether local loopback HTTP update/changelog feeds are permitted for
 * verification runs. Kept inside `config.ts` so updaters do not read raw
 * `process.env`.
 */
export function allowLoopbackUpdateFeed(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.LINGER_ALLOW_LOOPBACK_TEST_FEED === "1";
}

export function hasSessionBusAddress(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.DBUS_SESSION_BUS_ADDRESS?.trim()) return true;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir || !path.isAbsolute(runtimeDir)) return false;
  try {
    return statSync(path.join(runtimeDir, "bus")).isSocket();
  } catch {
    return false;
  }
}

// Why config.json, which exists, could not be used: unreadable, not JSON,
// or not the shape above.
export interface UnreadableConfig {
  readonly file: string;
  readonly reason: string;
}

export class ConfigStore {
  readonly #file: string;
  readonly #unreadable: UnreadableConfig | undefined;
  #value: DesktopConfig;

  constructor(file: string, defaults: Partial<DesktopConfig> = {}) {
    this.#file = file;
    // Only a missing file is a fresh install. One that exists but cannot be
    // used is kept as it is: the store starts from defaults, never writes
    // over it, and reports it (unreadable) so the app stops before setup.
    let stored: Record<string, unknown> = {};
    let reason: string | undefined;
    try {
      stored = readJson(file);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    const parsed = desktopConfig.safeParse({ ...defaults, ...stored });
    if (!reason && !parsed.success)
      reason = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
    this.#unreadable = reason ? { file, reason } : undefined;
    this.#value =
      parsed.success && !reason
        ? parsed.data
        : desktopConfig.parse({ ...defaults });
  }

  // Set when config.json exists but could not be used.
  unreadable(): UnreadableConfig | undefined {
    return this.#unreadable;
  }

  get(): DesktopConfig {
    return this.#value;
  }

  ensureInstallId(): string {
    if (this.#value.installId) return this.#value.installId;
    const installId = randomUUID();
    this.update({ installId });
    return installId;
  }

  update(patch: Partial<DesktopConfig>): DesktopConfig {
    this.#value = desktopConfig.parse({ ...this.#value, ...patch });
    // Defaults must never replace settings that could not be read.
    if (this.#unreadable) return this.#value;
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const staged = `${this.#file}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(staged, `${JSON.stringify(this.#value, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(staged, this.#file);
    return this.#value;
  }
}

// The app's settings. While config.json exists but cannot be used, logs why
// and asks the person (`ask`) to fix or remove it, reading it again each time
// they try again; undefined when they quit instead. Going on with defaults
// would show setup as if this computer were new and write over the file.
export const openConfig = async (
  file: string,
  defaults: Partial<DesktopConfig>,
  log: Logger,
  ask: (problem: UnreadableConfig) => Promise<boolean>,
): Promise<ConfigStore | undefined> => {
  for (;;) {
    const config = new ConfigStore(file, defaults);
    const problem = config.unreadable();
    if (!problem) return config;
    log.error("desktop.config_unreadable", {
      file: problem.file,
      error: problem.reason,
    });
    if (!(await ask(problem))) return undefined;
  }
};

// An absent file reads as empty. Editors such as Windows PowerShell save
// UTF-8 with a byte order mark, which JSON.parse refuses, so it is skipped.
const readJson = (file: string): Record<string, unknown> => {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/u, ""));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("The file does not hold a JSON object");
  return parsed as Record<string, unknown>;
};

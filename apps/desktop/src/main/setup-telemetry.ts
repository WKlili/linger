import { randomUUID } from "node:crypto";
import os from "node:os";

import type {
  SetupTelemetryDecision,
  SetupTelemetryState,
} from "../shared/api.js";
import type { ConfigStore, DesktopConfig } from "./config.js";
import { isUploadUrl } from "./diagnostics-upload.js";
import type { Logger } from "./log.js";

// One-time anonymous setup telemetry (docs/setup-telemetry.md).
// Never prompts on first install; records the baseline version and only becomes
// eligible after a subsequent update when a receiver URL is configured.
// Any interaction permanently suppresses future prompts, and Share sends a
// single fire-and-forget POST with strictly five anonymous hardware/version
// fields.

declare const __HOSTED_SETUP_TELEMETRY_URL__: string | null | undefined;
export const HOSTED_SETUP_TELEMETRY_URL: string | undefined =
  (typeof __HOSTED_SETUP_TELEMETRY_URL__ === "undefined"
    ? undefined
    : __HOSTED_SETUP_TELEMETRY_URL__) ?? undefined;

export const setupTelemetryUrl = (
  config: Pick<DesktopConfig, "setupTelemetryUrl">,
  hosted: string | undefined = HOSTED_SETUP_TELEMETRY_URL,
): string | undefined => config.setupTelemetryUrl ?? hosted;

export type SetupTelemetryOsType = "macos" | "windows" | "linux";
export type SetupTelemetryRamTier = "8G" | "16G" | "24G" | "32G+";

export interface SetupTelemetryPayload {
  readonly deployment_id: string;
  readonly os_type: SetupTelemetryOsType;
  readonly os_version: string;
  readonly ram_tier: SetupTelemetryRamTier;
  readonly app_version: string;
}

export interface SetupTelemetryHost {
  recordBaselineIfMissing(): Promise<void>;
  getState(): Promise<SetupTelemetryState>;
  respond(decision: SetupTelemetryDecision): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const GIB = 1024 * 1024 * 1024;

export function normalizeOsType(platform: string): SetupTelemetryOsType {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

function majorMinorFrom(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const match = raw.trim().match(/^(\d+)(?:\.(\d+))?/);
  if (!match) return undefined;
  return match[2] !== undefined ? `${match[1]}.${match[2]}` : match[1];
}

// Normalizes the OS version into a coarse major or major.minor token without
// build hashes or kernel flavor suffixes.
export function normalizeOsVersion(
  platform: string,
  systemVersion: string | undefined,
  release: string,
): string {
  const source = systemVersion?.trim() || release.trim();
  if (platform === "win32") {
    const match = source.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
    if (match) {
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const build = match[3] !== undefined ? Number(match[3]) : undefined;
      if (major === 10 && minor === 0) {
        return build !== undefined && build >= 22_000 ? "11" : "10";
      }
      if (major === 6 && minor === 3) return "8.1";
      if (major === 6 && minor === 2) return "8";
      if (major === 6 && minor === 1) return "7";
      return minor === 0 ? String(major) : `${major}.${minor}`;
    }
    return majorMinorFrom(source) ?? "unknown";
  }
  return majorMinorFrom(systemVersion) ?? majorMinorFrom(release) ?? "unknown";
}

// Buckets physical memory into coarse tiers so firmware/iGPU reservations
// (e.g. 15.6 GiB on a 16 GB laptop or 31.3 GiB on a 32 GB workstation) map to
// the expected hardware class.
export function classifyRamTier(totalBytes: number): SetupTelemetryRamTier {
  const gib = totalBytes / GIB;
  if (!Number.isFinite(gib) || gib < 12) return "8G";
  if (gib < 20) return "16G";
  if (gib < 28) return "24G";
  return "32G+";
}

export interface SetupTelemetryControllerOptions {
  readonly config: Pick<ConfigStore, "get" | "update">;
  readonly currentVersion: () => Promise<string>;
  readonly hostedUrl?: string | undefined;
  readonly fetch?: typeof fetch;
  readonly platform?: string;
  readonly systemVersion?: () => string | undefined;
  readonly osRelease?: () => string;
  readonly totalMemoryBytes?: () => number;
  readonly randomUuid?: () => string;
  readonly timeoutMs?: number;
  readonly log?: Pick<Logger, "info" | "warn">;
}

export class SetupTelemetryController implements SetupTelemetryHost {
  readonly #config: Pick<ConfigStore, "get" | "update">;
  readonly #currentVersion: () => Promise<string>;
  readonly #hostedUrl: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #platform: string;
  readonly #systemVersion: () => string | undefined;
  readonly #osRelease: () => string;
  readonly #totalMemoryBytes: () => number;
  readonly #randomUuid: () => string;
  readonly #timeoutMs: number;
  readonly #log: Pick<Logger, "info" | "warn"> | undefined;
  #responded = false;
  #pendingSend: Promise<void> | undefined;

  constructor(options: SetupTelemetryControllerOptions) {
    this.#config = options.config;
    this.#currentVersion = options.currentVersion;
    this.#hostedUrl =
      "hostedUrl" in options ? options.hostedUrl : HOSTED_SETUP_TELEMETRY_URL;
    this.#fetch = options.fetch ?? fetch;
    this.#platform = options.platform ?? process.platform;
    this.#systemVersion =
      options.systemVersion ?? (() => process.getSystemVersion?.());
    this.#osRelease = options.osRelease ?? (() => os.release());
    this.#totalMemoryBytes = options.totalMemoryBytes ?? (() => os.totalmem());
    this.#randomUuid = options.randomUuid ?? randomUUID;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#log = options.log;
  }

  #resolveEndpoint(): string | undefined {
    const endpoint = setupTelemetryUrl(this.#config.get(), this.#hostedUrl);
    return endpoint && isUploadUrl(endpoint) ? endpoint : undefined;
  }

  async #readCurrentVersion(): Promise<string> {
    return (await this.#currentVersion()).trim();
  }

  async recordBaselineIfMissing(): Promise<void> {
    const initial = this.#config.get();
    if (
      this.#responded ||
      initial.setupTelemetryPrompted ||
      initial.setupTelemetryBaselineVersion
    ) {
      return;
    }
    const version = await this.#readCurrentVersion();
    if (!version) return;
    const latest = this.#config.get();
    if (
      this.#responded ||
      latest.setupTelemetryPrompted ||
      latest.setupTelemetryBaselineVersion
    ) {
      return;
    }
    this.#config.update({ setupTelemetryBaselineVersion: version });
  }

  async getState(): Promise<SetupTelemetryState> {
    const initial = this.#config.get();
    if (this.#responded || initial.setupTelemetryPrompted) {
      return { eligible: false };
    }
    const currentVersion = await this.#readCurrentVersion();
    if (!currentVersion) return { eligible: false };
    const cfg = this.#config.get();
    if (this.#responded || cfg.setupTelemetryPrompted) {
      return { eligible: false };
    }
    if (!cfg.setupTelemetryBaselineVersion) {
      this.#config.update({ setupTelemetryBaselineVersion: currentVersion });
      return { eligible: false };
    }
    if (!this.#resolveEndpoint()) return { eligible: false };
    return { eligible: currentVersion !== cfg.setupTelemetryBaselineVersion };
  }

  async respond(decision: SetupTelemetryDecision): Promise<void> {
    const cfg = this.#config.get();
    if (this.#responded || cfg.setupTelemetryPrompted) return;
    this.#responded = true;
    const baselineVersion = cfg.setupTelemetryBaselineVersion;
    const endpoint = this.#resolveEndpoint();

    // Persist immediately before any network I/O so any dismissal, click, or
    // abrupt shutdown permanently prevents the prompt from showing again.
    this.#config.update({ setupTelemetryPrompted: true });

    if (decision !== "share" || !endpoint || !baselineVersion) return;
    const currentVersion = await this.#readCurrentVersion();
    if (!currentVersion || currentVersion === baselineVersion) return;

    const payload: SetupTelemetryPayload = {
      deployment_id: this.#randomUuid(),
      os_type: normalizeOsType(this.#platform),
      os_version: normalizeOsVersion(
        this.#platform,
        this.#systemVersion(),
        this.#osRelease(),
      ),
      ram_tier: classifyRamTier(this.#totalMemoryBytes()),
      app_version: currentVersion,
    };

    // Fire-and-forget: never block UI dismissal, never retry, and silently
    // ignore transient failures or timeouts.
    this.#pendingSend = this.#sendOnce(endpoint, payload);
  }

  /** Awaits any in-flight detached POST (for deterministic unit tests). */
  async waitForPendingSend(): Promise<void> {
    await this.#pendingSend;
  }

  async #sendOnce(
    endpoint: string,
    payload: SetupTelemetryPayload,
  ): Promise<void> {
    try {
      const response = await this.#fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(payload),
        // A redirect could leave https; receivers answer directly.
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!response.ok) {
        this.#log?.warn("setup_telemetry.send_rejected", {
          status: response.status,
        });
        return;
      }
      this.#log?.info("setup_telemetry.sent", {
        app_version: payload.app_version,
      });
    } catch (error) {
      this.#log?.warn("setup_telemetry.send_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

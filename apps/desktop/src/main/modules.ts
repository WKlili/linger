import { EventEmitter } from "node:events";

import type { Language } from "../i18n/language.js";
import type { IMessageStatus, UpdateChannel } from "../shared/api.js";
import type { ComputerUseApp } from "./computer-daemon.js";
import type { ConfigStore } from "./config.js";
import type { Logger } from "./log.js";

export type StopReason = "quit" | "update" | "logout";

export interface Module {
  readonly name: string;
  readonly dependsOn: readonly string[];
  start(ctx: ModuleContext): Promise<void>;
  stop(reason: StopReason): Promise<void>;
}

// In-process events between modules. Payloads never carry credentials.
export interface BusEvents {
  "computer.changed": [computerId: string | undefined];
  "computer.connection": [state: string];
  // Why the Computer service keeps exiting at start, or undefined once it ran.
  "computer.failed": [reason: string | undefined];
  "computer.renamed": [];
  // The local server's installer reported new runtime or localmodels paths.
  "computer.runtime": [];
  "computer_use.changed": [apps: readonly ComputerUseApp[]];
  "diagnostics.changed": [];
  "driver-update.busy": [busy: boolean];
  "driver-update.changed": [];
  "grants.changed": [];
  // The shell's language changed; menus, the tray and shell pages redraw.
  "language.changed": [language: Language];
  "local-server.busy": [busy: boolean];

  "imessage.changed": [status: IMessageStatus];
  "local-server.changed": [];
  // Forget the installation the window used and set this computer up again.
  "local-server.reset": [];
  "local-server.retry": [];
  // The window could not load the server it shows.
  "local-server.unreachable": [];
  "power.changed": [];
  "runtime.activity": [running: number];
  "runtime.model_activity": [running: number];
  "runtime.state": [state: string];
  "server.changed": [serverUrl: string];
  // The same server answers at another origin; enrollments follow it.
  "server.moved": [from: string, to: string];
  "setup.open": [];
  "status.changed": [status: { tone: string; label: string }];
  "update.changed": [state: string];
  "update.channel_changed": [channel: UpdateChannel];
  "update.progress": [];
  // V2 modular incremental update events.
  "bundle.staged": [appVersion: string, changedModules: readonly string[]];
  "bundle.update_changed": [state: string];
  "shell.update_required": [minShellVersion: string];
  "release.switching": [appVersion: string];
  "release.committed": [appVersion: string];
  "release.rolled_back": [
    fromVersion: string,
    toVersion: string,
    reason: string,
  ];
  "web.reload_ready": [appVersion: string];
}

export class EventBus {
  readonly #emitter = new EventEmitter();

  emit<K extends keyof BusEvents>(event: K, ...args: BusEvents[K]): void {
    this.#emitter.emit(event, ...args);
  }

  on<K extends keyof BusEvents>(
    event: K,
    listener: (...args: BusEvents[K]) => void,
  ): () => void {
    this.#emitter.on(event, listener as (...args: unknown[]) => void);
    return () =>
      this.#emitter.off(event, listener as (...args: unknown[]) => void);
  }
}

export interface ModuleContext {
  readonly config: ConfigStore;
  readonly log: Logger;
  readonly bus: EventBus;
  get<T extends Module>(name: string): T;
}

const STOP_TIMEOUT_MS = 5_000;

// Groups modules into layers: every module starts after all of its
// dependencies, and modules in the same layer start in parallel.
export const startLayers = (
  modules: readonly Module[],
): readonly (readonly Module[])[] => {
  const byName = new Map(modules.map((m) => [m.name, m]));
  if (byName.size !== modules.length) throw new Error("Duplicate module name");
  for (const m of modules) {
    for (const dep of m.dependsOn) {
      if (!byName.has(dep))
        throw new Error(`${m.name} depends on unknown module ${dep}`);
    }
  }
  const layers: Module[][] = [];
  const placed = new Set<string>();
  while (placed.size < modules.length) {
    const layer = modules.filter(
      (m) => !placed.has(m.name) && m.dependsOn.every((d) => placed.has(d)),
    );
    if (layer.length === 0) {
      const rest = modules.filter((m) => !placed.has(m.name));
      throw new Error(
        `Module dependency cycle: ${rest.map((m) => m.name).join(", ")}`,
      );
    }
    for (const m of layer) placed.add(m.name);
    layers.push(layer);
  }
  return layers;
};

export class ModuleHost {
  readonly #layers: readonly (readonly Module[])[];
  readonly #byName: Map<string, Module>;
  readonly #started = new Set<Module>();
  readonly #log: Logger;
  #stopping = false;
  #stopReason: StopReason | undefined;
  #stopPassStarted = false;
  #starting: Promise<void> | undefined;
  #stopPromise: Promise<void> | undefined;
  readonly ctx: ModuleContext;

  constructor(modules: readonly Module[], shared: Omit<ModuleContext, "get">) {
    this.#layers = startLayers(modules);
    this.#byName = new Map(modules.map((m) => [m.name, m]));
    this.#log = shared.log;
    this.ctx = {
      ...shared,
      get: <T extends Module>(name: string): T => {
        const m = this.#byName.get(name);
        if (!m) throw new Error(`Unknown module ${name}`);
        return m as T;
      },
    };
  }

  // Prevents any remaining dependency layers from starting when quit begins
  // before `stop()` runs.
  abortStart(): void {
    this.#stopping = true;
  }

  start(): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    const run = this.#startLayers().finally(() => {
      if (this.#starting === run) this.#starting = undefined;
    });
    this.#starting = run;
    return run;
  }

  // Reverse dependency layers: peers in a layer stop concurrently, and a
  // module that does not stop in time is abandoned so quit and update are never
  // blocked by one stuck module.
  stop(reason: StopReason): Promise<void> {
    this.#stopping = true;
    this.#stopReason ??= reason;
    this.#stopPromise ??= this.#stop(this.#stopReason);
    return this.#stopPromise;
  }

  async #startLayers(): Promise<void> {
    for (const layer of this.#layers) {
      if (this.#stopping) return;
      await Promise.all(
        layer.map(async (m) => {
          await m.start(this.ctx);
          if (this.#stopPassStarted && this.#stopReason) {
            await this.#stopModule(m, this.#stopReason);
            return;
          }
          this.#started.add(m);
          this.#log.info("module.started", { module: m.name });
        }),
      );
      if (this.#stopping) return;
    }
  }

  async #stop(reason: StopReason): Promise<void> {
    const starting = this.#starting;
    if (starting) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_TIMEOUT_MS);
      });
      try {
        await Promise.race([starting.catch(() => undefined), timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
    this.#stopPassStarted = true;
    for (const layer of [...this.#layers].reverse()) {
      const active = layer.filter((m) => this.#started.has(m));
      if (active.length === 0) continue;
      await Promise.all(active.map((m) => this.#stopModule(m, reason)));
    }
  }

  async #stopModule(m: Module, reason: StopReason): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), STOP_TIMEOUT_MS);
    });
    try {
      const outcome = await Promise.race([m.stop(reason), timeout]);
      if (outcome === "timeout")
        this.#log.warn("module.stop_timeout", { module: m.name });
    } catch (error) {
      this.#log.warn("module.stop_failed", {
        module: m.name,
        error: String(error),
      });
    } finally {
      clearTimeout(timer);
      this.#started.delete(m);
    }
  }
}

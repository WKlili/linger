import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import { BundleStoreModule } from "./bundle-store.js";
import { ConfigStore } from "./config.js";
import { HealthWatchdogModule } from "./health-watchdog.js";
import { EventBus, ModuleHost } from "./modules.js";
import {
  ReleaseOrchestratorModule,
  diffReleaseModules,
  type ReleaseProgressUpdate,
} from "./release-orchestrator.js";
import { createV2DatabaseBackupHooks } from "./v2-db-backup.js";
import { readRollbackHistory } from "./v2-rollback-history.js";
import { createFailedServiceLogReader } from "./v2-service-logs.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

function makeRelease(
  appVersion: string,
  hashes: Partial<Record<keyof LocalReleaseDescriptor["modules"], string>> = {},
  rollbackSafe = true,
): LocalReleaseDescriptor {
  const h = (mod: keyof LocalReleaseDescriptor["modules"]) =>
    (hashes[mod] ?? "1").padEnd(64, "0").slice(0, 64);
  const mk = (mod: keyof LocalReleaseDescriptor["modules"]) => ({
    artifactId: `${mod}-${h(mod).slice(0, 12)}`,
    originAppVersion: appVersion,
    sha256: h(mod),
    path: `store/${mod}/${mod}-${h(mod).slice(0, 12)}`,
  });
  return {
    schema: 1,
    appVersion,
    channel: "stable",
    installedAt: new Date().toISOString(),
    source: "incremental-update",
    compat: {
      minShellVersion: "0.2.0",
      minNativeDepsHash: `sha256:${"a".repeat(64)}`,
      runnerGatewayProtocol: 1,
      dbSchemaEpoch: 892,
      rollbackSafe,
    },
    infra: {
      node: "infra/node/v26",
      postgres: "infra/postgres/pg17",
      voiceTools: "infra/voice-tools/lk1",
      nodeDeps: "infra/node-deps/nd-aaaaaaaaaaaaaaaa",
    },
    modules: {
      web: mk("web"),
      backend: mk("backend"),
    },
  };
}

describe("ReleaseOrchestratorModule & HealthWatchdogModule", () => {
  it("classifies web-only diff as zero-downtime hot reload and backend diff as atomic drain restart", () => {
    const v1 = makeRelease("0.2.14");
    const v2Web = makeRelease("0.2.15", { web: "2" });
    const v2Backend = makeRelease("0.2.15", { backend: "2" });

    expect(diffReleaseModules(v1, v2Web)).toMatchObject({
      scope: "web",
      action: "reload-page",
      requiresDrain: false,
      changedModules: ["web"],
    });
    expect(diffReleaseModules(v1, v2Backend)).toMatchObject({
      scope: "backend",
      action: "restart-services",
      requiresDrain: true,
      changedModules: ["backend"],
    });
  });

  it("drains active tasks before backend restart, rolls back on failed health probe + restores DB backup, and auto-rolls back on post-commit crashes", async () => {
    const home = await makeTempDir("linger-orch-home-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    let activeOps = 1;
    let probeHealthy = false;
    const restarted: string[] = [];
    const backups: string[] = [];
    const restored: string[] = [];
    const rolledBackEvents: string[] = [];
    bus.on("release.rolled_back", (from, to) =>
      rolledBackEvents.push(`${from}->${to}`),
    );

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      backupDatabase: async (ver) => {
        const file = `instances/desktop/backups/pre-${ver}.dump`;
        backups.push(file);
        return file;
      },
      restoreDatabase: async (file) => {
        restored.push(file);
      },
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: () => [
        { name: "teamhub-healthz", check: async () => probeHealthy },
      ],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
      observationWindowMs: 5_000,
      observationMaxCrashes: 2,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();

    // Seed 0.2.14 as current healthy release
    await store.writeReleaseDescriptor(makeRelease("0.2.14"));
    await store.beginPending({
      appVersion: "0.2.14",
      releaseFile: "releases/0.2.14/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();

    // Stage 0.2.15 (non-rollbackSafe backend change) while activeOps=1
    await store.writeReleaseDescriptor(
      makeRelease("0.2.15", { backend: "2" }, false),
    );
    await orch.onBundleStaged("0.2.15");
    expect(orch.state().kind).toBe("ready");

    // Attempt apply while busy -> enters waiting!
    expect(await orch.applyStaged()).toBe(false);
    expect(orch.state().kind).toBe("waiting");

    // Drain completes, probe fails -> backs up DB, fails healthcheck, restores DB, rolls back to 0.2.14 & denylists 0.2.15!
    activeOps = 0;
    expect(await orch.applyStaged()).toBe(false);
    expect(backups).toEqual(["instances/desktop/backups/pre-0.2.15.dump"]);
    expect(restored).toEqual(["instances/desktop/backups/pre-0.2.15.dump"]);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
    expect(await store.isDenylisted("0.2.15")).toBe(true);
    expect(rolledBackEvents).toContain("0.2.15->0.2.14");

    // Stage 0.2.16 (healthy at gate), commit succeeds, then 2 crashes in observation window trigger automatic rollback!
    probeHealthy = true;
    await store.writeReleaseDescriptor(makeRelease("0.2.16", { backend: "3" }));
    await orch.onBundleStaged("0.2.16");
    expect(await orch.applyStaged()).toBe(true);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.16");
    expect(watchdog.isObserving("0.2.16")).toBe(true);

    // 1st crash does not rollback yet; 2nd crash triggers automatic rollback to 0.2.14!
    expect(await watchdog.recordCrash("node-services", "OOM")).toBe(false);
    expect(await watchdog.recordCrash("node-services", "OOM")).toBe(true);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
    expect(await store.isDenylisted("0.2.16")).toBe(true);
    expect(rolledBackEvents).toContain("0.2.16->0.2.14");
    // Post-commit crash rollback must NEVER call restoreDatabase
    expect(restored).toEqual(["instances/desktop/backups/pre-0.2.15.dump"]);

    // Stage 0.2.17 (non-rollbackSafe, healthy at gate so it commits with a backup file),
    // then crashes post-commit: MUST NEVER call restoreDatabase (data-loss guard) and
    // must flag manualRecoveryRequired while preserving the backup path.
    await store.writeReleaseDescriptor(
      makeRelease("0.2.17", { backend: "4" }, false),
    );
    await orch.onBundleStaged("0.2.17");
    expect(await orch.applyStaged()).toBe(true);
    expect(backups).toContain("instances/desktop/backups/pre-0.2.17.dump");
    expect((await store.readCurrent())?.appVersion).toBe("0.2.17");
    const restoresBeforeWatchdog = restored.length;

    expect(await watchdog.recordCrash("teamhub", "panic")).toBe(false);
    expect(await watchdog.recordCrash("teamhub", "panic")).toBe(true);
    expect(restored.length).toBe(restoresBeforeWatchdog);
    expect(await store.isDenylisted("0.2.17")).toBe(true);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.17");
    expect(orch.rollbackNotice()).toMatchObject({
      fromVersion: "0.2.17",
      toVersion: "0.2.17",
      manualRecoveryRequired: true,
      dbBackupFile: "instances/desktop/backups/pre-0.2.17.dump",
    });

    await host.stop("quit");
  });

  it("runs unified stop-and-swap with progress updates for web-only, backend-only, and rollback paths", async () => {
    const home = await makeTempDir("linger-orch-progress-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    const progressEvents: ReleaseProgressUpdate[] = [];
    const switchedCalls: Array<{
      version: string;
      changed: readonly string[];
    }> = [];
    const completedVersions: string[] = [];
    const rolledBackComplete: string[] = [];
    let probeHealthy = true;

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async (release, changed) => {
        switchedCalls.push({ version: release.appVersion, changed });
      },
      buildHealthProbes: () => [
        { name: "service-healthz", check: async () => probeHealthy },
      ],
      onProgress: (p) => progressEvents.push(p),
      onComplete: (rel) => {
        completedVersions.push(rel.appVersion);
      },
      onRollbackComplete: (notice) => {
        rolledBackComplete.push(`${notice.fromVersion}->${notice.toVersion}`);
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      // Seed baseline 0.1.10-v2test.0
      await store.writeReleaseDescriptor(makeRelease("0.1.10-v2test.0"));
      await store.beginPending({
        appVersion: "0.1.10-v2test.0",
        releaseFile: "releases/0.1.10-v2test.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Web-only update goes through unified stop-and-swap + full progress sequence
      await store.writeReleaseDescriptor(
        makeRelease("0.1.10-v2test.1", { web: "2" }),
      );
      await orch.onBundleStaged("0.1.10-v2test.1");
      expect(await orch.applyStaged()).toBe(true);
      expect(switchedCalls).toEqual([
        { version: "0.1.10-v2test.1", changed: ["web"] },
      ]);
      expect(progressEvents.map((e) => [e.stage, e.percent, e.tone])).toEqual([
        ["preparing", 10, "normal"],
        ["stopping", 25, "normal"],
        ["switching", 45, "normal"],
        ["verifying", 75, "normal"],
        ["complete", 100, "normal"],
      ]);
      expect(completedVersions).toEqual(["0.1.10-v2test.1"]);

      // 2. Backend-only update succeeds with identical progress pipeline
      progressEvents.length = 0;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.10-v2test.2", { web: "2", backend: "2" }),
      );
      await orch.onBundleStaged("0.1.10-v2test.2");
      expect(await orch.applyStaged()).toBe(true);
      expect(switchedCalls.at(-1)).toEqual({
        version: "0.1.10-v2test.2",
        changed: ["backend"],
      });
      expect(progressEvents.map((e) => [e.stage, e.percent, e.tone])).toEqual([
        ["preparing", 10, "normal"],
        ["stopping", 25, "normal"],
        ["switching", 45, "normal"],
        ["verifying", 75, "normal"],
        ["complete", 100, "normal"],
      ]);

      // 3. Faulty backend update fails health gate -> emits rollback tone progress, restores 0.1.10-v2test.2, denylists .3
      progressEvents.length = 0;
      probeHealthy = false;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.10-v2test.3", { web: "2", backend: "3" }),
      );
      await orch.onBundleStaged("0.1.10-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(progressEvents.map((e) => [e.stage, e.tone])).toEqual([
        ["preparing", "normal"],
        ["stopping", "normal"],
        ["switching", "normal"],
        ["verifying", "normal"],
        ["rolling_back", "rollback"],
        ["rolled_back", "rollback"],
      ]);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.10-v2test.2");
      expect(await store.isDenylisted("0.1.10-v2test.3")).toBe(true);
      expect(rolledBackComplete).toEqual(["0.1.10-v2test.3->0.1.10-v2test.2"]);
    } finally {
      await host.stop("quit");
    }
  });

  it("restores Shell baseline services and verifies baseline probes when first upgrade fails (previousRelease === undefined)", async () => {
    const home = await makeTempDir("linger-orch-baseline-rollback-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    const events: string[] = [];
    const baselineRestored: string[][] = [];
    const probeReleases: Array<string | undefined> = [];
    let baselineRestoredFlag = false;
    const progressStages: Array<[string, string]> = [];
    const notices: Array<{ fromVersion: string; toVersion: string }> = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async (release, changed) => {
        events.push(`restart:${release.appVersion}:${changed.join(",")}`);
      },
      restoreBaselineServices: async (changed) => {
        events.push(`restoreBaseline:${changed.join(",")}`);
        baselineRestored.push([...changed]);
        baselineRestoredFlag = true;
      },
      buildHealthProbes: (release) => {
        probeReleases.push(release?.appVersion);
        return [
          {
            name: release ? "v2-node-services" : "baseline-node-services",
            check: async () => (release ? false : baselineRestoredFlag),
          },
        ];
      },
      onProgress: (p) => {
        progressStages.push([p.stage, p.tone]);
        events.push(`progress:${p.stage}`);
      },
      onRollbackComplete: (notice) => {
        notices.push({
          fromVersion: notice.fromVersion,
          toVersion: notice.toVersion,
        });
        events.push(`rollbackComplete:${notice.toVersion}`);
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      // No state/current.json exists yet (upgrading from Shell baseline for the first time).
      expect(await store.currentRelease()).toBeUndefined();

      await store.writeReleaseDescriptor(makeRelease("0.1.10-v2test.0"));
      await orch.onBundleStaged("0.1.10-v2test.0");
      expect(await orch.applyStaged()).toBe(false);

      expect(await store.readCurrent()).toBeUndefined();
      expect(await store.readPending()).toBeUndefined();
      expect(await store.isDenylisted("0.1.10-v2test.0")).toBe(true);
      expect(baselineRestored).toEqual([["web", "backend"]]);
      expect(probeReleases).toEqual(["0.1.10-v2test.0", undefined]);
      expect(notices).toEqual([
        { fromVersion: "0.1.10-v2test.0", toVersion: "baseline" },
      ]);
      expect(progressStages).toEqual([
        ["preparing", "normal"],
        ["stopping", "normal"],
        ["switching", "normal"],
        ["verifying", "normal"],
        ["rolling_back", "rollback"],
        ["rolled_back", "rollback"],
      ]);
      expect(events.indexOf("restoreBaseline:web,backend")).toBeLessThan(
        events.indexOf("progress:rolled_back"),
      );
      expect(events.indexOf("progress:rolled_back")).toBeLessThan(
        events.indexOf("rollbackComplete:baseline"),
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("preserves waiting state on duplicate/newer staged polls and auto-applies when runtime.activity reaches 0", async () => {
    const home = await makeTempDir("linger-orch-waiting-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    let activeOps = 1;
    const restarted: string[] = [];
    const committed: string[] = [];
    bus.on("release.committed", (v) => committed.push(v));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      // Seed baseline 0.1.11-v2test.0
      await store.writeReleaseDescriptor(makeRelease("0.1.11-v2test.0"));
      await store.beginPending({
        appVersion: "0.1.11-v2test.0",
        releaseFile: "releases/0.1.11-v2test.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // (a) Re-staging same version while waiting preserves waiting and auto-applies at activity 0.
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.2");
      expect(orch.state().kind).toBe("ready");

      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.1.11-v2test.2",
      });

      await orch.onBundleStaged("0.1.11-v2test.2");
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.1.11-v2test.2",
      });

      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.1.11-v2test.2"]);
      });
      expect(orch.state()).toEqual({ kind: "idle" });
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");

      // (b) Staging a newer version while waiting keeps waiting with updated version/diff and auto-applies the newer version when idle.
      activeOps = 1;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.1.11-v2test.3",
        diff: { changedModules: ["backend"], scope: "backend" },
      });

      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.4", { web: "2", backend: "4" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.4");
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.1.11-v2test.4",
        diff: { changedModules: ["web", "backend"], scope: "backend" },
      });

      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.1.11-v2test.2", "0.1.11-v2test.4"]);
      });
      expect(restarted).toEqual(["0.1.11-v2test.2", "0.1.11-v2test.4"]);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.4");
    } finally {
      await host.stop("quit");
    }
  });

  it("does not clobber applying state on synchronous or async-raced onBundleStaged calls", async () => {
    const home = await makeTempDir("linger-orch-applying-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    let releaseVoiceCheck!: () => void;
    let enteredVoiceCheck!: () => void;
    const voiceCheckEntered = new Promise<void>((resolve) => {
      enteredVoiceCheck = resolve;
    });
    const voiceCheckGate = new Promise<void>((resolve) => {
      releaseVoiceCheck = resolve;
    });

    let releaseRestart!: () => void;
    let enteredRestart!: () => void;
    const restartEntered = new Promise<void>((resolve) => {
      enteredRestart = resolve;
    });
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isVoiceIdle: async () => {
        enteredVoiceCheck();
        await voiceCheckGate;
        return true;
      },
      restartServices: async () => {
        enteredRestart();
        await restartGate;
      },
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.1.11-v2test.0"));
      await store.beginPending({
        appVersion: "0.1.11-v2test.0",
        releaseFile: "releases/0.1.11-v2test.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.2");

      const applyPromise = orch.applyStaged();
      await voiceCheckEntered;

      // Any onBundleStaged arriving while applyStaged() is already running
      // (during pre-apply checks or applying) must defer without clobbering
      // the in-flight transition.
      await orch.onBundleStaged("0.1.11-v2test.3");

      // Let applyStaged transition into "applying" and pause inside restartServices.
      releaseVoiceCheck();
      await restartEntered;
      expect(orch.state()).toMatchObject({
        kind: "applying",
        version: "0.1.11-v2test.2",
      });

      // Synchronous onBundleStaged for the same in-flight version is ignored.
      await orch.onBundleStaged("0.1.11-v2test.2");
      expect(orch.state()).toMatchObject({
        kind: "applying",
        version: "0.1.11-v2test.2",
      });

      // Re-stage 0.1.11-v2test.3 while applying: must still NOT clobber "applying".
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(orch.state()).toMatchObject({
        kind: "applying",
        version: "0.1.11-v2test.2",
      });

      // Finish applying -> commits 0.1.11-v2test.2 cleanly, then replays deferred .3.
      releaseRestart();
      expect(await applyPromise).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");
      await vi.waitFor(() => {
        expect(orch.state()).toMatchObject({
          kind: "ready",
          version: "0.1.11-v2test.3",
        });
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("invokes dynamic pg_dump and pg_restore via local instance config during rollbackSafe:false rollback when TEAMHUB_DATABASE_URL is unset", async () => {
    const home = await makeTempDir("linger-orch-dynamic-db-");
    const instanceDir = path.join(home, "instances", "desktop");
    await mkdir(instanceDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(instanceDir, "instance.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "desktop",
        mode: "source-native",
        root: instanceDir,
        port: 3000,
        source: {
          repo: path.join(home, "source"),
          ports: {
            web: 3000,
            teamhub: 8080,
            nodeServices: 8081,
            document: 8082,
            postgres: 54777,
          },
        },
      }),
      "utf8",
    );
    await writeFile(
      path.join(instanceDir, "services.env"),
      "LINGER_POSTGRES_PASSWORD=orch-local-db-secret\n",
      "utf8",
    );

    const pgRoot = path.join(
      home,
      "tools",
      "native",
      "components",
      "c".repeat(64),
    );
    await mkdir(path.join(pgRoot, "bin"), { recursive: true });
    await mkdir(path.join(pgRoot, "lib"), { recursive: true });
    const exe = process.platform === "win32" ? ".exe" : "";
    await writeFile(path.join(pgRoot, "bin", `pg_dump${exe}`), "", "utf8");
    await writeFile(path.join(pgRoot, "bin", `psql${exe}`), "", "utf8");
    await writeFile(path.join(pgRoot, "bin", `pg_restore${exe}`), "", "utf8");

    const invokedTools: Array<{
      file: string;
      args: readonly string[];
      password: string | undefined;
    }> = [];
    const dbHooks = createV2DatabaseBackupHooks({
      getHome: () => home,
      log: noopLog,
      env: {},
      exec: async (file, args, opts) => {
        invokedTools.push({
          file,
          args,
          password: opts.env.PGPASSWORD,
        });
        const fileIdx = args.indexOf("--file");
        if (fileIdx >= 0 && args[fileIdx + 1] && args[fileIdx + 1] !== "-") {
          await writeFile(args[fileIdx + 1]!, "PGDMP", "utf8");
        }
        return { stdout: "", stderr: "" };
      },
    });

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();
    const restarted: string[] = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      backupDatabase: dbHooks.backupDatabase,
      restoreDatabase: dbHooks.restoreDatabase,
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () => rel?.appVersion === "0.1.11-v2test.2",
        },
      ],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);

      expect(invokedTools).toHaveLength(4);
      expect(invokedTools[0]?.file).toBe(
        path.join(pgRoot, "bin", `pg_dump${exe}`),
      );
      expect(invokedTools[0]?.password).toBe("orch-local-db-secret");
      expect(invokedTools[0]?.args.join(" ")).not.toContain(
        "orch-local-db-secret",
      );
      expect(invokedTools[1]?.file).toBe(
        path.join(pgRoot, "bin", `pg_restore${exe}`),
      );
      expect(invokedTools[1]?.args).toContain("--list");
      expect(invokedTools[2]?.file).toBe(
        path.join(pgRoot, "bin", `pg_restore${exe}`),
      );
      expect(invokedTools[2]?.args.join(" ")).toContain(
        "pre-0.1.11-v2test.3.dump",
      );
      expect(invokedTools[3]?.file).toBe(
        path.join(pgRoot, "bin", `psql${exe}`),
      );
      expect(invokedTools[3]?.password).toBe("orch-local-db-secret");
      expect(invokedTools[3]?.args).toContain("--single-transaction");
      expect(invokedTools[3]?.args).toContain("--set=ON_ERROR_STOP=1");
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");
      expect(await store.isDenylisted("0.1.11-v2test.3")).toBe(true);
      expect(restarted).toEqual(["0.1.11-v2test.3", "0.1.11-v2test.2"]);
    } finally {
      await host.stop("quit");
    }
  });

  it("aborts cleanly without rolling back or restarting services when pre-flight backupDatabase fails, and skips restore when backupDatabase returns undefined", async () => {
    const home = await makeTempDir("linger-orch-preflight-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    let backupMode: "throw" | "undefined" = "throw";
    const restarted: string[] = [];
    const restored: string[] = [];
    const aborts: Array<{ version: string; reason: string }> = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      backupDatabase: async () => {
        if (backupMode === "throw") {
          throw new Error("pg_dump exited 1");
        }
        return undefined;
      },
      restoreDatabase: async (file) => {
        restored.push(file);
      },
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: () => [
        { name: "teamhub-healthz", check: async () => false },
      ],
      onAbort: (version, reason) => {
        aborts.push({ version, reason });
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");

      // Pre-flight pg_dump failure aborts before beginPending: no restart, no restore, no denylist, state returns to ready.
      expect(await orch.applyStaged()).toBe(false);
      expect(restarted).toEqual([]);
      expect(restored).toEqual([]);
      expect(await store.readPending()).toBeUndefined();
      expect(await store.isDenylisted("0.1.11-v2test.3")).toBe(false);
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "0.1.11-v2test.3",
      });
      expect(aborts).toEqual([
        { version: "0.1.11-v2test.3", reason: "pg_dump exited 1" },
      ]);

      // Thin Client skip (backupDatabase returns undefined) proceeds without setting dbBackupFile or calling restoreDatabase.
      backupMode = "undefined";
      expect(await orch.applyStaged()).toBe(false);
      expect(restarted).toEqual(["0.1.11-v2test.3", "0.1.11-v2test.2"]);
      expect(restored).toEqual([]);
      expect(await store.isDenylisted("0.1.11-v2test.3")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("logs sanitized failed service log tails on health probe failure and still rolls back if reading logs throws", async () => {
    const home = await makeTempDir("linger-orch-logtails-");
    const logsDir = path.join(home, "instances", "desktop", "native", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      path.join(logsDir, "teamhub.log"),
      [
        "starting teamhub with TEAMHUB_LOCAL_IDENTITY_KEY=super_secret_identity_99",
        "postgres://simplexai:db_pass_123@127.0.0.1:5432/simplexai",
        "[V2-TEST-FAULTY-0.1.11-v2test.3] simulated startup failure for rollback verification",
      ].join("\n") + "\n",
      "utf8",
    );

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    const warnings: Array<{ event: string; fields: Record<string, unknown> }> =
      [];
    const testLog = {
      info: () => {},
      warn: (event: string, fields: Record<string, unknown>) =>
        warnings.push({ event, fields }),
      error: () => {},
    };

    const readLogs = createFailedServiceLogReader({ getHome: () => home });
    let shouldThrowOnLogRead = false;

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async () => {},
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () => rel?.appVersion === "0.1.11-v2test.2",
        },
      ],
      readFailedServiceLogs: async (failedProbes) => {
        if (shouldThrowOnLogRead) {
          throw new Error("disk read failed");
        }
        return readLogs(failedProbes);
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: testLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Logs sanitized serviceLogTails while keeping rollbackNotice.reason free of raw log tails.
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);

      const probeFailed = warnings.find(
        (w) => w.event === "release_orchestrator.health_probe_failed",
      );
      expect(probeFailed).toBeDefined();
      expect(probeFailed?.fields.appVersion).toBe("0.1.11-v2test.3");
      expect(probeFailed?.fields.failedProbes).toEqual(["teamhub-healthz"]);
      const tails = probeFailed?.fields.serviceLogTails as Record<
        string,
        string
      >;
      expect(tails.teamhub).toContain(
        "[V2-TEST-FAULTY-0.1.11-v2test.3] simulated startup failure for rollback verification",
      );
      expect(tails.teamhub).not.toContain("super_secret_identity_99");
      expect(tails.teamhub).not.toContain("db_pass_123");
      expect(orch.rollbackNotice()?.reason).toBe(
        "Health probes failed: teamhub-healthz",
      );
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");

      // 2. If readFailedServiceLogs throws, rollback still completes cleanly.
      warnings.length = 0;
      shouldThrowOnLogRead = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.4", { backend: "4" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.4");
      expect(await orch.applyStaged()).toBe(false);

      expect(
        warnings.some(
          (w) => w.event === "release_orchestrator.service_log_read_failed",
        ),
      ).toBe(true);
      expect(
        warnings.some(
          (w) => w.event === "release_orchestrator.health_probe_failed",
        ),
      ).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");
      expect(await store.isDenylisted("0.1.11-v2test.4")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("enforces V2-3 stop-before-dump + write fence order on commit, restores old services if pg_dump fails, and stops new services before pg_restore on rollback", async () => {
    const home = await makeTempDir("linger-orch-write-fence-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    const events: string[] = [];
    let backupShouldFail = false;
    let healthShouldPass = true;
    const aborts: string[] = [];

    const origEnableFence = store.enableUpgradeWriteFence.bind(store);
    const origClearFence = store.clearUpgradeWriteFence.bind(store);
    vi.spyOn(store, "enableUpgradeWriteFence").mockImplementation(
      async (ver) => {
        events.push(`enableFence:${ver}`);
        return origEnableFence(ver);
      },
    );
    vi.spyOn(store, "clearUpgradeWriteFence").mockImplementation(async () => {
      events.push("clearFence");
      return origClearFence();
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      stopServicesBeforeBackup: async (services) => {
        events.push(
          `stop:${services.join(",")}:fence=${existsSync(store.upgradeWriteFencePath)}`,
        );
      },
      backupDatabase: async (ver) => {
        events.push(
          `backup:${ver}:fence=${existsSync(store.upgradeWriteFencePath)}`,
        );
        if (backupShouldFail) {
          throw new Error("pg_dump failed");
        }
        return `backups/pre-${ver}.dump`;
      },
      restoreDatabase: async (file) => {
        events.push(
          `restoreDb:${path.basename(file)}:fence=${existsSync(store.upgradeWriteFencePath)}`,
        );
      },
      restartServices: async (rel, changed) => {
        events.push(
          `restart:${rel.appVersion}:${changed.join(",")}:fence=${existsSync(store.upgradeWriteFencePath)}`,
        );
      },
      buildHealthProbes: (rel) => [
        {
          name: "node-services-healthz",
          check: async () => {
            events.push(
              `probe:${rel?.appVersion}:fence=${existsSync(store.upgradeWriteFencePath)}`,
            );
            return healthShouldPass || rel?.appVersion === "0.1.11-v2test.2";
          },
        },
      ],
      onAbort: (ver) => {
        aborts.push(ver);
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 45,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. rollbackSafe: true does NOT pre-stop services or enable write fence.
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.21", { backend: "21" }, true),
      );
      await orch.onBundleStaged("0.1.11-v2test.21");
      expect(await orch.applyStaged()).toBe(true);
      expect(events.some((e) => e.startsWith("stop:"))).toBe(false);
      expect(events.some((e) => e.startsWith("enableFence:"))).toBe(false);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);

      // Reset current back to 0.1.11-v2test.2 for non-rollbackSafe scenarios.
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 2. pg_dump failure after stopping services MUST restore previous backend services.
      events.length = 0;
      backupShouldFail = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(events).toEqual([
        "stop:teamhub,node-services:fence=false",
        "backup:0.1.11-v2test.3:fence=false",
        "restart:0.1.11-v2test.2:backend:fence=false",
      ]);
      expect(aborts).toEqual(["0.1.11-v2test.3"]);
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "0.1.11-v2test.3",
      });
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);

      // 3. Healthcheck failure on rollbackSafe: false stops new services BEFORE
      //    pg_restore while fence stays active, then restores previous services
      //    and clears the write fence.
      events.length = 0;
      backupShouldFail = false;
      healthShouldPass = false;
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);

      const stopPreIdx = events.indexOf(
        "stop:teamhub,node-services:fence=false",
      );
      const backupIdx = events.indexOf("backup:0.1.11-v2test.3:fence=false");
      const enableIdx = events.indexOf("enableFence:0.1.11-v2test.3");
      const restartNewIdx = events.indexOf(
        "restart:0.1.11-v2test.3:backend:fence=true",
      );
      const stopNewIdx = events.indexOf(
        "stop:teamhub,node-services:fence=true",
      );
      const restoreDbIdx = events.indexOf(
        "restoreDb:pre-0.1.11-v2test.3.dump:fence=true",
      );
      const restartOldIdx = events.indexOf(
        "restart:0.1.11-v2test.2:backend:fence=true",
      );
      const clearFenceIdx = events.indexOf("clearFence");

      expect(stopPreIdx).toBe(0);
      expect(backupIdx).toBeGreaterThan(stopPreIdx);
      expect(enableIdx).toBeGreaterThan(backupIdx);
      expect(restartNewIdx).toBeGreaterThan(enableIdx);
      expect(stopNewIdx).toBeGreaterThan(restartNewIdx);
      expect(restoreDbIdx).toBeGreaterThan(stopNewIdx);
      expect(restartOldIdx).toBeGreaterThan(restoreDbIdx);
      expect(clearFenceIdx).toBeGreaterThan(restartOldIdx);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");

      // 4. Successful rollbackSafe: false commit clears write fence AFTER commit.
      events.length = 0;
      healthShouldPass = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.5", { backend: "5" }, false),
      );
      await orch.onBundleStaged("0.1.11-v2test.5");
      expect(await orch.applyStaged()).toBe(true);
      expect(events.slice(0, 4)).toEqual([
        "stop:teamhub,node-services:fence=false",
        "backup:0.1.11-v2test.5:fence=false",
        "enableFence:0.1.11-v2test.5",
        "restart:0.1.11-v2test.5:backend:fence=true",
      ]);
      expect(events).toContain("probe:0.1.11-v2test.5:fence=true");
      expect(events.at(-1)).toBe("clearFence");
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.5");
    } finally {
      await host.stop("quit");
    }
  });

  it("holds suspendAutoRecovery continuously across stop, backup, health gate, rollback, and crash-watchdog rollback", async () => {
    const home = await makeTempDir("linger-orch-suspend-recovery-");
    const store = new BundleStoreModule({ home, target: "linux-x64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    let suspendDepth = 0;
    const suspendReasons: string[] = [];
    const observedDepthByStep: Array<{ step: string; depth: number }> = [];
    let backupFails = false;
    let healthPasses = false;

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      suspendAutoRecovery: async (reason) => {
        suspendDepth += 1;
        suspendReasons.push(reason);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          suspendDepth -= 1;
        };
      },
      stopServicesBeforeBackup: async () => {
        observedDepthByStep.push({ step: "stop", depth: suspendDepth });
      },
      backupDatabase: async (ver) => {
        observedDepthByStep.push({
          step: `backup:${ver}`,
          depth: suspendDepth,
        });
        if (backupFails) throw new Error("backup failed");
        return `backups/pre-${ver}.dump`;
      },
      restoreDatabase: async () => {
        observedDepthByStep.push({ step: "restoreDb", depth: suspendDepth });
      },
      restartServices: async (rel) => {
        observedDepthByStep.push({
          step: `restart:${rel.appVersion}`,
          depth: suspendDepth,
        });
      },
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () => {
            observedDepthByStep.push({
              step: `probe:${rel?.appVersion}`,
              depth: suspendDepth,
            });
            return healthPasses || rel?.appVersion === "0.1.14-v2test.2";
          },
        },
      ],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 40,
      healthGateIntervalMs: 15,
      observationWindowMs: 5_000,
      observationMaxCrashes: 1,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.14-v2test.2",
        releaseFile: "releases/0.1.14-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Preflight failure releases suspension cleanly.
      backupFails = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(suspendDepth).toBe(0);
      expect(observedDepthByStep.every((entry) => entry.depth > 0)).toBe(true);

      // 2. Faulty release rollback keeps suspension > 0 across stop, dump,
      //    health probe, pg_restore, and previous-release restore, then drops to 0.
      observedDepthByStep.length = 0;
      suspendReasons.length = 0;
      backupFails = false;
      healthPasses = false;
      await orch.onBundleStaged("0.1.14-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(suspendDepth).toBe(0);
      expect(suspendReasons).toEqual([
        "apply:0.1.14-v2test.3",
        "rollback:0.1.14-v2test.3",
      ]);
      expect(observedDepthByStep.length).toBeGreaterThanOrEqual(5);
      expect(observedDepthByStep.every((entry) => entry.depth > 0)).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.14-v2test.2");
      expect(await store.isDenylisted("0.1.14-v2test.3")).toBe(true);

      // 3. Healthy commit releases suspension, and a later crash-watchdog
      //    rollback re-acquires and releases suspension.
      observedDepthByStep.length = 0;
      suspendReasons.length = 0;
      healthPasses = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.4", { backend: "4" }, true),
      );
      await orch.onBundleStaged("0.1.14-v2test.4");
      expect(await orch.applyStaged()).toBe(true);
      expect(suspendDepth).toBe(0);

      observedDepthByStep.length = 0;
      suspendReasons.length = 0;
      expect(await watchdog.recordCrash("teamhub", "exit 42")).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.14-v2test.2");
      expect(suspendReasons).toEqual(["rollback:0.1.14-v2test.4"]);
      expect(observedDepthByStep.length).toBeGreaterThan(0);
      expect(observedDepthByStep.every((entry) => entry.depth > 0)).toBe(true);
      expect(suspendDepth).toBe(0);
    } finally {
      await host.stop("quit");
    }
  });

  it("flags manualRecoveryRequired when rollback target fails health probes, fails to restart, or pg_restore fails", async () => {
    const home = await makeTempDir("linger-orch-manual-recovery-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"));
    const bus = new EventBus();

    let restoreProbeHealthy = false;
    let restoreRestartThrows = false;
    let dbRestoreThrows = false;
    let suspendDepth = 0;
    const restartedVersions: string[] = [];
    const manualBlockEvents: Array<{
      reason: string;
      dbBackupFile?: string;
      suspendDepth: number;
    }> = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      suspendAutoRecovery: () => {
        suspendDepth += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          suspendDepth -= 1;
        };
      },
      onManualRecoveryBlocked: (reason, dbBackupFile) => {
        manualBlockEvents.push({ reason, dbBackupFile, suspendDepth });
      },
      backupDatabase: async (ver) => `backups/pre-${ver}.dump`,
      restoreDatabase: async () => {
        if (dbRestoreThrows) throw new Error("pg_restore exit 1");
      },
      restartServices: async (rel) => {
        restartedVersions.push(rel.appVersion);
        if (rel.appVersion === "0.1.14-v2test.2" && restoreRestartThrows) {
          throw new Error("previous binary missing");
        }
      },
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () =>
            rel?.appVersion === "0.1.14-v2test.2" && restoreProbeHealthy,
        },
      ],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 40,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.14-v2test.2",
        releaseFile: "releases/0.1.14-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Rollback target fails restore health probes -> manualRecoveryRequired: true.
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.1.14-v2test.3",
        toVersion: "0.1.14-v2test.2",
        manualRecoveryRequired: true,
        dbBackupFile: "backups/pre-0.1.14-v2test.3.dump",
      });
      let history = await readRollbackHistory(home);
      expect(history.at(-1)).toMatchObject({
        failedVersion: "0.1.14-v2test.3",
        restoredVersion: "0.1.14-v2test.2",
        dbRestored: true,
        manualRecoveryRequired: true,
      });

      // 2. pg_restore fails on non-rollbackSafe upgrade -> fail closed:
      //    do NOT restart V1, keep upgrade-write-fence & pending.json on disk,
      //    and flag manualRecoveryRequired: true.
      restartedVersions.length = 0;
      restoreProbeHealthy = true;
      dbRestoreThrows = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.4", { backend: "4" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.4");
      expect(await orch.applyStaged()).toBe(false);
      expect(restartedVersions).toEqual(["0.1.14-v2test.4"]);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(true);
      expect((await store.readPending())?.appVersion).toBe("0.1.14-v2test.4");
      expect(manualBlockEvents).toEqual([
        {
          reason: expect.stringContaining("manual recovery"),
          dbBackupFile: "backups/pre-0.1.14-v2test.4.dump",
          suspendDepth: expect.any(Number),
        },
      ]);
      expect(manualBlockEvents[0]!.suspendDepth).toBeGreaterThan(0);
      expect(suspendDepth).toBe(0);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.1.14-v2test.4",
        toVersion: "0.1.14-v2test.2",
        manualRecoveryRequired: true,
        dbBackupFile: "backups/pre-0.1.14-v2test.4.dump",
      });
      history = await readRollbackHistory(home);
      expect(history.at(-1)).toMatchObject({
        failedVersion: "0.1.14-v2test.4",
        dbRestored: false,
        manualRecoveryRequired: true,
      });
      await store.clearUpgradeWriteFence();
      await store.clearPending();

      // 3. Rollback restart throws -> manualRecoveryRequired: true.
      dbRestoreThrows = false;
      restoreRestartThrows = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.5", { backend: "5" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.5");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.1.14-v2test.5",
        manualRecoveryRequired: true,
      });
      history = await readRollbackHistory(home);
      expect(history.at(-1)).toMatchObject({
        failedVersion: "0.1.14-v2test.5",
        manualRecoveryRequired: true,
      });

      // 4. Healthy rollback (DB restored, target restarted, restore probes healthy) -> manualRecoveryRequired: false.
      restoreRestartThrows = false;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.6", { backend: "6" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.6");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.rollbackNotice()?.manualRecoveryRequired).toBeUndefined();
      history = await readRollbackHistory(home);
      expect(history.at(-1)).toMatchObject({
        failedVersion: "0.1.14-v2test.6",
        restoredVersion: "0.1.14-v2test.2",
        dbRestored: true,
        manualRecoveryRequired: false,
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("recovers an interrupted pre-commit upgrade on startup while fenced (stop -> pg_restore -> denylist -> restart -> unfence -> remove pending)", async () => {
    const home = await makeTempDir("linger-orch-crash-recovery-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const events: string[] = [];

    // Seed V1 as current and simulate a crash mid-switch to non-rollbackSafe V2.
    await store.writeReleaseDescriptor(makeRelease("0.2.10", { backend: "1" }));
    await store.beginPending({
      appVersion: "0.2.10",
      releaseFile: "releases/0.2.10/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();

    await store.writeReleaseDescriptor(
      makeRelease("0.2.11", { backend: "2" }, false),
    );
    await store.enableUpgradeWriteFence("0.2.11");
    await store.beginPending({
      appVersion: "0.2.11",
      releaseFile: "releases/0.2.11/release.json",
      updatedAt: new Date().toISOString(),
      dbBackupFile: "instances/desktop/backups/pre-0.2.11.dump",
    });

    const restarted: string[] = [];
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      stopServicesBeforeBackup: async (services) => {
        events.push(
          `stop:${services.join(",")}:fenced=${existsSync(store.upgradeWriteFencePath)}:pending=${(await store.readPending())?.appVersion ?? "none"}`,
        );
      },
      ensureDatabaseRunning: async () => {
        events.push(
          `ensureDb:fenced=${existsSync(store.upgradeWriteFencePath)}:pending=${(await store.readPending())?.appVersion ?? "none"}`,
        );
      },
      restoreDatabase: async (backupFile) => {
        events.push(
          `restore:${backupFile}:fenced=${existsSync(store.upgradeWriteFencePath)}:pending=${(await store.readPending())?.appVersion ?? "none"}`,
        );
      },
      restartServices: async (release) => {
        restarted.push(release.appVersion);
        events.push(
          `restart:${release.appVersion}:fenced=${existsSync(store.upgradeWriteFencePath)}:pending=${(await store.readPending())?.appVersion ?? "none"}`,
        );
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        new HealthWatchdogModule(),
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      expect(events).toEqual([
        "stop:teamhub,node-services:fenced=true:pending=0.2.11",
        "ensureDb:fenced=true:pending=0.2.11",
        "restore:instances/desktop/backups/pre-0.2.11.dump:fenced=true:pending=0.2.11",
        "restart:0.2.10:fenced=true:pending=0.2.11",
      ]);
      expect(restarted).toEqual(["0.2.10"]);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);
      expect(await store.readPending()).toBeUndefined();
      expect((await store.readCurrent())?.appVersion).toBe("0.2.10");
      expect(await store.isDenylisted("0.2.11")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("fails closed on startup recovery when restoreDatabase fails for a non-rollbackSafe upgrade", async () => {
    const home = await makeTempDir("linger-orch-crash-failclosed-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    await store.writeReleaseDescriptor(makeRelease("0.2.10", { backend: "1" }));
    await store.beginPending({
      appVersion: "0.2.10",
      releaseFile: "releases/0.2.10/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();

    await store.writeReleaseDescriptor(
      makeRelease("0.2.11", { backend: "2" }, false),
    );
    await store.enableUpgradeWriteFence("0.2.11");
    await store.beginPending({
      appVersion: "0.2.11",
      releaseFile: "releases/0.2.11/release.json",
      updatedAt: new Date().toISOString(),
      dbBackupFile: "instances/desktop/backups/pre-0.2.11.dump",
    });

    const restarted: string[] = [];
    let ensureDbCalled = 0;
    const orch = new ReleaseOrchestratorModule({
      deferStartupRecovery: true,
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      ensureDatabaseRunning: async () => {
        ensureDbCalled += 1;
      },
      restoreDatabase: async () => {
        throw new Error("pg_restore failed: corrupt backup");
      },
      restartServices: async (release) => {
        restarted.push(release.appVersion);
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        new HealthWatchdogModule(),
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await expect(orch.recoverInterruptedPending()).rejects.toThrow(
        "manual recovery",
      );
      expect(ensureDbCalled).toBe(1);
      expect(restarted).toEqual([]);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(true);
      expect((await store.readPending())?.appVersion).toBe("0.2.11");
      expect(await store.isDenylisted("0.2.11")).toBe(true);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.2.11",
        manualRecoveryRequired: true,
        dbBackupFile: "instances/desktop/backups/pre-0.2.11.dump",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("records each failed post-commit probe separately while counting one crash per poll", async () => {
    const watchdog = new HealthWatchdogModule();
    const home = await makeTempDir("linger-watchdog-multi-");
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        watchdog,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      let rollbacks = 0;
      let capturedServices: readonly string[] | undefined;
      let pollCount = 0;
      watchdog.startObservation({
        appVersion: "0.2.12",
        windowMs: 5_000,
        maxCrashes: 2,
        pollIntervalMs: 15,
        probes: [
          {
            name: "teamhub-healthz",
            check: async () => {
              pollCount += 1;
              return false;
            },
          },
          {
            name: "node-services-healthz",
            check: async () => false,
          },
        ],
        onRollback: async (_reason, services) => {
          rollbacks += 1;
          capturedServices = services;
        },
      });
      await vi.waitFor(
        () => {
          expect(rollbacks).toBe(1);
        },
        { timeout: 2_000 },
      );
      // Two simultaneous failing probes require 2 polls (not 1) to reach maxCrashes=2,
      // and preserve distinct probe names for service log capture.
      expect(pollCount).toBeGreaterThanOrEqual(2);
      expect(capturedServices).toEqual([
        "teamhub-healthz",
        "node-services-healthz",
      ]);
    } finally {
      await host.stop("quit");
    }
  });

  it("includes backend in changedModules for node-native-deps-only updates and coalesces concurrent applyStaged calls", async () => {
    const v1Base = makeRelease("0.2.10", { web: "a", backend: "b" });
    const v2Base = makeRelease("0.2.11", { web: "a", backend: "b" });
    const v1 = {
      ...v1Base,
      infra: {
        ...v1Base.infra,
        nodeDeps: "infra/node-deps/nd-1111111111111111",
      },
    };
    const v2 = {
      ...v2Base,
      infra: {
        ...v2Base.infra,
        nodeDeps: "infra/node-deps/nd-2222222222222222",
      },
    };
    const diff = diffReleaseModules(v1, v2);
    expect(diff.nodeDepsChanged).toBe(true);
    expect(diff.changedModules).toEqual(["backend"]);
    expect(diff.scope).toBe("backend");
    expect(diff.requiresDrain).toBe(true);

    const home = await makeTempDir("linger-orch-concurrent-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    let restartCalls = 0;
    let releaseVoiceGate!: () => void;
    const voiceGate = new Promise<void>((resolve) => {
      releaseVoiceGate = resolve;
    });
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isVoiceIdle: async () => {
        await voiceGate;
        return true;
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      restartServices: async () => {
        restartCalls += 1;
      },
      buildHealthProbes: (_release, changed) => {
        expect(changed).toEqual(["backend"]);
        return [{ name: "node-services", check: async () => true }];
      },
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        new HealthWatchdogModule(),
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(v1);
      await store.beginPending({
        appVersion: v1.appVersion,
        releaseFile: `releases/${v1.appVersion}/release.json`,
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(v2);
      await orch.onBundleStaged(v2.appVersion);

      const first = orch.applyStaged();
      const second = orch.applyStaged();
      releaseVoiceGate();
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1).toBe(true);
      expect(r2).toBe(true);
      expect(restartCalls).toBe(1);
    } finally {
      await host.stop("quit");
    }
  });

  it("stops an active post-commit observation window before applying a follow-up release", async () => {
    const home = await makeTempDir("linger-orch-stop-obs-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();

    let activeVersion = "0.2.10";
    let switchingToV3 = false;
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      observationWindowMs: 5_000,
      observationMaxCrashes: 2,
      observationPollIntervalMs: 15,
      stopServicesBeforeBackup: async () => {
        // Simulates stopping v2 services for > 40ms while v3 is applying; if v2's
        // 15ms observation poll were still running, >=2 probes would fail and
        // trigger a concurrent crash-watchdog rollback of healthy v2.
        switchingToV3 = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
      },
      backupDatabase: async (ver) => `backups/pre-${ver}.dump`,
      restartServices: async (release) => {
        activeVersion = release.appVersion;
        switchingToV3 = false;
      },
      buildHealthProbes: (release) => [
        {
          name: "teamhub-healthz",
          check: async () =>
            !switchingToV3 && activeVersion === release?.appVersion,
        },
      ],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.2.10", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "0.2.10",
        releaseFile: "releases/0.2.10/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Apply and commit v2 (starts a 5s post-commit observation window polling every 15ms).
      await store.writeReleaseDescriptor(
        makeRelease("0.2.11", { backend: "2" }, true),
      );
      await orch.onBundleStaged("0.2.11");
      expect(await orch.applyStaged()).toBe(true);
      expect(watchdog.isObserving("0.2.11")).toBe(true);

      // Immediately apply follow-up v3 (non-rollbackSafe, stops v2 for 60ms):
      // v2's observation window must be cancelled before stopping services.
      await store.writeReleaseDescriptor(
        makeRelease("0.2.12", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.2.12");
      expect(await orch.applyStaged()).toBe(true);
      expect(await store.isDenylisted("0.2.11")).toBe(false);
      expect((await store.readCurrent())?.appVersion).toBe("0.2.12");
      expect(watchdog.isObserving("0.2.12")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("prepareShutdown aborts waitForHealthy cleanly on rollbackSafe upgrades without rolling back or denylisting", async () => {
    const home = await makeTempDir("linger-orch-shutdown-safe-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();

    let enteredProbe!: () => void;
    const probeEntered = new Promise<void>((resolve) => {
      enteredProbe = resolve;
    });
    const restartCalls: string[] = [];
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 10_000,
      healthGateIntervalMs: 50,
      restartServices: async (release) => {
        restartCalls.push(release.appVersion);
      },
      buildHealthProbes: () => [
        {
          name: "teamhub-healthz",
          check: async () => {
            enteredProbe();
            return false;
          },
        },
      ],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.2.10", { backend: "1" }, true),
      );
      await store.beginPending({
        appVersion: "0.2.10",
        releaseFile: "releases/0.2.10/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(
        makeRelease("0.2.11", { backend: "2" }, true),
      );
      await orch.onBundleStaged("0.2.11");

      const applyPromise = orch.applyStaged();
      await probeEntered;
      expect(orch.isTransitioning()).toBe(true);

      const startedShutdown = Date.now();
      await orch.prepareShutdown(5_000);
      expect(Date.now() - startedShutdown).toBeLessThan(2_000);
      expect(await applyPromise).toBe(false);
      // Must NOT roll back to previous, must NOT denylist healthy 0.2.11, and
      // must clear pending.json cleanly since rollbackSafe is true.
      expect(restartCalls).toEqual(["0.2.11"]);
      expect(await store.isDenylisted("0.2.11")).toBe(false);
      expect(await store.readPending()).toBeUndefined();
      expect((await store.readCurrent())?.appVersion).toBe("0.2.10");
    } finally {
      await host.stop("quit");
    }
  });

  it("prepareShutdown preserves abortedByShutdown pending state for non-rollbackSafe upgrades so next boot restores DB without denylisting", async () => {
    const home = await makeTempDir("linger-orch-shutdown-nonsafe-");
    const store1 = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog1 = new HealthWatchdogModule();

    let enteredProbe!: () => void;
    const probeEntered = new Promise<void>((resolve) => {
      enteredProbe = resolve;
    });
    const orch1 = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 10_000,
      healthGateIntervalMs: 50,
      stopServicesBeforeBackup: async () => {},
      backupDatabase: async (ver) => `backups/pre-${ver}.dump`,
      restartServices: async () => {},
      buildHealthProbes: () => [
        {
          name: "teamhub-healthz",
          check: async () => {
            enteredProbe();
            return false;
          },
        },
      ],
    });
    const host1 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store1,
        watchdog1,
        orch1,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host1.start();
    try {
      await store1.writeReleaseDescriptor(
        makeRelease("0.2.10", { backend: "1" }, true),
      );
      await store1.beginPending({
        appVersion: "0.2.10",
        releaseFile: "releases/0.2.10/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store1.commitPending();
      await store1.writeReleaseDescriptor(
        makeRelease("0.2.11", { backend: "2" }, false),
      );
      await orch1.onBundleStaged("0.2.11");

      const applyPromise = orch1.applyStaged();
      await probeEntered;
      await orch1.prepareShutdown(5_000);
      expect(await applyPromise).toBe(false);

      // Healthy 0.2.11 is not denylisted; pending.json is marked abortedByShutdown
      // and upgrade-write-fence stays active for next startup's DB restore.
      expect(await store1.isDenylisted("0.2.11")).toBe(false);
      const pending = await store1.readPending();
      expect(pending).toMatchObject({
        appVersion: "0.2.11",
        dbBackupFile: "backups/pre-0.2.11.dump",
        abortedByShutdown: true,
      });
      expect(existsSync(store1.upgradeWriteFencePath)).toBe(true);
    } finally {
      await host1.stop("quit");
    }

    // Next startup restores DB from backup and clears pending + fence without denylisting 0.2.11.
    const store2 = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog2 = new HealthWatchdogModule();
    const restoredBackups: string[] = [];
    const restartedOnRecovery: string[] = [];
    const orch2 = new ReleaseOrchestratorModule({
      deferStartupRecovery: true,
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      ensureDatabaseRunning: async () => {},
      restoreDatabase: async (file) => {
        restoredBackups.push(file);
      },
      restartServices: async (release) => {
        restartedOnRecovery.push(release.appVersion);
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
    });
    const host2 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store2,
        watchdog2,
        orch2,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host2.start();
    try {
      expect(await orch2.recoverInterruptedPending()).toBe(true);
      expect(restoredBackups).toEqual(["backups/pre-0.2.11.dump"]);
      expect(restartedOnRecovery).toEqual(["0.2.10"]);
      expect(await store2.isDenylisted("0.2.11")).toBe(false);
      expect(await store2.readPending()).toBeUndefined();
      expect(existsSync(store2.upgradeWriteFencePath)).toBe(false);
    } finally {
      await host2.stop("quit");
    }
  });

  it("prepareShutdown waits for an in-progress atomic restoreDatabase rollback before resolving", async () => {
    const home = await makeTempDir("linger-orch-shutdown-restore-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();

    let restoreStarted!: () => void;
    const onRestoreStarted = new Promise<void>((resolve) => {
      restoreStarted = resolve;
    });
    let finishRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      finishRestore = resolve;
    });
    let restoreFinished = false;

    const orch = new ReleaseOrchestratorModule({
      deferStartupRecovery: true,
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      ensureDatabaseRunning: async () => {},
      restoreDatabase: async () => {
        restoreStarted();
        await restoreGate;
        restoreFinished = true;
      },
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.2.10", { backend: "1" }, true),
      );
      await store.beginPending({
        appVersion: "0.2.10",
        releaseFile: "releases/0.2.10/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(
        makeRelease("0.2.11", { backend: "2" }, false),
      );
      await store.beginPending({
        appVersion: "0.2.11",
        releaseFile: "releases/0.2.11/release.json",
        updatedAt: new Date().toISOString(),
        dbBackupFile: "backups/pre-0.2.11.dump",
      });

      const recoveryPromise = orch.recoverInterruptedPending();
      await onRestoreStarted;

      let shutdownResolved = false;
      const shutdownPromise = orch.prepareShutdown(5_000).then(() => {
        shutdownResolved = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(shutdownResolved).toBe(false);

      finishRestore();
      await shutdownPromise;
      await recoveryPromise;
      expect(restoreFinished).toBe(true);
      expect(await store.readPending()).toBeUndefined();
    } finally {
      await host.stop("quit");
    }
  });

  it("replays a newer bundle staged during applyStaged once the active transition settles", async () => {
    const home = await makeTempDir("linger-orch-deferred-stage-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let releaseRestart!: () => void;
    const restartStarted = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    let unblockRestart!: () => void;
    const restartGate = new Promise<void>((resolve) => {
      unblockRestart = resolve;
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 100,
      healthGateIntervalMs: 10,
      restartServices: async (rel) => {
        if (rel.appVersion === "0.2.6") {
          releaseRestart();
          await restartGate;
        }
      },
      buildHealthProbes: () => [{ name: "web", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.2.5", { web: "1" }));
      await store.beginPending({
        appVersion: "0.2.5",
        releaseFile: "releases/0.2.5/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(makeRelease("0.2.6", { web: "2" }));
      await store.writeReleaseDescriptor(makeRelease("0.2.7", { web: "3" }));
      await orch.onBundleStaged("0.2.6");

      const applyPromise = orch.applyStaged();
      await restartStarted;
      expect(orch.state().kind).toBe("applying");

      // A newer 2+1 version stages while 0.2.6 is mid-apply.
      bus.emit("bundle.staged", "0.2.7", ["web"]);
      expect(orch.state().kind).toBe("applying");

      unblockRestart();
      expect(await applyPromise).toBe(true);

      // Once 0.2.6 settles, deferred 0.2.7 must replay and surface as ready.
      await vi.waitFor(() => {
        expect(orch.state()).toMatchObject({
          kind: "ready",
          version: "0.2.7",
        });
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("records completedUpdate upon 2+1 commit and clears it on dismiss or post-commit rollback", async () => {
    const home = await makeTempDir("linger-orch-completed-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 100,
      healthGateIntervalMs: 10,
      observationWindowMs: 5_000,
      observationMaxCrashes: 2,
      observationPollIntervalMs: 5_000,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "web", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.2.5", { web: "1" }));
      await store.beginPending({
        appVersion: "0.2.5",
        releaseFile: "releases/0.2.5/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(makeRelease("0.2.6", { web: "2" }));
      await orch.onBundleStaged("0.2.6");
      expect(orch.completedUpdate()).toBeUndefined();

      expect(await orch.applyStaged()).toBe(true);
      expect(orch.completedUpdate()).toEqual({
        version: "0.2.6",
        fromVersion: "0.2.5",
      });

      orch.dismissCompletedUpdate("0.2.5");
      expect(orch.completedUpdate()).toEqual({
        version: "0.2.6",
        fromVersion: "0.2.5",
      });
      orch.dismissCompletedUpdate("0.2.6");
      expect(orch.completedUpdate()).toBeUndefined();

      // Commit a backend release and then trigger a post-commit crash-watchdog
      // rollback: completedUpdate must be cleared so a failed release never
      // surfaces an "Updated to Linger 0.2.7" completion toast.
      await store.writeReleaseDescriptor(
        makeRelease("0.2.7", { backend: "3" }),
      );
      await orch.onBundleStaged("0.2.7");
      expect(await orch.applyStaged()).toBe(true);
      expect(orch.completedUpdate()).toEqual({
        version: "0.2.7",
        fromVersion: "0.2.6",
      });
      expect(watchdog.isObserving("0.2.7")).toBe(true);

      expect(await watchdog.recordCrash("node-services", "OOM")).toBe(false);
      expect(await watchdog.recordCrash("node-services", "OOM")).toBe(true);
      expect(orch.completedUpdate()).toBeUndefined();
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.2.7",
        toVersion: "0.2.6",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("clears #stagingPromise when onBundleStaged settles and keeps waitForStaging non-rejecting", async () => {
    const home = await makeTempDir("linger-orch-wait-staging-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "web", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      let rejectRead!: (err: Error) => void;
      const readSpy = vi.spyOn(store, "readRelease").mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectRead = reject;
          }),
      );

      bus.emit("bundle.staged", "0.2.6", ["web"]);
      const inFlightWait = orch.waitForStaging();
      let settled = false;
      void inFlightWait.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      rejectRead(new Error("transient read failure"));
      await expect(inFlightWait).resolves.toBeUndefined();
      // Subsequent calls must not reuse the rejected staging promise.
      await expect(orch.waitForStaging()).resolves.toBeUndefined();
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      await host.stop("quit");
    }
  });
});

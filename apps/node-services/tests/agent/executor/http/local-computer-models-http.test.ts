import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerCloseAppsRoutes,
  registerLocalComputerModelRoutes,
} from "../../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalModelsCloseAppsError,
  type LocalComputerManagement,
  type LocalModelsCloseAppsCommand,
} from "../../../../src/agent/runner-gateway/local-computer-management.js";
import type { LocalModelsCloseAppsResult } from "@linger/wire-contracts/runner-gateway/types";
import {
  LocalModelsActionTimeoutError,
  type LocalModelActionAck,
  type LocalModelActionCommand,
} from "../../../../src/agent/runner-gateway/runner-local-models.js";

const path =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-model-actions";
const expiresAt = "2026-11-13T10:00:10.000Z";

const createApp = (
  actOnLocalModels: (
    command: LocalModelActionCommand,
  ) => Promise<LocalModelActionAck>,
) => {
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement: {
      actOnLocalModels,
    } as unknown as LocalComputerManagement,
    pathId: (context, name) => context.req.param(name) ?? "",
    readJsonBody: (context) => context.req.json(),
  });
  const app = new Hono();
  registerLocalComputerModelRoutes(app, handlers);
  app.onError((error, context) =>
    error instanceof LocalComputerHttpError
      ? context.json({ code: error.errorCode }, error.status)
      : context.json({ code: "internal" }, 500),
  );
  return app;
};

const post = (app: Hono, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("Agent Management local-models action route", () => {
  it("forwards the action and returns the Computer's answer under the request ID", async () => {
    const act = vi.fn(
      async (
        _command: LocalModelActionCommand,
      ): Promise<LocalModelActionAck> => ({ outcome: "accepted" }),
    );
    const response = await post(createApp(act), {
      request_id: "request-1",
      action: "load",
      model_id: "qwen3-4b:Q4_K_M",
      unload_first: ["gemma-3:Q4"],
      expires_at: expiresAt,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      request_id: "request-1",
      outcome: "accepted",
    });
    expect(act).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "computer-1",
        action: "load",
        modelId: "qwen3-4b:Q4_K_M",
        unloadFirst: ["gemma-3:Q4"],
        expiresAt,
      }),
    );

    const refused = vi.fn(
      async (): Promise<LocalModelActionAck> => ({
        outcome: "refused",
        refusal: { code: "LOAD_NO_ROOM", pool: "gpu:0", need_bytes: 9 },
      }),
    );
    const refusal = await post(createApp(refused), {
      request_id: "request-2",
      action: "refresh",
      expires_at: expiresAt,
    });
    expect(refusal.status).toBe(200);
    expect(await refusal.json()).toEqual({
      request_id: "request-2",
      outcome: "refused",
      refusal: { code: "LOAD_NO_ROOM", pool: "gpu:0", need_bytes: 9 },
    });
  });

  it("rejects malformed actions before reaching the Computer", async () => {
    const act = vi.fn();
    const app = createApp(act);
    for (const body of [
      { request_id: "r", action: "download", expires_at: expiresAt },
      {
        request_id: "r",
        action: "refresh",
        model_id: "m:1",
        expires_at: expiresAt,
      },
      {
        request_id: "r",
        action: "unload",
        model_id: "m:1",
        unload_first: ["a:1"],
        expires_at: expiresAt,
      },
      {
        request_id: "r",
        action: "load",
        model_id: "m:1",
        unload_first: ["a:1", "a:1"],
        expires_at: expiresAt,
      },
      {
        request_id: "r",
        action: "load",
        model_id: "../m",
        expires_at: expiresAt,
      },
      {
        request_id: "r",
        action: "pause",
        model_id: "m:1",
        expires_at: expiresAt,
      },
      { request_id: "r", action: "unload", model_id: "m:1" },
      {
        request_id: "r",
        action: "unload",
        model_id: "m:1",
        expires_at: expiresAt,
        extra: true,
      },
    ]) {
      const response = await post(app, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json()).toEqual({
        code: "INVALID_LOCAL_MODEL_ACTION",
      });
    }
    expect(act).not.toHaveBeenCalled();
  });

  it("maps Gateway failures to the codes TeamHub reads", async () => {
    for (const [error, status, code] of [
      [new LocalComputerNotFoundError(), 404, "LOCAL_COMPUTER_NOT_FOUND"],
      [new LocalComputerOfflineError(), 503, "LOCAL_COMPUTER_OFFLINE"],
      [
        new LocalComputerCapabilityError("no library"),
        409,
        "LOCAL_MODELS_UNSUPPORTED",
      ],
      [new LocalModelsActionTimeoutError(), 503, "LOCAL_MODELS_ACTION_TIMEOUT"],
    ] as const) {
      const response = await post(
        createApp(async () => {
          throw error;
        }),
        {
          request_id: "r",
          action: "unload",
          model_id: "m:1",
          expires_at: expiresAt,
        },
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ code });
    }
  });

  it("allows only POST", async () => {
    const response = await createApp(vi.fn()).request(path);
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("forwards upgrade_engine with defer_until_idle or force_terminate and rejects invalid combinations", async () => {
    const act = vi.fn(async () => ({ outcome: "accepted" as const }));
    const app = createApp(act);

    const deferResp = await post(app, {
      request_id: "r-ue-1",
      action: "upgrade_engine",
      model_id: "qwen3-4b:Q4_K_M",
      defer_until_idle: true,
      expires_at: expiresAt,
    });
    expect(deferResp.status).toBe(200);
    expect(act).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "upgrade_engine",
        modelId: "qwen3-4b:Q4_K_M",
        deferUntilIdle: true,
      }),
    );

    const forceResp = await post(app, {
      request_id: "r-ue-2",
      action: "upgrade_engine",
      model_id: "qwen3-4b:Q4_K_M",
      force_terminate: true,
      expires_at: expiresAt,
    });
    expect(forceResp.status).toBe(200);
    expect(act).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "upgrade_engine",
        modelId: "qwen3-4b:Q4_K_M",
        forceTerminate: true,
      }),
    );

    for (const invalid of [
      {
        request_id: "r-bad-1",
        action: "upgrade_engine",
        model_id: "qwen3-4b:Q4_K_M",
        defer_until_idle: true,
        force_terminate: true,
        expires_at: expiresAt,
      },
      {
        request_id: "r-bad-2",
        action: "load",
        model_id: "qwen3-4b:Q4_K_M",
        defer_until_idle: true,
        expires_at: expiresAt,
      },
      {
        request_id: "r-bad-3",
        action: "unload",
        model_id: "qwen3-4b:Q4_K_M",
        force_terminate: true,
        expires_at: expiresAt,
      },
    ]) {
      const badResp = await post(app, invalid);
      expect(badResp.status, JSON.stringify(invalid)).toBe(400);
      expect(await badResp.json()).toEqual({
        code: "INVALID_LOCAL_MODEL_ACTION",
      });
    }
  });
});

describe("Agent Management local-models close-apps route", () => {
  const closePath =
    "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-models/close-apps";
  const snapshotId = "0123456789abcdef0123456789abcdef";

  const createCloseApp = (
    closeLocalModelsApps: (
      command: LocalModelsCloseAppsCommand,
    ) => Promise<LocalModelsCloseAppsResult>,
  ) => {
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        closeLocalModelsApps,
      } as unknown as LocalComputerManagement,
      pathId: (context, name) => context.req.param(name) ?? "",
      readJsonBody: (context) => context.req.json(),
    });
    const app = new Hono();
    registerLocalComputerCloseAppsRoutes(app, handlers);
    app.onError((error, context) =>
      error instanceof LocalComputerHttpError
        ? context.json({ code: error.errorCode }, error.status)
        : context.json({ code: "internal" }, 500),
    );
    return app;
  };

  const postClose = (app: Hono, body: unknown) =>
    app.request(closePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("validates payload and forwards close-apps requests", async () => {
    const closeFn = vi.fn(
      async (): Promise<LocalModelsCloseAppsResult> => ({
        snapshot_id: snapshotId,
        mode: "graceful",
        all_closed: true,
        available_bytes: 10_000_000_000,
        results: [{ app_id: "app_0123456789abcdef", status: "closed" }],
      }),
    );
    const app = createCloseApp(closeFn);
    const ok = await postClose(app, {
      snapshot_id: snapshotId,
      app_ids: ["app_0123456789abcdef"],
      mode: "graceful",
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      computer_id: "computer-1",
      all_closed: true,
    });
    expect(closeFn).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "computer-1",
        snapshotId,
        appIds: ["app_0123456789abcdef"],
        mode: "graceful",
      }),
    );

    for (const bad of [
      {
        snapshot_id: "short",
        app_ids: ["app_0123456789abcdef"],
        mode: "graceful",
      },
      { snapshot_id: snapshotId, app_ids: [], mode: "graceful" },
      {
        snapshot_id: snapshotId,
        app_ids: ["app_0123456789abcdef", "app_0123456789abcdef"],
        mode: "graceful",
      },
      { snapshot_id: snapshotId, app_ids: ["not_an_app"], mode: "graceful" },
      {
        snapshot_id: snapshotId,
        app_ids: ["app_0123456789abcdef"],
        mode: "kill",
      },
      {
        snapshot_id: snapshotId,
        app_ids: ["app_0123456789abcdef"],
        mode: "force",
        extra: 1,
      },
    ]) {
      const resp = await postClose(app, bad);
      expect(resp.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("maps close-apps errors to HTTP statuses", async () => {
    for (const [error, status, code] of [
      [new LocalComputerNotFoundError(), 404, "LOCAL_COMPUTER_NOT_FOUND"],
      [new LocalComputerOfflineError(), 503, "LOCAL_COMPUTER_OFFLINE"],
      [
        new LocalModelsCloseAppsError(
          "CLOSE_APPS_UNSUPPORTED",
          "upgrade",
          false,
        ),
        409,
        "CLOSE_APPS_UNSUPPORTED",
      ],
      [
        new LocalModelsCloseAppsError(
          "CLOSE_APPS_SNAPSHOT_STALE",
          "stale",
          false,
        ),
        409,
        "CLOSE_APPS_SNAPSHOT_STALE",
      ],
      [
        new LocalModelsCloseAppsError(
          "CLOSE_APPS_APP_NOT_CLOSEABLE",
          "blocked",
          false,
        ),
        409,
        "CLOSE_APPS_APP_NOT_CLOSEABLE",
      ],
      [
        new LocalModelsCloseAppsError(
          "LOCAL_MODELS_CLOSE_APPS_TIMEOUT",
          "timeout",
          true,
        ),
        504,
        "LOCAL_MODEL_ACTION_UNCONFIRMED",
      ],
      [
        new LocalModelsCloseAppsError("TOOL_FAILED", "failed", true),
        502,
        "LOCAL_MODEL_ACTION_FAILED",
      ],
      [
        new LocalModelsCloseAppsError(
          "LOCAL_MODEL_ACTION_FORBIDDEN",
          "denied",
          false,
        ),
        403,
        "LOCAL_MODEL_ACTION_FORBIDDEN",
      ],
    ] as const) {
      const resp = await postClose(
        createCloseApp(async () => {
          throw error;
        }),
        {
          snapshot_id: snapshotId,
          app_ids: ["app_0123456789abcdef"],
          mode: "force",
        },
      );
      expect(resp.status).toBe(status);
      expect(await resp.json()).toEqual({ code });
    }
  });
});

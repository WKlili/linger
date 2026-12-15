import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { modelSourceQueryKey } from "./model-source-queries";

type Schemas = components["schemas"];
export type LocalModelsView = Schemas["LocalModelsView"];
export type LocalModelView = Schemas["LocalModelView"];
export type LocalModel = Schemas["LocalModel"];
export type LocalModelPool = Schemas["LocalModelPool"];
export type LocalModelHost = Schemas["LocalModelHost"];
export type LocalModelStorage = Schemas["LocalModelStorage"];
export type LocalModelStorageFile = Schemas["LocalModelStorageFile"];
export type LocalModelEngineUpdate = Schemas["LocalModelEngineUpdate"];
export type LocalModelActionRequest = Schemas["LocalModelActionRequest"];
export type LocalModelAction = LocalModelActionRequest["action"];
export type LocalModelsRefreshAccepted = Schemas["LocalModelsRefreshAccepted"];
export type LocalModelsCloseAppsRequest =
  Schemas["LocalModelsCloseAppsRequest"];
export type LocalModelsCloseAppsResponse =
  Schemas["LocalModelsCloseAppsResponse"];
export type LocalModelsCloseAppResult = Schemas["LocalModelsCloseAppResult"];

const localModelsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const localModelsCloseAppsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/close-apps";
const localModelActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions";

/** Every Computer's local-models view of a Tenant: the prefix a computers hint refreshes. */
export function tenantLocalModelsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-models"] as const;
}

export function localModelsQueryKey(tenantId: string, computerId: string) {
  return [...tenantLocalModelsQueryKey(tenantId), computerId] as const;
}

/** Invalidates the Computer's inventory, library, and model-source queries after an offline refusal. */
export function invalidateOfflineComputer(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: localComputersQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: localModelsQueryKey(tenantId, computerId),
    }),
    queryClient.invalidateQueries({
      queryKey: modelSourceQueryKey(tenantId, computerId),
    }),
  ]);
}

/**
 * One Computer's model library as it last reported it. A local-models hint
 * with the Computer ID refreshes it while a download or load runs.
 */
export function localModelsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localModelsPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localModelsQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });
}

/** Identifies pending memory/model refreshes for one Computer. */
export function localModelsRefreshMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-models-refresh", computerId] as const;
}

/** Asks the Computer to recheck free memory and report a fresh snapshot. */
export function refreshLocalComputerModels(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.POST(localModelsPath, {
      params: { path: { computerId, tenantId } },
    }),
  );
}

/** Identifies pending actions of one Computer, so each row can show its own. */
export function localModelActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-model-action", computerId] as const;
}

export interface LocalModelActionInput {
  action: LocalModelAction;
  deferUntilIdle?: boolean;
  force?: boolean;
  forceTerminate?: boolean;
  modelId: string;
  switchSource?: boolean;
  unloadFirst?: string[];
}

/** Asks the Computer to start an action; the outcome arrives as a new snapshot. */
export function actOnLocalComputerModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  {
    action,
    deferUntilIdle,
    force,
    forceTerminate,
    modelId,
    unloadFirst,
  }: LocalModelActionInput,
) {
  const body: LocalModelActionRequest = {
    action,
    ...(unloadFirst?.length ? { unload_first: unloadFirst } : {}),
    ...(force ? { force: true } : {}),
    ...(deferUntilIdle ? { defer_until_idle: true } : {}),
    ...(forceTerminate ? { force_terminate: true } : {}),
  };
  return teamHubData(
    client.api.POST(localModelActionPath, {
      body,
      params: { path: { computerId, modelId, tenantId } },
    }),
  );
}

/** Identifies pending close-apps mutations for one Computer. */
export function localModelsCloseAppsMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-models-close-apps", computerId] as const;
}

/** Asks the Computer to close owner-selected external desktop apps synchronously. */
export function closeLocalComputerApps(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalModelsCloseAppsRequest,
) {
  return teamHubData(
    client.api.POST(localModelsCloseAppsPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

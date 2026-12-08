import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  activeCustomDownload,
  isCustomUnsupportedError,
} from "./custom-model-rules";
import {
  type CustomModelDownloadInput,
  downloadLocalComputerCustomModel,
} from "./custom-models-queries";
import {
  actionErrorCopy,
  loadNoRoomRefusalCopy,
  memoryInsufficientRefusalCopy,
} from "./local-models-copy";
import {
  actOnLocalComputerModel,
  invalidateOfflineComputer,
  localModelsQueryKey,
  type LocalModelAction,
  type LocalModelActionInput,
  type LocalModelsView,
  type LocalModelView,
} from "./local-models-queries";
import {
  loadCheck,
  parseLocalModelRefusalDetails,
  type LocalModelRefusalDetails,
} from "./local-models-rules";

interface CustomActionFailure {
  code?: string;
  message: string;
  modelId?: string;
  refusal?: LocalModelRefusalDetails;
}

interface CustomDialog {
  kind: "makeRoom" | "remove" | "unload";
  modelId: string;
}

type CustomDownloadRequest =
  | { input: CustomModelDownloadInput; source: "preflight" }
  | { input: CustomModelDownloadInput; modelId: string; source: "card" };

export type CustomModelLifecycle = ReturnType<typeof useCustomModelLifecycle>;

export function useCustomModelLifecycle(
  tenantId: string,
  view: LocalModelsView,
) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const computerId = view.computer.computer_id;
  const activeDownload = activeCustomDownload(view);
  const [cancelNotice, setCancelNotice] = useState<{
    cleanedBytes?: number;
  } | null>(null);
  const [actionFailure, setActionFailure] =
    useState<CustomActionFailure | null>(null);
  // Preflight failures appear beside the download button, far below the page notice.
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [customUnsupported, setCustomUnsupported] = useState(false);
  const [dialog, setDialog] = useState<CustomDialog | null>(null);
  const [pendingByModel, setPendingByModel] = useState<
    Record<string, LocalModelAction>
  >({});

  const lastDownloadBytesRef = useRef<number>(0);
  useEffect(() => {
    if (activeDownload) {
      lastDownloadBytesRef.current =
        activeDownload.model.download?.done_bytes ?? 0;
    }
  }, [activeDownload]);

  function handleMutationError(
    error: unknown,
    showError?: (message: string) => void,
    modelId?: string,
  ) {
    if (isCustomUnsupportedError(error)) {
      setCustomUnsupported(true);
      setActionFailure(null);
      return;
    }
    if (
      error instanceof TeamHubError &&
      error.code === "LOCAL_COMPUTER_OFFLINE"
    ) {
      void invalidateOfflineComputer(queryClient, tenantId, computerId);
    }
    const code = error instanceof TeamHubError ? error.code : undefined;
    const refusal =
      error instanceof TeamHubError
        ? parseLocalModelRefusalDetails(error.details)
        : undefined;
    const message =
      code === "LOCAL_MODEL_NO_ROOM"
        ? loadNoRoomRefusalCopy(refusal, t)
        : code === "LOCAL_MODEL_MEMORY_INSUFFICIENT"
          ? memoryInsufficientRefusalCopy(refusal, t)
          : actionErrorCopy(code, t, refusal?.detail);
    if (showError) {
      showError(message);
      return;
    }
    setActionFailure({ code, message, modelId, refusal });
  }

  const downloadMutation = useMutation({
    mutationFn: (request: CustomDownloadRequest) =>
      downloadLocalComputerCustomModel(
        client,
        tenantId,
        computerId,
        request.input,
      ),
    onError: (error, request) => {
      if (request.source === "preflight") {
        handleMutationError(error, setDownloadError);
        return;
      }
      handleMutationError(error, undefined, request.modelId);
    },
    onMutate: () => {
      setActionFailure(null);
      setDownloadError(null);
      setCancelNotice(null);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
    },
  });

  const actionMutation = useMutation({
    mutationFn: (input: LocalModelActionInput) =>
      actOnLocalComputerModel(client, tenantId, computerId, input),
    onError: (error, input) => {
      handleMutationError(error, undefined, input.modelId);
    },
    onMutate: (input) => {
      setActionFailure(null);
      setPendingByModel((current) => ({
        ...current,
        [input.modelId]: input.action,
      }));
    },
    onSettled: (_data, _error, input) => {
      setPendingByModel((current) => {
        const next = { ...current };
        delete next[input.modelId];
        return next;
      });
      void queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
    },
    onSuccess: (_data, input) => {
      if (input.action === "cancel") {
        const cleanedBytes =
          lastDownloadBytesRef.current > 0
            ? lastDownloadBytesRef.current
            : undefined;
        setCancelNotice({ cleanedBytes });
      }
    },
  });

  // Resume keeps partial files. A gated repository needs a fresh probe
  // because installed model metadata never includes a hub token.
  function startCustomDownload(
    entry: LocalModelView,
    { replace }: { replace: boolean },
  ) {
    const custom = entry.model.custom;
    if (!custom) return;
    downloadMutation.mutate({
      input: {
        force_memory: Boolean(custom.accepted_risk),
        hub: custom.hub,
        ...(custom.mmproj_file ? { mmproj: custom.mmproj_file } : {}),
        ...(replace ? { replace: true } : {}),
        repo_id: custom.repo_id,
        ...(custom.revision ? { revision: custom.revision } : {}),
        variant_id: custom.variant_id,
      },
      modelId: entry.model.id,
      source: "card",
    });
  }

  function handleLoadCustom(entry: LocalModelView) {
    const check = loadCheck(view, entry.model);
    if (check) {
      setDialog({ kind: "makeRoom", modelId: entry.model.id });
      return;
    }
    // No context_tokens: the smoke test's small context only proves the files
    // run, while an Agent's prompt needs the context the tool sizes.
    actionMutation.mutate({
      action: "load",
      force: Boolean(entry.model.custom?.accepted_risk),
      modelId: entry.model.id,
    });
  }

  function handleUnloadCustom(entry: LocalModelView) {
    if (entry.used_by.length > 0) {
      setDialog({ kind: "unload", modelId: entry.model.id });
      return;
    }
    actionMutation.mutate({ action: "unload", modelId: entry.model.id });
  }

  function handleDeleteCustom(entry: LocalModelView) {
    if (entry.used_by.length > 0) {
      setDialog({ kind: "remove", modelId: entry.model.id });
      return;
    }
    actionMutation.mutate({ action: "remove", modelId: entry.model.id });
  }

  function dismissCancelNotice() {
    setCancelNotice(null);
  }

  function confirmDialog(input: LocalModelActionInput) {
    setDialog(null);
    actionMutation.mutate(input);
  }

  return {
    actions: {
      activeDownload,
      cancelDownload: (modelId: string) =>
        actionMutation.mutate({ action: "cancel", modelId }),
      onDelete: handleDeleteCustom,
      onLoad: handleLoadCustom,
      onRedownload: (entry: LocalModelView) =>
        startCustomDownload(entry, { replace: true }),
      onRunSmokeTest: (modelId: string, contextTokens: number) =>
        actionMutation.mutate({ action: "smoke_test", contextTokens, modelId }),
      onUnload: handleUnloadCustom,
      pendingByModel,
      resumeDownload: (entry: LocalModelView) =>
        startCustomDownload(entry, { replace: false }),
      startingDownload: downloadMutation.isPending,
    },
    cancelNotice,
    customUnsupported,
    dialog: {
      target: dialog,
      close: () => setDialog(null),
      confirm: confirmDialog,
    },
    dismissCancelNotice,
    downloadError,
    failure: {
      actionFailure,
      forceLoad: (modelId: string) =>
        actionMutation.mutate({ action: "load", force: true, modelId }),
      pendingByModel,
      retryLoad: handleLoadCustom,
    },
    preflight: {
      clearDownloadError: () => setDownloadError(null),
      onProbeStart: () => {
        setActionFailure(null);
        setDownloadError(null);
      },
      onProbeError: (error: unknown) => handleMutationError(error),
      startDownload: (input: CustomModelDownloadInput) =>
        downloadMutation.mutate({ input, source: "preflight" }),
    },
  };
}

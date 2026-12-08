import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  deriveCustomHostHeadroom,
  isCustomUnsupportedError,
  selectSweetSpotQuant,
} from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import {
  type CustomModelHub,
  type CustomModelProbeRequest,
  type CustomModelProbeResponse,
  type CustomModelQuantVariant,
  type CustomModelSearchFormat,
  type CustomModelSearchHub,
  customModelSearchQueryOptions,
  probeLocalComputerCustomModel,
} from "./custom-models-queries";
import type { LocalModelsView } from "./local-models-queries";
import type { CustomModelLifecycle } from "./use-custom-model-lifecycle";

interface ActiveProbe {
  matchedFileName?: string;
  response: CustomModelProbeResponse;
  selectedQuantId: string;
  target: string;
  tokenError?: string;
}

interface CustomModelDiscoveryOptions {
  enabled: boolean;
  preflight: CustomModelLifecycle["preflight"];
  supportsMlx: boolean;
  tenantId: string;
  view: LocalModelsView;
}

export type CustomModelDiscovery = ReturnType<typeof useCustomModelDiscovery>;

export function useCustomModelDiscovery({
  enabled,
  preflight,
  supportsMlx,
  tenantId,
  view,
}: CustomModelDiscoveryOptions) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const computerId = view.computer.computer_id;
  // The inspector's GGUF search updates the catalog filters and omnibox together.
  const [hub, setHub] = useState<CustomModelSearchHub>("all");
  const [formatFilter, setFormatFilter] =
    useState<CustomModelSearchFormat>("compatible");
  const [omniboxInput, setOmniboxInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [activeProbe, setActiveProbe] = useState<ActiveProbe | null>(null);
  // The token only lives in this tab and applies to the repository that accepted it.
  const [transientToken, setTransientToken] = useState<{
    repoKey: string;
    token: string;
  } | null>(null);

  const effectiveFormatFilter: CustomModelSearchFormat =
    !supportsMlx && formatFilter === "mlx" ? "gguf" : formatFilter;

  const search = useQuery({
    ...customModelSearchQueryOptions(client, tenantId, computerId, {
      format: effectiveFormatFilter,
      hub,
      limit: 20,
      query: searchQuery,
    }),
    enabled: view.available && enabled,
  });

  const probeMutation = useMutation({
    mutationFn: (request: {
      matchedFileName?: string;
      payload: CustomModelProbeRequest;
      repoKey?: string;
      tokenUsed?: string;
    }) =>
      probeLocalComputerCustomModel(
        client,
        tenantId,
        computerId,
        request.payload,
      ),
    onError: preflight.onProbeError,
    onMutate: preflight.onProbeStart,
    onSuccess: (response, request) => {
      const nextHost = deriveCustomHostHeadroom(view, response.host);
      const variants = response.quant_variants ?? [];
      const chosen = selectSweetSpotQuant(variants, nextHost, {
        matchedFileName: request.matchedFileName,
        recommendedVariantId: response.recommended_variant_id,
        selectedQuantId: response.selected_quant_id,
      });

      const resolvedRepoKey = response.repo
        ? `${response.repo.hub}:${response.repo.repo_id}`
        : request.repoKey;

      if (
        response.outcome === "ready" &&
        request.tokenUsed &&
        resolvedRepoKey
      ) {
        setTransientToken({
          repoKey: resolvedRepoKey,
          token: request.tokenUsed,
        });
      } else if (
        resolvedRepoKey &&
        transientToken &&
        transientToken.repoKey !== resolvedRepoKey
      ) {
        setTransientToken(null);
      }

      const tokenError =
        response.outcome === "gated" && request.tokenUsed
          ? t(cm.tokenRejectedError, {
              status: response.hub_http_status ?? 401,
            })
          : undefined;

      setActiveProbe({
        matchedFileName: request.matchedFileName,
        response,
        selectedQuantId: chosen?.id ?? variants[0]?.id ?? "",
        target: request.payload.target,
        tokenError,
      });
    },
  });

  function runProbe(input: {
    fileName?: string;
    hub?: CustomModelHub | "auto";
    revision?: string;
    target: string;
    token?: string;
  }) {
    const repoKey =
      input.hub && input.hub !== "auto"
        ? `${input.hub}:${input.target}`
        : undefined;
    if (!input.token) {
      setTransientToken(null);
    }
    probeMutation.mutate({
      matchedFileName: input.fileName,
      payload: {
        ...(input.fileName ? { file_name: input.fileName } : {}),
        ...(input.hub ? { hub: input.hub } : {}),
        ...(input.revision ? { revision: input.revision } : {}),
        target: input.target,
        ...(input.token ? { token: input.token } : {}),
      },
      repoKey,
      tokenUsed: input.token,
    });
  }

  function handleSearchGguf(query: string) {
    setOmniboxInput(query);
    setHub("all");
    setFormatFilter("gguf");
    setSearchQuery(query);
  }

  function handleSelectQuant(quantId: string) {
    preflight.clearDownloadError();
    setActiveProbe((current) =>
      current ? { ...current, selectedQuantId: quantId } : null,
    );
  }

  function handleStartDownload(
    variant: CustomModelQuantVariant,
    acceptedRisk: boolean,
  ) {
    const repo = activeProbe?.response.repo;
    if (!repo) return;
    const repoKey = `${repo.hub}:${repo.repo_id}`;
    const token =
      transientToken?.repoKey === repoKey ? transientToken.token : undefined;
    preflight.startDownload({
      files: variant.files.map((file) => file.path),
      force_memory: acceptedRisk,
      hub: repo.hub,
      ...(variant.mmproj_file ? { mmproj: variant.mmproj_file } : {}),
      repo_id: repo.repo_id,
      ...(repo.revision ? { revision: repo.revision } : {}),
      ...(token ? { token } : {}),
      variant_id: variant.id,
    });
  }

  return {
    searchUnsupported: isCustomUnsupportedError(search.error),
    catalog: {
      effectiveFormatFilter,
      hub,
      omniboxInput,
      probing: probeMutation.isPending,
      runProbe,
      search,
      searchQuery,
      selectedRepo: activeProbe?.response.repo,
      setFormatFilter,
      setHub,
      setOmniboxInput,
      setSearchQuery,
    },
    inspector: {
      activeProbe,
      onSearchGguf: handleSearchGguf,
      onSelectQuant: handleSelectQuant,
      onStartDownload: handleStartDownload,
      onUnlockRepo: runProbe,
      probing: probeMutation.isPending,
    },
  };
}

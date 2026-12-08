import {
  AlertCircleIcon,
  Key01Icon,
  LockPasswordIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { type FormEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SettingsStatusBadge } from "@/features/settings/settings-ui";
import { RichMessage, useT } from "@/i18n/use-translation";

import type { CustomHostHeadroom } from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import type {
  CustomModelIncompatibleReason,
  CustomModelProbeRepo,
  CustomModelProbeResponse,
} from "./custom-models-queries";

interface GatedTokenCardProps {
  /** The tool's reading of the refusal; absent from older tools. */
  accessReason?: CustomModelProbeResponse["access_reason"];
  disabled?: boolean;
  errorMessage?: string;
  httpStatus: number;
  loading?: boolean;
  onUnlock: (token: string) => void;
  repo: CustomModelProbeRepo;
}

export function GatedTokenCard({
  accessReason,
  disabled = false,
  errorMessage,
  httpStatus,
  loading = false,
  onUnlock,
  repo,
}: GatedTokenCardProps) {
  const t = useT();
  const [token, setToken] = useState("");
  const [emptyError, setEmptyError] = useState(false);
  const tokenPrefix = repo.hub === "huggingface" ? "hf_" : "ms_";
  // 403 means the hub found the repository and refused this access. For 401
  // the tool may say which it is; without that, all three stay possible.
  const copy =
    httpStatus === 403
      ? {
          description: cm.gatedForbiddenDescription,
          title: cm.gatedForbiddenTitle,
        }
      : accessReason === "not_found_or_private"
        ? {
            description: cm.gatedNotFoundOrPrivateDescription,
            title: cm.gatedNotFoundOrPrivateTitle,
          }
        : accessReason === "gated"
          ? { description: cm.gatedOnlyDescription, title: cm.gatedOnlyTitle }
          : { description: cm.gatedDescription, title: cm.gatedTitle };
  const hubName =
    repo.hub === "huggingface" ? t(cm.hubHuggingFace) : t(cm.hubModelScope);

  function handleUnlock(event: FormEvent) {
    event.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setEmptyError(true);
      return;
    }
    setEmptyError(false);
    onUnlock(trimmed);
  }

  return (
    <div className="rounded-2xl bg-[var(--app-status-warning-surface)]/75 p-4">
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center text-app-warning">
          <Icon icon={LockPasswordIcon} size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-medium text-foreground">
              {t(copy.title)}
            </h4>
            <SettingsStatusBadge tone="warning">
              {t(cm.gatedHttpBadge, { status: httpStatus })}
            </SettingsStatusBadge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            <RichMessage
              message={copy.description}
              tags={{
                repo: (text) => (
                  <span className="font-medium text-foreground">{text}</span>
                ),
              }}
              values={{ hub: hubName, repoId: repo.repo_id }}
            />
          </p>

          <form className="mt-3 space-y-2" onSubmit={handleUnlock}>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[180px] flex-1">
                <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground">
                  <Icon icon={Key01Icon} size={14} />
                </span>
                <input
                  aria-label={t(cm.tokenLabel)}
                  autoComplete="off"
                  className="ui-field-control h-9 w-full pl-8 text-xs text-foreground"
                  disabled={disabled || loading}
                  onChange={(event) => {
                    setToken(event.target.value);
                    if (emptyError) setEmptyError(false);
                  }}
                  placeholder={t(cm.tokenPlaceholder, { prefix: tokenPrefix })}
                  type="password"
                  value={token}
                />
              </div>
              <Button
                disabled={disabled}
                loading={loading}
                size="compact"
                tone="primary"
                type="submit"
              >
                {t(loading ? cm.unlockingRepo : cm.unlockRepo)}
              </Button>
            </div>
            {emptyError ? (
              <p className="text-xs text-app-danger" role="alert">
                {t(cm.tokenEmptyError)}
              </p>
            ) : errorMessage ? (
              <p className="text-xs text-app-danger" role="alert">
                {errorMessage}
              </p>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {t(cm.tokenZeroDownloadNote)}
              </p>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}

interface IncompatibleRepoCardProps {
  host: CustomHostHeadroom;
  onSearchGguf: (query: string) => void;
  reason: CustomModelIncompatibleReason;
  repo: CustomModelProbeRepo;
  suggestedQuery?: string;
}

export function IncompatibleRepoCard({
  host,
  onSearchGguf,
  reason,
  repo,
  suggestedQuery,
}: IncompatibleRepoCardProps) {
  const t = useT();
  const title =
    reason === "mlx_unsupported"
      ? t(cm.incompatibleMlxTitle)
      : reason === "no_runnable_files"
        ? t(cm.incompatibleNoFilesTitle)
        : t(cm.incompatibleSafetensorsTitle);

  return (
    <div className="rounded-2xl bg-[var(--app-status-danger-surface)]/75 p-4">
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center text-app-danger">
          <Icon icon={AlertCircleIcon} size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-medium text-foreground">{title}</h4>
            <SettingsStatusBadge tone="danger">
              {t(cm.installBlockedBadge)}
            </SettingsStatusBadge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {reason === "mlx_unsupported" ? (
              <RichMessage
                message={cm.incompatibleMlxBody}
                tags={{
                  host: (text) => (
                    <span className="font-medium text-foreground">{text}</span>
                  ),
                  repo: (text) => (
                    <span className="font-medium text-foreground">{text}</span>
                  ),
                }}
                values={{ host: host.platformLabel, repoId: repo.repo_id }}
              />
            ) : reason === "no_runnable_files" ? (
              <RichMessage
                message={cm.incompatibleNoFilesBody}
                tags={{
                  repo: (text) => (
                    <span className="font-medium text-foreground">{text}</span>
                  ),
                }}
                values={{ repoId: repo.repo_id }}
              />
            ) : (
              <RichMessage
                message={cm.incompatibleSafetensorsBody}
                tags={{
                  code: (text) => (
                    <code className="rounded bg-card px-1 py-0.5 text-[11px]">
                      {text}
                    </code>
                  ),
                  repo: (text) => (
                    <span className="font-medium text-foreground">{text}</span>
                  ),
                }}
                values={{ repoId: repo.repo_id }}
              />
            )}
          </p>
          {suggestedQuery ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                onClick={() => onSearchGguf(suggestedQuery)}
                size="compact"
                tone="primary"
              >
                <Icon icon={Search01Icon} size={14} />
                {t(cm.searchGgufEquivalents)}
              </Button>
              <span className="text-[11px] text-muted-foreground">
                {t(cm.suggestedQueryLabel, { query: suggestedQuery })}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

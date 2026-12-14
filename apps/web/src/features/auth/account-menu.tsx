import {
  ArrowRight01Icon,
  FileDownloadIcon,
  Logout01Icon,
  RefreshIcon,
  Settings01Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import {
  desktopDiagnostics,
  desktopPlatform,
  useDesktopLocalWorkspaceState,
} from "@/app/desktop-shell";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import {
  type DesktopUpdate,
  normalizeVersion,
  useDesktopUpdate,
} from "@/features/auth/desktop-update";
import { openDesktopUpdatePanel } from "@/features/desktop-update/desktop-update-panel-trigger";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { isMacLikePlatform } from "@/features/search/search-shortcut";
import type { TeamHubCurrentIdentity } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { accountMenuMessages } from "./account-menu.messages";

interface UpdatePresentation {
  // Compact single status line inside the Updates row when active.
  readonly status?: string;
  // Target version shown on the right only while an update is available/in flight.
  readonly version?: string;
  readonly tone?: "danger";
  // Full error text for the tooltip when truncated.
  readonly detail?: string;
  // Action executed when clicking the Updates row (temporary lightweight wiring
  // until the redesigned single-version update card is attached).
  readonly action?: "install" | "check";
  // An update waits for the person: avatar and Updates row carry an amber dot.
  readonly attention: boolean;
}

function formatVersionTag(version: string): string {
  const normalized = normalizeVersion(version);
  return normalized ? `v${normalized}` : "";
}

// What the account popover shows for the desktop app's updater state.
function updatePresentation(
  state: DesktopUpdate["state"],
  hasBridge: boolean,
  t: Translate,
): UpdatePresentation {
  const m = accountMenuMessages;
  switch (state?.kind) {
    case "checking":
      return { status: t(m.checking), attention: false };
    case "downloading":
      return {
        status: t(m.downloading),
        version: formatVersionTag(state.version),
        attention: false,
      };
    case "ready":
      return {
        status: t(m.ready),
        version: formatVersionTag(state.version),
        action: "install",
        attention: true,
      };
    case "waiting":
      return {
        status: t(m.waiting),
        version: formatVersionTag(state.version),
        attention: false,
      };
    case "installing":
      return {
        status: t(m.installing),
        version: formatVersionTag(state.version),
        attention: false,
      };
    case "available":
      return {
        status: t(m.available),
        version: formatVersionTag(state.version),
        action: "install",
        attention: true,
      };
    case "failed":
      return {
        status: t(m.failed, { error: state.error }),
        tone: "danger",
        detail: state.error,
        action: "check",
        attention: false,
      };
    default:
      return {
        action: hasBridge ? "check" : undefined,
        attention: false,
      };
  }
}

export function settingsShortcutLabel(): string {
  const platform = desktopPlatform();
  return platform === "darwin" ||
    (platform === undefined && isMacLikePlatform())
    ? "⌘,"
    : "Ctrl ,";
}

export function AccountMenu({
  hideUpdateDot = false,
  identity,
  tenantId,
  isPending,
  onLogout,
  onNavigate,
  onOpenChange,
  onOpenSettings,
  open,
  settingsOpen = false,
}: {
  hideUpdateDot?: boolean;
  identity: TeamHubCurrentIdentity;
  tenantId: string;
  isPending: boolean;
  onLogout: () => void;
  onNavigate: () => void;
  onOpenChange?: (open: boolean) => void;
  onOpenSettings: () => void;
  open?: boolean;
  settingsOpen?: boolean;
}) {
  const t = useT();
  const m = accountMenuMessages;
  const workspaceState = useDesktopLocalWorkspaceState();
  const isLocalWorkspace = workspaceState !== "remote";
  const currentActor = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  );
  const name =
    currentActor?.display_name?.trim() ||
    (isLocalWorkspace ? t(m.localWorkspace) : identity.account.email);
  const identifier = isLocalWorkspace
    ? t(m.localWorkspace)
    : identity.account.email;
  const desktop = useDesktopUpdate();
  const [diagnostics] = useState(desktopDiagnostics);
  const [savingDiagnostics, setSavingDiagnostics] = useState(false);
  const [diagnosticsFailed, setDiagnosticsFailed] = useState(false);
  const update = updatePresentation(
    desktop?.state,
    desktop?.hasBridge ?? false,
    t,
  );

  const openGeneral = () => {
    onNavigate();
    onOpenSettings();
  };

  const items: ActionMenuItem[] = [
    {
      label: t(m.settings),
      icon: <Icon icon={Settings01Icon} size={14} />,
      trailing: (
        <kbd
          aria-hidden="true"
          className="font-mono text-[11px] font-normal text-muted-foreground/70"
        >
          {settingsShortcutLabel()}
        </kbd>
      ),
      onSelect: openGeneral,
    },
  ];

  if (diagnostics) {
    items.push({
      label: t(m.saveDiagnostics),
      icon: <Icon icon={FileDownloadIcon} size={14} />,
      disabled: savingDiagnostics,
      keepOpen: true,
      description: diagnosticsFailed ? t(m.saveDiagnosticsFailed) : undefined,
      descriptionTone: diagnosticsFailed ? "danger" : undefined,
      onSelect: (close) => {
        setDiagnosticsFailed(false);
        setSavingDiagnostics(true);
        diagnostics
          .save()
          .then(() => close())
          .catch(() => setDiagnosticsFailed(true))
          .finally(() => setSavingDiagnostics(false));
      },
    });
  }

  if (desktop) {
    const isInstall = update.action === "install";
    const isCheck = update.action === "check";
    const trailing = update.attention ? (
      <span className="inline-flex max-w-[116px] items-center gap-1.5 text-xs font-medium text-foreground/80 tabular-nums">
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-(--app-unread)"
          data-testid="account-menu-update-dot"
        />
        {update.version ? (
          <span className="truncate">{update.version}</span>
        ) : null}
      </span>
    ) : update.tone === "danger" ? (
      <span className="inline-flex items-center">
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-app-danger"
        />
      </span>
    ) : update.version ? (
      <span className="inline-flex max-w-[116px] items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
        <span className="truncate">{update.version}</span>
      </span>
    ) : undefined;
    items.push({
      label: t(m.updates),
      icon: <Icon icon={RefreshIcon} size={14} />,
      disabled: !desktop.hasBridge,
      keepOpen: true,
      description: update.status,
      descriptionTone: update.tone,
      title: update.detail ?? update.status,
      trailing,
      onSelect: (close) => {
        if (openDesktopUpdatePanel()) {
          close();
          return;
        }
        if (isInstall) {
          desktop.install();
          close();
        } else if (isCheck) {
          desktop.check();
        }
      },
    });
  }

  if (!isLocalWorkspace) {
    items.push({
      voiceRisk: "never",
      label: t(isPending ? m.loggingOut : m.logOut),
      icon: <Icon icon={Logout01Icon} size={14} />,
      disabled: isPending,
      separatorBefore: true,
      onSelect: () => {
        onNavigate();
        onLogout();
      },
    });
  }

  return (
    <ActionMenu
      followAnchor
      label={t(m.label)}
      onOpenChange={onOpenChange}
      open={open}
      placement="top-start"
      buttonClassName={`flex size-11 items-center justify-center rounded-full outline-none transition-colors hover:bg-sidebar-muted aria-expanded:bg-sidebar-muted focus-visible:ring-2 focus-visible:ring-ring md:size-8 ${settingsOpen ? "bg-sidebar-muted" : ""}`}
      menuClassName="app-popover-card fixed z-[100] w-[262px] rounded-2xl p-1.5"
      headerClassName="p-0"
      separatorClassName="mx-1.5 my-1 h-px bg-border/80"
      trigger={
        <span className="relative flex">
          <ActorAvatar
            actorId={currentActor?.id}
            kind="human"
            name={name}
            size="xs"
          />
          {desktop && update.attention && !hideUpdateDot ? (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-(--app-unread) ring-2 ring-app-sidebar"
              data-testid="account-update-dot"
            />
          ) : null}
        </span>
      }
      renderHeader={(close) => (
        <>
          <button
            className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] p-2 text-left transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:scale-[0.985] motion-reduce:transition-none"
            onClick={() => {
              close();
              openGeneral();
            }}
            type="button"
          >
            <ActorAvatar
              actorId={currentActor?.id}
              kind="human"
              name={name}
              showTitle={false}
              size="nav"
            />
            <span className="min-w-0 flex-1">
              <span
                className="block truncate text-sm leading-tight font-semibold text-foreground"
                title={name}
              >
                {name}
              </span>
              {identifier !== name ? (
                <span
                  className="mt-0.5 block truncate text-xs leading-tight text-muted-foreground"
                  title={identifier}
                >
                  {identifier}
                </span>
              ) : null}
            </span>
            <Icon
              className="shrink-0 text-muted-foreground/65"
              icon={ArrowRight01Icon}
              size={14}
            />
          </button>

          <div className="mx-1.5 my-1 h-px bg-border/80" />
        </>
      )}
      iconClassName="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
      itemClassName="flex min-h-[34px] w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13.5px] outline-none transition-colors duration-150 hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50 max-md:min-h-11 motion-reduce:transition-none"
      items={items}
    />
  );
}

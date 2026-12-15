import { Moon02Icon, Sun01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useParams } from "react-router";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import { setTheme, useTheme } from "@/app/theme";
import { Icon } from "@/components/ui/icon";
import {
  segmentedItemClassName,
  segmentedTrackClassName,
} from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  syncDesktopLocalAccountEmail,
  syncDesktopLocalAccountPassword,
} from "@/features/auth/desktop-local-account";
import { DesktopPreventSleep } from "@/features/local-computer/desktop-prevent-sleep";
import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubAccountProfile } from "@/features/teamhub/teamhub-types";
import { isLanguage, LANGUAGES, setLanguage } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  AccountProfileHero,
  isDefaultLoginEmail,
} from "./account-profile-hero";
import {
  accountProfileQueryKey,
  accountProfileQueryOptions,
} from "./account-profile-queries";
import { accountSettingsMessages } from "./account-settings.messages";
import { ChangeAccountDialog } from "./change-account-dialog";
import { ChangePasswordDialog } from "./change-password-dialog";
import { settingsMessages } from "./settings.messages";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
  settingsSurfaceClassName,
} from "./settings-ui";

function GeneralPreferencesSection() {
  const { language, t } = useTranslation();
  const theme = useTheme();
  const [failed, setFailed] = useState(false);
  const [switching, setSwitching] = useState(false);

  function choose(value: string) {
    if (!isLanguage(value) || value === language) return;
    setFailed(false);
    setSwitching(true);
    setLanguage(value)
      .catch(() => setFailed(true))
      .finally(() => setSwitching(false));
  }

  return (
    <SettingsSection title={t(settingsMessages.preferences)}>
      <SettingsCard>
        <SettingRow
          description={
            failed ? (
              <span className="text-app-danger" role="alert">
                {t(settingsMessages.languageUnavailable)}
              </span>
            ) : undefined
          }
          label={t(settingsMessages.interfaceLanguage)}
        >
          <div className="min-w-0 sm:max-w-64">
            {/* Each language is named in itself, so it can be found from any other. */}
            <Select
              align="right"
              aria-label={t(settingsMessages.interfaceLanguage)}
              variant="pill"
              disabled={switching}
              onValueChange={choose}
              value={language}
            >
              {LANGUAGES.map(({ name, tag }) => (
                <SelectItem key={tag} value={tag}>
                  <span lang={tag}>{name}</span>
                </SelectItem>
              ))}
            </Select>
          </div>
        </SettingRow>
        <SettingRow label={t(settingsMessages.theme)}>
          <div
            aria-label={t(settingsMessages.theme)}
            className={segmentedTrackClassName}
            role="radiogroup"
          >
            {(["light", "dark"] as const).map((value) => (
              <label
                className={cn(
                  segmentedItemClassName(theme === value),
                  "cursor-pointer has-focus-visible:ring-2 has-focus-visible:ring-ring",
                )}
                key={value}
              >
                <input
                  checked={theme === value}
                  className="sr-only"
                  name="theme"
                  onChange={() => setTheme(value)}
                  type="radio"
                  value={value}
                />
                <Icon
                  icon={value === "light" ? Sun01Icon : Moon02Icon}
                  size={14}
                />
                {t(
                  value === "light"
                    ? settingsMessages.lightTheme
                    : settingsMessages.blackTheme,
                )}
              </label>
            ))}
          </div>
        </SettingRow>
        <DesktopPreventSleep hint={null} />
      </SettingsCard>
    </SettingsSection>
  );
}

/** Settings › General: the unified user card (profile + credentials) and local preferences. */
export function AccountSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const accountQuery = useQuery(accountProfileQueryOptions(client, tenantId));
  const workspaceState = useDesktopLocalWorkspaceState();
  const hideCredentials = workspaceState !== "remote";
  const [changeAccountOpen, setChangeAccountOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  return (
    <SettingsPage title={t(settingsMessages.general)}>
      {accountQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(accountSettingsMessages.loadingAccountProfile)}
          className={cn(settingsSurfaceClassName, "p-6")}
          role="status"
        >
          <span className="sr-only">
            {t(accountSettingsMessages.loadingAccountProfileStatus)}
          </span>
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-5 h-40 w-full" />
        </div>
      ) : accountQuery.error ? (
        <p
          className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-sm text-app-danger"
          role="alert"
        >
          {accountQuery.error.message}
        </p>
      ) : (
        <AccountProfileHero
          account={accountQuery.data}
          client={client}
          hideCredentials={hideCredentials}
          onChangeAccountClick={() => {
            setStatusMessage(null);
            setChangeAccountOpen(true);
          }}
          onChangePasswordClick={() => {
            setStatusMessage(null);
            setChangePasswordOpen(true);
          }}
          tenantId={tenantId}
        />
      )}

      {statusMessage ? (
        <p
          className="-mt-3 flex items-center gap-2 text-sm text-app-success"
          role="status"
        >
          <Icon icon={Tick02Icon} size={16} />
          {statusMessage}
        </p>
      ) : null}

      <GeneralPreferencesSection />

      {!hideCredentials && changeAccountOpen && accountQuery.data ? (
        <ChangeAccountDialog
          changeEmail={({ currentPassword, newEmail }) =>
            teamHubData(
              client.api.POST("/v0/account/email", {
                body: {
                  current_password: currentPassword,
                  new_email: newEmail,
                },
              }),
            )
          }
          currentEmail={accountQuery.data.email}
          isDefaultEmail={isDefaultLoginEmail(accountQuery.data.email)}
          onChanged={(email) => {
            queryClient.setQueryData<TeamHubAccountProfile>(
              accountProfileQueryKey(tenantId),
              (previous) => (previous ? { ...previous, email } : previous),
            );
            setStatusMessage(
              t(accountSettingsMessages.accountUpdated, { email }),
            );
            void Promise.all([
              syncDesktopLocalAccountEmail(),
              queryClient.invalidateQueries({
                queryKey: accountProfileQueryKey(tenantId),
              }),
              queryClient.invalidateQueries({
                queryKey: teamHubIdentityQueryKey,
              }),
              queryClient.invalidateQueries({
                queryKey: teamHubSessionQueryKey,
              }),
            ]);
          }}
          onClose={() => setChangeAccountOpen(false)}
        />
      ) : null}

      {!hideCredentials && changePasswordOpen ? (
        <ChangePasswordDialog
          changePassword={async ({ currentPassword, newPassword }) => {
            await teamHubDone(
              client.api.POST("/v0/account/password", {
                body: {
                  current_password: currentPassword,
                  new_password: newPassword,
                },
              }),
            );
            await syncDesktopLocalAccountPassword(newPassword);
          }}
          onChanged={() =>
            setStatusMessage(t(accountSettingsMessages.passwordChanged))
          }
          onClose={() => setChangePasswordOpen(false)}
        />
      ) : null}
    </SettingsPage>
  );
}

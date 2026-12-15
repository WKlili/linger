import {
  Camera01Icon,
  Copy01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  inlineNameButtonClassName,
  inlineNameInputClassName,
} from "@/components/ui/inline-name";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { AvatarEditButton } from "@/features/rooms/members/avatar-edit-button";
import {
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
  tenantActorsQueryKey,
} from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAccountProfile,
  TeamHubAccountProfileUpdate,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { accountProfileQueryKey } from "./account-profile-queries";
import { accountSettingsMessages } from "./account-settings.messages";
import background from "./profile-background.png";
import { prepareProfileImage } from "./profile-image";
import { SettingRow, settingsSurfaceClassName } from "./settings-ui";

const DEFAULT_LOGIN_EMAIL = "admin@gmail.com";

export function isDefaultLoginEmail(email: string): boolean {
  return email.trim().toLowerCase() === DEFAULT_LOGIN_EMAIL;
}

export function AccountProfileHero({
  account,
  client,
  hideCredentials = false,
  onChangeAccountClick,
  onChangePasswordClick,
  tenantId,
}: {
  account: TeamHubAccountProfile;
  client: TeamHubClient;
  hideCredentials?: boolean;
  onChangeAccountClick: () => void;
  onChangePasswordClick: () => void;
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  // The Actor ID seeds the initials tint, so this avatar matches the rail's.
  const actorId = useQuery(
    teamHubIdentityQueryOptions(client),
  ).data?.actors.find((actor) => actor.tenant_id === tenantId)?.id;
  const avatarInput = useRef<HTMLInputElement>(null);
  const backgroundInput = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [processing, setProcessing] = useState(false);
  const [imageError, setImageError] = useState("");
  const [copiedEmail, setCopiedEmail] = useState(false);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const update = useMutation({
    mutationFn: (input: TeamHubAccountProfileUpdate) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/account-profile", {
          params: { path: { tenantId } },
          body: input,
        }),
      ),
    onSuccess: async (next) => {
      queryClient.setQueryData(accountProfileQueryKey(tenantId), next);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: teamHubIdentityQueryKey }),
        queryClient.invalidateQueries({
          queryKey: tenantActorsQueryKey(tenantId),
        }),
      ]);
    },
  });

  const busy = processing || update.isPending;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(account.name);
  const composingRef = useRef(false);
  const editHintId = useId();

  function startEditing() {
    if (busy) return;
    setName(account.name);
    setEditing(true);
    update.reset();
  }

  function saveName() {
    const next = name.trim();
    if (!next || next === account.name) {
      setName(account.name);
      setEditing(false);
      return;
    }
    update.mutate({ name: next }, { onSuccess: () => setEditing(false) });
  }

  async function upload(file: File | undefined, avatar: boolean) {
    if (!file) return;
    setImageError("");
    update.reset();
    setProcessing(true);
    try {
      const image = await prepareProfileImage(file, avatar);
      await update.mutateAsync(
        avatar ? { avatar_image: image } : { background_image: image },
      );
    } catch (error) {
      setImageError(
        error instanceof Error
          ? error.message
          : translate(accountSettingsMessages.imageUploadFailed),
      );
    } finally {
      setProcessing(false);
    }
  }

  async function copyEmail() {
    if (!account.email) return;
    try {
      await writeClipboardText(account.email);
    } catch {
      return;
    }
    setCopiedEmail(true);
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedEmail(false);
    }, 1800);
  }

  return (
    <section
      aria-label={t(accountSettingsMessages.profileAppearance)}
      className={cn(settingsSurfaceClassName, "overflow-hidden")}
    >
      {/* Top cover band */}
      <div className="relative h-28 overflow-hidden border-b border-foreground/5 bg-muted">
        <img
          alt=""
          className="absolute inset-0 size-full object-cover"
          src={account.background_image || background}
        />
        <div className="absolute right-3.5 top-3">
          <Button
            tone="surface"
            disabled={busy}
            onClick={() => backgroundInput.current?.click()}
            size="compact"
          >
            <Icon icon={Camera01Icon} size={14} />
            {t(accountSettingsMessages.changeCover)}
          </Button>
        </div>
      </div>

      {/* Identity header: overlapping avatar + display name + modal edit button */}
      <div className="flex flex-wrap items-end justify-between gap-4 bg-card px-4 pb-5">
        <div className="flex min-w-0 flex-1 items-end gap-4">
          <div className="relative -mt-8 shrink-0 rounded-[17px] bg-card p-1 shadow-[0_1px_4px_rgba(26,25,23,0.07),0_0_0_1px_rgba(26,25,23,0.04)]">
            <AvatarEditButton
              disabled={busy}
              label={t(accountSettingsMessages.uploadProfilePhoto)}
              onClick={() => avatarInput.current?.click()}
            >
              {account.avatar_image ? (
                <img
                  alt={t(commonMessages.avatar, { name: account.name })}
                  className="size-16 rounded-[20%] object-cover"
                  src={account.avatar_image}
                />
              ) : (
                <ActorAvatar
                  actorId={actorId}
                  kind="human"
                  name={account.name}
                  showTitle={false}
                  size="lg"
                />
              )}
            </AvatarEditButton>
          </div>

          <div className="min-w-0 flex-1 pt-3 pb-1.5">
            {/* Edited in place as an Agent's name is: Enter or leaving the
                field saves, Escape cancels. */}
            {editing ? (
              <input
                // eslint-disable-next-line jsx-a11y/no-autofocus -- the field replaces the name the person just opened
                autoFocus
                aria-label={t(accountSettingsMessages.profileDisplayName)}
                className={`-ml-2 text-xl text-foreground ${inlineNameInputClassName}`}
                disabled={busy}
                maxLength={120}
                onBlur={saveName}
                onChange={(event) => setName(event.target.value)}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onFocus={(event) => event.currentTarget.select()}
                onKeyDown={(event) => {
                  if (composingRef.current || isImeComposition(event)) return;
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    setName(account.name);
                    setEditing(false);
                  }
                }}
                value={name}
              />
            ) : (
              <h2 className="-ml-2 max-w-full text-xl text-foreground">
                <button
                  aria-describedby={editHintId}
                  className={`text-left ${inlineNameButtonClassName}`}
                  disabled={busy}
                  // A mouse opens the field on double-click so a stray click
                  // never does; keyboard activation reports no click count.
                  onClick={(event) => {
                    if (event.detail === 0) startEditing();
                  }}
                  onDoubleClick={startEditing}
                  title={account.name}
                  type="button"
                >
                  {account.name}
                </button>
                <span hidden id={editHintId}>
                  {t(accountSettingsMessages.editName)}
                </span>
              </h2>
            )}
          </div>
        </div>
      </div>

      {processing || imageError || update.error ? (
        <div className="bg-card px-4 pb-3">
          {processing ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(accountSettingsMessages.savingProfile)}
            </p>
          ) : null}
          {imageError || update.error ? (
            <p className="text-sm text-app-danger" role="alert">
              {imageError || update.error?.message}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Lower credential plate inside the same unified User Card (remote / web only) */}
      {!hideCredentials ? (
        <div className="divide-inset before:mx-4 before:block before:h-px before:bg-border/60">
          <SettingRow
            description={account.email}
            label={t(accountSettingsMessages.loginAccount)}
          >
            {account.email ? (
              <Button
                aria-label={t(accountSettingsMessages.copySignInAccount)}
                onClick={() => void copyEmail()}
                size="compact"
                tone="ghost"
              >
                <Icon
                  className={copiedEmail ? "text-app-success" : undefined}
                  icon={copiedEmail ? Tick02Icon : Copy01Icon}
                  size={14}
                />
                <span>
                  {copiedEmail
                    ? t(commonMessages.copied)
                    : t(commonMessages.copy)}
                </span>
              </Button>
            ) : null}
            <Button onClick={onChangeAccountClick} size="compact" tone="subtle">
              {t(accountSettingsMessages.changeAccount)}
            </Button>
          </SettingRow>
          <SettingRow label={t(accountSettingsMessages.password)}>
            <Button
              onClick={onChangePasswordClick}
              size="compact"
              tone="subtle"
            >
              {t(accountSettingsMessages.changePassword)}
            </Button>
          </SettingRow>
        </div>
      ) : null}

      <input
        accept="image/jpeg,image/png,image/webp"
        aria-label={t(accountSettingsMessages.profilePhotoFile)}
        className="sr-only"
        onChange={(event) => {
          void upload(event.target.files?.[0], true);
          event.target.value = "";
        }}
        ref={avatarInput}
        tabIndex={-1}
        type="file"
      />
      <input
        accept="image/jpeg,image/png,image/webp"
        aria-label={t(accountSettingsMessages.profileCoverFile)}
        className="sr-only"
        onChange={(event) => {
          void upload(event.target.files?.[0], false);
          event.target.value = "";
        }}
        ref={backgroundInput}
        tabIndex={-1}
        type="file"
      />
    </section>
  );
}

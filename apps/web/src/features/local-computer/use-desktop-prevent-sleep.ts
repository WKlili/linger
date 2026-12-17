import { useCallback, useEffect, useRef, useState } from "react";

// The desktop app's settings bridge (`window.lingerDesktop.settings`); absent
// in a browser and missing `preventSleep` in desktop builds that predate it.
export interface DesktopSettingsSnapshot {
  readonly preventSleep?: boolean;
  readonly closedLid?: "off" | "starting" | "active" | "failed";
}

export interface DesktopSettingsApi {
  get(): Promise<DesktopSettingsSnapshot>;
  set(patch: { preventSleep: boolean }): Promise<DesktopSettingsSnapshot>;
  onChange?(callback: (settings: DesktopSettingsSnapshot) => void): () => void;
}

const syncListenersByApi = new WeakMap<
  DesktopSettingsApi,
  Set<(value: DesktopSettingsSnapshot) => void>
>();

function desktopSettingsApi(): DesktopSettingsApi | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { settings?: DesktopSettingsApi } })
        .lingerDesktop?.settings;
}

function notifyLocalListeners(
  api: DesktopSettingsApi,
  value: DesktopSettingsSnapshot,
) {
  const listeners = syncListenersByApi.get(api);
  if (!listeners) return;
  for (const listener of listeners) listener(value);
}

/**
 * General, Phones and the tray share one desktop preference. A helper status
 * event can arrive before the older settings write response.
 */
export function useDesktopPreventSleep() {
  const [api] = useState(desktopSettingsApi);
  const [settings, setSettings] = useState<DesktopSettingsSnapshot>();
  const revision = useRef(0);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (typeof api?.get !== "function" || typeof api.set !== "function") return;
    let active = true;
    let receivedUpdate = false;
    const applyUpdate = (value: DesktopSettingsSnapshot) => {
      if (!active) return;
      receivedUpdate = true;
      revision.current++;
      setSettings(value);
      setFailed(false);
    };

    let listeners = syncListenersByApi.get(api);
    if (!listeners) {
      listeners = new Set();
      syncListenersByApi.set(api, listeners);
    }
    listeners.add(applyUpdate);

    void api
      .get()
      .then((next) => {
        if (
          active &&
          !receivedUpdate &&
          typeof next?.preventSleep === "boolean"
        ) {
          setSettings(next);
        }
      })
      .catch(() => undefined);

    const off =
      typeof api.onChange === "function"
        ? api.onChange((next) => {
            if (typeof next?.preventSleep === "boolean") {
              applyUpdate(next);
            }
          })
        : undefined;

    return () => {
      active = false;
      listeners.delete(applyUpdate);
      off?.();
    };
  }, [api]);

  const toggle = useCallback(
    (next: boolean) => {
      if (typeof api?.set !== "function") return;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      api
        .set({ preventSleep: next })
        .then((updated) => {
          if (revision.current !== before) return;
          notifyLocalListeners(
            api,
            typeof updated?.preventSleep === "boolean"
              ? updated
              : { preventSleep: next },
          );
        })
        .catch(() => setFailed(true))
        .finally(() => setSaving(false));
    },
    [api],
  );

  const available =
    settings?.preventSleep !== undefined && typeof api?.set === "function";

  return {
    available,
    failed,
    preventSleep: settings?.preventSleep ?? false,
    closedLid: settings?.closedLid,
    saving,
    toggle,
  };
}

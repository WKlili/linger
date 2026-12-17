import { useT } from "@/i18n/use-translation";

import { computersMessages } from "./computers.messages";
import { useDesktopPreventSleep } from "./use-desktop-prevent-sleep";

export function DesktopPreventSleep({ className }: { className?: string }) {
  const t = useT();
  const { available, closedLid, failed, preventSleep, saving, toggle } =
    useDesktopPreventSleep();

  if (!available) return null;

  const title = t(computersMessages.preventSleep);
  const hint =
    closedLid === "starting"
      ? computersMessages.closedLidStarting
      : closedLid === "active" || closedLid === "off"
        ? computersMessages.closedLidHint
        : computersMessages.preventSleepHint;

  return (
    <div className={className}>
      <label className="flex min-h-14 w-full cursor-pointer items-center gap-4 px-4 py-3 transition-colors duration-150 hover:bg-muted/45 motion-reduce:transition-none">
        <span className="min-w-0 flex-1 text-left">
          <span className="block text-sm font-medium text-foreground">
            {title}
          </span>
          <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
            {t(hint)}
          </span>
        </span>
        <input
          aria-label={title}
          checked={preventSleep}
          className="agent-connector-switch"
          disabled={saving}
          onChange={(event) => toggle(event.target.checked)}
          role="switch"
          type="checkbox"
        />
      </label>
      {failed || closedLid === "failed" ? (
        <p className="px-4 pb-3 text-xs text-app-danger" role="alert">
          {t(
            failed
              ? computersMessages.preventSleepFailed
              : preventSleep
                ? computersMessages.closedLidFailed
                : computersMessages.powerRestoreFailed,
          )}
        </p>
      ) : null}
    </div>
  );
}

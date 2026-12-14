import { RefreshIcon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import { filePreviewMessages as m } from "./file-preview.messages";

// Browsers and Node clamp setTimeout delays above the signed 32-bit max
// (2^31 - 1 ms ≈ 24.85 days) to 0/1 ms, which would immediately trigger expiry
// banners for long-lived preview links.
const MAX_TIMEOUT_MS = 2_147_483_647;

export function PreviewSessionExpiryNotice({
  expiresAt,
  onRefresh,
}: {
  expiresAt?: string;
  onRefresh: () => void;
}) {
  const t = useT();
  const [expiredAt, setExpiredAt] = useState<string>();

  useEffect(() => {
    if (!expiresAt) return;
    const deadline = Date.parse(expiresAt);
    if (!Number.isFinite(deadline)) return;

    let timer: number | undefined;
    let cancelled = false;

    const scheduleNext = () => {
      if (cancelled) return;
      const remaining = deadline - Date.now();
      const delay = Math.min(Math.max(0, remaining), MAX_TIMEOUT_MS);
      timer = window.setTimeout(() => {
        if (cancelled) return;
        if (Date.now() >= deadline) {
          setExpiredAt(expiresAt);
          return;
        }
        scheduleNext();
      }, delay);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [expiresAt]);

  if (!expiresAt || expiredAt !== expiresAt) return null;
  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 bg-app-surface px-3 py-2"
      role="status"
    >
      <p className="text-sm text-app-muted">{t(m.previewExpired)}</p>
      <Button onClick={onRefresh} size="compact" tone="secondary">
        <Icon icon={RefreshIcon} size={14} /> {t(m.refreshPreview)}
      </Button>
    </div>
  );
}

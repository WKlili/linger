import { Database01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { formatBytesCompact, formatInteger } from "./monitor-math";
import { localModelMonitorMessages as m } from "./monitor.messages";
import type { LocalModelTelemetryConversationCache } from "./monitor-types";

export interface ConversationCacheStripProps {
  readonly cache: LocalModelTelemetryConversationCache | null | undefined;
}

export function ConversationCacheStrip({ cache }: ConversationCacheStripProps) {
  const t = useT();
  if (!cache?.enabled) return null;

  const budgetBytes =
    cache.budget_mib != null && cache.budget_mib > 0
      ? cache.budget_mib * 1_024 * 1_024
      : null;

  return (
    <section
      aria-label={t(m.conversationCacheTitle)}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl bg-card px-4 py-3 text-xs shadow-outline sm:px-5"
    >
      <div className="flex items-center gap-2 font-medium text-foreground">
        <Icon
          className="text-muted-foreground"
          icon={Database01Icon}
          size={14}
        />
        <span>{t(m.conversationCacheTitle)}</span>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums text-muted-foreground">
        <span>
          {cache.slots != null && cache.slots > 0
            ? t(m.conversationCacheParkedSlots, {
                parked: formatInteger(cache.parked),
                slots: formatInteger(cache.slots),
              })
            : t(m.conversationCacheParked, {
                parked: formatInteger(cache.parked),
              })}
        </span>
        <span>
          {budgetBytes != null
            ? t(m.conversationCacheRam, {
                budget: formatBytesCompact(budgetBytes),
                used: formatBytesCompact(cache.bytes),
              })
            : t(m.conversationCacheRamOnly, {
                used: formatBytesCompact(cache.bytes),
              })}
        </span>
        <span>
          {t(m.conversationCacheStats, {
            evictions: formatInteger(cache.evictions),
            restores: formatInteger(cache.restores),
          })}
        </span>
      </div>
    </section>
  );
}

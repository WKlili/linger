import { Select, SelectItem } from "@/components/ui/select";
import type { TeamHubExternalConnectionWritePolicy } from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { connectorMessages as m } from "./connectors.messages";

const WRITE_POLICY_OPTIONS = [
  ["auto", m.writePolicyAuto],
  ["always_allow", m.writePolicyAlwaysAllow],
  ["always_ask", m.writePolicyAlwaysAsk],
] as const satisfies readonly (readonly [
  TeamHubExternalConnectionWritePolicy,
  Message<string>,
])[];

function isWritePolicy(
  value: string,
): value is TeamHubExternalConnectionWritePolicy {
  return WRITE_POLICY_OPTIONS.some(([policy]) => policy === value);
}

export interface WritePolicySelectProps {
  "aria-label": string;
  className?: string;
  disabled?: boolean;
  onChange: (policy: TeamHubExternalConnectionWritePolicy) => void;
  value: TeamHubExternalConnectionWritePolicy;
}

export function WritePolicySelect({
  "aria-label": ariaLabel,
  className,
  disabled = false,
  onChange,
  value,
}: WritePolicySelectProps) {
  const t = useT();
  return (
    <Select
      align="right"
      aria-label={ariaLabel}
      className={className}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== value && isWritePolicy(next)) onChange(next);
      }}
      value={value}
      variant="pill"
    >
      {WRITE_POLICY_OPTIONS.map(([policy, label]) => (
        <SelectItem key={policy} value={policy}>
          {t(label)}
        </SelectItem>
      ))}
    </Select>
  );
}

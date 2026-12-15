import type { components } from "@linger/wire-contracts/teamhub-public/types";

type Schemas = components["schemas"];

export type LocalModelTelemetryView = Schemas["LocalModelTelemetryView"];
export type LocalModelTelemetrySnapshot =
  Schemas["LocalModelTelemetrySnapshot"];
export type LocalModelTelemetryComputer =
  Schemas["LocalModelTelemetryComputer"];
export type LocalModelTelemetryEngineState =
  Schemas["LocalModelTelemetryEngineState"];
export type LocalModelTelemetryEngineKind =
  Schemas["LocalModelTelemetryEngineKind"];
export type LocalModelTelemetryActiveModel =
  Schemas["LocalModelTelemetryActiveModel"];
export type LocalModelTelemetryLoadedModel =
  Schemas["LocalModelTelemetryLoadedModel"];
export type LocalModelTelemetryLoadedModelRole =
  Schemas["LocalModelTelemetryLoadedModelRole"];
export type LocalModelTelemetrySpeed = Schemas["LocalModelTelemetrySpeed"];
export type LocalModelTelemetrySessionTotals =
  Schemas["LocalModelTelemetrySessionTotals"];
export type LocalModelTelemetryContextFill =
  Schemas["LocalModelTelemetryContextFill"];
export type LocalModelTelemetryHardware =
  Schemas["LocalModelTelemetryHardware"];
export type LocalModelTelemetryGpu = Schemas["LocalModelTelemetryGpu"];
export type LocalModelTelemetryPcie = Schemas["LocalModelTelemetryPcie"];
export type LocalModelTelemetryCpu = Schemas["LocalModelTelemetryCpu"];
export type LocalModelTelemetryMemory = Schemas["LocalModelTelemetryMemory"];
export type LocalModelTelemetryMemoryPressure =
  Schemas["LocalModelTelemetryMemoryPressure"];
export type LocalModelTelemetryDisk = Schemas["LocalModelTelemetryDisk"];
export type LocalModelTelemetryBottleneck =
  Schemas["LocalModelTelemetryBottleneck"];
export type LocalModelTelemetryBottleneckCode =
  Schemas["LocalModelTelemetryBottleneckCode"];
export type LocalModelTelemetryBottleneckSeverity =
  Schemas["LocalModelTelemetryBottleneckSeverity"];
export type LocalModelTelemetryHistory = Schemas["LocalModelTelemetryHistory"];
export type LocalModelTelemetryNumberSeries =
  Schemas["LocalModelTelemetryNumberSeries"];
export type LocalModelTelemetryRecentRequest =
  Schemas["LocalModelTelemetryRecentRequest"];
export type LocalModelTelemetryRequestStatus =
  Schemas["LocalModelTelemetryRequestStatus"];
export type LocalModelTelemetryRequestSourceKind =
  Schemas["LocalModelTelemetryRequestSourceKind"];
export type LocalModelTelemetryConversationCache =
  Schemas["LocalModelTelemetryConversationCache"];
export type LocalModelTelemetryProvenance =
  Schemas["LocalModelTelemetryProvenance"];
export type LocalModelTelemetryProvenanceBasis =
  Schemas["LocalModelTelemetryProvenanceBasis"];
export type LocalModelTelemetryErrorCode =
  Schemas["LocalModelTelemetryErrorCode"];

export type LocalModelTelemetryStreamStatusKind =
  | "offline"
  | "unsupported"
  | "unavailable";

// SSE event schemas live under x-sse-events rather than JSON responses, so
// openapi-typescript omits them from components["schemas"].
export interface LocalModelTelemetryStreamStatus {
  readonly code: LocalModelTelemetryErrorCode;
  readonly computer_id: string;
  readonly message: string;
  readonly status: LocalModelTelemetryStreamStatusKind;
}

export type MonitorStreamPhase =
  | "connecting"
  | "live"
  | "paused"
  | "offline"
  | "unsupported"
  | "forbidden"
  | "not_found"
  | "error";

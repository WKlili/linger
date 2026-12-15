import { defineMessages } from "@/i18n/messages";

/** Settings › Models › Monitor: live local model inference and hardware cockpit. */
export const localModelMonitorMessages = defineMessages("localModelMonitor", {
  // Navigation and header.
  backToModels: "Models",
  pageTitle: "Local Model Monitor",
  onDeviceBadge: "100% On-Device · Private",
  onDeviceTooltip:
    "Inference runs entirely on this computer. Zero prompt or token bytes leave the device.",
  pauseStream: "Pause",
  resumeStream: "Live 1 Hz",
  pausedBadge: "Paused",
  hiddenPausedBadge: "Paused (tab hidden)",
  sourcesButton: "Sources",
  sourcesTitle: "Telemetry provenance",
  sourcesDescription:
    "Live hardware and engine counters streamed at 1 Hz while this view is open.",
  closeSources: "Close provenance",

  // Live status pills.
  statusGenerating: "Generating · {speed} t/s",
  statusGeneratingActive: "Generating",
  statusReading: "Reading prompt · {percent}%",
  statusReadingActive: "Reading prompt",
  statusIdle: "Idle · Ready",
  statusUnloaded: "Unloaded",
  statusQueued: "Queued ({count})",
  statusConnecting: "Connecting…",
  statusPaused: "Paused",
  statusOffline: "Offline",
  statusUnsupported: "Update required",
  statusForbidden: "Access restricted",
  statusNotFound: "Not found",
  statusError: "Reconnecting…",

  // Live phase progress & bottleneck strip.
  phaseReadingPrompt: "Reading prompt",
  phaseThinking: "Thinking",
  phaseAnswering: "Answering",
  phaseToolCall: "Tool call",
  phaseQueued: "Queued",
  phaseTokensProgress: "{done} / {total} tokens",
  phaseTokensCount: "{tokens} tokens",
  phaseTokensSpeed: "{tokens} tokens · {speed} t/s",
  phaseQueuedCount: {
    one: "{count} request queued",
    other: "{count} requests queued",
  },
  manageModelsAction: "Manage models",
  openComputersAction: "Open Computers",

  // Localized deterministic bottleneck banner copy.
  bottleneckUnloaded:
    "Engine is unloaded; the next request will load the model.",
  bottleneckIdle: "Engine idle and ready.",
  bottleneckDetailSep: ", ",
  bottleneckDetailSwap: "{swap} GB swap",
  bottleneckDetailRam: "{pct}% RAM",
  bottleneckDetailCriticalOs: "critical OS pressure",
  bottleneckDetailWarnOs: "warn OS pressure",
  bottleneckSwapPressureCritical:
    "Memory pressure slowing inference ({cause}); close memory-heavy apps or lower concurrency.",
  bottleneckSwapPressureWarn:
    "Elevated memory pressure ({cause}); close memory-heavy apps or lower concurrency if speed drops.",
  bottleneckSwapPressureCriticalGeneric:
    "Severe memory pressure slowing inference; close memory-heavy apps or lower concurrency.",
  bottleneckSwapPressureWarnGeneric:
    "Elevated memory pressure; close memory-heavy apps or lower concurrency if speed drops.",
  bottleneckQueueWait: {
    one: "{count} request queued behind active work.",
    other: "{count} requests queued behind active work.",
  },
  bottleneckQueueWaitGeneric: "Requests queued behind active work.",
  bottleneckSsdColdExpertsWithGpu:
    "Cold experts streaming from SSD (disk read {disk} MB/s, GPU {gpu}%); warming cache will speed up replies.",
  bottleneckSsdColdExperts:
    "Cold experts streaming from SSD (disk read {disk} MB/s); warming cache will speed up replies.",
  bottleneckSsdColdExpertsGeneric:
    "Cold experts streaming from SSD; warming cache will speed up replies.",
  bottleneckColdPrefill:
    "Cold prefill ({read} / {total} tokens, {cachedPct}% cached); prefix cache will be reused on follow-up turns.",
  bottleneckColdPrefillGeneric:
    "Cold prefill in progress; prefix cache will be reused on follow-up turns.",
  bottleneckHealthyGeneratingSpeed: "Generating at {speed} t/s",
  bottleneckHealthyReadingSpeed: "Reading prompt at {speed} t/s",
  bottleneckHealthyGenerating: "Generating",
  bottleneckHealthyReading: "Reading prompt",
  bottleneckHealthyWithGpu: "{status} · GPU {gpu}%",

  // Hero: Model & Session Value card.
  cardModel: "Model",
  noActiveModelTitle: "No local model loaded",
  noActiveModelBody:
    "Start a local model in Models settings to watch live inference speed, KV cache reuse, and hardware load.",
  contextBadge: "{context}",
  rowDecodeAvg: "Decode avg",
  rowPrefillAvg: "Prefill avg",
  rowPerRequest: "Per request",
  rowPromptReused: "Prompt reused",
  rowSession: "Session",
  perRequestValue: "{prompt} in · {output} out",
  savedTimePill: "Saved ~{time}",
  sessionWithTime: "{since} · {requests}",
  sessionRequestCount: {
    one: "{count} request",
    other: "{count} requests",
  },
  averagesStartOnFirst: "Averages start on first request",
  privateSessionVolume: "{tokens} tokens · 100% local",
  coResidingLabel: "Co-residing in memory",
  roleLlm: "LLM",
  roleAsr: "ASR",
  roleTts: "TTS",
  roleEmbedding: "Embed",
  roleOther: "Model",

  // Hero: Speed card.
  cardSpeed: "Speed",
  readingSpeedMultiplier: "~{multiplier}× reading speed",
  chipBandwidthPill: "{percent}% chip BW",
  decodeNow: "Decode now",
  decodeAvg: "Decode avg",
  prefillThisRequest: "Prefill this request",
  prefillAvg: "Prefill avg",
  minMaxBounds: "min {min} · max {max}",
  sparklineWindow: "60s window",
  legendDecode: "Decode",
  legendPrefill: "Prefill",
  speedChartLabel: "Live decode and prefill throughput sparkline",
  unitTokPerSec: "t/s",

  // Adaptive hardware cards.
  hardwareSectionLabel: "Hardware telemetry",
  cardGpuLoad: "GPU load",
  cardVram: "VRAM",
  cardUnifiedGpuBudget: "Unified GPU Budget",
  cardPcie: "PCIe",
  cardMemoryBandwidth: "Memory Bandwidth",
  cardCpu: "CPU",
  cardDiskIo: "Disk I/O",
  cardGpuTemp: "GPU temp",
  cardPower: "Power",
  vramTotalUnit: "/ {total} GB",
  expertsCached: "{count} experts cached",
  expertsCachedWithHit: "{count} experts cached · {hit}% hit",
  unifiedMemoryBudgetSubtitle: "Unified memory budget",
  pcieGenValue: "Gen{gen}",
  pcieLanesOfMax: "x{width} of x{max}",
  pcieLanesOnly: "x{width}",
  pcieToGpu: "to GPU {throughput}",
  pcieLinkIdle: "Link idle",
  bandwidthPeakSubtitle: "{percent}% of {ceiling} GB/s chip peak",
  bandwidthFallbackSubtitle: "Unified memory bandwidth",
  cpuCoresThreads: "{cores} cores · {threads} threads",
  cpuThreadsOnly: "{threads} threads",
  diskWriteSubtitle: "write {throughput}",
  tempWorkingAvg: "working avg {temp} °C",
  tempCurrentSubtitle: "GPU die temperature",
  powerLimitAndAvg: "of {limit} W limit · avg {avg} W",
  powerLimitOnly: "of {limit} W limit",
  powerAvgOnly: "working avg {avg} W",
  powerDrawSubtitle: "Board power draw",
  sparklineForMetric: "{metric} 60-second sparkline",

  // Context fill card.
  cardContextFill: "Context fill",
  contextFillDonutLabel: "Context fill: {percent}% used ({used} of {total})",
  contextOfTotal: "{used} / {total}",
  contextCached: "Cached",
  contextReading: "Reading",
  contextAnswer: "Answer",
  contextFree: "Free",
  resourceExpertsInVram: "Experts in VRAM",
  resourceSystemRam: "System RAM",
  resourceSystemSwap: "System Swap",
  resourceWddmSpill: "WDDM Shared Spill",
  pressureWarn: "Warn",
  pressureCritical: "Critical",
  wddmSpillHint: "Shared RAM spill active",

  // Recent requests card.
  cardRecentRequests: "Recent requests",
  avgDecodePill: "Avg {speed} t/s",
  avgDecodeTooltip: "Prefill avg {prefill} t/s · {tokens} total tokens",
  showAllRequests: "Show all ({count})",
  showFewerRequests: "Show fewer",
  colTime: "Time",
  colStatus: "Status",
  colSource: "Source",
  colPrompt: "Prompt",
  colReused: "Reused",
  colOutput: "Output",
  colPrefill: "Prefill",
  colDecode: "Decode",
  colVramHit: "VRAM Hit",
  colDuration: "Duration",
  reqStatusStreaming: "Streaming",
  reqStatusReading: "Reading",
  reqStatusDone: "Done",
  reqStatusMaxTokens: "Max tokens",
  reqStatusStopped: "Stopped",
  reqStatusClosed: "Closed",
  reqStatusError: "Error",
  reqStatusTimeout: "Timeout",
  sourceKindAgent: "Agent",
  sourceKindVoice: "Voice",
  sourceKindModelInvoke: "Model invoke",
  sourceKindEngine: "Engine",
  requestsSummarySince:
    "Since {since} · {requests} · {prompt} prompt read ({reusedPct}% reused) · {output} written at {speed} t/s",
  requestsSummaryNoSince:
    "{requests} · {prompt} prompt read ({reusedPct}% reused) · {output} written at {speed} t/s",
  requestsEmptyTitle: "Waiting for requests",
  requestsEmptyBody:
    "Send a message to an Agent using a local model on this computer to watch live throughput, KV cache reuse, and hardware load.",

  // Conversation cache strip.
  conversationCacheTitle: "Conversation KV cache",
  conversationCacheParked: "{parked} parked",
  conversationCacheParkedSlots: "{parked} / {slots} slots parked",
  conversationCacheRam: "{used} / {budget} RAM",
  conversationCacheRamOnly: "{used} RAM",
  conversationCacheStats: "{restores} restores · {evictions} evictions",

  // Provenance domains & basis labels.
  provenanceEngine: "Engine",
  provenanceSpeed: "Speed",
  provenanceContextFill: "Context fill",
  provenanceGpu: "GPU",
  provenancePcie: "PCIe",
  provenanceCpu: "CPU",
  provenanceMemory: "Memory",
  provenanceDisk: "Disk I/O",
  provenanceRequests: "Requests",
  basisLive: "Live",
  basisMeasured: "Measured",
  basisEstimate: "Estimate",
  basisUnavailable: "Unavailable",

  // Non-live / recovery surfaces.
  noComputersTitle: "No computers connected",
  noComputersBody:
    "Connect a computer in Computers settings to monitor local model inference and hardware telemetry.",
  offlineTitle: "{computer} is offline",
  offlineBody:
    "Reconnect this computer to stream live 1 Hz model inference and hardware telemetry.",
  unsupportedTitle: "Update Linger Computer to enable live monitor",
  unsupportedBody:
    "{computer} is running an older daemon that does not support live local model telemetry (requires v0.80.0 or newer).",
  forbiddenTitle: "Monitor is only available to the computer's owner",
  forbiddenBody:
    "Only the person who connected {computer} can view its live model and hardware telemetry.",
  notFoundTitle: "Computer not found",
  notFoundBody:
    "{computer} is no longer connected to this workspace or you don't have access to it.",
  errorTitle: "Couldn't reach live telemetry on {computer}",
  errorBody:
    "The live telemetry stream was interrupted. Retry to reconnect immediately.",
  connectingTitle: "Connecting to {computer}…",
  connectingBody:
    "Opening an on-demand 1 Hz telemetry lease directly from the local inference engine and hardware probes.",
  retryAction: "Retry",
});

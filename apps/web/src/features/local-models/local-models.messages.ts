import { defineMessages } from "@/i18n/messages";

/** Settings › Models: a Computer's model source and its local model library. */
export const localModelsMessages = defineMessages("localModels", {
  // The page and its header.
  title: "Models",
  noComputersTitle: "No computers yet",
  noComputersBody:
    "Connect a computer in <link>Computers</link> to download and run models on it.",
  thisComputer: "this computer",
  computerPicker: "Computer",
  computerOffline: "{name} · Offline",
  computerSearchLabel: "Search computers",
  computerSearchPlaceholder: "Search computers…",
  computerSearchClear: "Clear computer search",
  computerStatusFilter: "Filter computers by status",
  computerFilterAll: "All",
  computerFilterOnline: "Online",
  computerFilterOffline: "Offline",
  computerGroupOnline: "Online",
  computerGroupOffline: "Offline",
  computerStatusOffline: "Offline",
  computerEmptyQuery: 'No computers match "{query}".',
  computerEmptyOnline: "No online computers.",
  computerEmptyOffline: "No offline computers.",
  computerClearFilters: "Clear filters",
  memoryFree: "{free} free",
  recheckMemory: "Recheck memory",
  downloadSourceModelscope: "ModelScope",
  downloadSourceHuggingface: "Hugging Face",
  downloadSourceCustom: "Custom",
  details: "Details",
  retrying: "Retrying…",
  switchingComputer:
    "Switching {computer}. This can take a few minutes the first time.",
  offlineByok:
    "<strong>{name} is offline.</strong> Reconnect it in <link>Computers</link> to test or change its model source.",
  offlineByokLastSeen:
    "<strong>{name} is offline (last seen {time}).</strong> Reconnect it in <link>Computers</link> to test or change its model source.",
  offlineLibrary:
    "<strong>{name} is offline.</strong> This is what it last reported. Reconnect it in <link>Computers</link> to manage its models.",
  offlineLibraryLastSeen:
    "<strong>{name} is offline (last seen {time}).</strong> This is what it last reported. Reconnect it in <link>Computers</link> to manage its models.",
  offlineReadOnly:
    "<strong>{name} is offline and managed by its owner.</strong> Showing its last report.",
  offlineReadOnlyLastSeen:
    "<strong>{name} is offline (last seen {time}) and managed by its owner.</strong> Showing its last report.",
  readOnlyNotice:
    "Only the person who connected {name} can download, start or remove its models.",
  openComputer: "Open {name}",
  openMyComputers: "Open my computers",
  loadFailedTitle: "Couldn't load the models of {name}",
  loadFailedTitleThisComputer: "Couldn't load the models of this computer",
  loadingModels: "Loading models",
  modelFailure: "{name}: {reason}",
  assignFailed: "Couldn't switch the Agent to this model. Try again.",
  assignBusy:
    "Couldn't switch {agents} to {model} while working. Switch once the current turn finishes.",
  assignFailedNamed: "Couldn't switch {agents} to {model}. Try again.",
  willSwitch: "Will switch {agents} to {model} once it starts.",
  noModelsTitle: "No local models available",
  noModelsBody: "{name} didn't list any models for this hardware yet.",
  /** Joins two full sentences shown as one notice. */
  sentences: "{first} {second}",
  /** Between the names of a list, such as the Agents that use a model. */
  listSeparator: ", ",

  // Sizes, counts and progress.
  gigabytes: "{value} GB",
  poolSystem: "System memory",
  poolUnified: "Unified memory",
  gpuIndex: "GPU {index}",
  gpuIndexNamed: "GPU {index} · {name}",
  placeSystem: "system memory",
  placeMemory: "memory",
  contextTokens: "{tokens} tokens",
  contextKiloTokens: "{thousands}K tokens",
  agentCount: { one: "{count} Agent", other: "{count} Agents" },
  secondsLeft: "{seconds}s left",
  minutesLeft: "{minutes}m left",
  hoursMinutesLeft: "{hours}h {minutes}m left",
  hoursLeft: "{hours}h left",
  percent: "{percent}%",
  perSecond: "{size}/s",

  // A model row.
  statusAvailable: "Not downloaded",
  statusNotEnoughMemory: "Not enough memory",
  statusDownloadFailed: "Download failed",
  blockedDisk: "Not enough disk space",
  blockedTooLarge: "Too large for this computer",
  blockedUnsupported: "Not supported",
  statusDownloading: "Downloading",
  statusFailed: "Failed to start",
  statusIdle: "Standby",
  statusLoaded: "Running",
  statusStopped: "Stopped",
  statusStoppedAutoStart: "Stopped · starts when needed",
  statusLoading: "Starting",
  statusUnavailable: "Can't download",
  endingCancel: "Cancelling",
  endingRemove: "Removing",
  endingUnload: "Stopping",
  endingDiscard: "Deleting",
  featured: "Featured",
  featuredSpotlightRegion: "Featured model: Inkling 2 Mini",
  featuredDismiss: "Dismiss featured model spotlight",
  featuredReadAnnouncement: "Read announcement",
  featuredNotInCatalog:
    "Not in this computer's catalog yet. Update Linger to get it.",
  recommended: "Recommended",
  sectionMyModels: "My Models",
  sectionModelMarket: "Model Market",
  sectionBlocked: "Not available on this computer ({count})",
  postureSlotCount: { one: "{count} slot", other: "{count} slots" },
  postureSummary: "{slots} · {context}",
  postureContext: "{thousands}K",
  degradedPostureDetail:
    "Running in low-memory mode ({effective} instead of {requested}) to fit current memory.",
  degradedPostureDetailSimple:
    "Running in low-memory mode to fit current memory.",
  tightMemoryIndicator: "Tight memory",
  tightMemoryDetail:
    "Running under tight memory — closing unused apps improves responsiveness.",
  tightMemoryHighDetail:
    "Running under high memory pressure — closing unused apps improves responsiveness.",
  actionDownload: "Download",
  actionLoad: "Start",
  actionResume: "Resume",
  actionLoadAnyway: "Start anyway",
  actionUnload: "Stop",
  downloadModel: "Download {name}",
  cancelModel: "Cancel {name}",
  resumeDownloadModel: "Resume download {name}",
  removeModel: "Remove {name}",
  retryModel: "Retry {name}",
  loadModel: "Start {name}",
  resumeModel: "Resume {name}",
  unloadModel: "Stop {name}",
  useModelNamed: "Use {name}",
  switchModel: "Switch",
  useModel: "Use",
  downloadProgress: "{name} download progress",
  detailsOf: "{name} details",
  removeFromComputer: "Remove from computer",
  discardDownload: "Discard download",

  // The details of a model and of a Computer.
  copyEndpointOf: "Copy {name} API address",
  copiedEndpointOf: "Copied {name} API address",
  copyEndpoint: "Copy API address",
  factParameters: "Parameters",
  factSystem: "System",
  factMemory: "Memory",
  factOnDisk: "On disk",
  factDownload: "Download",
  factContext: "Context",
  showApiAddress: "Show API address",
  agentAccessPreparing: "Getting this model ready for Agents…",
  agentAccessUnavailable: "Agents can't use this model right now.",
  factFreeDisk: "Free disk",
  poolInUse: "{pool}: {used} of {total} in use",
  otherApps: "Other apps",
  otherAppsSize: "Other apps · {size}",
  systemAndEngine: "System & engine",
  systemAndEngineSize: "System & engine · {size}",
  hardware: "Hardware",

  makeRoomTitleNamed: "Free up memory for {name}?",
  makeRoomUnloads: "This stops {names} ({size}).",
  makeRoomSwitchAgents: "Agents will use {model} once it starts.",
  notEnoughMemoryTitle: "Not enough memory",
  notEnoughMemoryBody:
    "{name} needs {need}; {free} is free. Close some apps and try again.",
  loadAnywayWarning: "Starting anyway may slow the computer down.",
  unloadAndLoad: "Stop and start",
  roomFreeNow:
    "Enough memory is free now ({free} available). Click Start to begin.",
  unloadTitle: "Stop {name}?",
  unloadRestartsFor: "It automatically starts again when an Agent uses it.",
  unloadDescription: "Frees up {size} of memory immediately.",
  removeTitle: "Remove {name}?",
  removeDescription: "Deletes its files and frees {size} of disk.",
  usedByAgents: "Agents that use it will need another model.",
  // Where the Agents of a Computer get their model.
  modeByok: "BYOK",
  modeLocal: "Local model",
  modeSubscription: "Subscription",
  sourceByok: "BYOK · {model}",
  sourceSubscription: "Subscription · {runtime}",
  byokExplanation:
    "Use your own OpenAI- or Anthropic-compatible endpoint with Pi.",
  switched: "Switched.",
  agentsNowUse: "Pi Agents now use {source}.",
  agentsNowUseAll: "Agents now use {source}.",
  agentsMoved: {
    one: "{count} Agent was moved.",
    other: "{count} Agents were moved.",
  },
  tasksEnded: {
    one: "{count} task was ended.",
    other: "{count} tasks were ended.",
  },
  terminateTitle: "End running tasks?",
  terminateDescription: {
    one: "{names} is working on tasks on {computer}. Switching Pi's model source ends them for good; to keep them, switch later.",
    other:
      "{names} are working on tasks on {computer}. Switching Pi's model source ends them for good; to keep them, switch later.",
  },
  terminateDescriptionAll: {
    one: "{names} is working on tasks on {computer}. Switching the model source ends them for good; to keep them, switch later.",
    other:
      "{names} are working on tasks on {computer}. Switching the model source ends them for good; to keep them, switch later.",
  },
  terminateDescriptionSome:
    "Some Pi Agents are working on tasks on {computer}. Switching now ends them for good; to keep them, switch later.",
  terminateDescriptionSomeAll:
    "Some Agents are working on tasks on {computer}. Switching now ends them for good; to keep them, switch later.",
  terminateConfirm: "Terminate tasks & Switch",
  modelSource: "Model source",
  inUse: "In use",
  byokUrl: "API URL",
  byokUrlInvalid: "Enter a full http(s) URL without query parameters.",
  byokShowSuggestions: "Show {label} suggestions",
  byokSuggestions: "{label} suggestions",
  keySavedHint: "Saved",
  apiKey: "API key",
  byokShowApiKey: "Show API key",
  byokMaskApiKey: "Mask API key",
  byokDiscardUnsavedTitle: "Discard unsaved changes?",
  byokDiscardUnsavedDescription:
    "You have unsaved changes. Leave this page and discard them?",
  byokDiscardChanges: "Discard",
  model: "Model",
  listModels: "List models",
  byokContextTokens: "{tokens}-token context",
  byokContextKilo: "{thousands}K context",
  byokTest: "Test",
  byokConnected: "Connected",
  byokCouldNotConnect: "Couldn't connect",
  saveAndSwitch: "Save & Switch to BYOK",

  // Why an action on a model or a read of the page failed.
  refusalOffline:
    "The computer is offline. Reconnect it in Computers, then try again.",
  refusalActionFailed: "The computer couldn't start this. Try again.",
  refusalUnconfirmed:
    "The computer didn't confirm in time. Its models below show what it's doing.",
  refusalForbidden:
    "Only the person who connected this computer can manage its models.",
  refusalDiskInsufficient:
    "There isn't enough free disk on the computer for this model.",
  refusalInvalidState:
    "The model changed on the computer. Check its status and try again.",
  refusalJobRunning:
    "The computer is still working on this model. Wait for it to finish.",
  refusalMemoryInsufficient:
    "The computer doesn't have enough memory for this model.",
  refusalNoRoom:
    "There isn't enough free memory to start it. Close memory-heavy apps or stop another model, then recheck memory.",
  refusalPlatformUnsupported: "This model doesn't run on this computer.",
  refusalGpuUnsupported:
    "This computer doesn't have a supported GPU for local models.",
  refusalGpuArchUnsupported:
    "This computer's NVIDIA GPU architecture isn't supported by this model's engine.",
  refusalDriverUpdateRequired:
    "Update the NVIDIA driver on this computer before downloading or starting local models.",
  refusalRuntimeDependencyMissing:
    "This computer is missing a system runtime library required for local models.",
  refusalModelUnknown: "The computer doesn't have this model anymore.",
  refusalServiceUnavailable:
    "Linger couldn't reach the computer right now. Try again.",
  refusalToolsUnavailable:
    "The local model tools on this computer aren't working.",
  refusalComputerNotFound:
    "This computer wasn't found. It may have been removed.",
  somethingWentWrong: "Something went wrong. Try again.",

  // Why the last load or download of a model failed.
  errorCancelled: "Starting was cancelled.",
  errorChecksumMismatch:
    "The downloaded files were damaged. Remove the model and download it again.",
  errorDiskInsufficient: "There wasn't enough free disk.",
  errorDownloadFailed: "The download didn't finish.",
  errorDriverUpdateRequired:
    "The NVIDIA driver on this computer is too old for the local model engine. Update the driver, then try again.",
  errorEngineStartFailed: "The model engine didn't start.",
  errorGatewayRegistrationFailed:
    "It started, but Agents couldn't be given access to it.",
  errorGpuUnsupported:
    "This computer doesn't have a supported GPU for local models.",
  errorGpuArchUnsupported:
    "This computer's NVIDIA GPU architecture isn't supported by this model's engine.",
  errorHealthCheckFailed: "The model started but didn't answer.",
  errorInvalidState: "The model was busy with another step.",
  errorJobRunning: "Another step was still running.",
  errorLoadNoRoom: "There wasn't enough free memory to start it.",
  errorLoadNoRoomShortfall:
    "Needs {shortfall} more free memory ({free} free, {need} minimum required).",
  errorLoadNoRoomShortfallOnly: "Needs {shortfall} more free memory to start.",
  errorMemoryInsufficient: "The computer doesn't have enough memory for it.",
  errorModelFilesMissing:
    "Its files are missing. Remove the model and download it again.",
  errorModelUnknown: "The computer doesn't know this model anymore.",
  errorNetworkUnavailable: "The computer couldn't reach the network.",
  errorOutOfMemory: "It ran out of memory while starting.",
  errorRuntimeDependencyMissing:
    "A required system runtime library is missing on this computer.",
  errorUnknownError: "Something went wrong on this computer. Try again.",
  errorGatewayHomeNotPrivate:
    "It started, but Agents couldn't be given access to it: a Linger folder on the computer belongs to another account.",
  errorGatewayHomeNotPrivatePath:
    "It started, but Agents couldn't be given access to it: the folder {path} belongs to another account. Quit Linger, rename that folder, then open Linger and start the model again.",
  noteNoRoomToLoad:
    "It downloaded, but there wasn't enough free {place} to start it. Start it when there is room.",
  standbyShortfallVramSizes:
    "Downloaded and not running — needs {need} of GPU memory (VRAM), {have} available. Free VRAM, then click Start.",
  standbyShortfallVram:
    "Downloaded and not running — not enough GPU memory (VRAM) right now. Free VRAM, then click Start.",
  standbyShortfallRamSizes:
    "Downloaded and not running — needs {need} of system memory (RAM), {have} available. Free memory, then click Start.",
  standbyShortfallRam:
    "Downloaded and not running — not enough system memory (RAM) right now. Free memory, then click Start.",
  standbyShortfallMemorySizes:
    "Downloaded and not running — needs {need} of memory, {have} available. Free memory, then click Start.",
  standbyShortfallMemoryNeedOnly:
    "Downloaded and not running — needs {need} of memory to start. Free memory, then click Start.",
  standbyShortfallMemory:
    "Downloaded and not running — not enough memory right now. Free memory, then click Start.",

  // Why a model can't be downloaded to this Computer.
  unavailableMemory: "This computer doesn't have enough memory for it.",
  unavailableMemoryReclaimable:
    "This computer doesn't have enough memory for it.",
  unavailableMemorySizes:
    "Needs {need} of memory; this computer has {have} for models.",
  unavailableMemorySizesReclaimable:
    "Needs {need} of memory; this computer has {have} for models.",
  unavailableVram:
    "This computer doesn't have enough GPU memory (VRAM) for it.",
  unavailableVramReclaimable:
    "This computer doesn't have enough GPU memory (VRAM) for it.",
  unavailableVramSizes:
    "Needs {need} of GPU memory (VRAM); this computer has {have} available.",
  unavailableVramSizesReclaimable:
    "Needs {need} of GPU memory (VRAM); this computer has {have} available.",
  unavailableSystemMemory:
    "This computer doesn't have enough system memory (RAM) for it.",
  unavailableSystemMemoryReclaimable:
    "This computer doesn't have enough system memory (RAM) for it.",
  unavailableSystemMemorySizes:
    "Needs {need} of system memory (RAM); this computer has {have} available.",
  unavailableSystemMemorySizesReclaimable:
    "Needs {need} of system memory (RAM); this computer has {have} available.",
  unavailableDisk: "There isn't enough free disk for it.",
  unavailableDiskSizes: "Needs {need} of disk; {have} is free.",
  unavailableGpuAmd:
    "AMD GPUs aren't supported for local models yet. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK on this computer instead.",
  unavailableGpuIntel:
    "Intel GPUs aren't supported for local models yet. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK on this computer instead.",
  unavailableGpuNone:
    "No supported GPU was detected on this computer. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK instead.",
  gpuFamilyMaxwell: "GTX 900 / Maxwell series",
  gpuFamilyPascal: "GTX 10 / Pascal series",
  gpuFamilyVolta: "Volta / RTX 20 series",
  gpuFamilyTuring: "RTX 20 series",
  gpuFamilyAmpere: "RTX 30 series",
  gpuFamilyAda: "RTX 40 series",
  gpuFamilyBlackwell: "RTX 50 series",
  unavailableGpuArchEngineDetectedRequiredFamily:
    "{engine} requires an NVIDIA {family} GPU (SM {required}+) or newer. Your GPU supports SM {detected}.",
  unavailableGpuArchEngineDetectedRequired:
    "{engine} requires an NVIDIA GPU with compute capability SM {required}+ or newer. Your GPU supports SM {detected}.",
  unavailableGpuArchEngineRequiredFamily:
    "{engine} requires an NVIDIA {family} GPU (SM {required}+) or newer.",
  unavailableGpuArchEngineRequired:
    "{engine} requires an NVIDIA GPU with compute capability SM {required}+ or newer.",
  unavailableGpuArchEngineGeneric:
    "{engine} isn't supported on this computer's NVIDIA GPU architecture.",
  unavailableGpuArchDetectedRequiredFamily:
    "This model requires an NVIDIA {family} GPU (SM {required}+) or newer. Your GPU supports SM {detected}.",
  unavailableGpuArchDetectedRequired:
    "This model requires an NVIDIA GPU with compute capability SM {required}+ or newer. Your GPU supports SM {detected}.",
  unavailableGpuArchRequiredFamily:
    "This model requires an NVIDIA {family} GPU (SM {required}+) or newer.",
  unavailableGpuArchRequired:
    "This model requires an NVIDIA GPU with compute capability SM {required}+ or newer.",
  unavailableGpuArchGeneric:
    "This computer's NVIDIA GPU architecture isn't supported for this model.",
  unavailableDriverUpdateVersions:
    "Update your NVIDIA driver: the current driver supports CUDA {detected}, but local models require CUDA {required} or newer.",
  unavailableDriverUpdateVersionsDriver:
    "Update your NVIDIA driver to {driver}+ (CUDA {required}). The current driver supports CUDA {detected} — only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineVersionsDriver:
    "{engine} requires NVIDIA driver {driver}+ (CUDA {required}). Your driver supports CUDA {detected} — only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineVersions:
    "{engine} requires an NVIDIA driver supporting CUDA {required} or newer. Your current driver supports CUDA {detected}.",
  unavailableDriverEngineRequiredDriver:
    "{engine} requires NVIDIA driver {driver}+ (CUDA {required}). Only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineRequiredOnly:
    "{engine} requires an NVIDIA driver supporting CUDA {required} or newer.",
  unavailableDriverUpdateRequiredOnly:
    "Update your NVIDIA driver: local models require CUDA {required} or newer.",
  unavailableDriverUpdateUnknown:
    "Update your NVIDIA driver to run local models on this computer.",
  updateDriverAction: "Update driver…",
  driverCheckAgain: "Check again",
  driverDialogTitle: "Update NVIDIA driver",
  driverDialogGpuLabel: "Graphics card",
  driverDialogCurrentLabel: "Current",
  driverDialogRequiredLabel: "Required",
  driverDialogCurrentDriverCuda: "Driver {driver} · CUDA {cuda}",
  driverDialogCurrentCudaOnly: "CUDA {cuda}",
  driverDialogCurrentUnknown: "Not detected",
  driverDialogRequiredDriverCuda: "Driver {driver}+ · CUDA {cuda}",
  driverDialogRequiredCudaOnly: "CUDA {cuda}+",
  driverDialogRequiredLatest: "Latest NVIDIA driver",
  driverDialogNoToolkitNote: "CUDA Toolkit isn't needed.",
  driverDialogInstallUpdate: "Install driver update",
  driverDialogDirectInstallHint:
    "Installs NVIDIA's signed driver; Windows asks for admin permission.",
  driverDialogDownloading: "Downloading NVIDIA driver {version}…",
  driverDialogDownloadingProgress:
    "Downloading NVIDIA driver {version}… {done} / {total} ({percent}%)",
  driverDialogVerifying: "Verifying NVIDIA digital signature for {version}…",
  driverDialogInstalling:
    "Installing NVIDIA driver {version}… Your screen may blink briefly.",
  driverDialogRebootRequired:
    "NVIDIA driver {version} installed. Restart Windows to finish — when you reopen Linger, your GPU will be rechecked automatically.",
  driverDialogInstallComplete:
    "NVIDIA driver {version} installed. Rechecking your GPU now…",
  driverDialogErrorUnsupportedGpu:
    "Automatic install supports GeForce RTX cards. Use NVIDIA App or Download from NVIDIA below.",
  driverDialogErrorLookupFailed:
    "Couldn't reach NVIDIA's driver lookup right now. Try again or use Download from NVIDIA.",
  driverDialogErrorVersionTooOld:
    "NVIDIA hasn't published a compatible automatic package for this CUDA requirement yet. Use Download from NVIDIA.",
  driverDialogErrorDownloadFailed:
    "The driver download was interrupted. Try again or use Download from NVIDIA.",
  driverDialogErrorSignatureInvalid:
    "The downloaded file failed NVIDIA digital signature verification and was deleted for safety. Use Download from NVIDIA.",
  driverDialogErrorUacCancelled:
    "Administrator permission was cancelled. Try again or update through NVIDIA App.",
  driverDialogErrorInstallFailed:
    "The NVIDIA installer didn't finish. Try again, or use NVIDIA App or Download from NVIDIA.",
  driverResumeBannerRegion: "NVIDIA driver update status",
  driverResumeRebootTitle: "Restart Windows to finish the NVIDIA driver update",
  driverResumeRebootBody:
    "NVIDIA driver {version} is installed. Restart Windows, then reopen Linger to unlock local models.",
  driverResumeReadyTitle: "NVIDIA driver {version} is ready",
  driverResumeReadyBody:
    "Your local models have been rechecked with the updated driver.",
  driverResumeReadyModelBody:
    "Your local models have been rechecked — {model} is ready to download.",
  driverResumeDownloadModel: "Download {model}",
  driverResumeDismiss: "Dismiss",
  driverDialogOpenNvidiaApp: "Open NVIDIA App",
  driverDialogOpenGfe: "Open GeForce Experience",
  driverDialogNvidiaAppSteps:
    "In {app}, open Drivers, download the latest driver, and choose Express Installation. Linger checks again when you return.",
  driverDialogDownloadOfficial: "Download from NVIDIA",
  driverDialogWindowsManualHint:
    "Choose your GPU on NVIDIA's download page, install the latest Game Ready or Studio driver, then return here.",
  driverDialogCopyGpu: "Copy GPU name",
  driverDialogLinuxHint:
    "Run this command in a terminal on {computer}, restart, then click Check again.",
  driverDialogLinuxUbuntuTab: "Ubuntu / Debian",
  driverDialogLinuxFedoraTab: "Fedora",
  driverDialogCopyCommand: "Copy command",
  driverDialogVerifyHint:
    "After restarting, confirm the CUDA version at the top right of",
  driverDialogReadGuide: "Read step-by-step guide",
  driverDialogReadyBanner:
    "Your NVIDIA driver now meets the requirement. You can download this model now.",
  driverDialogReadyUpgradeBanner:
    "Your NVIDIA driver now meets the requirement. You can upgrade this model's engine now.",
  driverDialogLaunchFailed:
    "Couldn't launch {app} automatically. Use Download from NVIDIA instead.",
  driverDialogCopyFailed: "Couldn't copy to clipboard.",
  unavailableMissingLibraries:
    "Install the missing system library ({libraries}) on this computer, then click Recheck memory.",
  unavailableGlibcVersions:
    "This system's glibc ({detected}) is older than the {required} required by the local model engine.",
  unavailableRuntimeDependency:
    "This computer is missing a system runtime library required by the local model engine.",
  unavailableGeneric: "This model isn't available on this computer right now.",

  // Host-level blockers and debug mode notices.
  hostBlockerRegion: "Local model requirements",
  hostBlockerGpuTitle: "Local models need an NVIDIA GPU or Apple Silicon Mac",
  hostBlockerGpuAmdBody:
    "This computer has an AMD GPU, which isn't supported for local models yet.",
  hostBlockerGpuIntelBody:
    "This computer has an Intel GPU, which isn't supported for local models yet.",
  hostBlockerGpuNoneBody: "No supported GPU was found on this computer.",
  hostBlockerGpuArchTitle: "GPU architecture isn't supported for local models",
  hostBlockerGpuArchDetectedRequiredFamilyBody:
    "Your NVIDIA GPU (SM {detected}) is older than the minimum required for local models ({family}, SM {required}+). Updating drivers won't enable this GPU.",
  hostBlockerGpuArchDetectedRequiredBody:
    "Your NVIDIA GPU (SM {detected}) is older than the minimum required for local models (SM {required}+). Updating drivers won't enable this GPU.",
  hostBlockerGpuArchRequiredFamilyBody:
    "Local models require an NVIDIA {family} GPU (SM {required}+) or newer. Updating drivers won't enable older GPUs.",
  hostBlockerGpuArchRequiredBody:
    "Local models require an NVIDIA GPU with compute capability SM {required}+ or newer. Updating drivers won't enable older GPUs.",
  hostBlockerGpuArchGenericBody:
    "This computer's NVIDIA GPU architecture is too old for managed local models. Updating drivers won't enable this GPU.",
  switchToByok: "Switch to BYOK",
  hostBlockerDriverTitle: "Update the NVIDIA driver to use local models",
  hostBlockerDriverBody:
    "The installed driver supports CUDA {detected}, while the local model engine requires CUDA {required} or newer.",
  hostBlockerDriverRequiredOnlyBody:
    "The local model engine needs an NVIDIA driver with CUDA {required} or newer.",
  hostBlockerDriverUnknownBody:
    "The installed NVIDIA driver is too old for the local model engine.",
  hostBlockerRuntimeTitle:
    "Install missing runtime dependencies to use local models",
  hostBlockerRuntimeLibrariesBody:
    "This computer is missing {libraries} (for example, libgomp1 on Ubuntu/Debian).",
  hostBlockerRuntimeGlibcBody:
    "This system has glibc {detected}, while the local model engine requires glibc {required} or newer.",
  hostBlockerRuntimeGenericBody:
    "This computer is missing a system library the local model engine needs.",
  debugBannerRegion: "Debug mode active",
  debugBannerTinyTitle: "Debug mode active (tiny)",
  debugBannerSimulateTitle: "Debug mode active (simulate)",
  debugBannerEnvBody:
    "LOCALMODELS_DEBUG is overriding the catalog. Unset it and restart Linger.",
  debugBannerConfigBody:
    "A debug config ({path}) is overriding the catalog. Run localmodels debug off or delete it.",
  debugBannerConfigBodyHidden:
    "A debug config on this computer is overriding the catalog. Turn off debug mode there.",

  // A Computer that reports no model library.
  libraryNotReportedTitle: "{computer} hasn't reported local models yet",
  libraryNotReportedBody:
    "It reports them once it connects with an up-to-date Linger app.",
  libraryToolFailedTitle: "Couldn't read the local models on {computer}",
  libraryToolFailedBody:
    "The local model tools on this computer didn't answer. Check that they're installed and working, then open this page again.",
  libraryToolNotInstalledTitle: "Local models aren't set up on {computer}",
  libraryToolNotInstalledBody:
    "Run Quick Install in the Linger desktop app on that computer to add them.",

  // Why a model-source switch, endpoint test or read failed.
  sourceAgentsWorking: "Agents on this computer are working on tasks.",
  sourceByokAuthFailed: "The endpoint rejected the API key.",
  sourceByokGatewayFailed: "The computer couldn't configure its BYOK profile.",
  sourceByokGatewayFailedDetail:
    "The computer couldn't configure its BYOK profile: {detail}",
  sourceByokInvalidConfig:
    "The computer can't use this endpoint. An HTTPS endpoint needs an API key; plain HTTP works only on this computer or your local network.",
  sourceByokNotFound:
    "Nothing answered at the endpoint's address, or it doesn't serve this model ID.",
  sourceByokUnreachable: "The computer couldn't reach the endpoint.",
  sourceByokUpstreamRejected: "The endpoint rejected the test request.",
  sourceNoRoom:
    "There isn't enough free memory on the computer to start that model. Close memory-heavy apps or stop another model, recheck memory, and try again.",
  sourceSwitchFailed: "The computer couldn't switch. Try again.",
  sourceForbidden:
    "Only the person who connected this computer can change its models.",
  sourceUnavailable:
    "This computer can't switch models. Update Linger on it, then try again.",
  sourceUnconfirmed:
    "The computer didn't answer in time. It may still be switching; check again in a minute.",
  sourceByokProbeUnconfirmed:
    "The computer didn't answer in time while checking the endpoint. Try again.",
  sourceRuntimeNotEnabled: "This AI runtime isn't set up on the computer.",
  sourceReadUnconfirmed: "The computer didn't answer in time. Try again.",
  sourceReadFailed:
    "Couldn't read how Agents on this computer get their model. Try again.",

  // Decoupled localmodels kit updates.
  kitUpdateBannerRegion: "Local models engine update",
  kitUpdateAvailableTitle: "New update available",
  kitUpdateAvailableSummaryFallback:
    "Faster local inference and runtime stability improvements.",
  kitUpdateActionUpdate: "Update",
  kitUpdateActionUpdating: "Updating…",
  kitUpdateActionCheck: "Check for updates",
  kitUpdateActionChecking: "Checking…",
  kitUpdateActionRetry: "Retry",
  kitUpdateActionDismiss: "Dismiss",
  kitUpdateIncompatibleTitle: "Engine update requires a newer Linger",
  kitUpdateIncompatibleBody:
    "Update Linger to {minVersion} or newer to install this update.",
  kitUpdateIncompatibleBodyGeneric:
    "Update Linger on this computer to install this update.",
  kitUpdateDownloadingTitle: "Downloading engine update…",
  kitUpdateDownloadProgress: "{downloaded} / {total}",
  kitUpdateVerifyingTitle: "Verifying engine update…",
  kitUpdateVerifyingBody: "Checking package integrity before activating.",
  kitUpdateWaitingForJobsTitle: "Waiting for active tasks to finish…",
  kitUpdateWaitingForJobsBody:
    "Running models stay active and switch automatically once idle.",
  kitUpdateActivatingTitle: "Activating updated engine…",
  kitUpdateActivatingBody:
    "Applying the updated runtime without restarting Linger.",
  kitUpdateRolledBackTitle:
    "Rolled back local models engine from {from} to {to}",
  kitUpdateRolledBackTitleGeneric:
    "Rolled back local models engine to the previous version",
  kitUpdateRolledBackBody:
    "The new engine did not pass the live health check, so Linger restored the previous version automatically.",
  kitUpdateManualRolledBackTitle:
    "Reverted local models engine from {from} to {to}",
  kitUpdateManualRolledBackTitleGeneric:
    "Reverted local models engine to the previous version",
  kitUpdateManualRolledBackBody:
    "Version {from} will be skipped until a newer release is available.",
  kitUpdateManualRolledBackBodyGeneric:
    "The previous local models engine version is now active.",
  kitUpdateFailedTitle: "Engine update failed",
  kitUpdateFailedBody:
    "The update could not finish on this computer. Try again.",
  kitStateIdle: "Ready",
  kitStateChecking: "Checking for updates…",
  kitStateUpToDate: "Up to date",
  kitStateAvailable: "Update {version} available",
  kitStateAvailableGeneric: "Update available",
  kitStateIncompatible: "Requires Linger {minVersion}+",
  kitStateIncompatibleGeneric: "Requires newer Linger",
  kitStateDownloading: "Downloading update…",
  kitStateVerifying: "Verifying update…",
  kitStateWaitingForJobs: "Waiting for active tasks…",
  kitStateActivating: "Activating update…",
  kitStateRolledBack: "Rolled back to {version}",
  kitStateRolledBackGeneric: "Rolled back",
  kitStateFailed: "Last update failed",
  kitStateDisabled: "Updates disabled",
  kitRefusalOffline:
    "This computer is offline. Reconnect it in Computers settings, then try again.",
  kitRefusalForbidden:
    "Only the person who connected this computer can update its local models engine.",
  kitRefusalUnsupported:
    "This computer does not support independent local models engine updates yet.",
  kitRefusalDisabled:
    "Local models engine updates are disabled on this computer.",
  kitRefusalInProgress:
    "Another local models engine update is already in progress.",
  kitRefusalNoRollbackTarget:
    "There is no previous local models engine version to roll back to.",
  kitRefusalFailed:
    "This computer couldn't start the engine update action. Try again.",
  kitRefusalUnconfirmed:
    "This computer didn't confirm in time. Check the status in a moment.",
  kitRefusalServiceUnavailable:
    "Linger couldn't reach this computer. Try again.",

  // In-place per-model inference engine upgrades.
  refusalEngineUpgradeUnsupported:
    "This computer's local models engine doesn't support in-place upgrades yet. Update the local models engine first.",
  refusalModelBusy:
    "This model is answering a request right now. Wait for the reply to finish or stop active tasks before upgrading.",
  refusalAgentHasActiveRuns:
    "Active Agent runs are using this model right now.",
  engineUpgradeHeading: "Engine update",
  engineUpgradeVersionTransition: "{installed} → {target}",
  engineUpgradeActionTo: "Upgrade to {version}",
  engineUpgradeActionGeneric: "Upgrade engine",
  engineUpgradeActionRestart: "Restart to update",
  engineUpgradeDownloadSize: "{size} download",
  engineUpgradeWeightsPreserved:
    "Model weights are preserved (no re-download).",
  engineUpgradeStagingTitle: "Downloading engine…",
  engineUpgradeStagingProgress: "{downloaded} / {total}",
  engineUpgradeStagingProgressSpeed: "{downloaded} / {total} · {speed}/s",
  engineUpgradeWaitingTitle: "Waiting for current reply to finish…",
  engineUpgradeRestartingTitle: "Restarting engine…",
  engineUpgradeRolledBackTitle:
    "Couldn't start {target}; reverted to {installed}.",
  engineUpgradeRolledBackTitleGeneric:
    "Couldn't start the new engine; reverted to the previous working engine.",
  engineUpgradeFailedTitle: "Engine upgrade couldn't finish.",
  engineUpgradeBlockedDriver:
    "Engine {version} requires a newer NVIDIA graphics driver on this computer.",
  engineUpgradeBlockedDriverGeneric:
    "The newer engine requires an updated NVIDIA graphics driver on this computer.",
  engineUpgradeBlockedPlatform:
    "This engine update isn't supported on this computer's platform.",
  engineUpgradeBlockedGpuArch:
    "Engine {version} requires a newer NVIDIA GPU architecture than this computer has.",
  engineUpgradeBlockedGpuArchGeneric:
    "The newer engine requires a newer NVIDIA GPU architecture than this computer has.",
  engineUpgradeBlockedGlibc:
    "This computer's system C library (glibc) is too old for the new engine.",
  engineUpgradeBlockedHostLibrary:
    "This computer is missing a required system runtime library for the new engine.",
  engineUpgradeBlockedDisk:
    "Free up disk space on this computer before upgrading this engine.",
  engineUpgradeBlockedRetired:
    "This model is retired and can no longer receive engine upgrades.",
  engineUpgradeBlockedWeightsChanged:
    "This update requires updated model weights; remove and re-download the model to switch.",
  engineUpgradeBlockedGeneric:
    "This engine update can't be installed on this computer right now.",
  upgradeEngineDialogTitle: "Upgrade engine for {name}?",
  upgradeEngineDialogBusyTitle: "{name} is currently answering a reply",
  upgradeEngineDialogRestartNote:
    "The model will restart briefly to switch to the updated engine. Model weights are preserved (no re-download).",
  upgradeEngineDialogAffected: {
    one: "Used by {names}. It will briefly reconnect during restart.",
    other: "Used by {names}. They will briefly reconnect during restart.",
  },
  upgradeEngineDialogBusyAgents: {
    one: "{names} is currently replying with this model. Choose whether to upgrade after the reply finishes or stop active tasks now.",
    other:
      "{names} are currently replying with this model. Choose whether to upgrade after their replies finish or stop active tasks now.",
  },
  upgradeEngineDialogBusyGeneric:
    "This model is currently answering an active request. Choose whether to upgrade after the reply finishes or stop active tasks now.",
  upgradeEngineDialogNoDownload: "Engine already staged — no download needed.",
  upgradeEngineConfirmAfterReply: "Upgrade after current reply",
  upgradeEngineConfirmForceNow: "Stop active tasks & upgrade now",

  // What freeing memory other apps hold would unlock.
});

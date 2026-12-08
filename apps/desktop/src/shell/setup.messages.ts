import { defineMessages } from "@linger/service-kit/messages";

// The setup window (setup.html): installing Linger on this computer or
// connecting it to a team server, then the permissions it asks for.
export const setupMessages = defineMessages("setup", {
  pageTitle: "Set Up Linger",

  // The two-step welcome: a source, then its settings.
  welcomeTitle: "Welcome to Linger",
  chooseTitle: "Create your first agent",
  gettingReady: "Getting ready",
  sourceLocalAbout: "Running AI models on this device",
  sourceLocalAboutModel: "{model} · On this computer",
  sourceLocalAboutModelEngine: "{model} · {engine} · On this computer",
  checkingComputer: "Checking this computer…",
  sourceByok: "Model API key",
  sourceByokAbout: "Connect with your own model API key",
  sourceSubAbout: "Use your existing AI subscription",
  settingsLeadLocal: "Downloaded once and run privately on this device.",
  settingsLeadByok: "Your key stays on this device and powers your agent.",
  settingsLeadSub: "Connect an AI tool on this device to power your agent.",
  profileTitle: "What should we call you?",
  profileLead: "This name appears in your workspace.",
  profileNameLabel: "Your name",
  profileNamePlaceholder: "Enter your name",
  profileNameTooLong: "Keep your name under 120 bytes.",
  profileUploadAvatar: "Upload profile photo",
  profileAvatarTypeUnsupported: "Choose a JPEG, PNG, or WebP image.",
  profileAvatarTooLarge: "Choose an image under 5 MB.",
  profileAvatarUnreadable: "Could not read that image.",
  profileAvatarTooDetailed:
    "That image is too large after compression. Try a smaller one.",
  onHold: "Temporarily unavailable",
  localMetaBehind: "Downloading · {percent}%",
  localMetaBehindResume: "Downloading on",
  runtimesLabel: "Subscription runtimes",
  rtChecking: "Checking…",
  rtInstalledNotSignedIn: "Not connected",
  rtConnect: "Connect",
  rtConnected: "Connected",
  rtInstalling: "Preparing…",
  rtSigningIn: "Authorizing…",
  rtConnectFailed: "Couldn't connect",
  inYourBrowser: "In your browser",
  waitingForCode: "Waiting for the code",
  enterCode: "Enter code",
  installingRuntime: "Preparing {runtime}",
  planSignInFirst: "Connect at least one to continue",
  planBoth: "{first} is the default",
  planWaitRuntime: "Waiting for {runtime}…",
  continueSetup: "Continue setup",
  modelBehind: "Local model {percent}%",
  modelBehindResume: "Local model · downloading on",
  modelSource: "Model source",
  localModel: "Local model",
  // The local model card and the model picker.
  changeModel: "Change",
  quality: "Quality",
  speed: "Speed",
  speedEstimate: "Speed · est.",
  context: "Context",
  contextKiloTokens: "{thousands}K",
  memory: "Memory",
  memoryVram: "VRAM",
  memorySystemRam: "System RAM",
  memOf: "{used} of {total}",
  memHybridSplit: "{vram} VRAM · {ram} / {totalRam} RAM",
  memSystemComputer: "System & apps",
  memFree: "Free",
  recommended: "Recommended",
  quantFidelityNearLossless: "Near-lossless",
  quantFidelityHighFidelityCompact: "High-fidelity compact",
  quantFidelityBalanced: "Balanced",
  quantFidelityCompact: "Compact",
  quantFidelityUltraCompact: "Ultra-compact",
  quantFidelityWithQuant: "{fidelity} · {quant}",
  enginePolystrataHint:
    "PolyStrata engine: hybrid GPU + RAM offload, faster decoding and long-prompt prefill, and prefix KV caching.",
  baselineSavingsVram:
    "Saves {download} download · {memory} VRAM vs {reference}",
  baselineSavingsMemory:
    "Saves {download} download · {memory} memory vs {reference}",
  baselineSavingsDownload: "Saves {download} download vs {reference}",
  baselineSavingsVramOnly: "Saves {memory} VRAM vs {reference}",
  baselineSavingsMemoryOnly: "Saves {memory} memory vs {reference}",
  pickerBuilds: {
    one: "{count} build",
    other: "{count} builds",
  },
  qualityEveryday: "Everyday",
  qualityCapable: "Capable",
  qualityFrontier: "Near frontier",
  qualityCutting: "Frontier",
  pickerTitleComputer: "Models for this computer",
  needsComputer: "Needs {size} GB of memory",
  needsFreeMemory: "Needs more free memory now",
  needsGpuArchFamily: "Needs {family} (SM {required}+)",
  needsGpuArchSm: "Needs SM {required}+",
  needsGpuArch: "GPU architecture unsupported",
  needsDriverUpdate: "Driver update needed",
  needsGpuUnsupported: "GPU not supported",
  needsDiskSpace: "Needs more disk space",
  needsRuntimeLibrary: "Missing runtime library",
  needsPlatformUnsupported: "Not for this computer",
  gpuFamilyMaxwell: "GTX 900 / Maxwell series",
  gpuFamilyPascal: "GTX 10 / Pascal series",
  gpuFamilyVolta: "Volta / RTX 20 series",
  gpuFamilyTuring: "RTX 20 series",
  gpuFamilyAmpere: "RTX 30 series",
  gpuFamilyAda: "RTX 40 series",
  gpuFamilyBlackwell: "RTX 50 series",
  bestFit: "Best fit",
  fastest: "Fastest",
  checkingModel: "Checking it fits this computer…",
  modelNoMemory: "Needs {needed} of free memory.",
  modelNoDisk: "Needs {needed} of disk space; {free} is free.",
  modelGpuArchUnsupported:
    "This model's engine requires a newer NVIDIA GPU architecture. Pick a compatible model instead.",
  modelCantPlan: "This model can't be set up here. Pick another.",
  modelPortsInUse:
    "Some local ports that local models need are in use. Close the programs using them, then pick this model again.",
  modelPortCheckFailed:
    "Couldn't check whether the ports local models need are free. Wait a moment, then pick this model again.",
  subscription: "Subscription",
  installLocation: "Workspace folder",
  changeLocation: "Change…",
  resetLocation: "Reset",
  locationSpaceLow: "Needs {needed} GB free; this disk has {free} GB.",
  locationNotLocal: "Choose a folder on this computer.",
  locationNotFound: "This folder can't be found.",
  locationNotWritable: "Linger can't write to this folder. Choose another one.",
  install: "Set up workspace",
  getStarted: "Get Started",
  checkAgain: "Check again",
  cannotCheck: "Couldn't check this computer.",
  apiKey: "API key",
  checkingByok: "Checking…",
  localNotAvailable: "Not available here",

  // Download progress.

  // Why a local model is not offered, in the page's words for each reason
  // code of the localmodels tool.
  memoryCounts: " ({free} free, {needed} needed)",
  reasonGpuMemory:
    "Other programs are using GPU memory{counts}. Close apps using the GPU.",
  reasonGpuMemoryOf:
    "Other programs are using GPU {gpu}'s memory{counts}. Close apps using the GPU.",
  reasonFreeMemory: "Not enough free memory{counts}. Close other apps.",
  reasonFreeMemoryModel:
    "Not enough free memory ({model} needs {needed}, {free} available). Close other apps and try again.",
  reasonGpuSharing: "Another app is using the GPU.",
  reasonGpuOwnership:
    "Couldn't check which apps are using the GPU. Close GPU apps.",
  reasonGatewayPortInUse:
    "Another program is using the local model gateway port.",
  reasonPortCheckFailed:
    "Couldn't check whether the ports local models need are free.",
  reasonPortsInUse:
    "Some local ports that local models need are in use. Close the programs using them, then choose Check again.",
  reasonHarnessUnavailable:
    "The Pi runtime required for local models isn't ready right now. Check your connection or permissions.",
  reasonFacts: "Linger couldn't read this computer's memory, disk or GPU.",
  reasonCudaUpdate:
    "Your NVIDIA driver supports CUDA {has}, but local models require CUDA {needs} or newer. Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
  reasonCudaUpdateDriver:
    "Your NVIDIA driver supports CUDA {has}, but local models require NVIDIA driver {driver}+ (CUDA {needs}). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
  reasonCudaTooOldNeeds:
    "Your NVIDIA driver is too old for local models (requires CUDA {needs} or newer). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
  reasonCudaTooOldDriver:
    "Your NVIDIA driver is too old for local models (requires NVIDIA driver {driver}+ / CUDA {needs}). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
  reasonCudaTooOld:
    "Your NVIDIA driver is too old for local models. Update your NVIDIA graphics driver, then choose Check again.",
  installDriverUpdate: "Install driver update",
  openNvidiaApp: "Open NVIDIA App",
  openGeForceExperience: "Open GeForce Experience",
  downloadNvidiaDriver: "Download NVIDIA driver",
  driverUpdateGuide: "Upgrade guide",
  driverDownloading: "Downloading NVIDIA driver {version}…",
  driverDownloadingSize:
    "Downloading NVIDIA driver {version}… {done} of {total}",
  driverVerifying: "Verifying NVIDIA digital signature for {version}…",
  driverInstalling:
    "Installing NVIDIA driver {version}… Your screen may blink briefly.",
  driverRebootRequired:
    "NVIDIA driver {version} installed. Restart Windows to finish, then reopen Linger.",
  driverInstallComplete:
    "NVIDIA driver {version} installed. Rechecking your computer…",
  driverUacCancelled:
    "Administrator permission was cancelled. Try again or update through NVIDIA App.",
  driverSignatureInvalid:
    "Downloaded installer failed NVIDIA signature verification and was deleted.",
  driverUnsupportedGpu:
    "Automatic install supports GeForce RTX cards. Use NVIDIA App or the official NVIDIA download instead.",
  driverInstallFailed:
    "Automatic driver update didn't finish. Use NVIDIA App or download directly from NVIDIA.",
  reasonCudaUnknownNeeds:
    "Linger couldn't read the CUDA version from your NVIDIA driver (requires CUDA {needs} or newer). Update or reinstall your NVIDIA driver, then choose Check again.",
  reasonCudaUnknown:
    "Linger couldn't read the CUDA version from your NVIDIA driver. Update or reinstall your NVIDIA driver, then choose Check again.",
  reasonUnsupported: "Local models don't run on this system.",
  reasonGpuUnsupportedAmd:
    "AMD GPUs aren't supported for managed local models yet (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
  reasonGpuUnsupportedIntel:
    "Intel GPUs aren't supported for managed local models yet (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
  reasonGpuUnsupported:
    "No supported GPU was detected for managed local models (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
  reasonGpuArchUnsupportedDetectedRequiredFamily:
    "Your NVIDIA GPU (SM {detected}) is older than the minimum required for managed local models ({family}, SM {required}+). Updating drivers won't enable this GPU. Use a model API key (including an existing local server) or Subscription instead.",
  reasonGpuArchUnsupportedDetectedRequired:
    "Your NVIDIA GPU (SM {detected}) is older than the minimum required for managed local models (SM {required}+). Updating drivers won't enable this GPU. Use a model API key (including an existing local server) or Subscription instead.",
  reasonGpuArchUnsupportedRequiredFamily:
    "Managed local models require an NVIDIA {family} GPU (SM {required}+) or newer. Updating drivers won't enable older GPUs. Use a model API key (including an existing local server) or Subscription instead.",
  reasonGpuArchUnsupportedRequired:
    "Managed local models require an NVIDIA GPU with compute capability SM {required}+ or newer. Updating drivers won't enable older GPUs. Use a model API key (including an existing local server) or Subscription instead.",
  reasonGpuArchUnsupported:
    "Your NVIDIA GPU architecture isn't supported for managed local models. Updating drivers won't enable this GPU. Use a model API key (including an existing local server) or Subscription instead.",
  reasonPlanHeld: "Another app is using the memory it needs. Quit it.",
  reasonPlanUnavailable: "No local model fits this computer.",
  reasonHeld: "Not enough free memory. Close other apps.",
  reasonHeldGeneric: "Temporarily blocked on this computer.",
  reasonUnavailable: "This computer can't run a local model now.",

  // BYOK fields.
  provider: "Provider",
  providerZhipu: "Zhipu GLM",
  providerVolcano: "Volcano Engine Ark",
  providerCustom: "Custom compatible endpoint…",
  advancedOptions: "Advanced options",
  pathMostProviders: "Most providers",
  pathZhipu: "Zhipu GLM (base https://open.bigmodel.cn)",
  pathVolcano: "Volcano Engine Ark",
  pathNone: "No path. The base URL already has it.",
  endpointNone: "No endpoint. The base URL is the full address.",
  noAnswer: "Linger did not answer.",
  showSuggestions: "Show {field} suggestions",
  baseUrl: "Base URL",
  baseUrlPlaceholder: "Base URL (https://…)",
  apiKeyPlaceholder: "API key (stored privately on this computer)",
  listModels: "List models",
  listingModels: "Listing models",
  test: "Test",
  testing: "Testing…",
  path: "Path",
  pathHeading: "Path · optional",
  endpoint: "Endpoint",
  endpointHeading: "Endpoint · optional",
  defaultTag: "Default",
  runtimeDefault: "{runtime} default",
  model: "Model",
  modelPlaceholder: "Model ID (e.g. gpt-5.4 or claude-sonnet-4-6)",
  byokModelId: "Model ID",
  byokModelPlaceholder: "e.g. gpt-5.4",
  showKey: "Show key",
  hideKey: "Hide key",
  modelsHint:
    "Use the refresh button to list the endpoint's models, or type an ID.",
  listingFrom: "Listing models from <url>{url}</url>…",
  modelsFrom: {
    one: "{count} model from <url>{url}</url>",
    other: "{count} models from <url>{url}</url>",
  },
  contextSize: "{size} context",
  connected: "Connected",
  couldNotConnect: "Couldn't connect",
  byokUnreachable: "Couldn't reach this URL.",
  byokKeyRefused: "This API key was refused.",
  byokModelMissing: "This model wasn't found at this URL.",
  byokRejected: "The endpoint refused the test request.",
  dismiss: "Dismiss",
  invalidParts: "Path and endpoint must be empty or a path such as /v1.",
  greyDefaults: "Grey values are defaults. Path and endpoint are optional.",
  sendsTo: "Sends {format} requests to <url>{url}</url>",
  sendsToRuntime:
    "Sends {format} (the {runtime} format) requests to <url>{url}</url>",

  // Installing.
  installingTitle: "Setting up your workspace",
  installingLead:
    "Starting local services and preparing your first agent on this device.",
  installStopped: "Setup stopped",
  startingLinger: "Starting Linger",
  preparingUpdate: "Updating Linger…",
  preparingStart: "Starting Linger…",
  stepPrepare: "Starting local services",
  stepDownload: "Preparing workspace components",
  stepServices: "Configuring your workspace",
  stepModel: "Downloading the local model",
  stepModelNamed: "Downloading {model}",
  // What else the install fetches, named by the installer's progress tag.
  stepEngine: "Downloading the inference engine",
  stepEngineNamed: "Downloading {engine} engine",
  stepGateway: "Downloading the model gateway",
  stepKit: "Downloading the model tools",
  stepDependency: "Downloading components",
  stepRuntime: "Downloading the AI runtime",
  stepRuntimeNamed: "Downloading the {runtime} runtime",
  stepWorkspace: "Initializing local data",
  stepSignIn: "Connecting {runtime}…",
  stepSignInRuntime: "Connecting…",
  stepConnect: "Connecting this device",
  stepAgents: "Creating your first agent",
  waitingRuntime: "Checking the AI runtime…",
  lineAlmost: "Almost there",
  useMeanwhile: "Use Subscription or a model API key meanwhile",
  // The two cards beside the install scene's orb: Linger runs locally,
  // and it is your own agent.
  agentLocal: "Local",
  agentLocalAbout: "Runs on your computer",
  agentPersonal: "Personal agent",
  agentPersonalAbout: "Works just for you",
  runtimeLookupTimedOut: "Checking the AI runtime took too long.",
  runtimeLookupUnreachable: "Lost the connection to the installer.",
  installerUnreachable: "Couldn't reconnect to the installation.",
  localModelGpuMemory:
    "The graphics card doesn't have enough free memory for this local model. Close programs that use the GPU, then go back and try again, or choose another AI runtime.",
  localModelGpuMemoryCounts:
    "The graphics card doesn't have enough free memory for this local model ({free} free, {needed} needed). Close programs that use the GPU, then go back and try again, or choose another AI runtime.",
  backToChoices: "Back to choices",
  reportIssue: "Report issue",
  showLogs: "Show Logs",
  savedDiagnostics: "Saved {file}. Send it to Linger support.",
  back: "Back",
  tryAgain: "Try Again",

  // The AI runtime's authorization.
  signInTo: "Authorize {runtime}",
  signInLeadPi:
    "Pi is managed by Linger for local models and model API keys. Configure a model API key below to continue.",
  signInLeadCodex:
    "Your agents run on Codex. Authorize it with your ChatGPT account to continue.",
  signInLeadClaude:
    "Your agents run on Claude Code. Authorize it with your Claude account to continue.",
  signInLeadAntigravity:
    "Your agents run on Antigravity. Authorize it with your Google account to continue.",
  signInWaiting: "Waiting for authorization in your browser…",
  signInContinues: "Linger continues automatically once authorized.",
  deviceCode: "Enter this code on the authorization page:",
  deviceCodeSetting:
    "Turn on device code sign-in for Codex in ChatGPT first: Settings → Security.",
  copyCode: "Copy code",
  signInLink: "Authorization link",
  openInBrowser: "Open in browser",
  copyLink: "Copy link",
  browserFailed:
    "Linger couldn't open a browser. Copy the link and open it in a browser on this computer.",
  browserFailedDevice:
    "Linger couldn't open a browser. Copy the link and open it in any browser, on this computer or another device.",
  useDeviceCode: "Use a code on another device",
  useBrowserHere: "Use the browser on this computer",
  signInFailed: "Authorization didn't finish.",
  signInTimedOut: "Authorization timed out. Try again for a new link.",
  signInEnded:
    "Authorization ended before finishing. Try again, or choose another option below.",
  signInUnavailable:
    "This tool can't be connected from here. Use another tool or a model API key.",
  authorize: "Authorize",
  retry: "Retry",
  otherRuntime: "Use a different Harness",
  byokInstead: "Use model API key instead",
  continueWithByok: "Continue with model API key",
  cancel: "Cancel",
  havingTrouble: "Having trouble?",
  signInHelpCode: "If the authorization page shows a code, paste it here.",
  pastedCode: "Code from the authorization page",
  pasteCode: "Paste the code",
  continue: "Continue",

  // Sending diagnostics.
  filesToSend: "Files to send",
  reportId: "Report ID",
  sendPreparing: "Preparing diagnostics",
  sendConfirm: "Send diagnostics to {host}?",
  sendSending: "Sending diagnostics",
  sendSent: "Diagnostics sent",
  sendFailed: "Couldn't send diagnostics",
  sendCollecting: "Collecting logs and settings…",
  sendConfirmLead: {
    one: "{count} file, {size}: logs and settings of this app and of Linger on this computer. Passwords, tokens, keys and your home folder path are removed first; credential files and your data are never included. Only the people who run {host} can read the report.",
    other:
      "{count} files, {size}: logs and settings of this app and of Linger on this computer. Passwords, tokens, keys and your home folder path are removed first; credential files and your data are never included. Only the people who run {host} can read the report.",
  },
  sendUploading: "Uploading to {host}… {percent}%",
  sendSentLead:
    "Give this report ID to Linger support so they can find your report.",
  saveInstead: "Save to Downloads",
  send: "Send",
  copyReportId: "Copy Report ID",
  copied: "Copied",
  done: "Done",
  close: "Close",

  // Ready.
  readyTitle: "Linger is ready",
  computerConnected: "This computer is connected",
  legacyNote:
    "Your data from the earlier Simplex app can't be upgraded to Linger, so this is a fresh workspace. The earlier data was moved, not deleted, to {folder}.",
  openLinger: "Open Linger",

  // Connecting to a team server.
  stepOf: "Step {step} of {total}",
  serverTitle: "Where is your team's Linger?",
  serverLead: "Enter the address your team uses for Linger.",
  serverAddress: "Server address",
  serverHint: "Ask your admin if you're not sure.",
  signInTitle: "Sign in to your account",
  signInLead:
    "Linger opens in its own window. Sign in there, and this window moves on by itself.",
  account: "Account",
  signedIn: "Signed in",
  waiting: "Waiting…",
  notSignedIn: "Not signed in",
  openSignIn: "Open Sign-in",
  connectTitle: "Connect this computer",
  connectLead:
    "Your workspace will see this computer and can send it tasks. You can disconnect it at any time.",
  connect: "Connect",
  connecting: "Connecting…",

  // Permissions. The tray icon sits in the menu bar on macOS and in the
  // system tray elsewhere, so those sentences come in both.
  permissionsTitle: "A few permissions",
  changeLaterMenuBar:
    "Change these later from the menu bar or in your system settings.",
  changeLaterTray:
    "Change these later from the system tray or in your system settings.",
  notifications: "Notifications",
  notificationsHint: "Know when a task finishes or needs you.",
  allowNotifications: "Allow Notifications",
  testSent: "Test Sent",
  folders: "Folders",
  foldersHint: "Folders tasks may read and change.",
  addFolder: "Add Folder…",
  fullDiskAccess: "Full Disk Access",
  fullDiskAbout: "Recommended. Covers every folder, no prompts.",
  fullDiskMissing: "Off. Protected folders prompt the first time.",
  userFolders: "Downloads, Documents, Desktop",
  userFoldersAbout: "Lets tasks read these folders.",
  userFoldersMissing: "Not allowed. Tasks can't read these folders.",
  automation: "Control other apps",
  automationAbout: "Lets tasks drive apps like your browser.",
  automationMissing: "Not allowed. Tasks can't control other apps.",
  allowed: "Allowed",
  openSettings: "Open Settings",
  allow: "Allow…",
  preventSleep: "Prevent sleep",
  preventSleepHint: "Keep this computer awake for incoming tasks.",
  openAtLogin: "Open at login",
  openAtLoginMenuBar: "Start in the menu bar when you log in.",
  openAtLoginTray: "Start in the system tray when you log in.",
  startUsing: "Start Using Linger",
});

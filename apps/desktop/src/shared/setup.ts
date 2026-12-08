// Contract between the local setup page (app://setup) and the main process.
// The setup window walks a new install through server, sign-in, connecting
// this computer and the system permissions it needs.

import {
  NVIDIA_DRIVER_DOWNLOAD_URL,
  NVIDIA_DRIVER_GUIDE_URL,
  type DesktopDriverInstallState,
  type DesktopNvidiaAppKind,
  type NvidiaGpuFamilyKey,
} from "@linger/service-kit/nvidia-driver";
import type {
  SetupModelBaselineComparison,
  SetupModelEngine,
  SetupModelEngineDisplayName,
  SetupModelFit,
  SetupModelOffloadMode,
  SetupModelQuantFidelity,
  SetupModelQuantMethod,
  SetupModelRecommendationReason,
  SetupModelUnavailableCode,
  SetupModelUnavailableReason,
} from "@linger/local-installation/setup-models";
import type {
  SetupChoice,
  SetupGpuVendor,
  SetupMemory,
} from "@linger/local-installation/setup-plan";
import type { WindowsPrivateRefusal } from "@linger/local-installation/windows-private";

export interface SetupFolder {
  readonly grantId: string;
  readonly label: string;
  readonly path: string;
}

export type SetupPermission = "full-disk" | "folders" | "automation";
export type SetupPermissionStatus = "granted" | "denied" | "unknown";

// Linger installed and run on this computer instead of a team server.
export interface SetupLocalServer {
  // Whether this computer can run it; absent options are not offered.
  readonly available: boolean;
  readonly phase: "idle" | "preparing" | "installing" | "ready" | "failed";
  readonly message: string;
  // While preparing: a restart on a new version or a plain start; the page
  // words it in its own language.
  readonly preparing?: "updating" | "starting";
  // While installing: the steps shown, the current one and the overall share
  // done (0-1).
  readonly steps: readonly SetupLocalStep[];
  readonly step: SetupLocalStep;
  readonly progress: number;
  // While the current step downloads: what (label), the bytes so far and
  // in all, and the rate when the source reports one. partial: the counts
  // cover only the file downloading now, so nothing says what remains.
  readonly transfer?: SetupTransfer & { readonly label: string };
  // While installing: what a step that has run a while still waits on;
  // runtime: the installer is checking the AI runtime it set up, which on
  // Windows can take minutes with the bar standing still.
  readonly waiting?: "runtime";
  // Which installation this is; timers and the bar start over with each.
  readonly attempt: number;
  // Whether this computer can serve a local model; checked as the setup
  // window opens.
  readonly localModels: SetupLocalModelsCheck;
  // The folder the installation goes into, for showing (~ for the home
  // folder); custom once picked on the page.
  readonly location: {
    readonly path: string;
    readonly custom: boolean;
    readonly error?: string;
    readonly errorDetail?: SetupLocationError;
    readonly rejectedPath?: string;
    readonly freeBytes?: number;
    readonly minFreeBytes?: number;
  };
  // Which provider keys are saved there; the page never sees them.
  readonly keys: {
    readonly composio: boolean;
  };
  // While the "signin" step shows: the AI runtime's own sign-in.
  readonly signIn?: SetupRuntimeSignIn;
  // The latest BYOK endpoint test and model listing asked for on the page.
  readonly byokCheck?: SetupByokCheck;
  readonly byokModels?: SetupByokModels;
  // The latest picked local model priced again on this computer.
  readonly modelCheck?: SetupModelCheck;
  // Once installed: the owner account, for signing in again after logging
  // out.
  readonly account?: SetupLocalAccount;
  // Where the installation moved the earlier Simplex app's data it could
  // not upgrade (~ for the home folder).
  readonly legacyBackup?: string;
  // While failed because the installer refused a folder as not private
  // (Windows): its code and reason, for the page to say what to do.
  readonly refusal?: WindowsPrivateRefusal;
  // While failed for a reason the page words itself: checking the AI
  // runtime did not finish in time, or the installer stopped answering
  // while it ran or while the job ran, or the graphics card lacked the free
  // memory the local model needs.
  readonly failure?:
    | "runtime_lookup_timed_out"
    | "runtime_lookup_unreachable"
    | "installer_unreachable"
    | "local_model_gpu_memory";
  // With local_model_gpu_memory, when localmodels said: the free and needed
  // GPU memory in bytes.
  readonly gpuMemory?: {
    readonly freeBytes: number;
    readonly requiredBytes: number;
  };
  // Step 2's subscription runtimes, once first checked.
  readonly runtimes?: readonly SetupRuntimeRow[];
  // The local model downloading in the background after the person left
  // its installation's wait for another source.
  readonly backgroundModel?: SetupBackgroundModel;
  // While installing or failed: the source being installed.
  readonly source?: "local" | "subscription" | "byok";
}

export type SetupByokProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic";

// A BYOK endpoint's address and key: requests go to baseUrl + path +
// endpoint in protocol, and models are listed at baseUrl + path + /models.
// The page derives protocol from the end of that address, else from the
// runtime's own format.
export interface SetupByokEndpoint {
  readonly baseUrl: string;
  readonly path: string;
  readonly endpoint: string;
  readonly protocol: SetupByokProtocol;
  readonly apiKey?: string;
}

export interface SetupByokConfig extends SetupByokEndpoint {
  readonly modelId: string;
  readonly runtime: "claude" | "codex" | "pi";
}

// One request to the endpoint's address from this computer. message is
// localmodels' own, naming the address and HTTP status.
export type SetupByokCheck =
  | {
      readonly state: "ready";
      readonly protocol: SetupByokProtocol;
      readonly url: string;
      readonly modelId: string;
      readonly contextWindow: number;
    }
  | {
      readonly state: "failed";
      readonly message: string;
      // The check's own code (BYOK_UNREACHABLE, BYOK_AUTH_FAILED...), when
      // it gave one.
      readonly code?: string;
    };

export interface SetupByokModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
}

// The models the endpoint lists at url.
export type SetupByokModels =
  | {
      readonly state: "ready";
      readonly url: string;
      readonly models: readonly SetupByokModel[];
    }
  | { readonly state: "failed"; readonly message: string };

// The owner account in the installation's local-account.json. The password
// is present only while the person chose to show it; error says why the
// file could not be read.
export type SetupLocalAccount =
  | { readonly email: string; readonly password?: string }
  | { readonly error: string };

export type SetupLocalStep =
  | "prepare"
  | "download"
  | "services"
  | "workspace"
  | "signin"
  | "connect"
  | "agents";

export type SetupSignInReason = "unavailable" | "timed_out" | "ended";

// The runtime the installer set up has no sign-in on this computer. The
// person signs in on the vendor's page (url, entering deviceCode there) or
// in a terminal; Claude Code's page shows a code to paste back
// (acceptsCode). failed carries why the last attempt ended.
export interface SetupRuntimeSignIn {
  readonly runtime: "codex" | "claude" | "pi" | "antigravity";
  readonly state:
    | "required"
    | "starting"
    | "waiting_user"
    | "failed"
    | "signed_in";
  readonly url?: string;
  readonly deviceCode?: string;
  readonly acceptsCode?: boolean;
  // Why it failed, worded by the page: unavailable, timed_out or ended.
  // message is the installer's English, for anything else.
  readonly reason?: SetupSignInReason;
  readonly message?: string;
  // No browser opened on url; the page offers it to copy.
  readonly browserFailed?: boolean;
}

// What a transfer's bytes are. `bundled` copies a file the package ships,
// without the network; every other subject downloads. `source` is Linger's
// own source, the rest come from the installer.
export type SetupTransferSubject =
  | "bundled"
  | "dependency"
  | "kit"
  | "harness"
  | "gateway"
  | "model"
  | "engine"
  | "source";

export interface SetupTransfer {
  readonly completed: number;
  readonly total?: number;
  readonly bytesPerSecond?: number;
  readonly partial?: boolean;
  readonly subject?: SetupTransferSubject;
  // Which one: the runtime a `harness` download installs.
  readonly name?: string;
}

// The localmodels tool's reason code with the counts it carries. Its words
// stay in the main process log; the page has its own copy per code.
export interface SetupReason {
  readonly code: string;
  // On gpu-memory-required: the card other programs hold memory on.
  readonly gpuIndex?: number;
  // The memory free now and what the install needs free: that card's VRAM,
  // or RAM on free-memory-required.
  readonly freeBytes?: number;
  readonly requiredBytes?: number;
  // On cuda-driver-update-required / cuda-driver-version-unknown: numeric versions.
  readonly detectedCudaVersion?: string;
  readonly requiredCudaVersion?: string;
  readonly driverVersion?: string;
  // On gpu-unsupported: the detected non-supported GPU vendor class.
  readonly gpuVendor?: SetupGpuVendor;
  // On gpu-architecture-unsupported: detected and minimum NVIDIA compute capability.
  readonly detectedComputeCapability?: string;
  readonly requiredComputeCapability?: string;
}

// The model sources step 2 of setup offers before anything is installed.
export type SetupRuntimeName = "codex" | "claude" | "pi" | "antigravity";

// One runtime row. installed/signedIn are what the computer has now;
// state is what setup is doing with it.
export interface SetupRuntimeRow {
  readonly runtime: SetupRuntimeName;
  readonly installed: boolean;
  // Pi has no sign-in of its own and is never signed in.
  readonly signedIn: boolean;
  readonly version?: string;
  readonly state: "checking" | "idle" | "installing" | "signing_in";
  // While installing: the bytes so far and in all.
  readonly install?: { readonly completed: number; readonly total?: number };
  // While signing in: the vendor's page and what it asks for.
  readonly signIn?: {
    readonly url?: string;
    readonly deviceCode?: string;
    readonly acceptsCode?: boolean;
    readonly browserFailed?: boolean;
  };
  // The last install or sign-in that failed, and the installer's words.
  readonly failed?: "install" | "signin";
  readonly reason?: SetupSignInReason;
  readonly message?: string;
}

export interface SetupBackgroundModel {
  readonly model: string;
  readonly state: "downloading" | "done" | "failed";
  readonly phase?: "download" | "verify";
  readonly completed: number;
  readonly total?: number;
  readonly bytesPerSecond?: number;
  // A failure's code from the model library, and its words.
  readonly code?: string;
  readonly message?: string;
}

export type {
  NvidiaGpuFamilyKey,
  SetupModelBaselineComparison,
  SetupModelEngine,
  SetupModelEngineDisplayName,
  SetupModelFit,
  SetupModelOffloadMode,
  SetupModelQuantFidelity,
  SetupModelQuantMethod,
  SetupModelRecommendationReason,
  SetupModelUnavailableCode,
  SetupModelUnavailableReason,
};

// One model the picker offers, from the localmodels kit's own data: the
// library report (name, publisher, sizes, engine, quant metadata, whether it
// fits) and the hardware report's estimates for this computer (quality score,
// decode speed).
export interface SetupModelOption {
  readonly library: string;
  readonly name: string;
  readonly displayName?: string;
  readonly groupId?: string;
  readonly publisher?: string;
  readonly quant: string;
  // The kit's model family, for its icon; the featured release has its own.
  readonly family?: string;
  readonly featured?: true;
  // The Hugging Face organization it comes from, for a publisher's logo.
  readonly sourceOrg?: string;
  readonly engine?: SetupModelEngine;
  readonly engineLabel?: string;
  readonly engineDisplayName?: SetupModelEngineDisplayName;
  readonly hostRamBytes?: number;
  readonly contextTokens?: number;
  readonly fit?: SetupModelFit;
  readonly offloadMode?: SetupModelOffloadMode;
  readonly suitabilityRank?: number;
  readonly bestForHost?: true;
  // The catalog's first pick for this card's hardware tier, when that is a
  // different row than `recommended` (the one-click default).
  readonly bestForTier?: true;
  readonly quantMethod?: SetupModelQuantMethod;
  readonly bitsPerWeight?: number;
  readonly quantFidelity?: SetupModelQuantFidelity;
  readonly recommendationReasons?: readonly SetupModelRecommendationReason[];
  readonly baselineComparison?: SetupModelBaselineComparison;
  readonly quality?: number;
  readonly decodeTokS?: number;
  readonly downloadBytes: number;
  readonly memoryBytes: number;
  readonly fits: boolean;
  // For one that does not fit: the memory it needs, and whether it can
  // never fit this computer rather than not fitting the memory free now.
  readonly needsMemoryBytes?: number;
  readonly tooLarge?: true;
  readonly unavailableReason?: SetupModelUnavailableReason;
  readonly recommended?: true;
  readonly role?: "smartest" | "fastest";
}

// The picked model priced again with an offline install plan
// (installer.js --check-local-model), so memory and disk are checked for
// the model Install will download.
export type SetupModelCheck =
  | { readonly library: string; readonly state: "checking" }
  | {
      readonly library: string;
      readonly state: "checked";
      readonly fits: boolean;
      // The kit's code when it does not fit (MEMORY_INSUFFICIENT,
      // DISK_INSUFFICIENT, MODEL_SUBSTITUTED, PLAN_FAILED).
      readonly code?: string;
      readonly memoryBytes?: number;
      readonly downloadBytes?: number;
      readonly diskBytes?: number;
      readonly diskFreeBytes?: number;
    };

export interface SetupDetectedRuntime {
  readonly runtime: "codex" | "claude" | "pi" | "antigravity";
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly ready: boolean;
}
export type SetupLocalModelsCheck =
  | { readonly state: "unchecked" | "unavailable" }
  // While the check first downloads the localmodels tool: its bytes.
  | { readonly state: "checking"; readonly download?: SetupTransfer }
  | {
      readonly state: "checked";
      readonly eligible: boolean;
      // The hardware can run a local model, but a temporary blocker prevents
      // installing right now (the tool's "blocked-now", e.g. memory held by
      // other programs, gateway port in use, or harness unavailable); shown on
      // hold until a new check clears it.
      readonly blockedNow?: true;
      // While blocked now: memory free now and what the plan needs.
      readonly freeMemory?: SetupMemory;
      readonly memoryBytes: number;
      readonly diskFreeBytes: number | null;
      readonly gpu?: string;
      // Discrete GPU VRAM total and free bytes for the selected card, so the
      // setup memory bar separates VRAM from system RAM on hybrid offload.
      readonly gpuTotalMemoryBytes?: number;
      readonly gpuFreeMemoryBytes?: number;
      // The inference model to deploy, with what it needs; when eligible or
      // when a blocked-now report also included a plan.
      readonly model?: {
        readonly name: string;
        readonly downloadBytes: number | null;
        readonly diskBytes: number | null;
        readonly memoryBytes: number | null;
        // The model library's name for it (<id>:<quant>).
        readonly library?: string;
      };
      // Every model the localmodels catalog offers here, fitting or not,
      // for the model picker; absent when the kit could not list them.
      readonly models?: readonly SetupModelOption[];
      // This computer's memory, for the picker's memory bar.
      readonly totalMemoryBytes?: number;
      // Memory free right now, so the bar can show what the system holds.
      readonly availableMemoryBytes?: number;
      // The localmodels tool's code for why not, or, when eligible, for
      // what could still stop the install, with the counts it carries. The
      // page words each code itself.
      readonly reasons?: readonly SetupReason[];
      // The localmodels tool's pick, which Quick Install installs:
      // "local-models" is the model above served by Pi.
      readonly recommendation?: SetupChoice;
      // Harnesses discovered on this computer by local-daemon during inspect.
      readonly runtimes?: readonly SetupDetectedRuntime[];
    };

// The AI runtime the installer sets up; "recommended" lets it pick and
// "local" deploys an inference model on this computer.
export type SetupLocalRuntime =
  | "recommended"
  | "codex"
  | "claude"
  | "pi"
  | "antigravity"
  | "local"
  // The subscription runtimes signed in on the page: Codex by default when
  // several are, the others also configured.
  | "subscription";

// Provider keys typed on the page: a key replaces the saved one, ""
// removes it and an absent provider keeps it.
export interface SetupProviderKeys {
  readonly composio?: string;
}

// Optional user profile (display name and avatar image) chosen during setup.
export interface SetupProfile {
  readonly name?: string;
  readonly avatarImage?: string;
}

// Send Diagnostics: the zip is built (preparing), shown for consent with
// what it holds and where it goes (confirm), uploaded (sending), then the
// receiver's report id (sent) or why it failed and whether Try Again can
// help.
export type SetupDiagnosticsSend =
  | { readonly phase: "idle" | "preparing" }
  | {
      readonly phase: "confirm";
      readonly host: string;
      readonly files: readonly string[];
      readonly bytes: number;
    }
  | {
      readonly phase: "sending";
      readonly host: string;
      readonly sent: number;
      readonly total: number;
    }
  | { readonly phase: "sent"; readonly host: string; readonly reportId: string }
  | {
      readonly phase: "failed";
      readonly error: string;
      readonly retry: boolean;
    };

export type SetupLocationError =
  | { readonly code: "not_local" | "not_found" | "not_writable" }
  | {
      readonly code: "space_low";
      readonly neededGb: number;
      readonly freeGb: number;
    };

export interface SetupState {
  readonly platform: "darwin" | "win32" | "linux";
  readonly version: string;
  readonly serverUrl: string;
  readonly signedIn: boolean;
  readonly enrolled: boolean;
  readonly displayName: string;
  readonly preventSleep: boolean;
  readonly openAtLogin: boolean;
  readonly folders: readonly SetupFolder[];
  readonly localServer: SetupLocalServer;
  // Whether the setup window has been shown; the welcome intro waits for this
  // so slow startup does not consume the intro before the user sees it.
  readonly windowShown?: boolean;
  // The diagnostics zip last saved from this window, or why it failed.
  readonly diagnostics?: { readonly file?: string; readonly error?: string };
  // Send Diagnostics, present only while a diagnostics server is set up.
  readonly diagnosticsSend?: SetupDiagnosticsSend;
  // macOS privacy permissions; absent on other platforms or until checked.
  readonly permissions?: Readonly<
    Record<SetupPermission, SetupPermissionStatus>
  >;
  // NVIDIA driver update helper capabilities and install state on this computer.
  readonly driverUpdate?: {
    readonly nvidiaApp: DesktopNvidiaAppKind;
    readonly directInstallSupported?: boolean;
    readonly installState?: DesktopDriverInstallState;
  };
}

// Exact HTTPS URLs that the sandboxed setup page may ask the main process to
// open in the system browser. Any other URL is rejected at the IPC boundary.
export const SETUP_EXTERNAL_URLS = [
  NVIDIA_DRIVER_DOWNLOAD_URL,
  NVIDIA_DRIVER_GUIDE_URL,
] as const;

export type SetupExternalUrl = (typeof SETUP_EXTERNAL_URLS)[number];

export { NVIDIA_DRIVER_DOWNLOAD_URL, NVIDIA_DRIVER_GUIDE_URL };

export type SetupCommand =
  | { readonly op: "server.set"; readonly serverUrl: string }
  | { readonly op: "external.open"; readonly url: SetupExternalUrl }
  | { readonly op: "driver.open-nvidia-app" }
  | {
      readonly op: "driver.start-install";
      readonly requiredCuda?: string;
    }
  | { readonly op: "driver.clear-state" }
  | {
      readonly op: "local.start";
      readonly runtime?: SetupLocalRuntime;
      readonly byok?: SetupByokConfig;
      readonly keys?: SetupProviderKeys;
      // The local model picked on the page (`<catalog id>:<quant>`).
      readonly model?: string;
      // Optional name and avatar chosen in the profile step.
      readonly profile?: SetupProfile;
    }
  // Prices a picked local model again; the answer is state's modelCheck.
  | { readonly op: "local.model.check"; readonly model: string }
  // Prewarms the bundled Pi CLI once the user signals intent to use a
  // Pi-backed source (local model, BYOK, or Pi).
  | {
      readonly op: "local.pi.prewarm";
      readonly source: "local" | "byok" | "pi";
    }
  // Step 2's subscription runtimes: read them again, install one, start its
  // sign-in (device: Codex's device-code login), give Claude Code the code
  // its page showed, stop an install or sign-in, open its page again or
  // copy its link or code.
  | { readonly op: "local.runtimes.check" }
  | { readonly op: "local.runtime.install"; readonly runtime: SetupRuntimeName }
  | {
      readonly op: "local.runtime.signin";
      readonly runtime: "codex" | "claude" | "antigravity";
      readonly device?: true;
    }
  | {
      readonly op: "local.runtime.code";
      readonly runtime: "codex" | "claude" | "antigravity";
      readonly code: string;
    }
  | { readonly op: "local.runtime.cancel"; readonly runtime: SetupRuntimeName }
  | {
      readonly op: "local.runtime.open";
      readonly runtime: "codex" | "claude" | "antigravity";
    }
  | {
      readonly op: "local.runtime.copy";
      readonly runtime: "codex" | "claude" | "antigravity";
      readonly what: "url" | "code";
    }
  // From the local model's wait: stop that installation for another source;
  // the model downloads on in the background.
  | { readonly op: "local.leave-local" }
  // Tests the BYOK endpoint with one request, or lists its models.
  | {
      readonly op: "local.byok.check";
      readonly byok: SetupByokConfig;
    }
  | {
      readonly op: "local.byok.models";
      readonly byok: SetupByokEndpoint;
    }
  // Checks this computer for a local model again.
  | { readonly op: "local.recheck" }
  // Picks the install folder with the system picker, or goes back to the
  // default.
  | { readonly op: "local.location.pick" }
  | { readonly op: "local.location.reset" }
  // The runtime sign-in step: start the runtime's login (or give it the
  // code its page showed; device starts Codex's device-code login), open
  // its page again, copy its link or code, check again, or install another
  // runtime instead.
  | {
      readonly op: "local.signin.start";
      readonly code?: string;
      readonly device?: true;
    }
  | { readonly op: "local.signin.open" }
  | { readonly op: "local.signin.copy"; readonly what: "url" | "code" }
  | { readonly op: "local.signin.cancel" }
  | {
      readonly op: "local.signin.switch";
      readonly runtime: "codex" | "claude" | "pi" | "antigravity";
    }
  | {
      readonly op: "local.signin.byok";
      readonly byok: SetupByokConfig;
    }
  // The finished install's account: show or hide the password, copy it to
  // the clipboard, or change the password (8-256 characters without control characters, as the server
  // and local-account.json take it).
  | { readonly op: "local.account.show"; readonly on: boolean }
  | { readonly op: "local.account.copy"; readonly what?: "email" | "password" }
  | { readonly op: "local.account.password"; readonly password: string }
  | { readonly op: "signin.open" }
  | { readonly op: "computer.connect" }
  | { readonly op: "notifications.test" }
  | { readonly op: "prevent-sleep.set"; readonly on: boolean }
  | { readonly op: "open-at-login.set"; readonly on: boolean }
  | { readonly op: "folder.add" }
  | {
      readonly op: "permission.request";
      readonly id: Exclude<SetupPermission, "full-disk">;
    }
  | { readonly op: "permission.settings"; readonly id: SetupPermission }
  | { readonly op: "finish" }
  // Opens the log folder, or saves a redacted diagnostics zip and shows it.
  | { readonly op: "logs.open" }
  | { readonly op: "diagnostics.save" }
  // Send Diagnostics: build the zip and ask, send it, try again, cancel or
  // close, or copy the report id.
  | {
      readonly op: "diagnostics.send";
      readonly action: "start" | "confirm" | "retry" | "cancel" | "copy";
    };

export interface LingerSetupApi {
  readonly nvidiaDriverDownloadUrl: SetupExternalUrl;
  readonly nvidiaDriverGuideUrl: SetupExternalUrl;
  minDriverForCuda(requiredCuda: string | undefined): string | undefined;
  gpuFamilyKeyForComputeCapability(
    requiredComputeCapability: string | undefined,
  ): NvidiaGpuFamilyKey | undefined;
  getState(): Promise<SetupState>;
  onState(callback: (state: SetupState) => void): () => void;
  run(command: SetupCommand): Promise<SetupState>;
}

export const SETUP_IPC = {
  state: "setup.state",
  stateEvent: "setup.state.event",
  run: "setup.run",
} as const;

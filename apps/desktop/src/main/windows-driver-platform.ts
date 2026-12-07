import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from "@linger/service-kit/windows-private";

import type {
  AuthenticodeCheckResult,
  WindowsInstallerRunResult,
} from "./driver-updater.js";

const runFile = promisify(execFile);

const EXPECTED_SIGNER_CN = "NVIDIA Corporation";
const BASE_ARGS = ["-NoProfile", "-NonInteractive", "-Command"] as const;
const ISOLATE_PS_MODULE_PATH =
  "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules'); ";

/**
 * Extracts the exact Common Name (CN) relative distinguished name from an X.509
 * subject string such as `CN=NVIDIA Corporation, O=NVIDIA Corporation, C=US`.
 * Prevents spoofing via OU/L attributes or substring matches like `CN=Fake NVIDIA Corporation`.
 */
function extractSubjectCommonName(subject: string): string | undefined {
  const match = /(?:^|,\s*)CN=(?:"([^"]+)"|([^,]+))(?=,|$)/i.exec(
    subject.trim(),
  );
  const raw = match?.[1] ?? match?.[2];
  return raw?.trim() || undefined;
}

/**
 * Parses the structured JSON emitted by `Get-AuthenticodeSignature` and
 * verifies both a `Valid` Windows trust-store status and an exact
 * `NVIDIA Corporation` signer Common Name.
 */
export function parseAuthenticodeOutput(
  stdout: string,
): AuthenticodeCheckResult {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (!parsed || typeof parsed !== "object") {
      return { valid: false };
    }
    const record = parsed as {
      Status?: unknown;
      Subject?: unknown;
      SimpleName?: unknown;
    };
    const status = typeof record.Status === "string" ? record.Status : "";
    const subject = typeof record.Subject === "string" ? record.Subject : "";
    const simpleName =
      typeof record.SimpleName === "string" ? record.SimpleName.trim() : "";
    const commonName = extractSubjectCommonName(subject);
    const signerMatches =
      commonName === EXPECTED_SIGNER_CN &&
      (!simpleName || simpleName === EXPECTED_SIGNER_CN);
    return {
      valid: status === "Valid" && signerMatches,
      subject,
    };
  } catch {
    return { valid: false };
  }
}

/**
 * Parses the structured JSON emitted by `runWindowsDriverInstaller`.
 * Classifies Win32 `ERROR_CANCELLED` (`1223`) directly from `NativeErrorCode`
 * so UAC cancellation works identically across all Windows locales without
 * matching localized error prose.
 */
export function parseWindowsInstallerRunOutput(
  stdout: string,
): WindowsInstallerRunResult {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (!parsed || typeof parsed !== "object") {
      return { outcome: "failed" };
    }
    const record = parsed as { exitCode?: unknown; win32Error?: unknown };
    if (record.win32Error === 1223) {
      return { outcome: "uac_cancelled" };
    }
    if (
      typeof record.exitCode === "number" &&
      Number.isInteger(record.exitCode)
    ) {
      if (record.exitCode === 0) return { outcome: "completed" };
      if (record.exitCode === 1 || record.exitCode === 3010) {
        return { outcome: "reboot_required" };
      }
      return { outcome: "failed", exitCode: record.exitCode };
    }
    return { outcome: "failed" };
  } catch {
    return { outcome: "failed" };
  }
}

/**
 * PowerShell snippet that queries active NVIDIA graphics adapters via CIM.
 * When multiple active NVIDIA adapters exist, enriches VRAM size from 64-bit
 * `HardwareInformation.qwMemorySize` under the Display Adapters registry class
 * (falling back to 32-bit `Win32_VideoController.AdapterRAM`, which caps at
 * ~4 GiB) so heterogeneous >4 GiB cards still order by real VRAM while never
 * returning stale uninstalled registry entries.
 */
export const WINDOWS_NVIDIA_GPU_DETECT_SCRIPT = `${ISOLATE_PS_MODULE_PATH}$active = @(Get-CimInstance -ClassName Win32_VideoController | Where-Object { $_.Name -match 'NVIDIA' }); if ($active.Count -le 1) { $active | Select-Object -First 1 -ExpandProperty Name } else { $regMem = @{}; Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DriverDesc -match 'NVIDIA' } | ForEach-Object { $raw = $_.'HardwareInformation.qwMemorySize'; $mem = [uint64]0; if ($raw -is [byte[]]) { if ($raw.Length -ge 8) { $mem = [BitConverter]::ToUInt64($raw, 0) } elseif ($raw.Length -ge 4) { $mem = [uint64][BitConverter]::ToUInt32($raw, 0) } } elseif ($null -ne $raw) { try { $mem = [uint64]$raw } catch { $mem = [uint64]0 } }; if (-not $regMem.ContainsKey($_.DriverDesc) -or $mem -gt $regMem[$_.DriverDesc]) { $regMem[$_.DriverDesc] = $mem } }; $active | Sort-Object -Property @{ Expression = { if ($regMem.ContainsKey($_.Name) -and $regMem[$_.Name] -gt 0) { [uint64]$regMem[$_.Name] } elseif ($null -ne $_.AdapterRAM -and $_.AdapterRAM -gt 0) { [uint64]$_.AdapterRAM } else { [uint64]0 } }; Descending = $true } | Select-Object -First 1 -ExpandProperty Name }`;

/**
 * Probes the primary NVIDIA graphics adapter display name on Windows via CIM.
 * Returns undefined when unavailable or on any command error.
 */
export async function detectWindowsNvidiaGpuName(): Promise<
  string | undefined
> {
  try {
    const { stdout } = await runFile(
      windowsPowerShellPath(process.env),
      [...BASE_ARGS, WINDOWS_NVIDIA_GPU_DETECT_SCRIPT],
      {
        env: windowsPowerShellEnv(process.env),
        timeout: 10_000,
        windowsHide: true,
      },
    );
    const name = stdout.trim();
    return name || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verifies a downloaded Windows executable's Authenticode signature using
 * Windows' native trust store. Passes the file path through an environment
 * variable to avoid shell quoting hazards.
 */
export async function verifyWindowsAuthenticode(
  exePath: string,
): Promise<AuthenticodeCheckResult> {
  try {
    const { stdout } = await runFile(
      windowsPowerShellPath(process.env),
      [
        ...BASE_ARGS,
        `${ISOLATE_PS_MODULE_PATH}$sig = Get-AuthenticodeSignature -LiteralPath $env:LINGER_DRIVER_EXE; [PSCustomObject]@{ Status = [string]$sig.Status; Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }; SimpleName = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) } else { '' } } | ConvertTo-Json -Compress`,
      ],
      {
        env: {
          ...windowsPowerShellEnv(process.env),
          LINGER_DRIVER_EXE: exePath,
        },
        timeout: 30_000,
        windowsHide: true,
      },
    );
    return parseAuthenticodeOutput(stdout);
  } catch {
    return { valid: false };
  }
}

/**
 * PowerShell snippet that launches the verified NVIDIA installer directly via
 * .NET `ProcessStartInfo` / `Process::Start` with `Verb = 'runas'` so a UAC
 * denial surfaces `System.ComponentModel.Win32Exception` with
 * `NativeErrorCode = 1223` (unlike `Start-Process -Verb RunAs`, whose
 * `StartWithShellExecute` swallows `Win32Exception` and rethrows an
 * `InvalidOperationException` with no inner exception). Walks `InnerException`
 * inside the `Win32Exception` catch block because PowerShell wraps .NET method
 * exceptions in `MethodInvocationException`.
 */
export const WINDOWS_DRIVER_INSTALLER_SCRIPT = `${ISOLATE_PS_MODULE_PATH}$ErrorActionPreference = 'Stop'; try { $psi = [System.Diagnostics.ProcessStartInfo]::new($env:LINGER_DRIVER_EXE, '-s -noreboot -noeula'); $psi.UseShellExecute = $true; $psi.Verb = 'runas'; $p = [System.Diagnostics.Process]::Start($psi); if ($null -eq $p) { [PSCustomObject]@{ win32Error = $null } | ConvertTo-Json -Compress } else { try { $p.WaitForExit(); [PSCustomObject]@{ exitCode = $p.ExitCode } | ConvertTo-Json -Compress } finally { $p.Dispose() } } } catch [System.ComponentModel.Win32Exception] { $e = $_.Exception; $win32 = $null; while ($e) { if ($e -is [System.ComponentModel.Win32Exception]) { $win32 = $e.NativeErrorCode; break }; $e = $e.InnerException }; [PSCustomObject]@{ win32Error = $win32 } | ConvertTo-Json -Compress } catch { [PSCustomObject]@{ win32Error = $null } | ConvertTo-Json -Compress }`;

/**
 * Runs a verified NVIDIA Windows DCH installer with UAC elevation in silent,
 * non-rebooting mode (`-s -noreboot -noeula`) and classifies its structured
 * exit code or Win32 error code (`1223` = UAC cancelled).
 */
export async function runWindowsDriverInstaller(
  exePath: string,
): Promise<WindowsInstallerRunResult> {
  try {
    const { stdout } = await runFile(
      windowsPowerShellPath(process.env),
      [...BASE_ARGS, WINDOWS_DRIVER_INSTALLER_SCRIPT],
      {
        env: {
          ...windowsPowerShellEnv(process.env),
          LINGER_DRIVER_EXE: exePath,
        },
        timeout: 30 * 60_000,
        windowsHide: true,
      },
    );
    return parseWindowsInstallerRunOutput(stdout);
  } catch {
    return { outcome: "failed" };
  }
}

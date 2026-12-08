import { describe, expect, it } from "vitest";

import {
  NVIDIA_DRIVER_DOWNLOAD_URL,
  NVIDIA_DRIVER_GUIDE_URL,
  NVIDIA_SMI_VERIFY_COMMAND,
  classifyWindowsNvidiaGpu,
  compareComputeCapability,
  compareDriverVersions,
  isAllowedNvidiaDownloadUrl,
  linuxNvidiaDriverCommand,
  minNvidiaDriverForCuda,
  normalizeComputeCapability,
  nvidiaGpuFamilyKeyForComputeCapability,
  selectPreferredWindowsDriverGpu,
} from "./nvidia-driver.js";

describe("nvidia-driver helpers", () => {
  it("exposes verified official URLs and verification command", () => {
    expect(NVIDIA_DRIVER_DOWNLOAD_URL).toBe(
      "https://www.nvidia.com/Download/index.aspx",
    );
    expect(NVIDIA_DRIVER_GUIDE_URL).toBe(
      "https://docs.heylinger.com/install/nvidia-driver",
    );
    expect(NVIDIA_SMI_VERIFY_COMMAND).toBe("nvidia-smi");
  });

  it("maps known CUDA versions to their minimum NVIDIA driver branch", () => {
    expect(minNvidiaDriverForCuda("13.0")).toBe("580");
    expect(minNvidiaDriverForCuda("13.0.3")).toBe("580");
    expect(minNvidiaDriverForCuda("12.8")).toBe("570");
    expect(minNvidiaDriverForCuda("12.4")).toBe("550");
    expect(minNvidiaDriverForCuda("99.0")).toBeUndefined();
    expect(minNvidiaDriverForCuda(undefined)).toBeUndefined();
  });

  it("builds copyable Linux driver update commands for Ubuntu and Fedora", () => {
    expect(linuxNvidiaDriverCommand("ubuntu", "580")).toBe(
      "sudo apt update && sudo apt install -y nvidia-driver-580 && sudo reboot",
    );
    expect(linuxNvidiaDriverCommand("ubuntu")).toBe(
      "sudo ubuntu-drivers install && sudo reboot",
    );
    expect(linuxNvidiaDriverCommand("fedora", "580")).toBe(
      "sudo dnf upgrade --refresh akmod-nvidia xorg-x11-drv-nvidia-cuda && sudo reboot",
    );
  });

  it("allows only standard-port HTTPS .exe URLs on official NVIDIA download hosts", () => {
    expect(
      isAllowedNvidiaDownloadUrl(
        "https://us.download.nvidia.com/Windows/621.24/621.24-desktop-win10-win11-64bit-international-dch-whql.exe",
      ),
    ).toBe(true);
    expect(
      isAllowedNvidiaDownloadUrl(
        "https://cn.download.nvidia.com/Windows/580.88/580.88-notebook-win10-win11-64bit-international-dch-whql.exe",
      ),
    ).toBe(true);
    expect(
      isAllowedNvidiaDownloadUrl(
        "http://us.download.nvidia.com/Windows/621.24/driver.exe",
      ),
    ).toBe(false);
    expect(
      isAllowedNvidiaDownloadUrl(
        "https://us.download.nvidia.com:8443/Windows/621.24/driver.exe",
      ),
    ).toBe(false);
    expect(
      isAllowedNvidiaDownloadUrl(
        "https://evil.example.com/Windows/621.24/driver.exe",
      ),
    ).toBe(false);
    expect(
      isAllowedNvidiaDownloadUrl(
        "https://user:pass@us.download.nvidia.com/Windows/621.24/driver.exe",
      ),
    ).toBe(false);
    expect(
      isAllowedNvidiaDownloadUrl(
        "https://us.download.nvidia.com/Windows/621.24/release-notes.pdf",
      ),
    ).toBe(false);
    expect(isAllowedNvidiaDownloadUrl("not a url")).toBe(false);
  });

  it("classifies GeForce RTX desktop and notebook GPUs while rejecting enterprise/legacy cards", () => {
    expect(classifyWindowsNvidiaGpu("NVIDIA GeForce RTX 5060")).toBe("desktop");
    expect(classifyWindowsNvidiaGpu("NVIDIA GeForce RTX 4090")).toBe("desktop");
    expect(classifyWindowsNvidiaGpu("NVIDIA GeForce RTX 5060 Laptop GPU")).toBe(
      "notebook",
    );
    expect(
      classifyWindowsNvidiaGpu("NVIDIA GeForce RTX 3080 with Max-Q Design"),
    ).toBe("notebook");
    expect(classifyWindowsNvidiaGpu("NVIDIA RTX 6000 Ada Generation")).toBe(
      "unsupported",
    );
    expect(classifyWindowsNvidiaGpu("NVIDIA GeForce GTX 1080 Ti")).toBe(
      "unsupported",
    );
    expect(classifyWindowsNvidiaGpu("AMD Radeon RX 7900 XTX")).toBe(
      "unsupported",
    );
    expect(classifyWindowsNvidiaGpu(undefined)).toBe("unsupported");
  });

  it("compares dotted NVIDIA driver version strings numerically", () => {
    expect(compareDriverVersions("621.24", "580")).toBeGreaterThan(0);
    expect(compareDriverVersions("580.00", "580")).toBe(0);
    expect(compareDriverVersions("572.83", "580")).toBeLessThan(0);
    expect(compareDriverVersions("580.12", "580.2")).toBeGreaterThan(0);
  });

  it("prefers direct-install GeForce RTX GPUs over legacy cards when selecting a Windows driver target", () => {
    expect(
      selectPreferredWindowsDriverGpu([
        { index: 0, name: "NVIDIA GeForce GTX 1060" },
        { index: 1, name: "NVIDIA GeForce RTX 4090" },
      ]),
    ).toEqual({ index: 1, name: "NVIDIA GeForce RTX 4090" });
    expect(
      selectPreferredWindowsDriverGpu([
        { index: 0, name: "NVIDIA GeForce GTX 1060" },
        { index: 1, name: "NVIDIA RTX 6000 Ada Generation" },
      ]),
    ).toEqual({ index: 0, name: "NVIDIA GeForce GTX 1060" });
    expect(selectPreferredWindowsDriverGpu([])).toBeUndefined();
    expect(selectPreferredWindowsDriverGpu(undefined)).toBeUndefined();
  });

  it("normalizes and compares CUDA compute capability strings", () => {
    expect(normalizeComputeCapability("6.1")).toBe("6.1");
    expect(normalizeComputeCapability(" 12.0 ")).toBe("12.0");
    expect(normalizeComputeCapability("sm_75")).toBeUndefined();
    expect(normalizeComputeCapability("7")).toBeUndefined();
    expect(normalizeComputeCapability("7.5.1")).toBeUndefined();
    expect(normalizeComputeCapability("1234567890.1234567")).toBeUndefined();
    expect(normalizeComputeCapability(undefined)).toBeUndefined();

    expect(compareComputeCapability("5.0", "7.5")).toBeLessThan(0);
    expect(compareComputeCapability("7.5", "7.5")).toBe(0);
    expect(compareComputeCapability("7.5", "7.0")).toBeGreaterThan(0);
    expect(compareComputeCapability("12.0", "8.9")).toBeGreaterThan(0);
  });

  it("maps known compute capabilities to NVIDIA GPU family keys", () => {
    expect(nvidiaGpuFamilyKeyForComputeCapability("5.0")).toBe("maxwell");
    expect(nvidiaGpuFamilyKeyForComputeCapability("6.1")).toBe("pascal");
    expect(nvidiaGpuFamilyKeyForComputeCapability("7.0")).toBe("volta");
    expect(nvidiaGpuFamilyKeyForComputeCapability("7.5")).toBe("turing");
    expect(nvidiaGpuFamilyKeyForComputeCapability("8.0")).toBe("ampere");
    expect(nvidiaGpuFamilyKeyForComputeCapability("8.9")).toBe("ada");
    expect(nvidiaGpuFamilyKeyForComputeCapability("12.0")).toBe("blackwell");
    expect(nvidiaGpuFamilyKeyForComputeCapability("13.0")).toBeUndefined();
    expect(nvidiaGpuFamilyKeyForComputeCapability(undefined)).toBeUndefined();
  });
});

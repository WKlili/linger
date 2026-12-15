export const DEFAULT_DOWNLOAD_STALL_GRACE_MS = 7_000;

export interface MonotonicDownloadInput {
  readonly bytes_per_second?: number;
  readonly done_bytes: number;
  readonly source?: string;
  readonly step: "download" | "verify";
  readonly total_bytes: number;
}

export interface SteadyDownloadOptions {
  /** Monotonic timestamp in milliseconds for evaluating the stall grace window. */
  readonly nowMs?: number;
  /** Grace window before an unchanged zero-speed download is marked stalled. */
  readonly stallGraceMs?: number;
}

/**
 * Monotonic download progress state held across snapshots so progress bars
 * never run backwards during multi-file verification, mirror retries, or
 * lagging status refreshes.
 */
export interface SteadyModelDownload {
  readonly bytesPerSecond: number;
  readonly doneBytes: number;
  /** Timestamp (ms) of the last byte advance when `options.nowMs` is supplied. */
  readonly lastProgressAtMs?: number;
  readonly percent: number;
  readonly source: string | undefined;
  readonly totalBytes: number;
  readonly verifying: boolean;
}

function downloadPercentFromBytes(
  doneBytes: number,
  totalBytes: number,
  verifying = false,
): number {
  if (verifying && totalBytes <= 0) return 100;
  if (totalBytes <= 0) return 0;
  const done = Math.max(0, doneBytes);
  if (done >= totalBytes) return 100;
  const rounded = Math.round((done / totalBytes) * 100);
  return Math.min(verifying ? 100 : 99, Math.max(0, rounded));
}

export function steadyModelDownload(
  previous: SteadyModelDownload | null,
  state: string,
  download: MonotonicDownloadInput | undefined,
  options?: SteadyDownloadOptions,
): SteadyModelDownload | null {
  if (state !== "downloading" || !download) return null;

  const incomingDone = Math.max(0, download.done_bytes);
  const incomingTotal = Math.max(0, download.total_bytes);
  const incomingBps = Math.max(0, download.bytes_per_second ?? 0);
  const incomingSource = download.source?.trim() || undefined;
  const incomingVerify = download.step === "verify";

  const prevTotal = previous?.totalBytes ?? 0;
  const prevDone = previous
    ? prevTotal > 0
      ? Math.min(prevTotal, previous.doneBytes)
      : previous.doneBytes
    : 0;

  let totalBytes: number;
  let doneBytes: number;
  if (incomingTotal === 0 && prevTotal > 0) {
    totalBytes = prevTotal;
    doneBytes = Math.min(prevTotal, Math.max(prevDone, incomingDone));
  } else if (prevTotal === 0) {
    totalBytes = incomingTotal;
    doneBytes =
      totalBytes > 0
        ? Math.min(totalBytes, Math.max(prevDone, incomingDone))
        : Math.max(prevDone, incomingDone);
  } else if (incomingTotal === prevTotal) {
    totalBytes = incomingTotal;
    doneBytes = Math.min(totalBytes, Math.max(prevDone, incomingDone));
  } else if (incomingTotal < prevTotal) {
    // A smaller total during verification or with fewer done bytes reflects a
    // single-file or stale snapshot; preserve the job total and high-water
    // bytes.
    const clampedIncoming = Math.min(incomingDone, incomingTotal);
    if (incomingVerify || clampedIncoming < prevDone) {
      totalBytes = prevTotal;
      doneBytes = Math.min(prevTotal, Math.max(prevDone, incomingDone));
    } else {
      totalBytes = incomingTotal;
      doneBytes = clampedIncoming;
    }
  } else {
    totalBytes = incomingTotal;
    doneBytes = Math.min(totalBytes, Math.max(prevDone, incomingDone));
  }

  // Keep final verification sticky if an older kit restarts byte counts to hash
  // the finished payload while reporting step="download" with zero speed.
  // Intermediate multi-file verification (prevDone < prevTotal) and active
  // retry downloads (incomingBps > 0, e.g. after a checksum mismatch)
  // transition cleanly back to download.
  const wasFinalVerify = Boolean(
    previous?.verifying && (prevTotal === 0 || prevDone >= prevTotal),
  );
  const verifying =
    incomingVerify ||
    (wasFinalVerify &&
      incomingBps === 0 &&
      (incomingTotal === 0 || incomingTotal === prevTotal) &&
      incomingDone < prevDone);

  const percent = downloadPercentFromBytes(doneBytes, totalBytes, verifying);

  const hasExplicitZeroBps =
    !verifying && download.bytes_per_second !== undefined && incomingBps === 0;
  const bytesAdvanced =
    previous === null ? doneBytes > 0 : doneBytes > prevDone;
  const nowMs = options?.nowMs;
  const stallGraceMs = options?.stallGraceMs ?? DEFAULT_DOWNLOAD_STALL_GRACE_MS;

  let bytesPerSecond: number;
  let lastProgressAtMs: number | undefined;

  if (verifying) {
    bytesPerSecond = 0;
    if (nowMs !== undefined) lastProgressAtMs = nowMs;
  } else if (incomingBps > 0) {
    bytesPerSecond = incomingBps;
    if (nowMs !== undefined) lastProgressAtMs = nowMs;
  } else if (hasExplicitZeroBps) {
    if (nowMs !== undefined) {
      if (previous === null || bytesAdvanced) {
        lastProgressAtMs = nowMs;
        bytesPerSecond = bytesAdvanced ? (previous?.bytesPerSecond ?? 0) : 0;
      } else {
        const refMs = previous.lastProgressAtMs ?? nowMs;
        lastProgressAtMs = refMs;
        bytesPerSecond =
          nowMs - refMs >= stallGraceMs ? 0 : previous.bytesPerSecond;
      }
    } else if (previous === null) {
      bytesPerSecond = 0;
    } else if (bytesAdvanced) {
      bytesPerSecond = previous.bytesPerSecond;
    } else {
      bytesPerSecond = 0;
    }
  } else {
    bytesPerSecond = previous?.bytesPerSecond ?? 0;
    if (nowMs !== undefined) {
      lastProgressAtMs =
        previous === null || bytesAdvanced
          ? nowMs
          : (previous.lastProgressAtMs ?? nowMs);
    }
  }

  // Do not latch a placeholder source (such as the kit's default "huggingface")
  // before the first bytes arrive. During verification, only fall back to the
  // latched source when the incoming source is empty or default "huggingface".
  const source =
    !verifying && doneBytes === 0
      ? undefined
      : verifying
        ? !incomingSource || incomingSource === "huggingface"
          ? (previous?.source ?? incomingSource)
          : incomingSource
        : (incomingSource ?? previous?.source);

  if (
    previous &&
    previous.bytesPerSecond === bytesPerSecond &&
    previous.doneBytes === doneBytes &&
    previous.lastProgressAtMs === lastProgressAtMs &&
    previous.percent === percent &&
    previous.source === source &&
    previous.totalBytes === totalBytes &&
    previous.verifying === verifying
  ) {
    return previous;
  }

  return {
    bytesPerSecond,
    doneBytes,
    ...(lastProgressAtMs !== undefined ? { lastProgressAtMs } : {}),
    percent,
    source,
    totalBytes,
    verifying,
  };
}

export function applySteadyDownload<T extends MonotonicDownloadInput>(
  download: T | undefined,
  steady: SteadyModelDownload | null,
): T | undefined {
  if (!download || !steady) return download;
  const { source: _incomingSource, ...rest } = download;
  const includeSpeed =
    steady.bytesPerSecond > 0 || download.bytes_per_second !== undefined;
  return {
    ...rest,
    ...(includeSpeed ? { bytes_per_second: steady.bytesPerSecond } : {}),
    done_bytes: steady.doneBytes,
    ...(steady.source !== undefined ? { source: steady.source } : {}),
    step: steady.verifying ? "verify" : "download",
    total_bytes: steady.totalBytes,
  } as T;
}

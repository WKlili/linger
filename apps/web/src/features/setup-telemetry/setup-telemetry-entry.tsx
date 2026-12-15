import { lazy, Suspense } from "react";

const LazySetupTelemetryRuntime = lazy(
  () => import("./setup-telemetry-runtime"),
);

/** True only inside Linger Desktop builds exposing the setup telemetry IPC bridge. */
export function hasSetupTelemetryBridge(): boolean {
  if (typeof window === "undefined") return false;
  const telemetry = (
    window as {
      lingerDesktop?: {
        setupTelemetry?: { getState?: unknown; respond?: unknown };
      };
    }
  ).lingerDesktop?.setupTelemetry;
  return (
    typeof telemetry?.getState === "function" &&
    typeof telemetry?.respond === "function"
  );
}

/**
 * Lazy-loaded desktop post-update setup telemetry opt-in host mounted inside
 * the authenticated workspace. Returns null in browsers without fetching any
 * telemetry UI or CSS chunk.
 */
export function SetupTelemetryEntry() {
  if (!hasSetupTelemetryBridge()) return null;
  return (
    <Suspense fallback={null}>
      <LazySetupTelemetryRuntime />
    </Suspense>
  );
}

// The hosted anonymous setup telemetry receiver a build carries, from
// LINGER_SETUP_TELEMETRY_URL. The release pipeline provides it; forks,
// local builds and self-hosted builds have none, so the opt-in prompt stays
// hidden unless config.json names a receiver. The error never repeats the
// value, which comes from a secret.
export function hostedSetupTelemetryUrl(value) {
  const url = value?.trim();
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (parsed?.protocol !== "https:" || parsed.username || parsed.password)
    throw new Error(
      "LINGER_SETUP_TELEMETRY_URL must be an https URL without a user name or password",
    );
  return url;
}

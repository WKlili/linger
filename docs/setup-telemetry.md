# Anonymous setup telemetry

After a desktop user completes an update, Linger Desktop can ask once whether
to share a five-field anonymous hardware and version snapshot so the team can
optimize performance across devices. This page documents how the client decides
when to prompt, how the receiver URL is injected at build time, and the exact
HTTP contract a receiver implements on the same infrastructure as
[diagnostics-upload.md](diagnostics-upload.md).

## In the app

- **Never shown on first install**: the first launch records the active
  `app_version` in `config.json` as `setupTelemetryBaselineVersion` and stays
  quiet.
- **Shown at most once after a subsequent update**: once a later launch detects
  `currentAppVersion !== setupTelemetryBaselineVersion`, `setupTelemetryPrompted`
  is not `true`, and a receiver URL is configured, the desktop workspace schedules
  the opt-in dialog after any update toast or modal dialog clears (~800 ms).
- **Permanently dismissed on any action**: clicking **Share**, **No thanks**,
  `×`, pressing `Esc`, or clicking the backdrop immediately writes
  `setupTelemetryPrompted: true` to `config.json` before any network call.
- **No Settings toggle and no background reporting**: clicking **Share** sends a
  single detached `POST` and stops. Network failures or timeouts fail silently
  with no user-facing error dialog and no retries.

The receiver URL comes from `setupTelemetryUrl` in the desktop `config.json`
(in the app's user data folder), falling back to the hosted receiver baked in at
build time from the `LINGER_SETUP_TELEMETRY_URL` GitHub Actions secret (see
[desktop-release.md](desktop-release.md)). It must be `https`, or `http` to
`localhost`, `127.0.0.1` or `[::1]` while developing a receiver locally; any
other value is ignored. Builds without a receiver (forks, local builds, and
self-hosted builds without `setupTelemetryUrl`) never show the prompt.

```json
{
  "setupTelemetryUrl": "https://diagnostics.example.com/v1/setup-telemetry"
}
```

## Protocol

One request. No authentication, no cookies, and no redirects (`redirect: "error"`).

```http
POST /v1/setup-telemetry HTTP/1.1
Content-Type: application/json
Accept: application/json

{
  "deployment_id": "550e8400-e29b-41d4-a716-446655440000",
  "os_type": "macos",
  "os_version": "14.6",
  "ram_tier": "16G",
  "app_version": "0.2.7"
}
```

### Fields

The payload strictly contains only these five keys:

| Field           | Format                                  | Notes                                                                    |
| --------------- | --------------------------------------- | ------------------------------------------------------------------------ |
| `deployment_id` | UUID v4 string                          | Fresh random anonymous ID generated at send time; unlinkable to accounts |
| `os_type`       | `"macos" \| "windows" \| "linux"`       | Coarse OS family                                                         |
| `os_version`    | `"14.6"`, `"11"`, `"10"`, `"6.8"`, etc. | Coarse major or `major.minor` version (no build hashes or hostnames)     |
| `ram_tier`      | `"8G" \| "16G" \| "24G" \| "32G+"`      | Bucketed physical memory tier                                            |
| `app_version`   | Semver string (e.g. `"0.2.7"`)          | Effective desktop app version (shell or active 2+1 bundle version)       |

No audio, transcripts, chats, account identifiers, error codes, crash stacks,
or usage counts are ever collected or sent.

### Response

Any `2xx` (for example `202 Accepted` or `204 No Content`) acknowledges
receipt. Non-`2xx` responses and timeouts (10 s) are ignored silently by the
client.

## Running a receiver

Deploy `POST /v1/setup-telemetry` on the same private-backed domain as the
diagnostics upload receiver (`POST /v1/reports`) so internal dashboards can
query install distributions over the intranet without exposing the receiver URL
in open-source code:

- Accept unauthenticated JSON payloads up to 1 KiB, validate the exact 5 keys
  and enum values, and rate-limit per client address.
- Store only the 5 fields plus a server-side `received_at` timestamp (do not
  persist raw client IP addresses alongside `deployment_id`), deduplicating on
  `deployment_id`.
- Set `LINGER_SETUP_TELEMETRY_URL` in GitHub repository Actions secrets so
  official release and test-pack workflows inject the URL at build time while
  keeping it masked in logs.

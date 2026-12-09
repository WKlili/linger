import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// `pnpm dev` runs the RustXNG sidecar web search uses, as docker-compose.yml
// does, on the loopback origin named by RUSTXNG_URL. When RUSTXNG_URL points
// at another host, or is unset, this script exits cleanly and lets TeamHub use
// that remote endpoint or fall back to local browser search.

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const DEFAULT_SETTINGS_PATH = path.join(
  REPO_ROOT,
  "deploy",
  "rustxng",
  "settings.toml",
);

export type RustXNGDevPlan =
  | { action: "skip"; reason: string }
  | {
      action: "run";
      httpPort: number;
      settingsPath: string;
    };

export function planDevRustXNG(
  environment: NodeJS.ProcessEnv,
  settingsPath: string = DEFAULT_SETTINGS_PATH,
): RustXNGDevPlan {
  const url = environment.RUSTXNG_URL?.trim();
  if (!url)
    return {
      action: "skip",
      reason: "RUSTXNG_URL is unset; skipping local RustXNG sidecar.",
    };
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error("RUSTXNG_URL must be an http or https origin.");
  if (!LOOPBACK_HOSTS.has(parsed.hostname))
    return {
      action: "skip",
      reason: `Using the RustXNG server at ${parsed.origin} that RUSTXNG_URL names.`,
    };
  const httpPort = Number(
    parsed.port || (parsed.protocol === "https:" ? 443 : 80),
  );
  return {
    action: "run",
    httpPort,
    settingsPath,
  };
}

function onPath(command: string): boolean {
  const probe =
    process.platform === "win32"
      ? spawnSync("where", [command], { stdio: "ignore" })
      : spawnSync("sh", ["-c", 'command -v "$1"', "sh", command], {
          stdio: "ignore",
        });
  return probe.status === 0;
}

async function answers(httpPort: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${httpPort}/config`, {
      signal: AbortSignal.timeout(1_000),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

const INSTALL_HINT =
  "RustXNG binary (`rustxng`) was not found on PATH; skipping local RustXNG sidecar. Build it with `node scripts/prepare-native-search-tools.mjs` or run `docker compose up rustxng` to enable fast HTTP metasearch.";

export async function runDevRustXNG(
  environment: NodeJS.ProcessEnv,
): Promise<number> {
  const plan = planDevRustXNG(environment);
  if (plan.action === "skip") {
    console.log(plan.reason);
    return 0;
  }
  if (await answers(plan.httpPort)) {
    console.log(
      `A RustXNG server already answers on port ${plan.httpPort}; using it.`,
    );
    return 0;
  }
  if (!onPath("rustxng")) {
    console.warn(INSTALL_HINT);
    return 0;
  }
  const child = spawn(
    "rustxng",
    [
      "--bind",
      "127.0.0.1",
      "--port",
      String(plan.httpPort),
      "--config",
      plan.settingsPath,
    ],
    {
      env: { ...environment, SEARXNG_SETTINGS_PATH: plan.settingsPath },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => child.kill(signal));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(signal ? 0 : (code ?? 1)));
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.exitCode = await runDevRustXNG(process.env);

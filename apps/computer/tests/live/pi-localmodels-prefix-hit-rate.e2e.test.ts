import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface LiveChatMessage {
  role?: string;
  content?: unknown;
}

interface LiveChatCompletionBody {
  model?: string;
  messages?: LiveChatMessage[];
  tools?: unknown[];
  prompt_cache_key?: string;
  store?: unknown;
}

interface LiveStreamTimings {
  cache_n?: number;
  prompt_n?: number;
  prompt_ms?: number;
}

interface LiveStreamUsage {
  prompt_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

interface TappedLiveExchange {
  rawBody: string;
  parsedBody: LiveChatCompletionBody;
  headers: IncomingHttpHeaders;
  statusCode: number;
  timings?: LiveStreamTimings;
  usage?: LiveStreamUsage;
}

interface KvCacheStatusTelemetry {
  cacheReadTokens: number;
  promptTokens: number;
  kvHitRatio: number;
}

const LIVE_URL = process.env.LINGER_LIVE_LOCALMODEL_URL?.trim() ?? "";
const LIVE_MODEL_ID = process.env.LINGER_LIVE_LOCALMODEL_ID?.trim() ?? "";
const LIVE_API_KEY =
  process.env.LINGER_LIVE_LOCALMODEL_API_KEY?.trim() || "localmodels-direct";
const LIVE_REASONING = process.env.LINGER_LIVE_LOCALMODEL_REASONING === "1";
const LIVE_THINKING_FORMAT =
  process.env.LINGER_LIVE_LOCALMODEL_THINKING_FORMAT?.trim() ?? "";
const LIVE_THINKING_LEVEL =
  process.env.LINGER_LIVE_LOCALMODEL_THINKING?.trim() ?? "";

const PI_CLI_PATH = fileURLToPath(
  new URL(
    "../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    import.meta.url,
  ),
);
const PI_MCP_PATH = fileURLToPath(
  new URL("../../tools/pi-mcp.mjs", import.meta.url),
);

function buildLiveStaticSystemPrompt(): string {
  const lines: string[] = [
    "# Linger Live Prefix-Cache Verification Prompt",
    "",
    "You are running a read-only workspace verification against a live local inference server.",
    "Always call the requested read-only tool before answering, and reply with only the requested fact.",
    "",
  ];
  for (let i = 1; i <= 80; i += 1) {
    lines.push(
      `## Static Rule ${i}`,
      `Rule ${i} defines deterministic read-only workspace inspection procedures for modules alpha_${i}, beta_${i}, and gamma_${i}.`,
      `Never fabricate file contents; inspect files with ls, read, or grep and keep responses short and exact.`,
      "",
    );
  }
  return lines.join("\n");
}

function parseSseMetrics(sseText: string): {
  timings?: LiveStreamTimings;
  usage?: LiveStreamUsage;
} {
  let timings: LiveStreamTimings | undefined;
  let usage: LiveStreamUsage | undefined;
  for (const rawLine of sseText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice("data:".length).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const frame = JSON.parse(data) as {
        timings?: LiveStreamTimings;
        usage?: LiveStreamUsage;
      };
      if (frame.timings && typeof frame.timings === "object") {
        timings = frame.timings;
      }
      if (frame.usage && typeof frame.usage === "object") {
        usage = frame.usage;
      }
    } catch {
      // Ignore malformed or partial SSE data frames.
    }
  }
  return { timings, usage };
}

function resolveUpstreamUrl(upstreamBaseUrl: string, requestUrl: string): URL {
  const base = upstreamBaseUrl.replace(/\/+$/, "");
  const suffix = requestUrl.startsWith("/") ? requestUrl : `/${requestUrl}`;
  if (base.endsWith("/v1") && suffix.startsWith("/v1/")) {
    return new URL(`${base}${suffix.slice("/v1".length)}`);
  }
  return new URL(`${base}${suffix}`);
}

async function startTransparentTapProxy(upstreamBaseUrl: string): Promise<{
  server: Server;
  port: number;
  exchanges: TappedLiveExchange[];
  close: () => Promise<void>;
}> {
  const exchanges: TappedLiveExchange[] = [];

  const server = createServer((request, response) => {
    void (async () => {
      try {
        const reqChunks: Buffer[] = [];
        for await (const chunk of request) {
          reqChunks.push(Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(reqChunks).toString("utf8");
        const targetUrl = resolveUpstreamUrl(
          upstreamBaseUrl,
          request.url ?? "/chat/completions",
        );

        const forwardHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(request.headers)) {
          const lower = key.toLowerCase();
          if (
            lower === "host" ||
            lower === "content-length" ||
            lower === "connection" ||
            lower === "transfer-encoding" ||
            value === undefined
          ) {
            continue;
          }
          forwardHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
        }

        const upstreamResponse = await fetch(targetUrl, {
          method: request.method ?? "POST",
          headers: forwardHeaders,
          body:
            request.method === "GET" || request.method === "HEAD"
              ? undefined
              : rawBody,
        });

        const responseHeaders: Record<string, string> = {};
        upstreamResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower === "transfer-encoding" || lower === "content-length") {
            return;
          }
          responseHeaders[key] = value;
        });
        response.writeHead(upstreamResponse.status, responseHeaders);

        const responseChunks: Buffer[] = [];
        if (upstreamResponse.body) {
          const reader = upstreamResponse.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const buf = Buffer.from(value);
            responseChunks.push(buf);
            response.write(buf);
          }
        }
        response.end();

        if (
          request.method === "POST" &&
          targetUrl.pathname.endsWith("/chat/completions")
        ) {
          const parsedBody = JSON.parse(rawBody) as LiveChatCompletionBody;
          const sseText = Buffer.concat(responseChunks).toString("utf8");
          const { timings, usage } = parseSseMetrics(sseText);
          exchanges.push({
            rawBody,
            parsedBody,
            headers: request.headers,
            statusCode: upstreamResponse.status,
            timings,
            usage,
          });
        }
      } catch (error) {
        if (!response.headersSent) {
          response.writeHead(502, { "content-type": "application/json" });
        }
        response.end(
          JSON.stringify({
            error: {
              message:
                error instanceof Error
                  ? error.message
                  : "Upstream tap proxy failure",
            },
          }),
        );
      }
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Live tap proxy failed to bind TCP port");
  }
  return {
    server,
    port: addr.port,
    exchanges,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

class LivePiRpcClient {
  #child: ChildProcessWithoutNullStreams;
  #stdout = "";
  #stderr = "";
  #settledCount = 0;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    child.stdout.on("data", (chunk: Buffer) => {
      this.#stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr += chunk.toString("utf8");
    });
  }

  sendPrompt(id: string, message: string): Promise<Record<string, unknown>> {
    const targetSettled = this.#settledCount + 1;
    this.#child.stdin.write(
      JSON.stringify({ id, type: "prompt", message }) + "\n",
    );
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for live agent_settled #${targetSettled}. stdout=${this.#stdout} stderr=${this.#stderr}`,
          ),
        );
      }, 90_000);
      const check = () => {
        let seen = 0;
        for (const raw of this.#stdout.split("\n")) {
          if (!raw.trim()) continue;
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (parsed.type === "agent_settled") {
              seen += 1;
              if (seen >= targetSettled) {
                this.#settledCount = seen;
                clearTimeout(timer);
                this.#child.stdout.off("data", check);
                resolve(parsed);
                return;
              }
            }
          } catch {
            // Ignore partial JSONL lines.
          }
        }
      };
      this.#child.stdout.on("data", check);
      check();
    });
  }

  readKvCacheStatuses(): KvCacheStatusTelemetry[] {
    const statuses: KvCacheStatusTelemetry[] = [];
    for (const raw of this.#stdout.split("\n")) {
      if (!raw.trim()) continue;
      try {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        if (
          frame.type === "extension_ui_request" &&
          frame.method === "setStatus" &&
          frame.statusKey === "linger.kv_cache" &&
          typeof frame.statusText === "string"
        ) {
          statuses.push(JSON.parse(frame.statusText) as KvCacheStatusTelemetry);
        }
      } catch {
        // Ignore partial or non-JSON lines.
      }
    }
    return statuses;
  }

  async close(): Promise<void> {
    this.#child.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
        resolve();
        return;
      }
      this.#child.once("exit", () => resolve());
    });
  }
}

function extractObservedCacheMetrics(exchange: TappedLiveExchange): {
  cacheN: number;
  promptN: number;
  totalPromptTokens: number;
} {
  if (
    exchange.timings &&
    typeof exchange.timings.cache_n === "number" &&
    typeof exchange.timings.prompt_n === "number"
  ) {
    const cacheN = Math.max(0, Math.trunc(exchange.timings.cache_n));
    const promptN = Math.max(0, Math.trunc(exchange.timings.prompt_n));
    return { cacheN, promptN, totalPromptTokens: cacheN + promptN };
  }
  const total = Math.max(0, Math.trunc(exchange.usage?.prompt_tokens ?? 0));
  const cached = Math.max(
    0,
    Math.trunc(exchange.usage?.prompt_tokens_details?.cached_tokens ?? 0),
  );
  return {
    cacheN: cached,
    promptN: Math.max(0, total - cached),
    totalPromptTokens: total,
  };
}

describe.runIf(Boolean(LIVE_URL && LIVE_MODEL_ID))(
  "Live localmodels prefix-cache hit-rate E2E gate",
  () => {
    it("achieves byte-identical wire prefix and >= 90% warm cache_n hit rate against a live local model server", async () => {
      const root = await mkdtemp(
        path.join(tmpdir(), "linger-pi-live-prefix-e2e-"),
      );
      let proxy:
        | {
            port: number;
            exchanges: TappedLiveExchange[];
            close: () => Promise<void>;
          }
        | undefined;

      try {
        await writeFile(
          path.join(root, "manifest.txt"),
          "PROJECT_CODE=LINGER-PREFIX-42\nSTATUS=READY\n",
          { mode: 0o600 },
        );
        await writeFile(
          path.join(root, "notes.txt"),
          "CHECKPOINT_NAME=DELTA-SEVEN\nOWNER=LOCALMODELS\n",
          { mode: 0o600 },
        );
        await writeFile(
          path.join(root, "metrics.txt"),
          "VERIFY_TOKEN=KV-CACHE-STABLE-9001\n",
          { mode: 0o600 },
        );

        proxy = await startTransparentTapProxy(LIVE_URL);

        const agentDir = path.join(root, "pi-home", ".pi", "agent");
        const sessionDir = path.join(root, "session-store");
        await mkdir(agentDir, { recursive: true });
        await mkdir(sessionDir, { recursive: true });

        const compat: Record<string, unknown> = {
          supportsDeveloperRole: false,
          supportsStore: false,
          sendSessionAffinityHeaders: true,
          sessionAffinityFormat: "openrouter",
          promptCacheKeyMode: "enabled",
        };
        if (LIVE_THINKING_FORMAT === "qwen-chat-template") {
          compat.supportsReasoningEffort = false;
          compat.thinkingFormat = "qwen-chat-template";
        }

        await writeFile(
          path.join(agentDir, "models.json"),
          JSON.stringify({
            providers: {
              "localmodels-lib-live-e2e": {
                baseUrl: `http://127.0.0.1:${proxy.port}/v1`,
                api: "openai-completions",
                apiKey: LIVE_API_KEY,
                headers: { Connection: "close" },
                models: [
                  {
                    id: LIVE_MODEL_ID,
                    name: LIVE_MODEL_ID,
                    reasoning: LIVE_REASONING,
                    input: ["text"],
                    contextWindow: 65536,
                    maxTokens: 2048,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    samplingParams: { temperature: 0 },
                    compat,
                  },
                ],
              },
            },
          }),
          { mode: 0o600 },
        );

        const systemPromptPath = path.join(root, "linger-instructions.md");
        await writeFile(systemPromptPath, buildLiveStaticSystemPrompt(), {
          mode: 0o600,
        });

        const sessionId = `live-prefix-e2e-${Date.now()}`;
        const args = [
          PI_CLI_PATH,
          "--mode",
          "rpc",
          "--session-dir",
          sessionDir,
          "--session-id",
          sessionId,
          "--no-extensions",
          "--no-mcp",
          "--no-skills",
          "--no-prompt-templates",
          "--no-context-files",
          "--no-approve",
          "--system-prompt",
          systemPromptPath,
          "--append-system-prompt",
          "",
          "--model",
          `localmodels-lib-live-e2e/${LIVE_MODEL_ID}`,
          "--extension",
          PI_MCP_PATH,
          "--tools",
          "read,grep,find,ls",
        ];
        if (LIVE_THINKING_LEVEL) {
          args.push("--thinking", LIVE_THINKING_LEVEL);
        }

        const client = new LivePiRpcClient(
          spawn(process.execPath, args, {
            cwd: root,
            env: {
              ...process.env,
              PI_CODING_AGENT_DIR: agentDir,
            },
            stdio: ["pipe", "pipe", "pipe"],
          }),
        );

        let kvStatuses: KvCacheStatusTelemetry[];
        try {
          expect(
            (
              await client.sendPrompt(
                "live-1",
                "Use the ls tool on the current directory, then use the read tool on manifest.txt and reply with only the PROJECT_CODE value.",
              )
            ).aborted,
          ).toBe(false);
          expect(
            (
              await client.sendPrompt(
                "live-2",
                "Use the read tool on notes.txt and reply with only the CHECKPOINT_NAME value.",
              )
            ).aborted,
          ).toBe(false);
          expect(
            (
              await client.sendPrompt(
                "live-3",
                "Use the grep tool to find VERIFY_TOKEN in metrics.txt and reply with only that token.",
              )
            ).aborted,
          ).toBe(false);
          kvStatuses = client.readKvCacheStatuses();
        } finally {
          await client.close();
        }

        const exchanges = proxy.exchanges;
        expect(exchanges.length).toBeGreaterThanOrEqual(3);

        const firstSystem = JSON.stringify(
          exchanges[0]!.parsedBody.messages?.[0],
        );
        const firstTools = JSON.stringify(exchanges[0]!.parsedBody.tools);

        for (let k = 0; k < exchanges.length; k += 1) {
          const ex = exchanges[k]!;
          expect(ex.statusCode).toBe(200);
          expect(JSON.stringify(ex.parsedBody.messages?.[0])).toBe(firstSystem);
          expect(JSON.stringify(ex.parsedBody.tools)).toBe(firstTools);
          expect(ex.headers["x-session-id"]).toBe(sessionId);
          expect(ex.parsedBody.prompt_cache_key).toBe(sessionId);
          expect("store" in ex.parsedBody).toBe(false);

          if (k >= 1) {
            const prevMessages = exchanges[k - 1]!.parsedBody.messages ?? [];
            const currMessages = ex.parsedBody.messages ?? [];
            expect(currMessages.length).toBeGreaterThan(prevMessages.length);
            expect(
              JSON.stringify(currMessages.slice(0, prevMessages.length)),
            ).toBe(JSON.stringify(prevMessages));

            const metrics = extractObservedCacheMetrics(ex);
            expect(metrics.totalPromptTokens).toBeGreaterThan(0);
            const hitRatio = metrics.cacheN / metrics.totalPromptTokens;
            expect(hitRatio).toBeGreaterThanOrEqual(0.9);
          }
        }

        if (kvStatuses.length === exchanges.length) {
          for (let k = 0; k < exchanges.length; k += 1) {
            const metrics = extractObservedCacheMetrics(exchanges[k]!);
            expect(kvStatuses[k]!.cacheReadTokens).toBe(metrics.cacheN);
          }
        }
      } finally {
        if (proxy) await proxy.close();
        await rm(root, { recursive: true, force: true });
      }
    }, 180_000);
  },
);

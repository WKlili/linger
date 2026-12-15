import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface ChatMessage {
  role?: string;
  content?: unknown;
  reasoning_content?: string;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
  tool_call_id?: string;
}

interface ChatCompletionRequest {
  model?: string;
  messages?: ChatMessage[];
  tools?: unknown[];
  chat_template_kwargs?: Record<string, unknown>;
  prompt_cache_key?: string;
}

interface TurnScript {
  reasoning?: string;
  content?: string;
  toolCall?: {
    id: string;
    name: string;
    argumentsJson: string;
  };
}

interface ServerTimings {
  cache_n: number;
  prompt_n: number;
  prompt_ms: number;
}

interface CacheServerRecord {
  sessionKey: string;
  slotIndex: number;
  promptTokens: number;
  timings: ServerTimings;
  hitRatio: number;
  headers: IncomingHttpHeaders;
  body: ChatCompletionRequest;
}

interface KvCacheStatusTelemetry {
  turnIndex: number;
  provider: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  promptTokens: number;
  outputTokens: number;
  kvHitRatio: number;
  deferredToolsLoaded: boolean;
  strataPinActive: boolean;
}

interface CacheSlot {
  index: number;
  sessionKey: string;
  cachedTokens: string[];
  lastUsedSeq: number;
}

const PI_CLI_PATH = fileURLToPath(
  new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    import.meta.url,
  ),
);
const PI_MCP_PATH = fileURLToPath(
  new URL("../tools/pi-mcp.mjs", import.meta.url),
);
const SHELL_TOOL = process.platform === "win32" ? "powershell" : "bash";

function buildRealisticSystemPrompt(): string {
  const sections: string[] = [
    "# Linger Local Agent Operating Manual",
    "",
    "You are an autonomous local engineering agent operating inside a deterministic workspace.",
    "Always preserve exact tool schemas, follow repository safety guidelines, and answer concisely.",
    "",
  ];
  for (let i = 1; i <= 75; i += 1) {
    sections.push(
      `## Operating Guideline ${i}`,
      `Guideline ${i} covers deterministic file inspection, bounded shell execution, structured error reporting, and reproducible verification steps across workspace modules alpha_${i}, beta_${i}, and gamma_${i}.`,
      `When inspecting module_${i}, confirm configuration invariants, validate inputs before mutations, and retain exact identifiers without injecting transient timestamps or random suffixes.`,
      "",
    );
  }
  return sections.join("\n");
}

function tokenizeDeterministic(text: string): string[] {
  const tokens: string[] = [];
  for (let i = 0; i < text.length; i += 4) {
    tokens.push(text.slice(i, i + 4));
  }
  return tokens;
}

function serializePromptForSlotCache(body: ChatCompletionRequest): string {
  const parts: string[] = [
    `<|template_kwargs|>${JSON.stringify(body.chat_template_kwargs ?? {})}`,
    `<|tools|>${JSON.stringify(body.tools ?? [])}`,
  ];
  for (const msg of body.messages ?? []) {
    parts.push(`<|msg|>${JSON.stringify(msg)}`);
  }
  return parts.join("\n");
}

function serializeGeneratedAssistantForSlotCache(script: TurnScript): string {
  const assistantMsg: ChatMessage = {
    role: "assistant",
    content:
      script.content && script.content.length > 0 ? script.content : null,
  };
  if (script.reasoning && script.reasoning.length > 0) {
    assistantMsg.reasoning_content = script.reasoning;
  }
  if (script.toolCall) {
    assistantMsg.tool_calls = [
      {
        id: script.toolCall.id,
        type: "function",
        function: {
          name: script.toolCall.name,
          arguments: script.toolCall.argumentsJson,
        },
      },
    ];
  }
  return `\n<|msg|>${JSON.stringify(assistantMsg)}`;
}

function longestCommonPrefixLen(a: string[], b: string[]): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) {
    i += 1;
  }
  return i;
}

function buildSseResponse(
  completionId: string,
  script: TurnScript,
  timings: ServerTimings,
  completionTokens: number,
): string {
  const frames: Array<Record<string, unknown>> = [];
  if (script.reasoning && script.reasoning.length > 0) {
    frames.push({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", reasoning_content: script.reasoning },
        },
      ],
    });
  }
  if (script.toolCall) {
    frames.push({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: script.toolCall.id,
                type: "function",
                function: {
                  name: script.toolCall.name,
                  arguments: script.toolCall.argumentsJson,
                },
              },
            ],
          },
        },
      ],
    });
  }
  if (script.content && script.content.length > 0) {
    frames.push({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: script.content },
        },
      ],
    });
  }
  const totalPromptTokens = timings.cache_n + timings.prompt_n;
  frames.push({
    id: completionId,
    object: "chat.completion.chunk",
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: script.toolCall ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: totalPromptTokens,
      prompt_tokens_details: { cached_tokens: timings.cache_n },
      completion_tokens: completionTokens,
      total_tokens: totalPromptTokens + completionTokens,
    },
    timings,
  });
  return (
    frames.map((frame) => `data: ${JSON.stringify(frame)}`).join("\n\n") +
    "\n\ndata: [DONE]\n\n"
  );
}

interface MockPrefixCacheServer {
  server: Server;
  port: number;
  records: CacheServerRecord[];
  close: () => Promise<void>;
}

async function startMockPrefixCacheServer(
  slotCount: number,
  pickTurnScript: (
    sessionKey: string,
    body: ChatCompletionRequest,
    sessionTurnIndex: number,
  ) => TurnScript,
): Promise<MockPrefixCacheServer> {
  const slots: CacheSlot[] = Array.from({ length: slotCount }, (_, index) => ({
    index,
    sessionKey: "",
    cachedTokens: [],
    lastUsedSeq: 0,
  }));
  const records: CacheServerRecord[] = [];
  const turnCountBySession = new Map<string, number>();
  let sequence = 0;

  const selectSlot = (
    sessionKey: string,
    promptTokens: string[],
  ): CacheSlot => {
    if (sessionKey.length > 0) {
      const pinned = slots.find((slot) => slot.sessionKey === sessionKey);
      if (pinned) {
        return pinned;
      }
      const empty = slots.find((slot) => slot.cachedTokens.length === 0);
      if (empty) {
        return empty;
      }
      // Evict the least-recently-used slot when all slots are occupied.
      return slots.reduce((oldest, candidate) =>
        candidate.lastUsedSeq < oldest.lastUsedSeq ? candidate : oldest,
      );
    }
    // Without session affinity, mirror llama-server longest-common-prefix routing.
    let bestSlot = slots[0]!;
    let bestLcp = longestCommonPrefixLen(bestSlot.cachedTokens, promptTokens);
    for (let i = 1; i < slots.length; i += 1) {
      const candidate = slots[i]!;
      const lcp = longestCommonPrefixLen(candidate.cachedTokens, promptTokens);
      if (
        lcp > bestLcp ||
        (lcp === bestLcp && candidate.lastUsedSeq < bestSlot.lastUsedSeq)
      ) {
        bestSlot = candidate;
        bestLcp = lcp;
      }
    }
    return bestSlot;
  };

  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(
        Buffer.concat(chunks).toString("utf8"),
      ) as ChatCompletionRequest;
      const headerSession =
        typeof request.headers["x-session-id"] === "string"
          ? request.headers["x-session-id"].trim()
          : "";
      const bodyCacheKey =
        typeof body.prompt_cache_key === "string"
          ? body.prompt_cache_key.trim()
          : "";
      const sessionKey = headerSession || bodyCacheKey;

      const promptTokens = tokenizeDeterministic(
        serializePromptForSlotCache(body),
      );
      const slot = selectSlot(sessionKey, promptTokens);
      const cacheN = longestCommonPrefixLen(slot.cachedTokens, promptTokens);
      const promptN = promptTokens.length - cacheN;
      const hitRatio =
        promptTokens.length > 0 ? cacheN / promptTokens.length : 0;
      const timings: ServerTimings = {
        cache_n: cacheN,
        prompt_n: promptN,
        prompt_ms: Math.round((promptN * 0.15 + 1.0) * 100) / 100,
      };

      const sessionBucket = sessionKey || "__ephemeral__";
      const sessionTurnIndex = turnCountBySession.get(sessionBucket) ?? 0;
      turnCountBySession.set(sessionBucket, sessionTurnIndex + 1);
      const script = pickTurnScript(sessionKey, body, sessionTurnIndex);
      const generatedTokens = tokenizeDeterministic(
        serializeGeneratedAssistantForSlotCache(script),
      );

      sequence += 1;
      slot.sessionKey = sessionKey;
      slot.cachedTokens = [...promptTokens, ...generatedTokens];
      slot.lastUsedSeq = sequence;

      records.push({
        sessionKey,
        slotIndex: slot.index,
        promptTokens: promptTokens.length,
        timings,
        hitRatio,
        headers: request.headers,
        body,
      });

      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      response.end(
        buildSseResponse(
          `chatcmpl-slot${slot.index}-seq${sequence}`,
          script,
          timings,
          generatedTokens.length,
        ),
      );
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock prefix cache server failed to bind TCP port");
  }
  return {
    server,
    port: address.port,
    records,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startMockComputerMcpServer(): Promise<{
  server: Server;
  port: number;
  close: () => Promise<void>;
}> {
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST") {
        response.writeHead(405);
        response.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number | string;
        method?: string;
      };
      if (message.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      const reply = (result: Record<string, unknown>) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ jsonrpc: "2.0", id: message.id, result }),
        );
      };
      if (message.method === "initialize") {
        reply({
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "linger-local-tools", version: "0.0.0-test" },
        });
        return;
      }
      if (message.method === "tools/list") {
        reply({
          tools: [
            {
              name: "ui_exec",
              description: "Execute UI automation script",
              inputSchema: {
                type: "object",
                properties: { code: { type: "string" } },
                required: ["code"],
              },
            },
            {
              name: "ui_reset",
              description: "Reset UI automation state",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        });
        return;
      }
      if (message.method === "tools/call") {
        reply({
          content: [{ type: "text", text: "ui-step-ok" }],
        });
        return;
      }
      reply({
        isError: true,
        content: [{ type: "text", text: "unexpected MCP call" }],
      });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock MCP server failed to bind TCP port");
  }
  return {
    server,
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

class PiRpcSessionClient {
  #child: ChildProcessWithoutNullStreams;
  #stdout = "";
  #stderr = "";
  #answeredReviews = new Set<string>();
  #settledCount = 0;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    child.stdout.on("data", (chunk: Buffer) => {
      this.#stdout += chunk.toString("utf8");
      for (const raw of this.#stdout.split("\n")) {
        if (!raw.trim()) continue;
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (
            parsed.type === "extension_ui_request" &&
            parsed.method === "input" &&
            parsed.title === "linger.permission_review" &&
            typeof parsed.id === "string" &&
            !this.#answeredReviews.has(parsed.id)
          ) {
            this.#answeredReviews.add(parsed.id);
            child.stdin.write(
              JSON.stringify({
                type: "extension_ui_response",
                id: parsed.id,
                value: JSON.stringify({ allow: true }),
              }) + "\n",
            );
          }
        } catch {
          // Ignore partial JSONL lines.
        }
      }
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
            `Timed out waiting for agent_settled #${targetSettled}. stdout=${this.#stdout} stderr=${this.#stderr}`,
          ),
        );
      }, 20_000);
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

async function writeLocalModelsProfile(
  agentDir: string,
  serverPort: number,
): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "localmodels-lib-test-qwen": {
          baseUrl: `http://127.0.0.1:${serverPort}/v1`,
          api: "openai-completions",
          apiKey: "localmodels-direct",
          headers: { Connection: "close" },
          models: [
            {
              id: "test-qwen",
              name: "Test Qwen",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: "low",
                medium: "medium",
                high: "high",
                xhigh: null,
                max: null,
              },
              input: ["text"],
              contextWindow: 65536,
              maxTokens: 16384,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              compat: {
                supportsDeveloperRole: false,
                supportsStore: false,
                sendSessionAffinityHeaders: true,
                sessionAffinityFormat: "openrouter",
                promptCacheKeyMode: "enabled",
                supportsReasoningEffort: false,
                thinkingFormat: "qwen-chat-template",
              },
            },
          ],
        },
      },
    }),
    { mode: 0o600 },
  );
}

function spawnPiRpcSession(options: {
  cwd: string;
  agentDir: string;
  systemPromptPath: string;
  mcpConfigPath?: string;
  sessionDir?: string;
  sessionId?: string;
  noTools?: boolean;
}): PiRpcSessionClient {
  const args: string[] = [PI_CLI_PATH, "--mode", "rpc"];
  if (options.sessionDir && options.sessionId) {
    args.push(
      "--session-dir",
      options.sessionDir,
      "--session-id",
      options.sessionId,
    );
  } else {
    args.push("--no-session");
  }
  args.push(
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-approve",
    "--system-prompt",
    options.systemPromptPath,
    "--append-system-prompt",
    "",
    "--model",
    "localmodels-lib-test-qwen/test-qwen",
    "--thinking",
    "medium",
  );
  if (options.noTools) {
    args.push("--no-tools");
  } else {
    args.push(
      "--extension",
      PI_MCP_PATH,
      "--tools",
      `read,${SHELL_TOOL},edit,write,grep,find,ls,tool_search,mcp__*`,
    );
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: options.agentDir,
  };
  if (options.mcpConfigPath) {
    env.LINGER_PI_MANAGED_MCP_CONFIG = options.mcpConfigPath;
  }

  return new PiRpcSessionClient(
    spawn(process.execPath, args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );
}

describe("Pi localmodels prefix-cache hit-rate CI gate", () => {
  it("achieves >= 90% warm prefix hit rate with monotonically rising cache_n and zero telemetry discrepancy", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "linger-pi-hitrate-happy-"));
    let mcp: { close: () => Promise<void>; port: number } | undefined;
    let cacheServer: MockPrefixCacheServer | undefined;

    try {
      await writeFile(
        path.join(root, "target.txt"),
        "Deterministic fixture file for read tool verification.\n",
        { mode: 0o600 },
      );

      mcp = await startMockComputerMcpServer();
      const scripts: TurnScript[] = [
        {
          reasoning: "Step 1: run ui_exec.",
          toolCall: {
            id: "call_1",
            name: "mcp__computer__ui_exec",
            argumentsJson: JSON.stringify({ code: "return 'ok';" }),
          },
        },
        {
          reasoning: "Step 2: verify workspace with shell.",
          toolCall: {
            id: "call_2",
            name: SHELL_TOOL,
            argumentsJson: JSON.stringify({ command: "echo hit-rate-ok" }),
          },
        },
        {
          reasoning: "Step 3: read target.txt.",
          toolCall: {
            id: "call_3",
            name: "read",
            argumentsJson: JSON.stringify({ path: "target.txt" }),
          },
        },
        {
          reasoning: "Step 4: summarize Run 1.",
          content: "Run 1 finished with ui_exec, shell, and read verified.",
        },
        {
          reasoning: "Step 5: respond to follow-up prompt.",
          content: "Run 2 confirmed the cached prefix stayed warm.",
        },
      ];

      cacheServer = await startMockPrefixCacheServer(
        1,
        (_sessionKey, _body, turnIndex) =>
          scripts[turnIndex] ?? { content: "done" },
      );

      const agentDir = path.join(root, "pi-home", ".pi", "agent");
      const sessionDir = path.join(root, "session-store");
      await writeLocalModelsProfile(agentDir, cacheServer.port);
      await mkdir(sessionDir, { recursive: true });

      const mcpConfigPath = path.join(root, "linger-mcp.json");
      await writeFile(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            computer: {
              type: "http",
              url: `http://127.0.0.1:${mcp.port}/mcp/computer`,
            },
          },
        }),
        { mode: 0o600 },
      );

      const systemPromptPath = path.join(root, "linger-instructions.md");
      await writeFile(systemPromptPath, buildRealisticSystemPrompt(), {
        mode: 0o600,
      });

      const sessionId = "session-hitrate-happy-001";
      const client = spawnPiRpcSession({
        cwd: root,
        agentDir,
        systemPromptPath,
        mcpConfigPath,
        sessionDir,
        sessionId,
      });

      let kvStatuses: KvCacheStatusTelemetry[];
      try {
        const settled1 = await client.sendPrompt(
          "run-1",
          "Run the three-step inspection checklist.",
        );
        expect(settled1.aborted).toBe(false);

        const settled2 = await client.sendPrompt(
          "run-2",
          "Confirm everything stayed warm on follow-up.",
        );
        expect(settled2.aborted).toBe(false);
        kvStatuses = client.readKvCacheStatuses();
      } finally {
        await client.close();
      }

      expect(cacheServer.records).toHaveLength(5);
      expect(cacheServer.records[0]!.promptTokens).toBeGreaterThanOrEqual(2000);
      expect(cacheServer.records[0]!.timings.cache_n).toBe(0);

      for (let k = 1; k < cacheServer.records.length; k += 1) {
        const prev = cacheServer.records[k - 1]!;
        const curr = cacheServer.records[k]!;
        const ratio =
          curr.timings.cache_n / (curr.timings.cache_n + curr.timings.prompt_n);
        expect(ratio).toBeGreaterThanOrEqual(0.9);
        expect(curr.timings.cache_n).toBeGreaterThan(prev.timings.cache_n);
        expect(curr.sessionKey).toBe(sessionId);
      }

      expect(kvStatuses).toHaveLength(cacheServer.records.length);
      for (let k = 0; k < cacheServer.records.length; k += 1) {
        const serverRec = cacheServer.records[k]!;
        const telemetry = kvStatuses[k]!;
        expect(telemetry.cacheReadTokens).toBe(serverRec.timings.cache_n);
        expect(telemetry.promptTokens).toBe(
          serverRec.timings.cache_n + serverRec.timings.prompt_n,
        );
      }
    } finally {
      if (mcp) await mcp.close();
      if (cacheServer) await cacheServer.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("pins interleaved dual sessions to dedicated slots via x-session-id and prompt_cache_key at >= 90% warm hit rate", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "linger-pi-hitrate-2slot-"));
    let mcp: { close: () => Promise<void>; port: number } | undefined;
    let cacheServer: MockPrefixCacheServer | undefined;

    try {
      await writeFile(
        path.join(root, "alpha.txt"),
        "Alpha session workspace content.\n",
        { mode: 0o600 },
      );
      await writeFile(
        path.join(root, "beta.txt"),
        "Beta session workspace content.\n",
        { mode: 0o600 },
      );

      mcp = await startMockComputerMcpServer();
      const sessionA = "session-affinity-alpha";
      const sessionB = "session-affinity-beta";
      const scriptsBySession: Record<string, TurnScript[]> = {
        [sessionA]: [
          {
            reasoning: "Alpha turn 0: read alpha.txt.",
            toolCall: {
              id: "call_a_1",
              name: "read",
              argumentsJson: JSON.stringify({ path: "alpha.txt" }),
            },
          },
          {
            reasoning: "Alpha turn 1: finalize Run 1.",
            content: "Alpha Run 1 complete.",
          },
          {
            reasoning: "Alpha turn 2: answer Run 2 follow-up.",
            content: "Alpha Run 2 complete on pinned slot.",
          },
          {
            reasoning: "Alpha turn 3: answer Run 3 follow-up.",
            content: "Alpha Run 3 complete on pinned slot.",
          },
        ],
        [sessionB]: [
          {
            reasoning: "Beta turn 0: read beta.txt.",
            toolCall: {
              id: "call_b_1",
              name: "read",
              argumentsJson: JSON.stringify({ path: "beta.txt" }),
            },
          },
          {
            reasoning: "Beta turn 1: finalize Run 1.",
            content: "Beta Run 1 complete.",
          },
          {
            reasoning: "Beta turn 2: answer Run 2 follow-up.",
            content: "Beta Run 2 complete on pinned slot.",
          },
          {
            reasoning: "Beta turn 3: answer Run 3 follow-up.",
            content: "Beta Run 3 complete on pinned slot.",
          },
        ],
      };

      cacheServer = await startMockPrefixCacheServer(
        2,
        (sessionKey, _body, turnIndex) =>
          scriptsBySession[sessionKey]?.[turnIndex] ?? { content: "done" },
      );

      const agentDir = path.join(root, "pi-home", ".pi", "agent");
      const sessionDirA = path.join(root, "sessions-a");
      const sessionDirB = path.join(root, "sessions-b");
      await writeLocalModelsProfile(agentDir, cacheServer.port);
      await mkdir(sessionDirA, { recursive: true });
      await mkdir(sessionDirB, { recursive: true });

      const mcpConfigPath = path.join(root, "linger-mcp.json");
      await writeFile(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            computer: {
              type: "http",
              url: `http://127.0.0.1:${mcp.port}/mcp/computer`,
            },
          },
        }),
        { mode: 0o600 },
      );

      const systemPromptPath = path.join(root, "linger-instructions.md");
      await writeFile(systemPromptPath, buildRealisticSystemPrompt(), {
        mode: 0o600,
      });

      const clientA = spawnPiRpcSession({
        cwd: root,
        agentDir,
        systemPromptPath,
        mcpConfigPath,
        sessionDir: sessionDirA,
        sessionId: sessionA,
      });
      const clientB = spawnPiRpcSession({
        cwd: root,
        agentDir,
        systemPromptPath,
        mcpConfigPath,
        sessionDir: sessionDirB,
        sessionId: sessionB,
      });

      let statusesA: KvCacheStatusTelemetry[];
      let statusesB: KvCacheStatusTelemetry[];
      try {
        expect(
          (await clientA.sendPrompt("a1", "Inspect alpha.txt")).aborted,
        ).toBe(false);
        expect(
          (await clientB.sendPrompt("b1", "Inspect beta.txt")).aborted,
        ).toBe(false);
        expect(
          (await clientA.sendPrompt("a2", "Alpha follow-up after Beta"))
            .aborted,
        ).toBe(false);
        expect(
          (await clientB.sendPrompt("b2", "Beta follow-up after Alpha"))
            .aborted,
        ).toBe(false);
        expect(
          (await clientA.sendPrompt("a3", "Alpha third turn")).aborted,
        ).toBe(false);
        expect(
          (await clientB.sendPrompt("b3", "Beta third turn")).aborted,
        ).toBe(false);
        statusesA = clientA.readKvCacheStatuses();
        statusesB = clientB.readKvCacheStatuses();
      } finally {
        await clientA.close();
        await clientB.close();
      }

      const recordsA = cacheServer.records.filter(
        (rec) => rec.sessionKey === sessionA,
      );
      const recordsB = cacheServer.records.filter(
        (rec) => rec.sessionKey === sessionB,
      );
      expect(recordsA).toHaveLength(4);
      expect(recordsB).toHaveLength(4);

      const slotA = recordsA[0]!.slotIndex;
      const slotB = recordsB[0]!.slotIndex;
      expect(slotA).not.toBe(slotB);

      for (const [sessionId, records, statuses] of [
        [sessionA, recordsA, statusesA],
        [sessionB, recordsB, statusesB],
      ] as const) {
        expect(statuses).toHaveLength(records.length);
        const expectedSlot = records[0]!.slotIndex;
        for (let k = 0; k < records.length; k += 1) {
          const rec = records[k]!;
          expect(rec.slotIndex).toBe(expectedSlot);
          expect(rec.headers["x-session-id"]).toBe(sessionId);
          expect(rec.body.prompt_cache_key).toBe(sessionId);
          expect(statuses[k]!.cacheReadTokens).toBe(rec.timings.cache_n);
          if (k >= 1) {
            const ratio =
              rec.timings.cache_n /
              (rec.timings.cache_n + rec.timings.prompt_n);
            expect(ratio).toBeGreaterThanOrEqual(0.9);
            expect(rec.timings.cache_n).toBeGreaterThan(
              records[k - 1]!.timings.cache_n,
            );
          }
        }
      }
    } finally {
      if (mcp) await mcp.close();
      if (cacheServer) await cacheServer.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("detects single-slot KV eviction when a foreign --no-session call interrupts a warm session", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "linger-pi-hitrate-eviction-"),
    );
    let mcp: { close: () => Promise<void>; port: number } | undefined;
    let cacheServer: MockPrefixCacheServer | undefined;

    try {
      await writeFile(
        path.join(root, "notes.txt"),
        "Foreground session fixture file.\n",
        { mode: 0o600 },
      );

      mcp = await startMockComputerMcpServer();
      const fgSessionId = "session-foreground-single-slot";
      const fgScripts: TurnScript[] = [
        {
          reasoning: "Read notes.txt first.",
          toolCall: {
            id: "call_fg_1",
            name: "read",
            argumentsJson: JSON.stringify({ path: "notes.txt" }),
          },
        },
        {
          reasoning: "Report notes contents.",
          content: "Foreground Run 1 complete.",
        },
        {
          reasoning: "Continue foreground conversation after eviction.",
          content: "Foreground Run 2 complete.",
        },
      ];

      cacheServer = await startMockPrefixCacheServer(
        1,
        (sessionKey, _body, turnIndex) => {
          if (sessionKey === fgSessionId) {
            return fgScripts[turnIndex] ?? { content: "done" };
          }
          return { content: '{"allow":true}' };
        },
      );

      const agentDir = path.join(root, "pi-home", ".pi", "agent");
      const sessionDir = path.join(root, "session-fg");
      await writeLocalModelsProfile(agentDir, cacheServer.port);
      await mkdir(sessionDir, { recursive: true });

      const mcpConfigPath = path.join(root, "linger-mcp.json");
      await writeFile(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            computer: {
              type: "http",
              url: `http://127.0.0.1:${mcp.port}/mcp/computer`,
            },
          },
        }),
        { mode: 0o600 },
      );

      const fgPromptPath = path.join(root, "fg-instructions.md");
      await writeFile(fgPromptPath, buildRealisticSystemPrompt(), {
        mode: 0o600,
      });
      const foreignPromptPath = path.join(root, "foreign-judge.md");
      await writeFile(
        foreignPromptPath,
        "You are an isolated stateless permission reviewer. Respond with JSON only.",
        { mode: 0o600 },
      );

      const fgClient = spawnPiRpcSession({
        cwd: root,
        agentDir,
        systemPromptPath: fgPromptPath,
        mcpConfigPath,
        sessionDir,
        sessionId: fgSessionId,
      });

      let fgStatuses: KvCacheStatusTelemetry[];
      try {
        expect(
          (await fgClient.sendPrompt("fg-1", "Read notes.txt and summarize."))
            .aborted,
        ).toBe(false);

        // Inject a foreign --no-session --no-tools call onto the same 1-slot server.
        const foreignClient = spawnPiRpcSession({
          cwd: root,
          agentDir,
          systemPromptPath: foreignPromptPath,
          noTools: true,
        });
        try {
          expect(
            (
              await foreignClient.sendPrompt(
                "judge-1",
                "Evaluate whether reading notes.txt is safe.",
              )
            ).aborted,
          ).toBe(false);
        } finally {
          await foreignClient.close();
        }

        // Next foreground turn hits an evicted slot.
        expect(
          (await fgClient.sendPrompt("fg-2", "Continue with next step."))
            .aborted,
        ).toBe(false);
        fgStatuses = fgClient.readKvCacheStatuses();
      } finally {
        await fgClient.close();
      }

      const fgRecords = cacheServer.records.filter(
        (rec) => rec.sessionKey === fgSessionId,
      );
      expect(fgRecords).toHaveLength(3);
      expect(cacheServer.records).toHaveLength(4);

      // Turn 1 before eviction was warm (>= 90%).
      const warmBeforeEviction =
        fgRecords[1]!.timings.cache_n /
        (fgRecords[1]!.timings.cache_n + fgRecords[1]!.timings.prompt_n);
      expect(warmBeforeEviction).toBeGreaterThanOrEqual(0.9);

      // Turn 2 after the foreign --no-session call drops below 10% hit rate.
      const evictedTurn = fgRecords[2]!;
      const evictedRatio =
        evictedTurn.timings.cache_n /
        (evictedTurn.timings.cache_n + evictedTurn.timings.prompt_n);
      expect(evictedRatio).toBeLessThan(0.1);

      expect(fgStatuses).toHaveLength(3);
      expect(fgStatuses[2]!.cacheReadTokens).toBe(evictedTurn.timings.cache_n);
      expect(fgStatuses[2]!.kvHitRatio).toBeLessThan(0.1);
    } finally {
      if (mcp) await mcp.close();
      if (cacheServer) await cacheServer.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

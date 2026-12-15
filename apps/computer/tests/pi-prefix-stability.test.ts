import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface RecordedChatMessage {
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

interface RecordedToolDefinition {
  type?: string;
  function?: {
    name?: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

interface RecordedChatCompletionBody {
  model?: string;
  messages?: RecordedChatMessage[];
  tools?: RecordedToolDefinition[];
  tool_choice?: unknown;
  chat_template_kwargs?: Record<string, unknown>;
  prompt_cache_key?: string;
  store?: unknown;
  stream?: boolean;
}

interface RecordedWireRequest {
  rawBody: string;
  parsedBody: RecordedChatCompletionBody;
  headers: IncomingHttpHeaders;
}

interface MockTurnScript {
  reasoning: string;
  content?: string;
  toolCall?: {
    id: string;
    name: string;
    argumentsJson: string;
  };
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

const STATIC_SYSTEM_PREFIX = [
  "# Linger Agent Static Prefix",
  "",
  "Follow tool declarations and repository instructions deterministically.",
  "Keep replies concise and verifiable.",
].join("\n");

const ISO_TIMESTAMP_PATTERN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function isCompactionRequest(body: RecordedChatCompletionBody): boolean {
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    return false;
  }
  const userMessage = body.messages?.find((msg) => msg.role === "user");
  const text =
    typeof userMessage?.content === "string"
      ? userMessage.content
      : JSON.stringify(userMessage?.content ?? "");
  return text.includes("<conversation>") || text.includes("# Conversation");
}

function buildSseCompletionPayload(
  completionId: string,
  script: MockTurnScript,
  promptTokens: number,
  cachedTokens: number,
): string {
  const frames: Array<Record<string, unknown>> = [];
  if (script.reasoning.length > 0) {
    frames.push({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            reasoning_content: script.reasoning,
          },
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
  if (script.content !== undefined && script.content.length > 0) {
    frames.push({
      id: completionId,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: script.content,
          },
        },
      ],
    });
  }
  const finishReason = script.toolCall ? "tool_calls" : "stop";
  frames.push({
    id: completionId,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage: {
      prompt_tokens: promptTokens,
      prompt_tokens_details: { cached_tokens: cachedTokens },
      completion_tokens: 24,
      total_tokens: promptTokens + 24,
    },
    timings: {
      cache_n: cachedTokens,
      prompt_n: Math.max(0, promptTokens - cachedTokens),
      prompt_ms: 12.5,
    },
  });
  return (
    frames.map((frame) => `data: ${JSON.stringify(frame)}`).join("\n\n") +
    "\n\ndata: [DONE]\n\n"
  );
}

async function startMockComputerMcpServer(): Promise<{
  server: Server;
  port: number;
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
        params?: { name?: string };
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
                properties: {
                  action: { type: "string" },
                  code: { type: "string" },
                  options: {
                    type: "object",
                    properties: {
                      dryRun: { type: "boolean" },
                      timeoutMs: { type: "number" },
                    },
                  },
                },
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
          content: [
            {
              type: "text",
              text:
                message.params?.name === "ui_exec"
                  ? "ui_exec completed cleanly: window state captured across panel A, panel B, and summary status bar."
                  : "ui_reset completed.",
            },
          ],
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
  return { server, port: address.port };
}

class PiRpcHarness {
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
          // Ignore partial JSONL lines while buffering stdout.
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

  sendCompact(id: string): Promise<Record<string, unknown>> {
    this.#child.stdin.write(JSON.stringify({ id, type: "compact" }) + "\n");
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for compact response ${id}. stdout=${this.#stdout} stderr=${this.#stderr}`,
          ),
        );
      }, 20_000);
      const check = () => {
        for (const raw of this.#stdout.split("\n")) {
          if (!raw.trim()) continue;
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (
              parsed.type === "response" &&
              parsed.id === id &&
              parsed.command === "compact"
            ) {
              clearTimeout(timer);
              this.#child.stdout.off("data", check);
              resolve(parsed);
              return;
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

describe("Pi localmodels wire prefix stability gate", () => {
  it("preserves byte-identical system prompt, tool schemas, session affinity, and append-only prefix across turns, runs, and compaction", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "linger-pi-prefix-stable-"));
    let mcpServer: Server | undefined;
    let wireServer: Server | undefined;
    const mainRequests: RecordedWireRequest[] = [];
    const compactionRequests: RecordedWireRequest[] = [];

    try {
      const fixtureFile = path.join(root, "fixture-notes.txt");
      await writeFile(
        fixtureFile,
        [
          "Alpha checklist: verify deterministic wire serialization.",
          "Beta checklist: confirm session affinity headers stay pinned.",
          "Gamma checklist: validate post-compaction append-only resumption.",
        ].join("\n"),
        { mode: 0o600 },
      );

      const mcp = await startMockComputerMcpServer();
      mcpServer = mcp.server;

      const mainTurnScripts: MockTurnScript[] = [
        // Run 1, Turn 0 -> tool_call #1: mcp__computer__ui_exec (canonical key order)
        {
          reasoning: "Inspect UI state through computer tool first.",
          toolCall: {
            id: "call_ui_1",
            name: "mcp__computer__ui_exec",
            argumentsJson: JSON.stringify({
              action: "inspect",
              code: "return 'ok';",
              options: { dryRun: true, timeoutMs: 250 },
            }),
          },
        },
        // Run 1, Turn 1 -> tool_call #2: shell tool
        {
          reasoning: "UI snapshot succeeded; verify workspace via shell tool.",
          toolCall: {
            id: "call_shell_2",
            name: SHELL_TOOL,
            argumentsJson: JSON.stringify({
              command: "echo prefix-stability-shell-ok",
            }),
          },
        },
        // Run 1, Turn 2 -> final reply
        {
          reasoning: "Both tool calls succeeded; summarize clearly.",
          content:
            "Run 1 complete: UI inspection confirmed panels A and B, and the shell check returned prefix-stability-shell-ok with deterministic state.",
        },
        // Run 2, Turn 0 -> tool_call #3: read fixture file
        {
          reasoning: "Read the fixture checklist file for the follow-up turn.",
          toolCall: {
            id: "call_read_3",
            name: "read",
            argumentsJson: JSON.stringify({ path: "fixture-notes.txt" }),
          },
        },
        // Run 2, Turn 1 -> final reply
        {
          reasoning: "Checklist read complete; deliver concise confirmation.",
          content:
            "Run 2 complete: confirmed Alpha, Beta, and Gamma checklist lines from fixture-notes.txt with zero wire drift.",
        },
        // Run 3 (post-compaction), Turn 0 -> tool_call #4: read fixture file again
        {
          reasoning:
            "Re-check fixture notes after explicit compaction boundary.",
          toolCall: {
            id: "call_read_4",
            name: "read",
            argumentsJson: JSON.stringify({ path: "fixture-notes.txt" }),
          },
        },
        // Run 3 (post-compaction), Turn 1 -> final reply
        {
          reasoning: "Post-compaction read verified; return final reply.",
          content: "Run 3 complete: post-compaction prefix remained stable.",
        },
      ];

      wireServer = createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const rawBody = Buffer.concat(chunks).toString("utf8");
          const parsedBody = JSON.parse(rawBody) as RecordedChatCompletionBody;
          const recorded: RecordedWireRequest = {
            rawBody,
            parsedBody,
            headers: request.headers,
          };

          response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });

          if (isCompactionRequest(parsedBody)) {
            compactionRequests.push(recorded);
            response.end(
              buildSseCompletionPayload(
                `chatcmpl-compact-${compactionRequests.length}`,
                {
                  reasoning: "Summarize completed runs concisely.",
                  content:
                    "Summary: Run 1 verified ui_exec and shell output; Run 2 read fixture-notes.txt.",
                },
                320,
                0,
              ),
            );
            return;
          }

          const turnIndex = mainRequests.length;
          mainRequests.push(recorded);
          const script = mainTurnScripts[turnIndex];
          if (!script) {
            response.end(
              buildSseCompletionPayload(
                `chatcmpl-extra-${turnIndex}`,
                { reasoning: "", content: "Unexpected extra turn." },
                128,
                0,
              ),
            );
            return;
          }
          const promptTokens = 400 + turnIndex * 60;
          const cachedTokens = turnIndex === 0 ? 0 : promptTokens - 50;
          response.end(
            buildSseCompletionPayload(
              `chatcmpl-main-${turnIndex}`,
              script,
              promptTokens,
              cachedTokens,
            ),
          );
        })();
      });
      await new Promise<void>((resolve) =>
        wireServer!.listen(0, "127.0.0.1", resolve),
      );
      const wireAddr = wireServer.address();
      if (!wireAddr || typeof wireAddr === "string") {
        throw new Error("Wire recorder server failed to bind TCP port");
      }

      const agentDir = path.join(root, "pi-home", ".pi", "agent");
      const sessionDir = path.join(root, "session-store");
      await mkdir(agentDir, { recursive: true });
      await mkdir(sessionDir, { recursive: true });

      const sessionId = "session-prefix-stability-001";
      await writeFile(
        path.join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            "localmodels-lib-test-qwen": {
              baseUrl: `http://127.0.0.1:${wireAddr.port}/v1`,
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

      await writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({
          defaultProvider: "localmodels-lib-test-qwen",
          defaultModel: "test-qwen",
          defaultThinkingLevel: "medium",
          compaction: {
            enabled: true,
            keepRecentTokens: 1,
            reserveTokens: 128,
          },
        }),
        { mode: 0o600 },
      );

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

      const instructionsPath = path.join(root, "linger-instructions.md");
      await writeFile(
        instructionsPath,
        `${STATIC_SYSTEM_PREFIX}\n\n## Dynamic Workspace Context\nTarget fixture: fixture-notes.txt\n`,
        { mode: 0o600 },
      );

      const child = spawn(
        process.execPath,
        [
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
          instructionsPath,
          "--append-system-prompt",
          "",
          "--model",
          "localmodels-lib-test-qwen/test-qwen",
          "--thinking",
          "medium",
          "--extension",
          PI_MCP_PATH,
          "--tools",
          `read,${SHELL_TOOL},edit,write,grep,find,ls,tool_search,mcp__*`,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            LINGER_PI_MANAGED_MCP_CONFIG: mcpConfigPath,
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      const harness = new PiRpcHarness(child);
      try {
        const settled1 = await harness.sendPrompt(
          "run-1",
          "Inspect the application window and run the shell verification check, then summarize both outputs in detail.",
        );
        expect(settled1.aborted).toBe(false);

        const settled2 = await harness.sendPrompt(
          "run-2",
          "Now read fixture-notes.txt and verify all three checklist items.",
        );
        expect(settled2.aborted).toBe(false);

        const compactResponse = await harness.sendCompact("compact-1");
        expect(compactResponse).toMatchObject({ success: true });

        const settled3 = await harness.sendPrompt(
          "run-3",
          "After compaction, re-read fixture-notes.txt and confirm prefix stability.",
        );
        expect(settled3.aborted).toBe(false);
      } finally {
        await harness.close();
      }

      expect(mainRequests).toHaveLength(7);
      expect(compactionRequests.length).toBeGreaterThanOrEqual(1);

      const firstReq = mainRequests[0]!;
      const firstSystemMessage = firstReq.parsedBody.messages?.[0];
      expect(firstSystemMessage?.role).toBe("system");
      expect(typeof firstSystemMessage?.content).toBe("string");
      const firstSystemText = firstSystemMessage?.content as string;
      expect(firstSystemText.startsWith(STATIC_SYSTEM_PREFIX)).toBe(true);
      expect(firstSystemText).not.toMatch(ISO_TIMESTAMP_PATTERN);
      expect(firstSystemText).not.toMatch(UUID_PATTERN);

      const firstSystemSerialized = JSON.stringify(firstSystemMessage);
      const firstToolsSerialized = JSON.stringify(firstReq.parsedBody.tools);
      const expectedToolNames = [
        "read",
        SHELL_TOOL,
        "edit",
        "write",
        "grep",
        "find",
        "ls",
        "mcp__computer__ui_exec",
        "mcp__computer__ui_reset",
      ];
      expect(
        (firstReq.parsedBody.tools ?? []).map((tool) => tool.function?.name),
      ).toEqual(expectedToolNames);

      // Verify system prompt, tools, control parameters, and session affinity across all 7 turns.
      for (let k = 0; k < mainRequests.length; k += 1) {
        const req = mainRequests[k]!;
        const body = req.parsedBody;
        expect(body.messages?.[0]?.role).toBe("system");
        expect(JSON.stringify(body.messages?.[0])).toBe(firstSystemSerialized);
        expect(JSON.stringify(body.tools)).toBe(firstToolsSerialized);
        expect(body.model).toBe("test-qwen");
        expect(body.chat_template_kwargs).toEqual({
          enable_thinking: true,
          preserve_thinking: true,
        });
        expect(body.tool_choice).toBeUndefined();
        expect("store" in body).toBe(false);

        // Session affinity signals from pi_profile.go compat settings.
        expect(req.headers["x-session-id"]).toBe(sessionId);
        expect(req.headers["x-session-affinity"]).toBeUndefined();
        expect(req.headers.session_id).toBeUndefined();
        expect(body.prompt_cache_key).toBe(sessionId);
        expect(req.rawBody).toContain(
          `"prompt_cache_key":${JSON.stringify(sessionId)}`,
        );
        expect(req.rawBody).not.toContain('"store":');
      }

      // Append-only message history invariant before compaction (turns 0 -> 4).
      for (const k of [1, 2, 3, 4]) {
        const prevMessages = mainRequests[k - 1]!.parsedBody.messages ?? [];
        const currMessages = mainRequests[k]!.parsedBody.messages ?? [];
        expect(currMessages.length).toBeGreaterThan(prevMessages.length);
        expect(JSON.stringify(currMessages.slice(0, prevMessages.length))).toBe(
          JSON.stringify(prevMessages),
        );
      }

      // Verify assistant reasoning_content from Turn 0 was replayed verbatim on Turn 1.
      const turn1Messages = mainRequests[1]!.parsedBody.messages ?? [];
      const replayedAssistantTurn0 = turn1Messages.find(
        (msg) => msg.role === "assistant",
      );
      expect(replayedAssistantTurn0?.reasoning_content).toBe(
        mainTurnScripts[0]!.reasoning,
      );

      // Explicit compaction boundary shrinks message history while keeping system + tools identical.
      const preCompactMessages = mainRequests[4]!.parsedBody.messages ?? [];
      const postCompactTurn0Messages =
        mainRequests[5]!.parsedBody.messages ?? [];
      const postCompactTurn1Messages =
        mainRequests[6]!.parsedBody.messages ?? [];
      expect(postCompactTurn0Messages.length).toBeLessThan(
        preCompactMessages.length,
      );

      // Post-compaction turns resume strict byte-level prefix append.
      expect(postCompactTurn1Messages.length).toBeGreaterThan(
        postCompactTurn0Messages.length,
      );
      expect(
        JSON.stringify(
          postCompactTurn1Messages.slice(0, postCompactTurn0Messages.length),
        ),
      ).toBe(JSON.stringify(postCompactTurn0Messages));
    } finally {
      if (mcpServer) {
        await new Promise<void>((resolve) => mcpServer!.close(() => resolve()));
      }
      if (wireServer) {
        await new Promise<void>((resolve) =>
          wireServer!.close(() => resolve()),
        );
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

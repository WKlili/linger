import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  buildLiveToolInstructions,
  buildVoiceLiveTurnOutputSchema,
  parseVoiceLiveTurnOutput,
  registerVoiceLiveLlmRoute,
  remainingStreamSuffix,
  StreamingJsonStringFieldExtractor,
  VOICE_LIVE_LLM_STREAM_PATH,
} from "../../src/agent/executor/http/voice-live-llm-http.js";
import {
  createRuntimeModelCall,
  ModelCallError,
  type ModelCall,
} from "../../src/runtime-model-call.js";

function createApp(modelCall?: ModelCall) {
  const app = new Hono();
  registerVoiceLiveLlmRoute(app, {
    modelCall,
    readJsonBody: async (ctx) => ctx.req.json(),
    writeError: (ctx, status, code, message) =>
      ctx.json({ error: { code, message } }, status),
  });
  return app;
}

describe("StreamingJsonStringFieldExtractor", () => {
  it("matches JSON.parse exactly across all valid escapes, unicode, surrogate pairs, and lone high surrogates", () => {
    const rawPayloads = [
      '{"speech":"Hello, \\"world\\"!\\\\/\\b\\f\\n\\r\\t\\u4f60\\u597d \\uD83D\\uDE00","tool_calls":[]}',
      '{"speech":"Lone high \\uD83D then text and end \\uD83D","tool_calls":[]}',
      '{"\\u0073peech":"Escaped key name","tool_calls":[]}',
      '```json\n{"speech":"Fenced \\"reply\\"\\nLine 2","tool_calls":[]}\n```',
    ];
    for (const raw of rawPayloads) {
      const extractor = new StreamingJsonStringFieldExtractor("speech");
      let streamed = "";
      for (let i = 0; i < raw.length; i += 1) {
        streamed += extractor.push(raw[i]!);
      }
      const parsed = parseVoiceLiveTurnOutput(raw, new Set());
      expect(parsed).toBeDefined();
      expect(streamed).toBe(parsed!.speech);
    }
  });

  it("stops emitting on invalid JSON escapes and unescaped control characters, matching JSON.parse rejection", () => {
    const invalidEscape = new StreamingJsonStringFieldExtractor("speech");
    expect(invalidEscape.push('{"speech":"ok\\xbad","tool_calls":[]}')).toBe(
      "ok",
    );
    expect(
      parseVoiceLiveTurnOutput(
        '{"speech":"ok\\xbad","tool_calls":[]}',
        new Set(),
      ),
    ).toBeUndefined();

    const controlChar = new StreamingJsonStringFieldExtractor("speech");
    expect(controlChar.push('{"speech":"ok\nnewline","tool_calls":[]}')).toBe(
      "ok",
    );
    expect(
      parseVoiceLiveTurnOutput(
        '{"speech":"ok\nnewline","tool_calls":[]}',
        new Set(),
      ),
    ).toBeUndefined();
  });

  it("never streams nested speech keys inside tool_calls or nested objects", () => {
    const cases = [
      {
        raw: '{"tool_calls":[{"name":"say","arguments_json":"{\\"speech\\":\\"nested in args\\"}"}],"speech":"Top level spoken reply."}',
        expected: "Top level spoken reply.",
      },
      {
        raw: '{"tool_calls":[{"name":"say","speech":"nested object key","arguments_json":"{}"}],"meta":{"speech":"nested meta"},"speech":"Real speech."}',
        expected: "Real speech.",
      },
      {
        raw: '{"speech":"","tool_calls":[{"name":"say","arguments_json":"{\\"speech\\":\\"never speak\\"}"}]}',
        expected: "",
      },
      {
        raw: '{"tool_calls":[{"name":"say","arguments_json":"{\\"speech\\":\\"never speak\\"}"}]}',
        expected: "",
      },
    ];
    for (const testCase of cases) {
      const extractor = new StreamingJsonStringFieldExtractor("speech");
      let out = "";
      for (let i = 0; i < testCase.raw.length; i += 3) {
        out += extractor.push(testCase.raw.slice(i, i + 3));
      }
      expect(out).toBe(testCase.expected);
    }
  });

  it("ignores non-JSON prose and XML markup preambles without hunting for braces", () => {
    const prose = new StreamingJsonStringFieldExtractor("speech");
    expect(prose.push('Sure! {"speech":"Do not extract"}')).toBe("");

    const xml = new StreamingJsonStringFieldExtractor("speech");
    expect(
      xml.push(
        '<tool_call>{"speech":"Do not extract"}</tool_call>{"speech":"Also ignored"}',
      ),
    ).toBe("");

    const nullVal = new StreamingJsonStringFieldExtractor("speech");
    expect(nullVal.push('{"speech":null,"tool_calls":[]}')).toBe("");
  });
});

describe("remainingStreamSuffix", () => {
  it("uses strict prefix comparison without mid-word indexOf corruption", () => {
    expect(remainingStreamSuffix("Hello world.", "")).toBe("Hello world.");
    expect(remainingStreamSuffix("Hello world.", "Hello ")).toBe("world.");
    expect(remainingStreamSuffix("Hello world.", "Hello world.")).toBe("");
    // Mid-string substring match must NOT slice from indexOf.
    expect(remainingStreamSuffix("Wait, I found it today.", "it")).toBe("");
    expect(
      remainingStreamSuffix("Calendar is not connected yet!", "connected"),
    ).toBe("");
    // Whitespace drift does not trigger fuzzy replay.
    expect(remainingStreamSuffix("Hello world.", "Hello  world.")).toBe("");
  });
});

describe("parseVoiceLiveTurnOutput", () => {
  const allowed = new Set(["recall_memory", "list_calendar"]);

  it("accepts strictly valid schema objects (raw or markdown-fenced)", () => {
    expect(
      parseVoiceLiveTurnOutput(
        '{"speech":"Checking now.","tool_calls":[{"name":"list_calendar","arguments_json":"{\\"range\\":\\"today\\"}"}]}',
        allowed,
      ),
    ).toEqual({
      speech: "Checking now.",
      tool_calls: [
        { name: "list_calendar", arguments_json: '{"range":"today"}' },
      ],
    });
    expect(
      parseVoiceLiveTurnOutput(
        '```json\n{"speech":"All set.","tool_calls":[]}\n```',
        allowed,
      ),
    ).toEqual({
      speech: "All set.",
      tool_calls: [],
    });
  });

  it("rejects prose, XML tool calls, truncated JSON, unknown keys, missing fields, and unlisted tools", () => {
    expect(
      parseVoiceLiveTurnOutput("Plain spoken answer without JSON.", allowed),
    ).toBeUndefined();
    expect(
      parseVoiceLiveTurnOutput(
        "<tool_call><function=recall_memory><parameter=query>notes</parameter></function></tool_call>",
        allowed,
      ),
    ).toBeUndefined();
    expect(
      parseVoiceLiveTurnOutput('{"speech":"cut off mid-way', allowed),
    ).toBeUndefined();
    expect(parseVoiceLiveTurnOutput("{}", allowed)).toBeUndefined();
    expect(
      parseVoiceLiveTurnOutput('{"speech":"missing tool_calls"}', allowed),
    ).toBeUndefined();
    expect(
      parseVoiceLiveTurnOutput(
        '{"tool_calls":[{"name":"recall_memory","arguments_json":"{}"}]}',
        allowed,
      ),
    ).toBeUndefined();
    expect(
      parseVoiceLiveTurnOutput(
        '{"speech":"ok","tool_calls":[],"extra":"nope"}',
        allowed,
      ),
    ).toBeUndefined();
    expect(
      parseVoiceLiveTurnOutput(
        '{"speech":"","tool_calls":[{"name":"unknown_tool","arguments_json":"{}"}]}',
        allowed,
      ),
    ).toBeUndefined();
  });

  it("rejects malformed or non-object tool_calls[].arguments_json", () => {
    const invalidArgs = [
      "",
      "{bad",
      '{"range":',
      "[1,2]",
      "null",
      '"text"',
      "42",
      "true",
    ];
    for (const argsJson of invalidArgs) {
      expect(
        parseVoiceLiveTurnOutput(
          JSON.stringify({
            speech: "Checking now.",
            tool_calls: [{ name: "list_calendar", arguments_json: argsJson }],
          }),
          allowed,
        ),
      ).toBeUndefined();
    }
  });

  it("rejects non-empty tool_calls when allowedToolNames is empty", () => {
    expect(
      parseVoiceLiveTurnOutput(
        '{"speech":"Checking now.","tool_calls":[{"name":"list_calendar","arguments_json":"{}"}]}',
        new Set(),
      ),
    ).toBeUndefined();
    expect(
      parseVoiceLiveTurnOutput(
        '{"speech":"All set.","tool_calls":[]}',
        new Set(),
      ),
    ).toEqual({
      speech: "All set.",
      tool_calls: [],
    });
  });
});

describe("voice-live-llm-http", () => {
  it("enforces strict JSON Schema with allowed tool name enum and forces effort none", async () => {
    const callSpy = vi.fn().mockResolvedValue({
      model: "gpt-5-mini",
      output: {
        speech: "Checking your calendar now.",
        tool_calls: [
          {
            name: "list_calendar",
            arguments_json: '{"range":"today"}',
          },
        ],
      },
    });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        agent_actor_id: "agent_1",
        turn_key: "turn_1",
        session_key: "voice-live:vs_1",
        instructions: "Be warm and brief.",
        input: "What is on my calendar today?",
        tools: [
          {
            name: "list_calendar",
            description: "List calendar events",
            parameters: { type: "object", properties: {} },
          },
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = await response.text();
    expect(body).toContain("event: delta");
    expect(body).toContain("Checking your calendar now.");
    expect(body).toContain("event: tool_calls");
    expect(body).toContain("list_calendar");
    expect(body).toContain("event: done");
    expect(body).toContain('"effort":"none"');

    expect(callSpy).toHaveBeenCalledTimes(1);
    const args = callSpy.mock.calls[0]?.[0];
    expect(args.kind).toBe("voice_live");
    expect(args.effort).toBe("none");
    expect(args.anotherMe).toEqual({
      tenantId: "tenant_1",
      agentActorId: "agent_1",
    });
    expect(args.sessionKey).toBe("voice-live:vs_1");
    expect(args.outputSchema).toEqual(
      buildVoiceLiveTurnOutputSchema(["list_calendar", "recall_memory"]),
    );
    const toolCallsSchema = (
      args.outputSchema.properties as {
        readonly tool_calls: {
          readonly items: {
            readonly properties: { readonly name: { readonly enum: string[] } };
          };
        };
      }
    ).tool_calls;
    expect(toolCallsSchema.items.properties.name.enum).toEqual([
      "list_calendar",
      "recall_memory",
    ]);
  });

  it("streams structured speech deltas before modelCall.call settles without duplicating speech", async () => {
    let releaseCall!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    const callSpy = vi.fn().mockImplementation(async (req) => {
      req.onDelta?.('{"speech":"First clause, ');
      req.onDelta?.(
        'second clause.","tool_calls":[{"name":"ping","arguments_json":"{}"}]}',
      );
      await gate;
      return {
        model: "gpt-5-mini",
        statefulSession: true,
        output: {
          speech: "First clause, second clause.",
          tool_calls: [{ name: "ping", arguments_json: "{}" }],
        },
      };
    });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_stream_1",
        instructions: "Be brief.",
        input: "Ping it.",
        tools: [
          {
            name: "ping",
            description: "Ping",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let seenBeforeFinish = "";
    while (!seenBeforeFinish.includes("second clause.")) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      seenBeforeFinish += decoder.decode(chunk.value, { stream: true });
    }
    expect(seenBeforeFinish).toContain('{"text":"First clause, "}');
    expect(seenBeforeFinish).toContain('{"text":"second clause."}');
    expect(seenBeforeFinish).not.toContain("event: done");

    releaseCall();
    let rest = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += decoder.decode(chunk.value, { stream: true });
    }
    const full = seenBeforeFinish + rest;
    const deltaMatches = [
      ...full.matchAll(/event: delta\ndata: (.+)\n\n/g),
    ].map((match) => (JSON.parse(match[1]!) as { text: string }).text);
    expect(deltaMatches.join("")).toBe("First clause, second clause.");
    expect(full).toContain("event: tool_calls");
    expect(full).toContain("event: done");
    expect(full).toContain('"stateful_session":true');
  });

  it("emits event: error (never done with forged empty tool_calls and never retries) when JSON is truncated after streamed speech", async () => {
    const rawTruncated =
      '{"speech":"Let me check that for you.","tool_calls":[{"name":"list_calendar","arguments_json":"{\\"range\\":';
    const callSpy = vi.fn().mockImplementation(async (req) => {
      req.onDelta?.(rawTruncated);
      throw new ModelCallError("invalid_output", "truncated json", {
        output: rawTruncated,
        model: "localmodels-byok/inkling-2-mini",
        statefulSession: true,
        sessionInstanceId: "inst-trunc-1",
      });
    });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        session_key: "voice-live:vs_trunc",
        turn_key: "turn_truncated",
        instructions: "Be brief.",
        input: "Check my calendar.",
        tools: [
          {
            name: "list_calendar",
            description: "List calendar",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    expect(body).toContain("Let me check that for you.");
    expect(body).toContain("event: error");
    expect(body).toContain('"code":"invalid_output"');
    expect(body).not.toContain("event: done");
    expect(callSpy).toHaveBeenCalledTimes(1);
  });

  it("runs format retry stateless without sessionKey or expectedSessionInstanceId even when attempt 1 was stateful", async () => {
    const callSpy = vi
      .fn()
      .mockRejectedValueOnce(
        new ModelCallError("invalid_output", "empty object", {
          output: "{}",
          model: "localmodels-byok/inkling-2-mini",
          statefulSession: true,
          sessionInstanceId: "inst-corrupted-1",
        }),
      )
      .mockResolvedValueOnce({
        model: "localmodels-byok/inkling-2-mini",
        statefulSession: false,
        output: {
          speech: "Got it, I can help with that.",
          tool_calls: [],
        },
      });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_retry_stateless",
        session_key: "voice-live:vs_retry",
        instructions: "Be brief.",
        input: "Help me.",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    expect(body).not.toContain("event: error");
    expect(body).toContain("Got it, I can help with that.");
    expect(body).toContain("event: done");
    expect(body).toContain('"stateful_session":false');
    expect(callSpy).toHaveBeenCalledTimes(2);
    expect(callSpy.mock.calls[1]?.[0]?.key).toBe("turn_retry_stateless:retry1");
    expect(callSpy.mock.calls[1]?.[0]?.sessionKey).toBeUndefined();
    expect(
      callSpy.mock.calls[1]?.[0]?.expectedSessionInstanceId,
    ).toBeUndefined();
    expect(callSpy.mock.calls[1]?.[0]?.input).toContain(
      "## Required Format Correction",
    );
  });

  it("emits session_stale instead of reusing a corrupted stateful session on a delta turn", async () => {
    const callSpy = vi.fn().mockRejectedValueOnce(
      new ModelCallError("invalid_output", "empty object", {
        output: "{}",
        model: "localmodels-byok/inkling-2-mini",
        statefulSession: true,
        sessionInstanceId: "inst-live-1",
      }),
    );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        session_key: "live-sess-1",
        expected_session_instance_id: "inst-live-1",
        turn_key: "turn_2_corrupted",
        instructions: "Be brief.",
        input: "USER: Do what we just discussed",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    expect(callSpy).toHaveBeenCalledTimes(1);
    expect(body).toContain("event: error");
    expect(body).toContain('"code":"session_stale"');
    expect(body).not.toContain("event: done");
  });

  it("retries empty non-warmup turns statelessly (ignoring :warmup turn_key suffix) while accepting warmup: true turns", async () => {
    const callSpy = vi
      .fn()
      .mockResolvedValueOnce({
        model: "localmodels-byok/inkling-2-mini",
        statefulSession: true,
        sessionInstanceId: "inst-live-2",
        output: { speech: "", tool_calls: [] },
      })
      .mockResolvedValueOnce({
        model: "localmodels-byok/inkling-2-mini",
        statefulSession: false,
        output: { speech: "I can hear you clearly.", tool_calls: [] },
      })
      .mockResolvedValueOnce({
        model: "localmodels-byok/inkling-2-mini",
        statefulSession: true,
        sessionInstanceId: "inst-live-2",
        output: { speech: "", tool_calls: [] },
      });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    // Even a turn_key ending with ":warmup" must still retry when warmup !== true.
    const turnRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        session_key: "live-sess-empty",
        turn_key: "vs_1:warmup",
        instructions: "Be brief.",
        input: "USER: Can you hear me?",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });
    const turnBody = await turnRes.text();
    expect(turnBody).toContain("I can hear you clearly.");
    expect(turnBody).not.toContain("event: error");
    expect(callSpy).toHaveBeenCalledTimes(2);
    expect(callSpy.mock.calls[1]![0].key).toBe("vs_1:warmup:retry1");
    expect(callSpy.mock.calls[1]![0].sessionKey).toBeUndefined();
    expect(callSpy.mock.calls[1]![0].expectedSessionInstanceId).toBeUndefined();

    // Explicit warmup: true accepts an empty turn regardless of turn_key naming.
    const warmupRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        session_key: "live-sess-empty",
        turn_key: "vs_1:probe",
        warmup: true,
        instructions: "Be brief.",
        input: "## Session Readiness\nProbe",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });
    const warmupBody = await warmupRes.text();
    expect(warmupBody).toContain("event: done");
    expect(warmupBody).not.toContain("event: error");
    expect(callSpy).toHaveBeenCalledTimes(3);

    // Non-boolean warmup is rejected with 400.
    const badWarmupRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "vs_1:bad_warmup",
        warmup: "true",
        instructions: "Be brief.",
        input: "Probe",
      }),
    });
    expect(badWarmupRes.status).toBe(400);
    expect(callSpy).toHaveBeenCalledTimes(3);
  });

  it("skips format retry when remaining timeout budget is exhausted", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    let fakeNow = 10_000;
    nowSpy.mockImplementation(() => fakeNow);
    try {
      const exhaustedSpy = vi.fn().mockImplementationOnce(async () => {
        fakeNow += 5_500;
        throw new ModelCallError("invalid_output", "empty object", {
          output: "{}",
        });
      });
      const app = createApp({
        call: exhaustedSpy,
        text: vi.fn(),
      } as unknown as ModelCall);
      const res = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenant_id: "tenant_1",
          owner_actor_id: "human_1",
          turn_key: "turn_budget_exhausted",
          timeout_ms: 6_000,
          instructions: "Be brief.",
          input: "Ping it.",
          tools: [
            {
              name: "ping",
              description: "Ping",
              parameters: { type: "object", properties: {} },
            },
          ],
        }),
      });
      const body = await res.text();
      expect(exhaustedSpy).toHaveBeenCalledTimes(1);
      expect(body).toContain("event: error");
      expect(body).toContain('"code":"invalid_output"');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("streams plain text turns incrementally with sessionKey and effort none when no tools are supplied", async () => {
    const textSpy = vi.fn().mockImplementation(async (req) => {
      req.onDelta?.("It is ");
      req.onDelta?.("Friday.");
      return {
        model: "local-qwen",
        output: "It is Friday.",
      };
    });
    const app = createApp({
      call: vi.fn(),
      text: textSpy,
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_2",
        session_key: "voice-live:vs_2",
        instructions: "Be brief.",
        input: "What day is it?",
      }),
    });

    expect(response.status).toBe(200);
    const body = await response.text();
    const deltaMatches = [
      ...body.matchAll(/event: delta\ndata: (.+)\n\n/g),
    ].map((match) => (JSON.parse(match[1]!) as { text: string }).text);
    expect(deltaMatches).toEqual(["It is ", "Friday."]);
    expect(body).toContain('"stateful_session":false');
    expect(textSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "voice_live",
        effort: "none",
        sessionKey: "voice-live:vs_2",
        owner: { tenantId: "tenant_1", ownerActorId: "human_1" },
      }),
    );
  });

  it("rejects invalid requests and falls back to owner target when agent_actor_id is not an Another Me", async () => {
    const callSpy = vi
      .fn()
      .mockRejectedValueOnce(
        new ModelCallError(
          "owner_unresolved",
          "The Another Me is not placed on a Local Computer",
        ),
      )
      .mockResolvedValueOnce({
        model: "gpt-5-mini",
        output: { speech: "Routed via owner Computer.", tool_calls: [] },
      });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const badReq = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenant_id: "t1" }),
    });
    expect(badReq.status).toBe(400);

    const fallbackRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        agent_actor_id: "general_agent_1",
        turn_key: "turn_fallback",
        instructions: "Be brief.",
        input: "Hello",
        tools: [
          {
            name: "ping",
            description: "Ping",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });
    expect(fallbackRes.status).toBe(200);
    const body = await fallbackRes.text();
    expect(body).toContain("Routed via owner Computer.");
    expect(callSpy).toHaveBeenCalledTimes(2);
    expect(callSpy.mock.calls[1]?.[0]?.owner).toEqual({
      tenantId: "tenant_1",
      ownerActorId: "human_1",
    });
  });

  it("aborts modelCall when the SSE response body stream is canceled directly", async () => {
    let capturedSignal: AbortSignal | undefined;
    const callSpy = vi.fn().mockImplementation(
      (req: { readonly signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = req.signal;
          req.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        }),
    );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_cancel",
        instructions: "Be brief.",
        input: "Hello",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);
    await response.body?.cancel();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("renders tool signatures structurally while preserving descriptions verbatim without English stripping", () => {
    const instructions = buildLiveToolInstructions("Base voice prompt.", [
      {
        name: "custom_action",
        description: "Run a custom action.",
        parameters: {
          type: "object",
          required: ["goal"],
          properties: {
            goal: { type: "string", description: "Target goal." },
            account: {
              type: "string",
              description: "Optional connected account address",
            },
            mode: {
              type: "string",
              enum: ["fast", "thorough"],
            },
          },
        },
      },
    ]);
    expect(instructions).toContain("Base voice prompt.");
    expect(instructions).toContain("## Structured Turn Response");
    expect(instructions).toContain("## Available Tools");
    expect(instructions).toContain(
      "- custom_action(account?:string, goal:string, mode?:fast|thorough): Run a custom action.",
    );
    expect(instructions).toContain(
      "  params: account: Optional connected account address; goal: Target goal.",
    );
  });

  it("emits session_stale on resident delta turn transient failure before output and retries stateless once", async () => {
    const calls: {
      key: string;
      input: string;
      sessionKey?: string;
      expectedSessionInstanceId?: string;
    }[] = [];
    const structured = vi.fn(
      async (req: {
        key: string;
        input: string;
        sessionKey?: string;
        expectedSessionInstanceId?: string;
      }) => {
        calls.push({
          key: req.key,
          input: req.input,
          sessionKey: req.sessionKey,
          expectedSessionInstanceId: req.expectedSessionInstanceId,
        });
        if (calls.length === 1 || calls.length === 2) {
          throw new ModelCallError(
            "failed",
            "Model invocation failed: Pi background call did not complete",
          );
        }
        return {
          model: "localmodels-byok/qwen4-35b-a3b-ud-q4_k_xl",
          output: {
            speech: "Let me check what's open for you today.",
            tool_calls: [],
          },
          statefulSession: false,
        };
      },
    );
    const app = createApp({
      call: structured,
      text: vi.fn(),
    } as unknown as ModelCall);

    // 1. Reused resident delta turn -> converts transient failure to session_stale so caller re-seeds.
    const deltaRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "actor_1",
        turn_key: "voice_session_1:turn_6",
        session_key: "voice-live:1:c1:0",
        expected_session_instance_id: "inst_1",
        instructions: "Base voice prompt.",
        input: "USER: Anything I need to finish today?",
        tools: [
          {
            name: "check_reminders",
            description: "Check reminders.",
            parameters: { type: "object", properties: {} },
          },
        ],
        timeout_ms: 30_000,
      }),
    });
    const deltaBody = await deltaRes.text();
    expect(deltaBody).toContain("event: error");
    expect(deltaBody).toContain('"code":"session_stale"');
    expect(deltaBody).not.toContain("event: done");
    expect(calls).toHaveLength(1);

    // 2. Fresh stateless/re-seeded turn -> retries once with original input (no format correction noise).
    const freshRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "actor_1",
        turn_key: "voice_session_1:turn_6:reseed",
        session_key: "voice-live:1:c1:1",
        instructions: "Base voice prompt.",
        input: "USER: Anything I need to finish today?",
        tools: [
          {
            name: "check_reminders",
            description: "Check reminders.",
            parameters: { type: "object", properties: {} },
          },
        ],
        timeout_ms: 30_000,
      }),
    });
    const freshBody = await freshRes.text();
    expect(freshBody).toContain("event: delta");
    expect(freshBody).toContain("Let me check what's open for you today.");
    expect(freshBody).toContain("event: done");
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({
      key: "voice_session_1:turn_6:reseed:retry1",
      input: "USER: Anything I need to finish today?",
      sessionKey: undefined,
      expectedSessionInstanceId: undefined,
    });
  });

  it("ignores non-json code fence headers in StreamingJsonStringFieldExtractor so retry stays allowed", async () => {
    const { StreamingJsonStringFieldExtractor } =
      await import("../../src/agent/executor/http/voice-live-llm-recovery.js");

    const markdownExtractor = new StreamingJsonStringFieldExtractor("speech");
    expect(
      markdownExtractor.push('```markdown\n{"speech":"Should not leak"}\n```'),
    ).toBe("");

    const jsonExtractor = new StreamingJsonStringFieldExtractor("speech");
    expect(jsonExtractor.push('```json \r\n{"speech":"Hello"}\n```')).toBe(
      "Hello",
    );

    const bareExtractor = new StreamingJsonStringFieldExtractor("speech");
    expect(bareExtractor.push('```\n{"speech":"Bare fence"}\n```')).toBe(
      "Bare fence",
    );
  });

  it("does not retry or emit session_stale for warmup or daemon-canceled failures", async () => {
    let calls = 0;
    const failFn = vi.fn(async (request: { key: string }) => {
      calls += 1;
      if (request.key.includes("canceled")) {
        throw new ModelCallError("failed", "Runner cancelled model invoke", {
          canceled: true,
        });
      }
      throw new ModelCallError("failed", "Warmup process failed");
    });
    const modelCall = {
      call: failFn,
      text: failFn,
    };
    const app = createApp(modelCall as unknown as ModelCall);

    const warmupRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "actor_1",
        turn_key: "voice_session_1:warmup",
        session_key: "voice-live:1:c1:1",
        warmup: true,
        instructions: "Base voice prompt.",
        input: "Warmup ping.",
        tools: [
          {
            name: "check_reminders",
            description: "Check reminders.",
            parameters: { type: "object", properties: {} },
          },
        ],
        timeout_ms: 30_000,
      }),
    });
    const warmupBody = await warmupRes.text();
    expect(warmupBody).toContain("event: error");
    expect(warmupBody).toContain('"code":"failed"');
    expect(calls).toBe(1);

    const canceledRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "actor_1",
        turn_key: "voice_session_1:canceled_turn",
        session_key: "voice-live:1:c1:1",
        expected_session_instance_id: "sess_live_1",
        instructions: "Base voice prompt.",
        input: "USER: Hello",
        tools: [],
        timeout_ms: 30_000,
      }),
    });
    const canceledBody = await canceledRes.text();
    expect(canceledBody).toContain("event: error");
    expect(canceledBody).toContain('"code":"failed"');
    expect(canceledBody).not.toContain("session_stale");
    expect(calls).toBe(2);
  });

  it("routes purpose: summary to voice_live_summary without pre-output retries and rejects invalid or contradictory purpose", async () => {
    const textSpy = vi
      .fn()
      .mockResolvedValueOnce({
        model: "localmodels-byok/qwen4",
        output: "Condensed summary.",
        contextWindow: 65_536,
      })
      .mockRejectedValueOnce(new ModelCallError("failed", "summary failed"));
    const app = createApp({
      call: vi.fn(),
      text: textSpy,
    } as unknown as ModelCall);

    // Valid summary request uses kind=voice_live_summary and emits context_window on done.
    const okRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "vs_1:summary:1",
        session_key: "voice-live-summary:vs_1:c1",
        purpose: "summary",
        instructions: "Summarize conversation.",
        input: "USER: Hi\nASSISTANT: Hello",
      }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.text();
    expect(okBody).toContain("Condensed summary.");
    expect(okBody).toContain('"context_window":65536');
    expect(textSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "voice_live_summary",
        sessionKey: "voice-live-summary:vs_1:c1",
      }),
    );
    expect(textSpy.mock.calls[0]?.[0]?.onDelta).toBeUndefined();

    // Failed summary does not retry.
    const failRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "vs_1:summary:2",
        purpose: "summary",
        instructions: "Summarize conversation.",
        input: "USER: Hi",
      }),
    });
    const failBody = await failRes.text();
    expect(failBody).toContain("event: error");
    expect(failBody).toContain('"code":"failed"');
    expect(textSpy).toHaveBeenCalledTimes(2);

    // Invalid purpose, contradictory purpose + warmup combinations, and
    // summary with tools or expected_session_instance_id return 400.
    for (const extra of [
      { purpose: "bogus" },
      { purpose: "summary", warmup: true },
      { purpose: "turn", warmup: true },
      { purpose: "warmup", warmup: false },
      {
        purpose: "summary",
        tools: [
          {
            name: "ping",
            description: "Ping",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      {
        purpose: "summary",
        expected_session_instance_id: "inst_1",
      },
    ]) {
      const badRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenant_id: "tenant_1",
          owner_actor_id: "human_1",
          turn_key: "vs_1:bad_purpose",
          instructions: "Be brief.",
          input: "Hi",
          ...extra,
        }),
      });
      expect(badRes.status).toBe(400);
    }
  });

  it("delivers one complete summary cleanly after a yield and retry with different output", async () => {
    let attempts = 0;
    const seenOnDelta: Array<boolean> = [];
    const modelCall = createRuntimeModelCall({
      placements: async () => [
        {
          tenantId: "tenant_1",
          ownerActorId: "human_1",
          agentId: "agent_1",
          agentActorId: "actor_agent_1",
          computerId: "computer_1",
          runtimeType: "pi",
          model: "localmodels-byok/qwen4",
        },
      ],
      gateway: {
        supportsModelInvoke: () => true,
        runtimeModels: () => [
          {
            id: "localmodels-byok/qwen4",
            runtimeModel: "localmodels-byok/qwen4",
            contextWindow: 65_536,
            isDefault: true,
          },
        ],
        acquireModelCall: async () => ({
          release: () => {},
          borrow: () => ({ release: () => {} }),
          suspend: () => {},
          resume: async () => {},
        }),
        invokeModel: async (_computerId, req) => {
          attempts += 1;
          seenOnDelta.push(req.onDelta !== undefined);
          if (attempts === 1) {
            req.onDelta?.("Partial prefix from yielded attempt");
            throw new ModelCallError("yielded", "yielded to voice turn");
          }
          return {
            outcome: "completed",
            text: "Completely different final summary after retry.",
            model: "localmodels-byok/qwen4",
            duration_ms: 40,
            stateful_session: false,
          };
        },
      },
    });
    const app = createApp(modelCall);

    const res = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "vs_1:summary:yielded",
        session_key: "voice-live-summary:vs_1:c1:1",
        purpose: "summary",
        instructions: "Summarize conversation.",
        input: "USER: Hi\nASSISTANT: Hello",
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(attempts).toBe(2);
    expect(seenOnDelta).toEqual([false, false]);
    const deltas = body
      .split("\n\n")
      .filter((block) => block.startsWith("event: delta\n"))
      .map(
        (block) =>
          JSON.parse(block.slice("event: delta\ndata: ".length)) as {
            text: string;
          },
      );
    expect(deltas).toEqual([
      { text: "Completely different final summary after retry." },
    ]);
    expect(body).toContain("event: done");
    expect(body).not.toContain("Partial prefix");
  });

  it("forwards warmup: true, converts warmup_skipped to clean done with skipped: true and context_window, and forwards retained stateful_session on error", async () => {
    const contextWindowSpy = vi.fn().mockResolvedValue(131_072);
    const callSpy = vi
      .fn()
      .mockRejectedValueOnce(
        new ModelCallError(
          "warmup_skipped",
          "Skipped speculative warmup on busy single-slot endpoint",
        ),
      )
      .mockRejectedValueOnce(
        new ModelCallError(
          "failed",
          "Model invocation failed: Pi background response truncated by token limit (stop_reason=length)",
          {
            statefulSession: true,
            sessionInstanceId: "inst-retained-1",
          },
        ),
      );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
      contextWindow: contextWindowSpy,
    } as unknown as ModelCall);

    const payload = {
      tenant_id: "tenant_1",
      owner_actor_id: "human_1",
      session_key: "voice-live:vs_1:c1:0",
      turn_key: "vs_1:warmup",
      purpose: "warmup",
      warmup: true,
      instructions: "Be brief.",
      input: "## Session Readiness",
      tools: [
        {
          name: "ping",
          description: "Ping",
          parameters: { type: "object", properties: {} },
        },
      ],
    };

    // 1. Busy single-slot warmup_skipped emits clean done with skipped: true and fallback context_window.
    const skippedRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(skippedRes.status).toBe(200);
    const skippedBody = await skippedRes.text();
    expect(skippedBody).toContain("event: done");
    expect(skippedBody).not.toContain("event: error");
    expect(skippedBody).toContain('"skipped":true');
    expect(skippedBody).toContain('"stateful_session":false');
    expect(skippedBody).toContain('"context_window":131072');
    expect(callSpy.mock.calls[0]?.[0]?.warmup).toBe(true);

    // 2. Recoverable warmup error preserves stateful_session + session_instance_id on SSE error event.
    const retainedRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(retainedRes.status).toBe(200);
    const retainedBody = await retainedRes.text();
    expect(retainedBody).toContain("event: error");
    expect(retainedBody).toContain('"code":"failed"');
    expect(retainedBody).toContain('"stateful_session":true');
    expect(retainedBody).toContain('"session_instance_id":"inst-retained-1"');
  });

  it("forwards stateful_session on SSE error only for recoverable warmup failures and omits it for unwiped invalid_output or non-warmup errors", async () => {
    const callSpy = vi
      .fn()
      // 1. Warmup returning non-empty invalid_output ("ready") -> unwiped session, omit stateful_session.
      .mockRejectedValueOnce(
        new ModelCallError("invalid_output", "Model output was rejected", {
          output: "ready",
          model: "localmodels-byok/qwen4",
          statefulSession: true,
          sessionInstanceId: "inst-unwiped",
        }),
      )
      // 2. Warmup returning disallowed tool name -> streamStructuredLiveTurn throws non-empty invalid_output, omit stateful_session.
      .mockResolvedValueOnce({
        model: "localmodels-byok/qwen4",
        output: {
          speech: "",
          tool_calls: [{ name: "disallowed_tool", arguments_json: "{}" }],
        },
        statefulSession: true,
        sessionInstanceId: "inst-unwiped-tool",
      })
      // 3. Warmup returning empty invalid_output -> Daemon ran new_session reset, preserve stateful_session.
      .mockRejectedValueOnce(
        new ModelCallError("invalid_output", "Model returned empty reply", {
          output: "",
          model: "localmodels-byok/qwen4",
          statefulSession: true,
          sessionInstanceId: "inst-reset",
        }),
      )
      // 4. Warmup returning Daemon failed -> preserve stateful_session.
      .mockRejectedValueOnce(
        new ModelCallError(
          "failed",
          "Pi background response truncated by token limit (stop_reason=length)",
          {
            statefulSession: true,
            sessionInstanceId: "inst-reset",
          },
        ),
      )
      // 5. Non-warmup turn returning invalid_output (attempt 1 + retry 1) -> omit stateful_session.
      .mockRejectedValueOnce(
        new ModelCallError("invalid_output", "Model returned empty reply", {
          output: "",
          model: "localmodels-byok/qwen4",
          statefulSession: true,
          sessionInstanceId: "inst-turn-1",
        }),
      )
      .mockRejectedValueOnce(
        new ModelCallError("invalid_output", "Model returned empty reply", {
          output: "",
          model: "localmodels-byok/qwen4",
          statefulSession: true,
          sessionInstanceId: "inst-turn-2",
        }),
      );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const basePayload = {
      tenant_id: "tenant_1",
      owner_actor_id: "human_1",
      session_key: "voice-live:vs_err_gate:c1:0",
      instructions: "Be brief.",
      input: "## Session Readiness",
      tools: [
        {
          name: "ping",
          description: "Ping",
          parameters: { type: "object", properties: {} },
        },
      ],
    };

    // 1. Warmup non-empty invalid_output ("ready") omits stateful_session & session_instance_id.
    const unwipedTextRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...basePayload,
        turn_key: "vs_err_gate:w1",
        purpose: "warmup",
        warmup: true,
      }),
    });
    const unwipedTextBody = await unwipedTextRes.text();
    expect(unwipedTextBody).toContain("event: error");
    expect(unwipedTextBody).toContain('"code":"invalid_output"');
    expect(unwipedTextBody).not.toContain("stateful_session");
    expect(unwipedTextBody).not.toContain("session_instance_id");

    // 2. Warmup disallowed tool name omits stateful_session & session_instance_id.
    const unwipedToolRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...basePayload,
        turn_key: "vs_err_gate:w2",
        purpose: "warmup",
        warmup: true,
      }),
    });
    const unwipedToolBody = await unwipedToolRes.text();
    expect(unwipedToolBody).toContain("event: error");
    expect(unwipedToolBody).toContain('"code":"invalid_output"');
    expect(unwipedToolBody).not.toContain("stateful_session");
    expect(unwipedToolBody).not.toContain("session_instance_id");

    // 3. Warmup empty invalid_output preserves stateful_session & session_instance_id.
    const emptyWarmupRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...basePayload,
        turn_key: "vs_err_gate:w3",
        purpose: "warmup",
        warmup: true,
      }),
    });
    const emptyWarmupBody = await emptyWarmupRes.text();
    expect(emptyWarmupBody).toContain("event: error");
    expect(emptyWarmupBody).toContain('"code":"invalid_output"');
    expect(emptyWarmupBody).toContain('"stateful_session":true');
    expect(emptyWarmupBody).toContain('"session_instance_id":"inst-reset"');

    // 4. Warmup Daemon failed preserves stateful_session & session_instance_id.
    const failedWarmupRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...basePayload,
        turn_key: "vs_err_gate:w4",
        purpose: "warmup",
        warmup: true,
      }),
    });
    const failedWarmupBody = await failedWarmupRes.text();
    expect(failedWarmupBody).toContain("event: error");
    expect(failedWarmupBody).toContain('"code":"failed"');
    expect(failedWarmupBody).toContain('"stateful_session":true');
    expect(failedWarmupBody).toContain('"session_instance_id":"inst-reset"');

    // 5. Non-warmup purpose="turn" invalid_output omits stateful_session & session_instance_id.
    const turnErrRes = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...basePayload,
        turn_key: "vs_err_gate:t1",
        purpose: "turn",
        input: "USER: Hello",
      }),
    });
    const turnErrBody = await turnErrRes.text();
    expect(turnErrBody).toContain("event: error");
    expect(turnErrBody).toContain('"code":"invalid_output"');
    expect(turnErrBody).not.toContain("stateful_session");
    expect(turnErrBody).not.toContain("session_instance_id");
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  createNodeServicesLiveLlmStreamer,
  type CascadedLlmStreamEvent,
} from "./cascaded-llm.js";

describe("createNodeServicesLiveLlmStreamer", () => {
  it("extracts structured error.code and error.message from non-2xx JSON responses", async () => {
    const fetchImpl: typeof fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "local_runtime_unavailable",
              message: "No local runtime available",
              request_id: "req_1",
            },
          }),
          {
            status: 503,
            headers: { "content-type": "application/json" },
          },
        ),
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      turnKey: "turn_1",
      instructions: "Speak briefly.",
      input: "Hello",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      {
        type: "error",
        code: "local_runtime_unavailable",
        message: "No local runtime available",
      },
    ]);
  });

  it("falls back to live_llm_http_<status> for non-JSON error bodies", async () => {
    const fetchImpl: typeof fetch = vi.fn(
      async () => new Response("upstream bad gateway", { status: 502 }),
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      turnKey: "turn_2",
      instructions: "Speak briefly.",
      input: "Hello",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      {
        type: "error",
        code: "live_llm_http_502",
        message: "Live LLM endpoint returned HTTP 502",
      },
    ]);
  });

  it("forwards expected_session_instance_id and parses session_instance_id on done", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const fetchImpl: typeof fetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        seenBody = JSON.parse(rawBody) as Record<string, unknown>;
        const sse = [
          'event: delta\ndata: {"text":"Hi."}\n\n',
          'event: done\ndata: {"model":"pi","effort":"none","stateful_session":true,"session_instance_id":"inst_abc"}\n\n',
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      sessionKey: "voice-live:vs_1:0",
      expectedSessionInstanceId: "inst_prev",
      turnKey: "turn_3",
      instructions: "Speak briefly.",
      input: "USER: Hi",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(seenBody?.expected_session_instance_id).toBe("inst_prev");
    expect(events).toEqual([
      { type: "delta", text: "Hi." },
      {
        type: "done",
        model: "pi",
        effort: "none",
        statefulSession: true,
        sessionInstanceId: "inst_abc",
      },
    ]);
  });

  it("parses CRLF SSE frames, flushes multi-byte UTF-8 and trailing blocks at EOF, and ignores non-object payloads", async () => {
    const encoder = new TextEncoder();
    // Split a 3-byte UTF-8 character (\u20ac) and a CRLF delimiter across chunks,
    // include data: null / primitive payloads, and omit the final blank line.
    const part1 = encoder.encode(
      'event: delta\r\ndata: null\r\n\r\nevent: delta\r\ndata: 42\r\n\r\nevent: delta\r\ndata: {"text":"Price: ',
    );
    const euroBytes = encoder.encode("\u20ac"); // 3 bytes
    const part2 = new Uint8Array([...part1, euroBytes[0]!, euroBytes[1]!]);
    const part3 = new Uint8Array([
      euroBytes[2]!,
      ...encoder.encode(
        '5"}\r\n\r\nevent: tool_calls\r\ndata: {"calls":[{"name":"ping","arguments":"{}"},{"name":"pong","arguments":"{}"}]}\r\n\r\nevent: done\r\ndata: {"model":"pi"}',
      ),
    ]);

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part2);
        controller.enqueue(part3);
        controller.close();
      },
    });
    const fetchImpl: typeof fetch = vi.fn(
      async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      turnKey: "turn_crlf",
      instructions: "Speak briefly.",
      input: "Hello",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ type: "delta", text: "Price: \u20ac5" });
    expect(events[1]?.type).toBe("tool_calls");
    if (events[1]?.type === "tool_calls") {
      expect(events[1].calls).toHaveLength(2);
      expect(events[1].calls[0]?.callId).not.toBe(events[1].calls[1]?.callId);
    }
    expect(events[2]).toEqual({ type: "done", model: "pi" });
  });

  it("yields an error event on premature EOF without a terminal done or error event", async () => {
    const fetchImpl: typeof fetch = vi.fn(
      async () =>
        new Response('event: delta\ndata: {"text":"Partial answer"}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      turnKey: "turn_eof",
      instructions: "Speak briefly.",
      input: "Hello",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "delta", text: "Partial answer" },
      {
        type: "error",
        code: "live_llm_incomplete_stream",
        message: "Live LLM stream ended without a terminal done or error event",
      },
    ]);
  });

  it("handles non-2xx JSON null error body cleanly without throwing", async () => {
    const fetchImpl: typeof fetch = vi.fn(
      async () =>
        new Response("null", {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      turnKey: "turn_null_err",
      instructions: "Speak briefly.",
      input: "Hello",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      {
        type: "error",
        code: "live_llm_http_500",
        message: "Live LLM endpoint returned HTTP 500",
      },
    ]);
  });

  it("forwards explicit warmup boolean in VoiceLiveLlmStreamRequest and omits it when unset", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        seenBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        return new Response('event: done\ndata: {"model":"pi"}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    for await (const _ev of stream({
      tenantId: "tenant_1",
      sessionKey: "voice-live:vs_1:0",
      turnKey: "turn_warmup",
      instructions: "Speak briefly.",
      input: "## Session Readiness",
      tools: [],
      warmup: true,
      signal: new AbortController().signal,
    })) {
      // drain
    }
    for await (const _ev of stream({
      tenantId: "tenant_1",
      sessionKey: "voice-live:vs_1:0",
      turnKey: "turn_normal",
      instructions: "Speak briefly.",
      input: "USER: Hello",
      tools: [],
      signal: new AbortController().signal,
    })) {
      // drain
    }

    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]?.warmup).toBe(true);
    expect(seenBodies[1]).not.toHaveProperty("warmup");
  });

  it("serializes purpose and parses context_window, skipped on done, and stateful_session/session_instance_id on error", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const responses = [
      'event: done\ndata: {"model":"","effort":"none","stateful_session":false,"skipped":true,"context_window":65536}\n\n',
      'event: error\ndata: {"code":"failed","message":"length truncated","stateful_session":true,"session_instance_id":"inst_warm_1"}\n\n',
      'event: done\ndata: {"model":"pi","context_window":-10}\n\n',
    ];
    let idx = 0;
    const fetchImpl: typeof fetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        seenBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        return new Response(responses[idx++] ?? "", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const collect = async (
      purpose: "turn" | "summary" | "warmup",
      turnKey: string,
    ) => {
      const out: CascadedLlmStreamEvent[] = [];
      for await (const ev of stream({
        tenantId: "tenant_1",
        turnKey,
        instructions: "Short.",
        input: "Input.",
        tools: [],
        purpose,
        signal: new AbortController().signal,
      })) {
        out.push(ev);
      }
      return out;
    };

    expect(await collect("warmup", "t1")).toEqual([
      {
        type: "done",
        model: "",
        effort: "none",
        statefulSession: false,
        skipped: true,
        contextWindow: 65_536,
      },
    ]);
    expect(await collect("warmup", "t2")).toEqual([
      {
        type: "error",
        code: "failed",
        message: "length truncated",
        statefulSession: true,
        sessionInstanceId: "inst_warm_1",
      },
    ]);
    expect(await collect("summary", "t3")).toEqual([
      {
        type: "done",
        model: "pi",
      },
    ]);

    expect(seenBodies.map((body) => body.purpose)).toEqual([
      "warmup",
      "warmup",
      "summary",
    ]);
  });
});

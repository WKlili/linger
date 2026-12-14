import { randomUUID } from "node:crypto";
import type {
  components as NodeServicesInternalComponents,
  paths as NodeServicesInternalPaths,
} from "@linger/wire-contracts/node-services-internal/types";
import type { LiveFunctionCall, LiveTool } from "./live-session.js";

const SSE_EVENT_SEPARATOR_RE = /\r?\n\r?\n/;

export const VOICE_LIVE_LLM_STREAM_PATH: keyof NodeServicesInternalPaths =
  "/internal/v1/voice/live-llm/stream";

type VoiceLiveLlmStreamRequestBody =
  NodeServicesInternalComponents["schemas"]["VoiceLiveLlmStreamRequest"];

export interface CascadedLlmTurnInput {
  readonly tenantId: string;
  readonly ownerActorId?: string;
  readonly agentActorId?: string;
  readonly sessionKey?: string;
  readonly expectedSessionInstanceId?: string;
  readonly turnKey: string;
  readonly instructions: string;
  readonly input: string;
  readonly tools: readonly LiveTool[];
  readonly timeoutMs?: number;
  readonly warmup?: boolean;
  readonly purpose?: "turn" | "summary" | "warmup";
  readonly signal: AbortSignal;
}

export type CascadedLlmStreamEvent =
  | { readonly type: "delta"; readonly text: string }
  | { readonly type: "tool_calls"; readonly calls: readonly LiveFunctionCall[] }
  | {
      readonly type: "done";
      readonly model?: string;
      readonly effort?: string;
      readonly latencyMs?: number;
      readonly statefulSession?: boolean;
      readonly sessionInstanceId?: string;
      readonly contextWindow?: number;
      readonly skipped?: boolean;
    }
  | {
      readonly type: "error";
      readonly code: string;
      readonly message: string;
      readonly statefulSession?: boolean;
      readonly sessionInstanceId?: string;
    };

export type CascadedLlmStreamFn = (
  input: CascadedLlmTurnInput,
) => AsyncIterable<CascadedLlmStreamEvent>;

export interface NodeServicesLiveLlmTarget {
  readonly url: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Streams one foreground cascaded Live turn from node-services
 * `POST /internal/v1/voice/live-llm/stream`, which forces `effort: "none"`
 * (minimum reasoning) and high interactive priority on the Agent's Runtime.
 */
export function createNodeServicesLiveLlmStreamer(
  target: NodeServicesLiveLlmTarget,
): CascadedLlmStreamFn {
  const fetchImpl = target.fetchImpl ?? fetch;
  return async function* streamTurn(
    input: CascadedLlmTurnInput,
  ): AsyncIterable<CascadedLlmStreamEvent> {
    const response = await fetchImpl(
      new URL(VOICE_LIVE_LLM_STREAM_PATH, target.url),
      {
        method: "POST",
        signal: input.signal,
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({
          tenant_id: input.tenantId,
          ...(input.ownerActorId ? { owner_actor_id: input.ownerActorId } : {}),
          ...(input.agentActorId ? { agent_actor_id: input.agentActorId } : {}),
          ...(input.sessionKey ? { session_key: input.sessionKey } : {}),
          ...(input.expectedSessionInstanceId
            ? {
                expected_session_instance_id: input.expectedSessionInstanceId,
              }
            : {}),
          turn_key: input.turnKey,
          instructions: input.instructions,
          input: input.input,
          ...(input.tools.length > 0
            ? {
                tools: input.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                })),
              }
            : {}),
          ...(input.timeoutMs !== undefined
            ? { timeout_ms: input.timeoutMs }
            : {}),
          ...(input.warmup !== undefined ? { warmup: input.warmup } : {}),
          ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
        } satisfies VoiceLiveLlmStreamRequestBody),
      },
    );
    if (!response.ok || !response.body) {
      let code = `live_llm_http_${response.status}`;
      let message = `Live LLM endpoint returned HTTP ${response.status}`;
      if (!response.ok) {
        try {
          const text = await response.text();
          if (text) {
            const rawParsed: unknown = JSON.parse(text);
            if (
              rawParsed !== null &&
              typeof rawParsed === "object" &&
              !Array.isArray(rawParsed)
            ) {
              const parsed = rawParsed as Record<string, unknown>;
              const nested =
                parsed.error !== null &&
                typeof parsed.error === "object" &&
                !Array.isArray(parsed.error)
                  ? (parsed.error as Record<string, unknown>)
                  : undefined;
              const extractedCode =
                typeof nested?.code === "string"
                  ? nested.code
                  : typeof parsed.code === "string"
                    ? parsed.code
                    : undefined;
              const extractedMessage =
                typeof nested?.message === "string"
                  ? nested.message
                  : typeof parsed.message === "string"
                    ? parsed.message
                    : undefined;
              if (extractedCode) code = extractedCode;
              if (extractedMessage) message = extractedMessage;
            }
          }
        } catch {
          await response.body?.cancel().catch(() => undefined);
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      yield {
        type: "error",
        code,
        message,
      };
      return;
    }
    const decoder = new TextDecoder();
    let buffer = "";
    let sawTerminalEvent = false;
    const drainCompleteBlocks = (): CascadedLlmStreamEvent[] => {
      const parsedEvents: CascadedLlmStreamEvent[] = [];
      let match: RegExpExecArray | null;
      while ((match = SSE_EVENT_SEPARATOR_RE.exec(buffer)) !== null) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseSseBlock(block);
        if (parsed) parsedEvents.push(parsed);
      }
      return parsedEvents;
    };

    for await (const chunk of response.body) {
      if (input.signal.aborted) return;
      buffer += decoder.decode(chunk, { stream: true });
      for (const parsed of drainCompleteBlocks()) {
        if (parsed.type === "done" || parsed.type === "error") {
          sawTerminalEvent = true;
        }
        yield parsed;
      }
    }
    if (input.signal.aborted) return;
    buffer += decoder.decode();
    for (const parsed of drainCompleteBlocks()) {
      if (parsed.type === "done" || parsed.type === "error") {
        sawTerminalEvent = true;
      }
      yield parsed;
    }
    const trailing = parseSseBlock(buffer.trim());
    if (trailing) {
      if (trailing.type === "done" || trailing.type === "error") {
        sawTerminalEvent = true;
      }
      yield trailing;
    }
    if (!sawTerminalEvent) {
      yield {
        type: "error",
        code: "live_llm_incomplete_stream",
        message: "Live LLM stream ended without a terminal done or error event",
      };
    }
  };
}

function parseSseBlock(block: string): CascadedLlmStreamEvent | undefined {
  if (!block) return undefined;
  let eventName = "";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith("event:")) {
      eventName = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trim());
    }
  }
  if (!eventName || dataLines.length === 0) return undefined;
  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(dataLines.join("\n"));
  } catch {
    return undefined;
  }
  if (
    rawPayload === null ||
    typeof rawPayload !== "object" ||
    Array.isArray(rawPayload)
  ) {
    return undefined;
  }
  const payload = rawPayload as Record<string, unknown>;
  switch (eventName) {
    case "delta":
      return typeof payload.text === "string"
        ? { type: "delta", text: payload.text }
        : undefined;
    case "tool_calls":
      if (!Array.isArray(payload.calls)) return undefined;
      return {
        type: "tool_calls",
        calls: payload.calls.flatMap((entry) => {
          if (
            !entry ||
            typeof entry !== "object" ||
            typeof (entry as Record<string, unknown>).name !== "string"
          ) {
            return [];
          }
          const record = entry as Record<string, unknown>;
          return [
            {
              callId:
                typeof record.call_id === "string" && record.call_id.length > 0
                  ? record.call_id
                  : `call_${randomUUID().slice(0, 8)}`,
              name: record.name as string,
              arguments:
                typeof record.arguments === "string" ? record.arguments : "{}",
            },
          ];
        }),
      };
    case "done":
      return {
        type: "done",
        ...(typeof payload.model === "string" ? { model: payload.model } : {}),
        ...(typeof payload.effort === "string"
          ? { effort: payload.effort }
          : {}),
        ...(typeof payload.latency_ms === "number"
          ? { latencyMs: payload.latency_ms }
          : {}),
        ...(typeof payload.stateful_session === "boolean"
          ? { statefulSession: payload.stateful_session }
          : {}),
        ...(typeof payload.session_instance_id === "string"
          ? { sessionInstanceId: payload.session_instance_id }
          : {}),
        ...(typeof payload.context_window === "number" &&
        Number.isSafeInteger(payload.context_window) &&
        payload.context_window > 0
          ? { contextWindow: payload.context_window }
          : {}),
        ...(typeof payload.skipped === "boolean"
          ? { skipped: payload.skipped }
          : {}),
      };
    case "error":
      return {
        type: "error",
        code:
          typeof payload.code === "string" ? payload.code : "live_llm_error",
        message:
          typeof payload.message === "string"
            ? payload.message
            : "Live LLM turn failed",
        ...(typeof payload.stateful_session === "boolean"
          ? { statefulSession: payload.stateful_session }
          : {}),
        ...(typeof payload.session_instance_id === "string" &&
        payload.session_instance_id.length > 0
          ? { sessionInstanceId: payload.session_instance_id }
          : {}),
      };
    default:
      return undefined;
  }
}

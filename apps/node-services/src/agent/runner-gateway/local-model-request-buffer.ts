import { managedPiModelSource } from "@linger/service-kit/local-pi-model";
import type {
  LocalModelTelemetryRecentRequest,
  LocalModelTelemetrySnapshot,
  ModelInvoked,
} from "@linger/wire-contracts/runner-gateway/types";
import { decodeExecutionContextKey } from "../executor/context-ref.js";

const DEFAULT_BUFFER_CAPACITY = 50;
const DEFAULT_MAX_COMPUTERS = 512;
const ENGINE_MATCH_WINDOW_MS = 20_000;
const LOCAL_ENGINE_MODEL_PREFIXES = [
  "localmodels-library/",
  "polystrata/",
  "llama.cpp/",
  "strata/",
  "mlx/",
] as const;

export interface OperationStartObservation {
  readonly computerId: string;
  readonly operationId: string;
  readonly agentId: string;
  readonly executionContextKey: string;
  readonly runtimeType: string;
  readonly model?: string;
  readonly startedAtUnixMs: number;
}

export interface ModelResponseObservation {
  readonly computerId: string;
  readonly operationId: string;
  readonly agentId: string;
  readonly executionContextKey: string;
  readonly runtimeType: string;
  readonly model?: string;
  readonly messageId?: string;
  readonly startedAtUnixMs: number;
  readonly firstItemAtUnixMs?: number;
  readonly respondedAtUnixMs: number;
  readonly usage: {
    readonly input: number;
    readonly cache_read: number;
    readonly cache_write: number;
    readonly output: number;
  };
}

export interface ModelInvokeObservation {
  readonly computerId: string;
  readonly invokeId: string;
  readonly kind: string;
  readonly runtimeType: string;
  readonly agentId?: string;
  readonly model?: string;
  readonly startedAtUnixMs: number;
  readonly durationMs: number;
  readonly outcome: ModelInvoked["outcome"];
  readonly usage?: NonNullable<ModelInvoked["usage"]>;
}

interface ActiveOperationEntry {
  readonly operationId: string;
  readonly agentId: string;
  readonly roomId?: string;
  readonly rawModel?: string;
  readonly model?: string;
  readonly sourceKind: "agent" | "voice";
  readonly startedAtUnixMs: number;
  turnsRecorded: number;
}

interface ComputerRequestState {
  readonly active: Map<string, ActiveOperationEntry>;
  /** Newest-first bounded ring of completed requests (up to capacity). */
  readonly completed: LocalModelTelemetryRecentRequest[];
  /** Unbounded count of completed requests recorded on the current connection. */
  completedTotalCount: number;
}

/**
 * Bounded per-Computer in-memory ring buffer tracking active and recent local
 * model requests from Direct-Pi operations and model_invoke calls without ever
 * retaining prompt text, completion text, or credentials.
 */
export class LocalModelRequestBuffer {
  readonly #byComputer = new Map<string, ComputerRequestState>();
  readonly #capacity: number;
  readonly #maxComputers: number;
  readonly #now: () => number;

  constructor(options?: {
    readonly capacity?: number;
    readonly maxComputers?: number;
    readonly now?: () => number;
  }) {
    this.#capacity = Math.max(
      1,
      Math.min(options?.capacity ?? DEFAULT_BUFFER_CAPACITY, 50),
    );
    this.#maxComputers = Math.max(
      1,
      Math.trunc(options?.maxComputers ?? DEFAULT_MAX_COMPUTERS),
    );
    this.#now = options?.now ?? Date.now;
  }

  get trackedComputerCount(): number {
    return this.#byComputer.size;
  }

  recordOperationStart(obs: OperationStartObservation): void {
    if (!isLocalModelRequest(obs.runtimeType, obs.model)) {
      return;
    }
    const state = this.#stateFor(obs.computerId);
    const roomId = extractRoomId(obs.executionContextKey);
    state.active.set(obs.operationId, {
      operationId: obs.operationId,
      agentId: obs.agentId,
      ...(roomId ? { roomId } : {}),
      ...(obs.model
        ? { rawModel: obs.model, model: normalizeModelLabel(obs.model) }
        : {}),
      sourceKind: "agent",
      startedAtUnixMs: Math.max(0, Math.trunc(obs.startedAtUnixMs)),
      turnsRecorded: 0,
    });
  }

  recordModelResponse(obs: ModelResponseObservation): void {
    const existingActive = this.#byComputer
      .get(obs.computerId)
      ?.active.get(obs.operationId);
    const candidateModel = obs.model ?? existingActive?.rawModel;
    const isAdmittedLocal =
      isLocalModelRequest(obs.runtimeType, candidateModel) ||
      (existingActive !== undefined &&
        obs.model !== undefined &&
        !obs.model.includes("/") &&
        managedPiModelSource(obs.model.trim().toLowerCase()) !== "byok");
    if (!isAdmittedLocal) {
      return;
    }
    const model = obs.model ?? existingActive?.model;
    const state = this.#stateFor(obs.computerId);
    const active = state.active.get(obs.operationId);
    const turnNumber = active ? ++active.turnsRecorded : 1;
    const roomId = active?.roomId ?? extractRoomId(obs.executionContextKey);

    const inputTokens = nonNegativeInt(obs.usage.input);
    const reusedTokens = nonNegativeInt(obs.usage.cache_read);
    const cacheWriteTokens = nonNegativeInt(obs.usage.cache_write);
    const outputTokens = nonNegativeInt(obs.usage.output);
    const promptTokens = inputTokens + reusedTokens + cacheWriteTokens;

    const startedAtMs = Math.max(0, Math.trunc(obs.startedAtUnixMs));
    const respondedAtMs = Math.max(
      startedAtMs,
      Math.trunc(obs.respondedAtUnixMs),
    );
    const durationS = roundTo((respondedAtMs - startedAtMs) / 1000, 3);

    let ttftMs: number | undefined;
    let decodeTokS: number | undefined;
    if (
      obs.firstItemAtUnixMs !== undefined &&
      obs.firstItemAtUnixMs >= startedAtMs
    ) {
      ttftMs = roundTo(obs.firstItemAtUnixMs - startedAtMs, 1);
      const decodeMs = respondedAtMs - obs.firstItemAtUnixMs;
      if (outputTokens > 0 && decodeMs > 0) {
        decodeTokS = roundTo(outputTokens / (decodeMs / 1000), 1);
      }
    } else if (outputTokens > 0 && respondedAtMs > startedAtMs) {
      decodeTokS = roundTo(
        outputTokens / ((respondedAtMs - startedAtMs) / 1000),
        1,
      );
    }

    const row: LocalModelTelemetryRecentRequest = {
      id: sanitizeRequestId(
        obs.messageId ?? `${obs.operationId}:t${turnNumber}`,
      ),
      started_at_unix_ms: startedAtMs,
      duration_s: durationS,
      status: "done",
      ...(model ? { model: normalizeModelLabel(model) } : {}),
      prompt_tokens: promptTokens,
      reused_tokens: reusedTokens,
      output_tokens: outputTokens,
      ...(ttftMs !== undefined ? { ttft_ms: ttftMs } : {}),
      ...(decodeTokS !== undefined ? { decode_tok_s: decodeTokS } : {}),
      agent_id: obs.agentId,
      ...(roomId ? { room_id: roomId } : {}),
      source_kind: active?.sourceKind ?? "agent",
    };

    this.#pushCompleted(state, row);
  }

  recordOperationEnded(computerId: string, operationId: string): void {
    const state = this.#byComputer.get(computerId);
    if (!state) return;
    state.active.delete(operationId);
    if (state.active.size === 0 && state.completed.length === 0) {
      this.#byComputer.delete(computerId);
    }
  }

  recordModelInvoke(obs: ModelInvokeObservation): void {
    if (!isLocalModelRequest(obs.runtimeType, obs.model)) {
      return;
    }
    const state = this.#stateFor(obs.computerId);
    const usage = obs.usage;
    let promptTokens = 0;
    let reusedTokens = 0;
    let outputTokens = 0;
    if (usage) {
      const rawInput = nonNegativeInt(usage.input_tokens);
      reusedTokens = nonNegativeInt(usage.cached_input_tokens);
      const cacheWrite = nonNegativeInt(usage.cache_write_input_tokens ?? 0);
      outputTokens = nonNegativeInt(usage.output_tokens);
      promptTokens = usage.input_includes_cached
        ? Math.max(rawInput, reusedTokens)
        : rawInput + reusedTokens + cacheWrite;
    }
    const durationS = roundTo(Math.max(0, obs.durationMs) / 1000, 3);
    const decodeTokS =
      outputTokens > 0 && durationS > 0
        ? roundTo(outputTokens / durationS, 1)
        : undefined;
    const sourceKind = obs.kind.toLowerCase().includes("voice")
      ? "voice"
      : "model_invoke";

    const row: LocalModelTelemetryRecentRequest = {
      id: sanitizeRequestId(`invoke:${obs.invokeId}`),
      started_at_unix_ms: Math.max(0, Math.trunc(obs.startedAtUnixMs)),
      duration_s: durationS,
      status: mapModelInvokeStatus(obs.outcome),
      ...(obs.model ? { model: normalizeModelLabel(obs.model) } : {}),
      prompt_tokens: promptTokens,
      reused_tokens: reusedTokens,
      output_tokens: outputTokens,
      ...(decodeTokS !== undefined ? { decode_tok_s: decodeTokS } : {}),
      ...(obs.agentId ? { agent_id: obs.agentId } : {}),
      source_kind: sourceKind,
    };

    this.#pushCompleted(state, row);
  }

  clearComputer(computerId: string): void {
    this.#byComputer.delete(computerId);
  }

  /**
   * Returns a snapshot enriched with recent/in-flight request attribution for
   * computerId. Engine-supplied rows (e.g. PolyStrata) keep all engine metrics
   * and get agent_id / room_id / source_kind matched by timestamp + token window.
   * When the engine supplies no request rows (e.g. llama.cpp), the ring buffer
   * rows are provided directly.
   */
  enrichSnapshot(
    computerId: string,
    snapshot: LocalModelTelemetrySnapshot,
  ): LocalModelTelemetrySnapshot {
    const state = this.#byComputer.get(computerId);
    if (!state) {
      return snapshot;
    }
    if (state.active.size === 0 && state.completed.length === 0) {
      this.#byComputer.delete(computerId);
      return snapshot;
    }
    // Refresh LRU order on read.
    this.#byComputer.delete(computerId);
    this.#byComputer.set(computerId, state);

    const nowMs = this.#now();
    const engineActive =
      snapshot.engine_state === "reading" ||
      snapshot.engine_state === "generating";
    const activeRows: LocalModelTelemetryRecentRequest[] = [];
    if (engineActive) {
      for (const active of state.active.values()) {
        activeRows.push({
          id: sanitizeRequestId(`active:${active.operationId}`),
          started_at_unix_ms: active.startedAtUnixMs,
          duration_s: roundTo(
            Math.max(0, nowMs - active.startedAtUnixMs) / 1000,
            1,
          ),
          status: snapshot.engine_state === "reading" ? "reading" : "streaming",
          ...(active.model
            ? { model: active.model }
            : snapshot.active_model?.name
              ? { model: snapshot.active_model.name }
              : {}),
          ...(snapshot.active_model?.engine
            ? { engine: snapshot.active_model.engine }
            : {}),
          prompt_tokens: snapshot.active_model?.prompt_tokens ?? 0,
          reused_tokens: snapshot.active_model?.reused_tokens ?? 0,
          output_tokens: snapshot.active_model?.generated_tokens ?? 0,
          agent_id: active.agentId,
          ...(active.roomId ? { room_id: active.roomId } : {}),
          source_kind: active.sourceKind,
        });
      }
      activeRows.sort((a, b) => b.started_at_unix_ms - a.started_at_unix_ms);
    }

    const engineRows = snapshot.recent_requests;
    if (engineRows.length > 0) {
      const usedBufferIds = new Set<string>();
      const annotated = engineRows.map((eng) => {
        if (eng.agent_id && eng.room_id) {
          return eng;
        }
        const match = findMatchingBufferRequest(
          eng,
          state.completed,
          usedBufferIds,
        );
        if (!match) {
          return eng;
        }
        usedBufferIds.add(match.id);
        return {
          ...eng,
          ...(eng.agent_id === undefined && match.agent_id !== undefined
            ? { agent_id: match.agent_id }
            : {}),
          ...(eng.room_id === undefined && match.room_id !== undefined
            ? { room_id: match.room_id }
            : {}),
          ...(match.source_kind !== undefined
            ? { source_kind: match.source_kind }
            : {}),
          ...(eng.ttft_ms === undefined && match.ttft_ms !== undefined
            ? { ttft_ms: match.ttft_ms }
            : {}),
        };
      });

      const hasEngineInFlight = annotated.some(
        (row) => row.status === "streaming" || row.status === "reading",
      );
      const merged = (
        hasEngineInFlight ? annotated : [...activeRows, ...annotated]
      ).slice(0, this.#capacity);

      return {
        ...snapshot,
        recent_requests: merged,
        provenance: {
          ...snapshot.provenance,
          requests: "live",
        },
      };
    }

    // Engine (e.g. llama.cpp) reported no recent_requests; supply ring buffer rows directly.
    const merged = [...activeRows, ...state.completed].slice(0, this.#capacity);
    const engineLabel = snapshot.active_model?.engine;
    const withEngine = merged.map((row) =>
      row.engine || !engineLabel ? row : { ...row, engine: engineLabel },
    );

    let sessionTotals = snapshot.session_totals;
    if (sessionTotals.requests === 0 && state.completed.length > 0) {
      const completedCount = state.completed.length;
      const completedPrompt = state.completed.reduce(
        (acc, r) => acc + r.prompt_tokens,
        0,
      );
      const completedReused = state.completed.reduce(
        (acc, r) => acc + r.reused_tokens,
        0,
      );
      const completedOutput = state.completed.reduce(
        (acc, r) => acc + r.output_tokens,
        0,
      );
      // Preserve cumulative engine lifetime token totals when reported, but
      // keep reused_tokens, prompt_reused_pct, and per-request averages on
      // strictly matched populations so engine reloads or warm-engine
      // reconnects never mix engine-lifetime totals with connection-buffer sums.
      const engineHasPrompt = sessionTotals.prompt_tokens > 0;
      const engineHasReused = sessionTotals.reused_tokens > 0;
      const sumPrompt = engineHasPrompt
        ? sessionTotals.prompt_tokens
        : completedPrompt;
      const sumReused = engineHasReused
        ? sessionTotals.reused_tokens
        : engineHasPrompt
          ? sessionTotals.reused_tokens
          : completedReused;
      const sumOutput =
        sessionTotals.output_tokens > 0
          ? sessionTotals.output_tokens
          : completedOutput;
      let promptReusedPct: number | undefined;
      if (engineHasReused && engineHasPrompt) {
        promptReusedPct = roundTo(
          Math.min(
            100,
            (100 * sessionTotals.reused_tokens) / sessionTotals.prompt_tokens,
          ),
          1,
        );
      } else if (completedPrompt > 0) {
        promptReusedPct = roundTo(
          Math.min(100, (100 * completedReused) / completedPrompt),
          1,
        );
      }
      sessionTotals = {
        ...sessionTotals,
        requests: state.completedTotalCount,
        prompt_tokens: sumPrompt,
        reused_tokens: sumReused,
        output_tokens: sumOutput,
        ...(promptReusedPct !== undefined
          ? { prompt_reused_pct: promptReusedPct }
          : {}),
        avg_prompt_tokens: roundTo(completedPrompt / completedCount, 1),
        avg_output_tokens: roundTo(completedOutput / completedCount, 1),
      };
    }

    return {
      ...snapshot,
      session_totals: sessionTotals,
      recent_requests: withEngine,
      provenance: {
        ...snapshot.provenance,
        requests:
          activeRows.length > 0
            ? "live"
            : state.completed.length > 0
              ? "measured"
              : snapshot.provenance.requests,
      },
    };
  }

  #stateFor(computerId: string): ComputerRequestState {
    const existing = this.#byComputer.get(computerId);
    if (existing) {
      // Refresh LRU insertion order on access.
      this.#byComputer.delete(computerId);
      this.#byComputer.set(computerId, existing);
      return existing;
    }
    while (this.#byComputer.size >= this.#maxComputers) {
      const oldest = this.#byComputer.keys().next().value;
      if (oldest === undefined) break;
      this.#byComputer.delete(oldest);
    }
    const state: ComputerRequestState = {
      active: new Map(),
      completed: [],
      completedTotalCount: 0,
    };
    this.#byComputer.set(computerId, state);
    return state;
  }

  #pushCompleted(
    state: ComputerRequestState,
    row: LocalModelTelemetryRecentRequest,
  ): void {
    state.completedTotalCount += 1;
    state.completed.unshift(row);
    if (state.completed.length > this.#capacity) {
      state.completed.length = this.#capacity;
    }
  }
}

function findMatchingBufferRequest(
  eng: LocalModelTelemetryRecentRequest,
  candidates: readonly LocalModelTelemetryRecentRequest[],
  used: ReadonlySet<string>,
): LocalModelTelemetryRecentRequest | undefined {
  let best: LocalModelTelemetryRecentRequest | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  const engEndMs = eng.started_at_unix_ms + Math.round(eng.duration_s * 1000);

  for (const cand of candidates) {
    if (used.has(cand.id)) continue;
    const candEndMs =
      cand.started_at_unix_ms + Math.round(cand.duration_s * 1000);
    const timeDelta = Math.min(
      Math.abs(cand.started_at_unix_ms - eng.started_at_unix_ms),
      Math.abs(candEndMs - engEndMs),
    );
    if (timeDelta > ENGINE_MATCH_WINDOW_MS) {
      continue;
    }
    if (
      eng.prompt_tokens > 0 &&
      cand.prompt_tokens > 0 &&
      !withinRatio(eng.prompt_tokens, cand.prompt_tokens, 0.2)
    ) {
      continue;
    }
    if (
      eng.output_tokens > 0 &&
      cand.output_tokens > 0 &&
      !withinRatio(eng.output_tokens, cand.output_tokens, 0.2)
    ) {
      continue;
    }
    if (timeDelta < bestScore) {
      bestScore = timeDelta;
      best = cand;
    }
  }
  return best;
}

function withinRatio(a: number, b: number, maxDiffRatio: number): boolean {
  const hi = Math.max(a, b);
  if (hi === 0) return true;
  return Math.abs(a - b) / hi <= maxDiffRatio;
}

export function isLocalModelRequest(
  _runtimeType: string,
  model?: string,
): boolean {
  const lowerModel = model?.trim().toLowerCase() ?? "";
  if (!lowerModel) {
    return false;
  }
  const source = managedPiModelSource(lowerModel);
  if (source === "local") {
    return true;
  }
  if (source === "byok") {
    return false;
  }
  if (lowerModel.startsWith("localmodels/")) {
    const rest = lowerModel.slice("localmodels/".length);
    if (
      !rest ||
      managedPiModelSource(rest) === "byok" ||
      rest.startsWith("localmodels-byok")
    ) {
      return false;
    }
    return true;
  }
  return LOCAL_ENGINE_MODEL_PREFIXES.some((prefix) =>
    lowerModel.startsWith(prefix),
  );
}

function extractRoomId(executionContextKey: string): string | undefined {
  try {
    const ref = decodeExecutionContextKey(executionContextKey);
    if (ref.kind === "meta" && ref.roomId) {
      return ref.roomId;
    }
  } catch {
    // Non-canonical or test execution context key.
  }
  return undefined;
}

function normalizeModelLabel(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  const clean =
    slash > 0 && slash < trimmed.length - 1
      ? trimmed.slice(slash + 1)
      : trimmed;
  return clean.slice(0, 200);
}

function sanitizeRequestId(raw: string): string {
  const cleaned = raw.trim().replaceAll(/\p{Cc}/gu, "");
  return (cleaned || "req").slice(0, 128);
}

function mapModelInvokeStatus(
  outcome: ModelInvoked["outcome"],
): LocalModelTelemetryRecentRequest["status"] {
  switch (outcome) {
    case "completed":
      return "done";
    case "output_limited":
      return "max_tokens";
    case "canceled":
      return "stopped";
    case "timed_out":
      return "timeout";
    default:
      return "error";
  }
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

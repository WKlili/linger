import type { ChildProcessWithoutNullStreams } from "node:child_process";

export interface KvCacheStatusTelemetry {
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

export interface PiRpcClientOptions {
  autoApprovePermissions?: boolean;
  defaultTimeoutMs?: number;
}

export interface PiRpcCloseOptions {
  eofGraceMs?: number;
  termGraceMs?: number;
  killGraceMs?: number;
}

interface PendingWaiter {
  check: () => void;
  reject: (error: Error) => void;
}

/**
 * Shared JSON-RPC harness for driving real `pi --mode rpc` subprocesses in tests.
 * Rejects pending RPC calls immediately if the child process exits unexpectedly
 * or errors, and enforces bounded SIGTERM -> SIGKILL teardown in `close()`.
 */
export class PiRpcClient {
  #child: ChildProcessWithoutNullStreams;
  #autoApprovePermissions: boolean;
  #defaultTimeoutMs: number;
  #stdout = "";
  #stderr = "";
  #lineBuffer = "";
  #frames: Array<Record<string, unknown>> = [];
  #answeredReviews = new Set<string>();
  #waiters = new Set<PendingWaiter>();
  #settledCount = 0;
  #exited = false;
  #closing = false;
  #terminatedError: Error | undefined;

  constructor(
    child: ChildProcessWithoutNullStreams,
    options: PiRpcClientOptions = {},
  ) {
    this.#child = child;
    this.#autoApprovePermissions = options.autoApprovePermissions ?? true;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 20_000;

    if (child.exitCode !== null || child.signalCode !== null) {
      this.#markTerminated(
        new Error(
          `Pi RPC child already exited (code=${String(child.exitCode)}, signal=${String(child.signalCode)})`,
        ),
      );
    }

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.#stdout += text;
      this.#lineBuffer += text;
      let newlineIndex = this.#lineBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const rawLine = this.#lineBuffer.slice(0, newlineIndex).trim();
        this.#lineBuffer = this.#lineBuffer.slice(newlineIndex + 1);
        if (rawLine.length > 0) {
          this.#handleLine(rawLine);
        }
        newlineIndex = this.#lineBuffer.indexOf("\n");
      }
      for (const waiter of [...this.#waiters]) {
        waiter.check();
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr += chunk.toString("utf8");
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits mid-write; exit/error listeners reject pending calls.
    });

    child.once("error", (err: Error) => {
      this.#exited = true;
      this.#markTerminated(
        new Error(
          `Pi RPC child process error: ${err.message}. stdout=${this.#stdout} stderr=${this.#stderr}`,
        ),
      );
    });

    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      this.#exited = true;
      const trailing = this.#lineBuffer.trim();
      if (trailing.length > 0) {
        this.#lineBuffer = "";
        this.#handleLine(trailing);
        for (const waiter of [...this.#waiters]) {
          waiter.check();
        }
      }
      this.#markTerminated(
        new Error(
          `Pi RPC child exited unexpectedly (code=${String(code)}, signal=${String(signal)}). stdout=${this.#stdout} stderr=${this.#stderr}`,
        ),
      );
    });
  }

  #handleLine(rawLine: string): void {
    try {
      const parsed = JSON.parse(rawLine) as Record<string, unknown>;
      this.#frames.push(parsed);
      if (
        this.#autoApprovePermissions &&
        parsed.type === "extension_ui_request" &&
        parsed.method === "input" &&
        parsed.title === "linger.permission_review" &&
        typeof parsed.id === "string" &&
        !this.#answeredReviews.has(parsed.id) &&
        !this.#exited &&
        !this.#child.stdin.destroyed
      ) {
        this.#answeredReviews.add(parsed.id);
        this.#child.stdin.write(
          JSON.stringify({
            type: "extension_ui_response",
            id: parsed.id,
            value: JSON.stringify({ allow: true }),
          }) + "\n",
        );
      }
    } catch {
      // Ignore non-JSON log lines emitted by the child process.
    }
  }

  #markTerminated(error: Error): void {
    if (!this.#terminatedError) {
      this.#terminatedError = error;
    }
    for (const waiter of [...this.#waiters]) {
      this.#waiters.delete(waiter);
      waiter.reject(this.#terminatedError);
    }
  }

  #writeCommand(payload: Record<string, unknown>): void {
    if (this.#terminatedError) {
      throw this.#terminatedError;
    }
    if (this.#closing || this.#child.stdin.destroyed) {
      throw new Error("Pi RPC client is closed");
    }
    this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #waitForFrame(
    label: string,
    match: () => Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const immediate = match();
    if (immediate) {
      return Promise.resolve(immediate);
    }
    if (this.#terminatedError) {
      return Promise.reject(this.#terminatedError);
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.#waiters.delete(waiter);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `Timed out waiting for ${label}. stdout=${this.#stdout} stderr=${this.#stderr}`,
          ),
        );
      }, timeoutMs);
      const waiter: PendingWaiter = {
        check: () => {
          const found = match();
          if (found) {
            cleanup();
            resolve(found);
          }
        },
        reject: (error: Error) => {
          cleanup();
          reject(error);
        },
      };
      this.#waiters.add(waiter);
      waiter.check();
    });
  }

  sendPrompt(
    id: string,
    message: string,
    timeoutMs = this.#defaultTimeoutMs,
  ): Promise<Record<string, unknown>> {
    const targetSettled = this.#settledCount + 1;
    try {
      this.#writeCommand({ id, type: "prompt", message });
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    return this.#waitForFrame(
      `agent_settled #${targetSettled}`,
      () => {
        let seen = 0;
        for (const frame of this.#frames) {
          if (frame.type === "agent_settled") {
            seen += 1;
            if (seen >= targetSettled) {
              this.#settledCount = seen;
              return frame;
            }
          }
        }
        return undefined;
      },
      timeoutMs,
    );
  }

  sendCompact(
    id: string,
    timeoutMs = this.#defaultTimeoutMs,
  ): Promise<Record<string, unknown>> {
    try {
      this.#writeCommand({ id, type: "compact" });
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    return this.#waitForFrame(
      `compact response ${id}`,
      () =>
        this.#frames.find(
          (frame) =>
            frame.type === "response" &&
            frame.id === id &&
            frame.command === "compact",
        ),
      timeoutMs,
    );
  }

  readKvCacheStatuses(): KvCacheStatusTelemetry[] {
    const statuses: KvCacheStatusTelemetry[] = [];
    for (const frame of this.#frames) {
      if (
        frame.type === "extension_ui_request" &&
        frame.method === "setStatus" &&
        frame.statusKey === "linger.kv_cache" &&
        typeof frame.statusText === "string"
      ) {
        try {
          statuses.push(JSON.parse(frame.statusText) as KvCacheStatusTelemetry);
        } catch {
          // Ignore malformed status payloads.
        }
      }
    }
    return statuses;
  }

  #waitForExit(timeoutMs: number): Promise<boolean> {
    if (
      this.#exited ||
      this.#child.exitCode !== null ||
      this.#child.signalCode !== null
    ) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.#child.off("exit", onExit);
        resolve(false);
      }, timeoutMs);
      this.#child.once("exit", onExit);
    });
  }

  async close(options: PiRpcCloseOptions = {}): Promise<void> {
    this.#closing = true;
    const eofGraceMs = options.eofGraceMs ?? 250;
    const termGraceMs = options.termGraceMs ?? 2_500;
    const killGraceMs = options.killGraceMs ?? 2_000;

    if (
      this.#exited ||
      this.#child.exitCode !== null ||
      this.#child.signalCode !== null
    ) {
      return;
    }

    if (!this.#child.stdin.destroyed) {
      this.#child.stdin.end();
    }
    if (await this.#waitForExit(eofGraceMs)) {
      return;
    }

    try {
      this.#child.kill("SIGTERM");
    } catch {
      return;
    }
    if (await this.#waitForExit(termGraceMs)) {
      return;
    }

    try {
      this.#child.kill("SIGKILL");
    } catch {
      return;
    }
    await this.#waitForExit(killGraceMs);
  }
}

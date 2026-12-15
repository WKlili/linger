import { chmod, mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { displayText } from "./display-text.js";
import { requestUrlText } from "./test-support/fetch-text.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

interface ThreadPageOptions {
  nextPageToken?: string;
  cursor?: string;
  messageOffset?: number;
}

async function readThread(
  stateRoot: string,
  count: number,
  options: ThreadPageOptions = {},
) {
  const output: string[] = [];
  const errors: string[] = [];
  const threadArguments: unknown[] = [];
  const mail = (index: number) => ({
    messageId: `message_${index}`,
    threadId: "thread_one",
    messageText: `Agenda ${index}`,
    sender: "Alice <alice@example.com>",
  });
  const fetcher: typeof fetch = async (url, init) => {
    const endpoint = requestUrlText(url);
    const body = JSON.parse(displayText(init?.body ?? "{}"));
    if (endpoint.endsWith("/apps/account")) {
      return Response.json({
        status: "ready",
        account: {
          connection_id: "connection_one",
          app_key: "gmail",
          display_name: "Personal",
          identity_label: "owner@example.com",
        },
      });
    }
    if (endpoint.endsWith("/apps/tools/bind")) {
      return Response.json({
        tools: (body.tool_slugs as string[]).map((tool_slug) => ({
          tool_slug,
          tool_version: "20261015_00",
          app_key: "gmail",
          input_schema: { type: "object", additionalProperties: true },
        })),
      });
    }
    if (endpoint.endsWith("/apps/tools/execute")) {
      if (body.tool_slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
        return Response.json({ data: mail(0) });
      }
      threadArguments.push(body.arguments);
      return Response.json({
        data: {
          messages: Array.from({ length: count }, (_, i) =>
            mail(i + (options.messageOffset ?? 0)),
          ),
          ...(options.nextPageToken
            ? { nextPageToken: options.nextPageToken }
            : {}),
        },
      });
    }
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  const code = await runCli(
    [
      "gmail",
      "read",
      "message_0",
      "--thread",
      "--limit",
      "2",
      ...(options.cursor ? ["--cursor", options.cursor] : []),
      "--json",
    ],
    {
      cwd: stateRoot,
      env: {
        TEAMHUB_URL: "https://teamhub.example",
        TEAMHUB_TOKEN: "th_agent_fixture",
        TEAMHUB_STATE_ROOT: stateRoot,
      },
      fetch: fetcher,
      stdout: (value) => {
        output.push(value);
      },
      stderr: (value) => {
        errors.push(value);
      },
    },
  );
  return { code, output, errors, threadArguments };
}

it.skipIf(process.platform === "win32")(
  "reads a complete mail thread without requiring a writable state directory",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "teamhub-thread-"));
    roots.push(root);
    const stateRoot = path.join(root, "state");
    await mkdir(stateRoot, { mode: 0o500 });
    try {
      const result = await readThread(stateRoot, 2);
      expect(result.errors).toEqual([]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.output.join(""))).toMatchObject({
        thread: {
          hasMore: false,
          messages: [{ messageId: "message_0" }, { messageId: "message_1" }],
        },
      });
      expect(await readdir(stateRoot)).toEqual([]);
    } finally {
      await chmod(stateRoot, 0o700);
    }
  },
);

it("keeps an oversized thread in private storage for continuation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "teamhub-thread-"));
  roots.push(root);
  const result = await readThread(root, 3);
  expect(result.errors).toEqual([]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.output.join(""))).toMatchObject({
    thread: { hasMore: true, nextCursor: expect.any(String) },
  });
  expect(await readdir(root)).toContain(".teamhub");
});

it.skipIf(process.platform === "win32")(
  "continues a provider page without writing private thread storage",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "teamhub-thread-"));
    roots.push(root);
    const stateRoot = path.join(root, "state");
    await mkdir(stateRoot, { mode: 0o500 });
    try {
      const first = await readThread(stateRoot, 2, {
        nextPageToken: "provider_page_two",
      });
      expect(first.errors).toEqual([]);
      expect(first.code).toBe(0);
      const page = JSON.parse(first.output.join(""));
      expect(page).toMatchObject({
        thread: {
          hasMore: true,
          nextCursor: expect.any(String),
          messages: [{ messageId: "message_0" }, { messageId: "message_1" }],
        },
      });
      expect(first.threadArguments).toEqual([{ thread_id: "thread_one" }]);
      expect(await readdir(stateRoot)).toEqual([]);

      const second = await readThread(stateRoot, 1, {
        cursor: page.thread.nextCursor,
        messageOffset: 2,
      });
      expect(second.errors).toEqual([]);
      expect(second.code).toBe(0);
      expect(second.threadArguments).toEqual([
        { thread_id: "thread_one", page_token: "provider_page_two" },
      ]);
      expect(JSON.parse(second.output.join(""))).toMatchObject({
        thread: { hasMore: false, messages: [{ messageId: "message_2" }] },
      });
      expect(await readdir(stateRoot)).toEqual([]);
    } finally {
      await chmod(stateRoot, 0o700);
    }
  },
);

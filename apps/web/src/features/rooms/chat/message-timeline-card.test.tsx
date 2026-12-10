import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ComponentProps, type ReactNode, useLayoutEffect } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { agentOpeningMessages as opening } from "../cards/agent-opening.messages";
import { RuntimeActivityPath } from "../runtime-status/runtime-activity-path-view";
import { tenantAgentsQueryKey } from "../room-queries";
import {
  AgentStreamingStatusDock,
  AgentTerminalRunNotices,
  buildRuntimeTimelineViews,
  hasAgentStreamingStatusDockEntries,
  MessageTimeline,
} from "./message-timeline";
import { AGENT_STATUS_LINE_TIMING } from "./agent-status-line";
import { useAgentRuntimeUpdatedAtByActorId } from "./use-room-conversation";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";
import {
  presentTeamHubMessageAttachments,
  TeamHubRuntimeProvider,
} from "@/features/teamhub/teamhub-runtime";
import * as markdown from "./message-markdown";
import * as previewLoader from "../files/artifact-preview-loader";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

describe("Room Message timeline cards", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetLanguageForTest();
  });

  it.each([
    {
      greeting: opening.anotherMeGreeting.source.replace("{name}", "Alice"),
      shown: zhCN.agentOpening.anotherMeGreeting.replace("{name}", "Alice"),
    },
    {
      greeting: opening.anotherMeGreetingUnnamed.source,
      shown: zhCN.agentOpening.anotherMeGreetingUnnamed,
    },
  ])(
    "localizes the opening next to an Another Me setup card",
    async ({ greeting, shown }) => {
      const base = ordinaryAgentMessage();
      const message: TeamHubMessage = {
        ...base,
        id: "greeting",
        raw_message: greeting,
        segments: [{ type: "text", content: greeting }],
      };
      const cardMessage = roomCreationCardMessage();
      const card: TeamHubMessage = {
        ...cardMessage,
        card: {
          ...cardMessage.card!,
          kind: "profile_setup_apps",
          status: "answered",
        },
      };
      const later = {
        ...message,
        id: "later",
        created_at: "2099-01-01T00:00:00Z",
      };
      const human = {
        ...later,
        id: "human",
        author: ordinaryHumanMessage().author,
      };
      renderTimeline([message, card, later, human], {
        directPeerId: base.author.id,
      });
      expect(screen.getAllByText(greeting)).toHaveLength(3);
      await act(() => setLanguage("zh-CN"));
      expect(screen.getByText(shown)).toBeVisible();
      expect(screen.getAllByText(greeting)).toHaveLength(2);
      await act(() => setLanguage("en"));
      expect(screen.getAllByText(greeting)).toHaveLength(3);
    },
  );

  it.each([
    {
      greeting: opening.blankGreeting.source.replace("{name}", "Alice"),
      shown: zhCN.agentOpening.blankGreeting.replace("{name}", "Alice"),
    },
    {
      greeting: opening.blankGreetingUnnamed.source,
      shown: zhCN.agentOpening.blankGreetingUnnamed,
    },
  ])(
    "localizes a blank Agent's opening next to its question card",
    async ({ greeting, shown }) => {
      const message: TeamHubMessage = {
        ...ordinaryAgentMessage(),
        id: "greeting",
        raw_message: greeting,
        segments: [{ type: "text", content: greeting }],
      };
      const cardMessage = roomCreationCardMessage();
      const card: TeamHubMessage = {
        ...cardMessage,
        card: {
          ...cardMessage.card!,
          kind: "question",
          status: "answered",
          title: opening.title.source,
          question: {
            questions: [
              {
                id: "q1",
                input: "radio",
                prompt: opening.question.source,
                options: [
                  {
                    id: "opening_review_code",
                    label: opening.opening_review_code.source,
                  },
                  {
                    id: "opening_research_topic",
                    label: opening.opening_research_topic.source,
                  },
                  {
                    id: "opening_draft_writing",
                    label: opening.opening_draft_writing.source,
                  },
                ],
              },
            ],
          },
        },
      };
      renderTimeline([message, card], { directPeerId: message.author.id });
      expect(screen.getByText(greeting)).toBeVisible();
      await act(() => setLanguage("zh-CN"));
      expect(screen.getByText(shown)).toBeVisible();
      await act(() => setLanguage("en"));
      expect(screen.getByText(greeting)).toBeVisible();
    },
  );

  it("keeps a bubble for a Human's text and for an Agent's reply", () => {
    const agent = ordinaryAgentMessage();
    const human = ordinaryHumanMessage();
    renderTimeline([human, agent]);
    expect(
      within(messageRow(human))
        .getByText(human.raw_message)
        .closest(".room-message-bubble"),
    ).not.toBeNull();
    expect(
      within(messageRow(agent))
        .getByText(agent.raw_message)
        .closest(".room-message-bubble"),
    ).not.toBeNull();
  });

  it("invites the first Message only while no Messages are arriving", () => {
    const view = renderTimeline([]);
    expect(
      screen.getByRole("heading", { name: "Start the conversation" }),
    ).toBeVisible();
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MessageTimeline
            canLoadOlder={false}
            loadingOlder={false}
            messages={[]}
            messagesArriving
            onCancel={vi.fn()}
            onCardDecision={vi.fn()}
            onCloseLinkedSource={vi.fn()}
            onOpenArtifact={vi.fn()}
            onOpenMessageFile={vi.fn()}
            onOpenProfile={vi.fn()}
            onRetry={vi.fn()}
            pendingMessages={[]}
            presentations={{}}
            tenantId="tenant-1"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(
      screen.queryByRole("heading", { name: "Start the conversation" }),
    ).toBeNull();
  });

  it("groups consecutive senders and separates conversations after five minutes", () => {
    const first = {
      ...ordinaryAgentMessage(),
      id: "first",
      created_at: "2026-10-22T10:00:00Z",
    };
    const second = {
      ...first,
      id: "second",
      created_at: "2026-10-22T10:04:59Z",
    };
    const own = {
      ...ordinaryHumanMessage(),
      created_at: "2026-10-22T10:05:00Z",
    };
    const later = { ...first, id: "later", created_at: "2026-10-22T10:10:00Z" };
    const { container } = renderTimeline([first, second, own, later]);
    expect(
      container.querySelectorAll(".room-conversation-time time"),
    ).toHaveLength(2);
    const continuation = container.querySelector('[data-message-id="second"]')!;
    expect(
      container.querySelector('[data-message-id="first"]'),
    ).toHaveAttribute("data-group-start", "true");
    expect(continuation).toHaveAttribute("data-group-start", "false");
    expect(
      within(continuation as HTMLElement).queryByRole("button", {
        name: "Codex",
      }),
    ).toBeNull();
    const ownRow = container.querySelector(`[data-message-id="${own.id}"]`)!;
    expect(ownRow).toHaveAttribute("data-current-actor", "true");
    expect(ownRow).toHaveAttribute("data-group-start", "true");
    expect(
      within(ownRow as HTMLElement).getByRole("img", {
        name: `${own.author.display_name} avatar`,
      }),
    ).toBeVisible();
    expect(ownRow.querySelector(".room-message-author")).toBeNull();
    expect(
      container.querySelectorAll("article .room-message-header time"),
    ).toHaveLength(0);
    expect(
      container.querySelectorAll("article time.message-row-sent-at"),
    ).toHaveLength(4);
    expect(screen.getAllByRole("button", { name: "Codex" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Helpful" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Not helpful" })).toBeNull();
  });

  it("renders a Room notice as a centered line that ends the author's group", () => {
    const agent = ordinaryAgentMessage();
    const notice: TeamHubMessage = {
      ...agent,
      id: "notice",
      message_kind: "room_notice",
      notice: {
        agent: { ...agent.author, display_name: "Writer", id: "agent-writer" },
        type: "agent_created",
      },
      raw_message: "Codex created Writer and added it to this Room.",
      segments: [
        {
          content: "Codex created Writer and added it to this Room.",
          type: "text",
        },
      ],
      created_at: "2026-10-22T10:00:00Z",
    };
    const next = { ...agent, id: "after", created_at: "2026-10-22T10:01:00Z" };
    const { container } = renderTimeline([notice, next]);
    expect(screen.getByRole("note")).toHaveTextContent(
      "Codex created Writer and added it to this Room",
    );
    expect(container.querySelector('[data-message-id="notice"]')).toBeNull();
    expect(
      container.querySelector('[data-message-id="after"]'),
    ).toHaveAttribute("data-group-start", "true");
  });

  it("starts a new conversation across local midnight even without a five-minute gap", () => {
    const first = {
      ...ordinaryAgentMessage(),
      id: "before-midnight",
      created_at: new Date(2026, 9, 22, 23, 59).toISOString(),
    };
    const next = {
      ...first,
      id: "after-midnight",
      created_at: new Date(2026, 9, 23, 0, 0).toISOString(),
    };
    const { container } = renderTimeline([first, next]);
    expect(
      container.querySelectorAll(".room-conversation-time time"),
    ).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Codex" })).toHaveLength(2);
  });

  it("restores the author after another member speaks", () => {
    const first = {
      ...ordinaryAgentMessage(),
      id: "first",
      created_at: "2026-10-22T10:00:00Z",
    };
    const human = {
      ...ordinaryHumanMessage(),
      created_at: "2026-10-22T10:01:00Z",
    };
    const next = { ...first, id: "next", created_at: "2026-10-22T10:02:00Z" };
    const { container } = renderTimeline([first, human, next]);
    expect(
      container.querySelectorAll(".room-conversation-time time"),
    ).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Codex" })).toHaveLength(2);
  });

  it("records the complete Agent message only after its text DOM is committed", () => {
    const message = ordinaryAgentMessage();
    const log = vi
      .spyOn(console, "debug")
      .mockImplementation((event, fields) => {
        if (event === "room.render_timing" && fields.surface === "message")
          expect(screen.getByText(message.raw_message)).toBeInTheDocument();
      });
    try {
      const view = renderTimeline([message, ordinaryHumanMessage()]);
      view.rerender(
        timelineElement([structuredClone(message), ordinaryHumanMessage()]),
      );
      const renders = log.mock.calls.filter(
        ([, fields]) => fields?.surface === "message",
      );
      expect(renders).toHaveLength(1);
      expect(renders[0]?.[1]).toMatchObject({
        messageId: message.id,
        roomId: message.room_id,
        phase: "dom_committed",
        result: "rendered",
      });
      expect(JSON.stringify(renders)).not.toContain(message.raw_message);
    } finally {
      log.mockRestore();
    }
  });

  it("reuses unchanged history during outgoing updates but renders edits and current actions", () => {
    const renderMarkdown = vi.spyOn(markdown, "MessageMarkdown");
    const first = ordinaryHumanMessage();
    const second = {
      ...ordinaryHumanMessage(),
      id: "second",
      raw_message: "Second",
      segments: [{ type: "text" as const, content: "Second" }],
    };
    const queryClient = new QueryClient();
    const props: ComponentProps<typeof MessageTimeline> = {
      messages: [first, second],
      canLoadOlder: false,
      loadingOlder: false,
      onCancel: vi.fn(),
      onCardDecision: vi.fn(),
      onCloseLinkedSource: vi.fn(),
      onOpenArtifact: vi.fn(),
      onOpenMessageFile: vi.fn(),
      onOpenProfile: vi.fn(),
      onOpenThread: vi.fn(),
      onRetry: vi.fn(),
      pendingMessages: [],
      presentations: {},
      tenantId: "tenant-1",
    };
    const element = (changes: Partial<typeof props>) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <MessageTimeline {...props} {...changes} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(element({}));
    const historyRenders = () =>
      renderMarkdown.mock.calls.filter(
        ([value]) => value.body === first.raw_message,
      ).length;
    const count = historyRenders();
    expect(count).toBeGreaterThan(0);
    view.rerender(
      element({
        pendingMessages: [
          {
            attachments: [],
            body: "Outgoing",
            clientId: "queued",
            contextMessages: [],
            createdAt: Date.now(),
            mentions: [],
            status: "sending",
          },
        ],
      }),
    );
    expect(screen.getByText("Outgoing")).toBeVisible();
    expect(historyRenders()).toBe(count);
    const edited = {
      ...second,
      raw_message: "Edited",
      segments: [{ type: "text" as const, content: "Edited" }],
    };
    view.rerender(element({ messages: [first, edited] }));
    expect(screen.getByText("Edited")).toBeVisible();
    expect(historyRenders()).toBe(count);
    const onOpenThread = vi.fn();
    view.rerender(
      element({
        messages: [first, edited],
        onOpenThread,
        selectedContextMessageIds: new Set([first.id]),
      }),
    );
    fireEvent.click(
      screen.getAllByRole("button", { name: "More message actions" })[0]!,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply to thread" }));
    expect(onOpenThread).toHaveBeenCalledWith(first, { focusComposer: true });
    expect(props.onOpenThread).not.toHaveBeenCalled();
    expect(
      document.querySelector(`[data-message-id="${first.id}"]`),
    ).toHaveAttribute("data-selected-context", "true");
    renderMarkdown.mockRestore();
  });

  it("shows a muted clock and Routine name only on a scheduled Agent reply", () => {
    const scheduled = {
      ...ordinaryAgentMessage(),
      routine_name: "Daily anime pick",
    };
    const ordinary = { ...ordinaryAgentMessage(), id: "ordinary-agent" };
    const human = {
      ...ordinaryHumanMessage(),
      routine_name: "Not an Agent task",
    };
    renderTimeline([scheduled, ordinary, human]);

    const label = screen.getByTestId("message-routine-label");
    expect(label).toHaveAttribute(
      "aria-label",
      "Scheduled task: Daily anime pick",
    );
    expect(label).toHaveClass("text-app-muted");
    expect(label.querySelector("svg")).not.toBeNull();
    expect(screen.getByText("Daily anime pick")).toBeVisible();
    expect(screen.queryByText("Not an Agent task")).toBeNull();
    expect(screen.getAllByText("An ordinary Agent answer")).toHaveLength(2);
  });

  it("shows a document card as a placeholder, not a guessed type, until its metadata loads", () => {
    const message = ordinaryAgentMessage();
    message.segments = [
      {
        type: "document",
        document_id: "plan",
        content: "Plan.md",
        presentation: "card",
      },
    ];
    const view = renderTimeline(message, {
      loadingDocumentIds: new Set(["plan"]),
    });
    expect(
      screen.getByRole("status", { name: "Loading Plan.md" }),
    ).toBeVisible();
    expect(screen.queryByText("Markdown")).toBeNull();
    view.rerender(
      timelineElement(message, {
        documentMetadata: {
          plan: {
            title: "Plan",
            format: "blocknote",
            representation_format: "markdown",
          },
        },
      }),
    );
    expect(
      screen.queryByRole("status", { name: "Loading Plan.md" }),
    ).toBeNull();
    expect(screen.getByText("Online document")).toBeVisible();
  });
  it("renders the same Document consistently across Human and Agent labels and metadata refreshes", () => {
    const human = ordinaryHumanMessage();
    const agent = ordinaryAgentMessage();
    human.segments = [
      {
        type: "document",
        document_id: "shared",
        content: "Old title.md",
        presentation: "card",
      },
    ];
    agent.segments = [
      {
        type: "document",
        document_id: "shared",
        content: "Other title.pdf",
        presentation: "card",
      },
    ];
    const messages = [human, agent];
    const view = renderTimeline(messages, {
      documentMetadata: {
        shared: {
          title: "Current title",
          format: "blocknote",
          representation_format: "markdown",
        },
      },
    });
    expect(
      screen.getAllByRole("button", { name: "Open Current title" }),
    ).toHaveLength(2);
    expect(screen.getAllByText("Online document")).toHaveLength(2);
    expect(screen.queryByText("Markdown")).toBeNull();
    expect(screen.queryByText("PDF")).toBeNull();
    view.rerender(
      timelineElement(messages, {
        documentMetadata: {
          shared: {
            title: "Renamed",
            format: "blocknote",
            representation_format: "markdown",
          },
        },
      }),
    );
    expect(
      screen.getAllByRole("button", { name: "Open Renamed" }),
    ).toHaveLength(2);
  });
  it("shows a delivery card as its title bubble and its files as ordinary file items, without its text", () => {
    const message = ordinaryAgentMessage();
    const onOpenMessageFile = vi.fn();
    message.card_title = "Last week competitor findings";
    message.raw_message = "Company A cut enterprise pricing 15%.comparison";
    message.segments = [
      { type: "text", content: "Company A cut enterprise pricing 15%." },
      {
        type: "document",
        document_id: "doc-table",
        content: "comparison",
        presentation: "card",
      },
    ];
    const { container } = renderTimeline(message, {
      documentMetadata: {
        "doc-table": {
          title: "competitor-comparison.xlsx",
          format: "binary",
          representation_format: "binary",
          version: {
            filename: "competitor-comparison.xlsx",
            media_type:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          },
        },
      },
      onOpenMessageFile,
      // The card's file also has its attachment row; it still shows once.
      presentations: {
        [message.id]: {
          attachments: [
            {
              available: true,
              document: { id: "doc-table", title: "comparison" },
              filename: "competitor-comparison.xlsx",
              id: "attachment-table",
              mediaType:
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              sizeBytes: 2048,
            },
          ],
          mentions: [],
        },
      },
    });
    const card = screen.getByRole("region", {
      name: "Last week competitor findings",
    });
    expect(
      within(card).queryByText("Company A cut enterprise pricing 15%."),
    ).toBeNull();
    // The file is the same item every Message file uses, once.
    const file = within(card).getByRole("button", {
      name: "Preview competitor-comparison.xlsx",
    });
    expect(file.closest("[data-message-file-item]")).toHaveClass("rounded-xl");
    expect(within(card).getByText("Excel · 2 KB")).toBeVisible();
    expect(container.querySelectorAll("[data-message-file-item]")).toHaveLength(
      1,
    );
    fireEvent.click(file);
    expect(onOpenMessageFile).toHaveBeenCalledWith(
      expect.objectContaining({ document_id: "doc-table" }),
    );
    expect(container.querySelector(".room-message-bubble")).toBeNull();
    expect(within(card).queryByRole("link", { name: "Open" })).toBeNull();
  });
  it("does not enhance a Profile-like card without confirming its owner", () => {
    const message = ordinaryAgentMessage();
    message.card_title = "Jenny Bin";
    message.raw_message =
      "Growth Design Lead · Northstar\n\nProfile ready. See the Wiki Profile page.";
    message.segments = [{ type: "text", content: message.raw_message }];
    renderTimeline(message);
    const card = screen.getByRole("region", { name: "Jenny Bin" });
    expect(
      within(card).queryByRole("img", { name: "Jenny Bin avatar" }),
    ).toBeNull();
    expect(within(card).queryByRole("link", { name: "Open" })).toBeNull();
    expect(within(card).queryByText(/Growth Design Lead/)).toBeNull();
  });
  it("links only a card TeamHub marks as the Profile delivery to Wiki Profile", async () => {
    const runtime = createDocumentTestRuntime();
    const delivery = ordinaryAgentMessage();
    delivery.card_title = "Jenny Bin";
    delivery.card_kind = "profile";
    delivery.raw_message =
      "Growth Design Lead · Northstar\n\nShe leads onboarding design.";
    delivery.segments = [{ type: "text", content: delivery.raw_message }];
    const lookalike = ordinaryAgentMessage();
    lookalike.id = "message-lookalike";
    lookalike.card_title = "Weekly digest";
    lookalike.raw_message = "See the wiki profile page";
    lookalike.segments = [{ type: "text", content: lookalike.raw_message }];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      room_id: delivery.room_id,
      agent_actor_id: delivery.author.id,
    }));
    vi.spyOn(runtime.client, "getPersonalProfile").mockResolvedValue({
      history: [],
      has_more: false,
    });
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        {timelineElement([delivery, lookalike])}
      </TeamHubRuntimeProvider>,
    );
    const card = screen.getByRole("region", { name: "Jenny Bin" });
    expect(
      await within(card).findByRole("link", { name: "Open" }),
    ).toHaveAttribute("href", "/t/tenant-1/library/wiki");
    const digest = screen.getByRole("region", { name: "Weekly digest" });
    expect(within(digest).queryByRole("link", { name: "Open" })).toBeNull();
    expect(within(digest).queryByText("See the wiki profile page")).toBeNull();
  });
  it("opens the Actor from an Agent reference whose label has no at prefix", () => {
    const message = ordinaryAgentMessage();
    const onOpenProfile = vi.fn();
    message.raw_message = "Please review, lu";
    message.segments = [
      { type: "text", content: "Please review, " },
      {
        type: "reference",
        content: "lu",
        target: "actor-lu",
        target_type: "user",
      },
    ];
    renderTimeline(message, { onOpenProfile });
    fireEvent.click(screen.getByRole("button", { name: "@lu" }));
    expect(onOpenProfile).toHaveBeenCalledWith("actor-lu");
  });
  it.each(["human", "agent"] as const)(
    "renders %s image attachments once in fresh and historical Messages",
    async (authorKind) => {
      const runtime = createDocumentTestRuntime();

      const document = await seedRoomUpload(runtime, "timeline-image", {
        representationFormat: "png",
        file: new File(["image"], "photo.png", { type: "image/png" }),
      });
      const version = await readDocumentVersion(
        runtime.client,
        document.current_version!.id,
      );
      const load = vi
        .spyOn(previewLoader, "loadArtifactPreview")
        .mockResolvedValue({
          decision: { kind: "image" },
          dispose: () => {},
          objectUrl: "blob:timeline-image",
          version,
        });
      const message =
        authorKind === "human"
          ? ordinaryHumanMessage()
          : ordinaryAgentMessage();
      const file = {
        content: "photo.png",
        document_id: document.id,
        document_version_id: version.id,
        filename: "photo.png",
        media_type: "image/png",
        type: "file" as const,
      };
      message.segments = [
        { type: "text", content: "Look at photo.png\n" },
        file,
      ];
      const onOpenMessageFile = vi.fn();
      const onOpenArtifact = vi.fn();
      const element = (presentations = {}, documentMetadata = {}) => (
        <TeamHubRuntimeProvider runtime={runtime}>
          {timelineElement(message, {
            presentations,
            documentMetadata,
            onOpenMessageFile,
            onOpenArtifact,
          })}
        </TeamHubRuntimeProvider>
      );
      try {
        message.attachments = [
          {
            id: "attachment-image",
            document_version_id: version.id,
            sha256: version.sha256,
            document_id: document.id,
            filename: "photo.png",
            media_type: "image/png",
            size_bytes: 5,
            available: true,
          },
        ];
        const view = render(
          element(
            {
              [message.id]: {
                attachments: presentTeamHubMessageAttachments(message),
                mentions: [],
              },
            },
            { [document.id]: { ...document, version } },
          ),
        );
        await screen.findByRole("img", { name: "photo.png" });
        expect(screen.getAllByRole("img", { name: "photo.png" })).toHaveLength(
          1,
        );
        expect(screen.getByText("Look at photo.png")).toBeVisible();
        // The file segment and its attachment row are one image, shown
        // itself rather than as a file item.
        expect(screen.queryByText("photo.png")).not.toBeInTheDocument();
        expect(screen.queryByText("Image · 5 B")).not.toBeInTheDocument();
        // Historical Messages without a hydrated attachment presentation still use
        // the immutable identity carried by their file segment.
        view.rerender(element());
        await screen.findByRole("img", { name: "photo.png" });
        // Opening the image enlarges it in place instead of opening a
        // preview panel.
        fireEvent.click(
          screen.getByRole("button", { name: "Preview photo.png" }),
        );
        expect(
          screen.getByRole("dialog", { name: "Image photo.png" }),
        ).toBeVisible();
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(onOpenArtifact).not.toHaveBeenCalled();
        expect(onOpenMessageFile).not.toHaveBeenCalled();
        expect(load).toHaveBeenLastCalledWith(
          expect.objectContaining({
            documentId: document.id,
            versionId: version.id,
          }),
        );
        const reference = {
          type: "document" as const,
          document_id: document.id,
          content: "photo.png",
          presentation: "card" as const,
        };
        message.segments = [reference];
        view.rerender(element({}, { [document.id]: { ...document, version } }));
        await screen.findByRole("img", { name: "photo.png" });
        fireEvent.click(
          screen.getByRole("button", { name: "Preview photo.png" }),
        );
        expect(
          screen.getByRole("dialog", { name: "Image photo.png" }),
        ).toBeVisible();
        expect(onOpenMessageFile).not.toHaveBeenCalled();
        view.unmount();
      } finally {
        load.mockRestore();
      }
    },
  );

  it("renders timeline Message lists without React key warnings", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    renderTimeline([ordinaryHumanMessage(), ordinaryAgentMessage()]);

    const errors = consoleError.mock.calls.flat().join(" ");
    consoleError.mockRestore();
    expect(errors).not.toContain('unique "key" prop');
  });

  it("exposes ordinary Reply, multi-select, and mention actions", () => {
    const message = ordinaryAgentMessage();
    const onForwardMessage = vi.fn();
    const onMentionAuthor = vi.fn();
    const onReply = vi.fn();

    renderTimeline(message, {
      onForwardMessage,
      onMentionAuthor,
      onReply,
    });

    fireEvent.click(screen.getByRole("button", { name: "Reply to message" }));

    const authorButton = screen.getByRole("button", { name: "Codex" });
    fireEvent.click(authorButton);

    expect(onReply).toHaveBeenCalledWith(message);

    expect(onMentionAuthor).toHaveBeenCalledWith(message.author);
    expect(authorButton.firstElementChild?.tagName).toBe("svg");
    expect(
      screen.getAllByRole("tooltip").map((tooltip) => tooltip.textContent),
    ).toEqual(["Reply to message", "Copy message"]);
    fireEvent.click(
      screen.getByRole("button", { name: "More message actions" }),
    );
    expect(
      screen.queryByRole("menuitem", { name: "Reply to message" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Forward message" }));
    expect(onForwardMessage).toHaveBeenCalledWith(message);
  });

  it.each(["timeline", "linked source"] as const)(
    "distinguishes unavailable members, former members, and mentionable authors in %s",
    (renderPath) => {
      const message = ordinaryAgentMessage();
      const onMentionAuthor = vi.fn();
      const interactions = {
        onMentionAuthor,
        ...(renderPath === "linked source"
          ? { linkedSource: { kind: "ready" as const, message } }
          : {}),
      };
      const messages = renderPath === "timeline" ? [message] : [];
      const view = renderTimeline(messages, {
        ...interactions,
        memberActorIds: new Set([message.author.id]),
        mentionableActorIds: new Set(),
      });
      const authorButton = () => screen.getByRole("button", { name: "Codex" });

      expect(authorButton()).toBeDisabled();
      expect(authorButton()).toHaveAttribute(
        "title",
        "Codex is unavailable right now",
      );
      fireEvent.click(authorButton());
      expect(onMentionAuthor).not.toHaveBeenCalled();

      view.rerender(
        timelineElement(messages, {
          ...interactions,
          mentionableActorIds: new Set(),
        }),
      );
      expect(authorButton()).toBeDisabled();
      expect(authorButton()).toHaveAttribute(
        "title",
        "Codex is no longer in this Room",
      );
      fireEvent.click(authorButton());
      expect(onMentionAuthor).not.toHaveBeenCalled();

      view.rerender(
        timelineElement(messages, {
          ...interactions,
          mentionableActorIds: new Set([message.author.id]),
        }),
      );
      expect(authorButton()).toBeEnabled();
      expect(authorButton()).toHaveAttribute("title", "Mention Codex");
      fireEvent.click(authorButton());
      expect(onMentionAuthor).toHaveBeenCalledWith(message.author);
    },
  );

  it("renders historical Messages when presentation attachments are null", () => {
    const message = ordinaryAgentMessage();

    renderTimeline(message, {
      presentations: {
        [message.id]: { attachments: null, mentions: [] },
      } as unknown as ComponentProps<typeof MessageTimeline>["presentations"],
    });

    expect(screen.getByText("An ordinary Agent answer")).toBeVisible();
  });

  it("renders historical Messages when presentation mentions are null", () => {
    const message = ordinaryAgentMessage();

    renderTimeline(message, {
      presentations: {
        [message.id]: { attachments: [], mentions: null },
      } as unknown as ComponentProps<typeof MessageTimeline>["presentations"],
    });

    expect(screen.getByText("An ordinary Agent answer")).toBeVisible();
  });

  it("hides the sidebar action when thread opening is not available", () => {
    renderTimeline(ordinaryAgentMessage(), {
      onOpenThread: undefined,
    });

    expect(
      screen.queryByRole("button", { name: "Reply to thread" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeVisible();
  });

  it("shows a parent reply record after Thread replies exist", () => {
    const message = ordinaryAgentMessage();
    const onOpenThread = vi.fn();
    message.thread = {
      reply_count: 2,
      room_id: "room-thread-1",
    };
    renderTimeline(message, { onOpenThread });

    fireEvent.click(
      screen.getByRole("button", { name: "Open thread, 2 replies" }),
    );
    expect(onOpenThread).toHaveBeenCalledWith(message);
    expect(screen.getByText("2 replies")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Open thread, 2 replies" }),
    ).toHaveClass("h-6", "bg-muted");
    expect(
      screen
        .getByRole("button", { name: "Open thread, 2 replies" })
        .querySelector("svg"),
    ).not.toBeNull();
  });

  it("renders reply context before the committed Message body", () => {
    const message = ordinaryAgentMessage();
    message.context_messages = [
      {
        author: {
          display_name: "Alice",
          id: "human-1",
          kind: "human",
          tenant_id: "tenant-1",
        },
        created_at: "2026-07-30T07:59:00Z",
        message_id: "message-context",
        raw_message: "## Original **question**",
        segments: [{ content: "## Original **question**", type: "text" }],
      },
    ];

    renderTimeline(message);

    const context = screen.getByLabelText("Reply context");
    const body = screen.getByText("An ordinary Agent answer");
    expect(
      context.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(context).toHaveTextContent("Original question");
    expect(context).not.toHaveTextContent("**");
  });

  it("renders a typed Document reference inline and preserves its identity", () => {
    const message = ordinaryAgentMessage();
    message.raw_message = "Review @Launch_plan today";
    message.segments = [
      { content: "Review ", type: "text" },
      {
        content: "@Launch_plan",
        document_id: "document-plan",
        presentation: "inline",
        type: "document",
      },
      { content: " today", type: "text" },
    ];
    const onOpenMessageFile = vi.fn();
    renderTimeline(message, {
      onOpenMessageFile,
      documentMetadata: {
        "document-plan": {
          title: "Launch plan.md",
          format: "blocknote",
          representation_format: "markdown",
        },
      },
    });

    const reference = screen.getByRole("button", {
      name: "Open Launch plan.md",
    });
    expect(reference).toHaveTextContent("Launch plan.md");
    expect(reference).toHaveAttribute("data-reference-kind", "document");
    expect(screen.queryByText("Review @Launch_plan today")).toBeNull();
    fireEvent.click(reference);
    expect(onOpenMessageFile).toHaveBeenCalledWith({
      content: "Launch plan.md",
      document_id: "document-plan",
      presentation: "inline",
      type: "document",
    });
    expect(
      screen.queryByRole("button", { name: "Open @Launch_plan" }),
    ).not.toBeInTheDocument();
  });

  it("shows a file an Agent attached once, as an item after its text bubble", () => {
    const message = ordinaryAgentMessage();
    const file = {
      content: "brief.md",
      document_id: "document-brief",
      document_version_id: "version-brief",
      filename: "brief.md",
      media_type: "text/markdown",
      type: "file" as const,
    };
    message.raw_message = "Here is the brief\nbrief.md";
    message.segments = [{ type: "text", content: "Here is the brief\n" }, file];
    const onOpenMessageFile = vi.fn();
    const { container } = renderTimeline(message, {
      onOpenMessageFile,
      presentations: {
        [message.id]: {
          attachments: [
            {
              available: true,
              document: { id: "document-brief", title: "brief.md" },
              filename: "brief.md",
              id: "attachment-brief",
              mediaType: "text/markdown",
              sizeBytes: 2048,
            },
          ],
          mentions: [],
        },
      },
    });

    expect(container.querySelectorAll("[data-message-file-item]")).toHaveLength(
      1,
    );
    expect(screen.getByText("Markdown · 2 KB")).toBeVisible();
    const item = screen.getByRole("button", { name: "Preview brief.md" });
    expect(item.closest(".room-message-bubble")).toBeNull();
    fireEvent.click(item);
    expect(onOpenMessageFile).toHaveBeenCalledWith(file);
  });

  it("shows a person's uploads after their text, on their side", () => {
    const message = ordinaryHumanMessage();
    const onOpenArtifact = vi.fn();
    const attachment = {
      available: true,
      document: { id: "document-notes", title: "notes.pdf" },
      filename: "notes.pdf",
      id: "attachment-notes",
      mediaType: "application/pdf",
      sizeBytes: 3 * 1024 * 1024,
    };
    const { container } = renderTimeline(message, {
      onOpenArtifact,
      presentations: {
        [message.id]: {
          attachments: [
            attachment,
            {
              ...attachment,
              available: false,
              document: { id: "document-old", title: "old.zip" },
              filename: "old.zip",
              id: "attachment-old",
              mediaType: "application/zip",
            },
          ],
          mentions: [],
        },
      },
    });

    const runs = [
      ...container.querySelector(".room-message-body-main")!.children,
    ];
    expect(runs[0]).toHaveClass("room-message-bubble");
    expect(runs[0]).toHaveTextContent("Please handle this here");
    // A person's own files line up on their side, with the bubble.
    expect(runs[1]).toHaveClass("justify-end");
    expect(screen.getByText("PDF · 3 MB")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Preview notes.pdf" }));
    expect(onOpenArtifact).toHaveBeenCalledWith(attachment.document);
    // An unavailable upload stays, greyed and without its action.
    const unavailable = screen.getByRole("button", {
      name: "old.zip is unavailable",
    });
    expect(unavailable).toBeDisabled();
    expect(unavailable.closest("[data-message-file-item]")).toHaveClass(
      "opacity-55",
    );
  });

  it("splits an Agent's text, file, text into a bubble, an item, and a bubble", () => {
    const message = ordinaryAgentMessage();
    message.raw_message = "Before\nreport.csv\nAfter";
    message.segments = [
      { type: "text", content: "Before\n" },
      {
        content: "report.csv",
        document_id: "document-report",
        document_version_id: "version-report",
        filename: "report.csv",
        media_type: "text/csv",
        type: "file",
      },
      { type: "text", content: "After" },
    ];
    const { container } = renderTimeline(message);

    const runs = [
      ...container.querySelector(".room-message-body-main")!.children,
    ];
    expect(runs).toHaveLength(3);
    expect(runs[0]).toHaveClass("room-message-bubble");
    expect(runs[0]).toHaveTextContent("Before");
    expect(
      runs[1]!.querySelector("[data-message-file-item]"),
    ).toHaveTextContent("report.csv");
    expect(runs[1]!.querySelector(".room-message-bubble")).toBeNull();
    expect(runs[2]).toHaveClass("room-message-bubble");
    expect(runs[2]).toHaveTextContent("After");
    // Actions anchor to the first bubble alone.
    expect(runs[0]!.querySelector(".message-row-actions")).not.toBeNull();
    expect(container.querySelectorAll(".message-row-actions")).toHaveLength(1);
  });

  it("shows folders as interactive fan cards alongside delivered Documents", async () => {
    const message = ordinaryAgentMessage();
    message.segments = [
      {
        content: "Published deck",
        directory_count: 3,
        entry_document_id: "document-index",
        entry_document_version_id: "version-index",
        file_count: 7,
        publication_group_id: "publication-group",
        root_path: "deck",
        total_bytes: 80 * 1024,
        type: "artifact_tree",
      },
      {
        content: "Plan",
        document_id: "document-plan",
        presentation: "card",
        type: "document",
      },
      {
        content: "Published assets",
        directory_count: 1,
        file_count: 1,
        publication_group_id: "publication-assets",
        root_path: "assets",
        total_bytes: 20,
        type: "artifact_tree",
      },
    ];
    const onOpenArtifact = vi.fn();
    const onOpenMessageFile = vi.fn();
    // Intentionally render outside TeamHubRuntimeProvider to guard runtime-free expansion.
    const { container } = renderTimeline(message, {
      onOpenArtifact,
      onOpenMessageFile,
      documentMetadata: {
        "document-plan": {
          title: "Launch plan",
          format: "blocknote",
          representation_format: "markdown",
        },
      },
    });

    expect(container.querySelectorAll("[data-message-file-item]")).toHaveLength(
      3,
    );
    expect(container.querySelector(".room-message-bubble")).toBeNull();
    expect(screen.getByText("7 files \u00b7 80 KB")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Expand folder deck" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Preview deck" }),
    );
    expect(onOpenArtifact).toHaveBeenCalledWith({
      current_version: { id: "version-index" },
      id: "document-index",
      title: "deck",
    });
    expect(screen.getByText("Online document")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open Launch plan" }));
    expect(onOpenMessageFile).toHaveBeenCalledWith(message.segments[1]);
    // A folder without an HTML entry page is still interactive (expandable fan card).
    const assetsTrigger = screen.getByRole("button", {
      name: "Expand folder assets",
    });
    expect(assetsTrigger).toHaveTextContent("1 file \u00b7 20 B");
    expect(assetsTrigger).toHaveAttribute("data-legacy-fan", "true");
  });

  it("renders a delivered Document as the shared attachment card", () => {
    const message = ordinaryAgentMessage();
    const delivered = {
      content: "teamhub-product-introduction.md",
      document_id: "document-product-introduction",
      presentation: "card" as const,
      type: "document" as const,
    };
    message.raw_message = `Done\n${delivered.content}`;
    message.segments = [{ content: "Done\n", type: "text" }, delivered];
    const onOpenMessageFile = vi.fn();
    renderTimeline(message, {
      onOpenMessageFile,
      documentMetadata: {
        "document-product-introduction": {
          title: "Product introduction",
          format: "blocknote",
          representation_format: "markdown",
        },
      },
    });

    const card = screen.getByRole("button", {
      name: "Open Product introduction",
    });
    // The Document sits outside the text bubble, after it.
    expect(card.closest(".room-message-bubble")).toBeNull();
    expect(
      screen.getByText("Done").closest(".room-message-bubble"),
    ).not.toBeNull();
    expect(screen.getByText("Online document")).toBeVisible();
    expect(card.querySelector('[data-kind="document"]')).toBeInTheDocument();
    fireEvent.click(card);
    expect(onOpenMessageFile).toHaveBeenCalledWith(delivered);
    expect(
      screen.queryByRole("button", { name: "Open product-introduction.md" }),
    ).not.toBeInTheDocument();
  });

  it("uses current Document metadata for a legacy at-prefixed attachment", () => {
    const message = ordinaryAgentMessage();
    message.segments = [
      { content: message.raw_message, type: "text" },
      {
        content: "@signed.txt",
        document_id: "document-signed",
        document_version_id: "version-signed",
        type: "file",
      },
    ];
    const onOpenMessageFile = vi.fn();
    renderTimeline(message, {
      onOpenMessageFile,
      documentMetadata: {
        "document-signed": {
          title: "Signed agreement",
          format: "plain_text",
          representation_format: "plain_text",
        },
      },
    });

    const attachmentCard = screen.getByRole("button", {
      name: "Preview Signed agreement",
    });
    expect(attachmentCard.closest(".room-message-bubble")).toBeNull();
    fireEvent.click(attachmentCard);
    expect(onOpenMessageFile).toHaveBeenCalledWith(message.segments[1]);
    expect(
      screen.queryByRole("button", { name: "Preview signed.txt" }),
    ).not.toBeInTheDocument();
  });

  it("hides preview actions for ordinary uploaded files when previews are disabled", () => {
    const message = ordinaryHumanMessage();
    renderTimeline(message, {
      messageFilePreview: "disabled",
      documentMetadata: {
        "document-slide-deck": {
          title: "slide-deck.zip",
          format: "zip",
          representation_format: "zip",
        },
      },
      presentations: {
        [message.id]: {
          attachments: [
            {
              available: true,
              document: {
                current_version: { id: "version-slide-deck" },
                id: "document-slide-deck",
                title: "slide-deck.zip",
              },
              filename: "slide-deck.zip",
              id: "attachment-slide-deck",
              mediaType: "application/zip",
              sizeBytes: 1_058_611,
            },
          ],
          mentions: [],
        },
      },
    });

    expect(screen.getByRole("group", { name: "slide-deck.zip" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Open slide-deck.zip" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("View")).not.toBeInTheDocument();
  });

  it("does not render agent_runtime Messages in the conversation timeline", () => {
    const message = ordinaryAgentMessage();
    message.message_kind = "agent_runtime";
    message.raw_message = "Human submitted interaction interaction-1: approve";
    message.segments = [{ content: message.raw_message, type: "text" }];

    renderTimeline(message);

    expect(
      screen.queryByText("Human submitted interaction interaction-1: approve"),
    ).toBeNull();
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("does not render an internal Typed Card decision receipt", () => {
    const message = ordinaryAgentMessage();
    message.author = {
      display_name: "Alice",
      id: "human-1",
      kind: "human",
      tenant_id: "tenant-1",
    };
    message.raw_message =
      "Decision outcome: kind=task_creation request_id=review-1 decision=approved";
    message.segments = [{ content: message.raw_message, type: "text" }];
    message.card_context_message_id = "message-card-1";

    renderTimeline(message);

    expect(screen.queryByText(/Decision outcome:/)).toBeNull();
  });

  it("uses the message Agent's workspace scope for Room card decisions", async () => {
    const message = roomCreationCardMessage();
    message.card = {
      card_type: "personal_notice",
      decision_id: "coordination-workspace-agent",
      status: "pending",
      decision_owner: {
        display_name: "Bob",
        id: "human-2",
        kind: "human",
      },
      intent: "decision_requested",
      kind: "room_creation",
      requester: { display_name: "Codex", id: "agent-1", kind: "agent" },
      title: "Request to create a collaboration room",
      room_creation: {
        initial_message_segments: [{ content: "Start.", type: "text" }],
        member_ids: [message.author.id],
        name: "release-owners",
        origin_room_id: "room-1",
      },
      version: 1,
    };

    renderTimeline(message, {
      workspaceAgentIds: new Set([message.author.id]),
    });

    expect(
      await screen.findByRole("button", { name: "Create Room" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Don't create" })).toBeVisible();
    expect(screen.queryByText("Only Bob can decide.")).toBeNull();
  });

  it("routes View activity from the compact status to the Room sidebar", () => {
    const onViewActivity = vi.fn();
    const initialEvents = [
      runtimeStatusRecord("1", "working"),
      runtimeActivityStartedRecord(
        "2",
        "activity-search",
        "search",
        "Searching the Room",
      ),
      runtimeActivityFinishedRecord("3", "activity-search", "succeeded"),
      runtimeActivityStartedRecord(
        "4",
        "activity-command",
        "command",
        "Running the focused tests",
      ),
    ];
    const view = render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          onViewActivity={onViewActivity}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": initialEvents,
          }}
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole("button", {
      name: "Open Agents working activity",
    });
    // The command names nothing, so the line keeps the search.
    expect(trigger).toHaveAttribute("title", "Codex: Searching");
    view.rerender(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          onViewActivity={onViewActivity}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              ...initialEvents,
              runtimeActivityUpdatedRecord(
                "5",
                "activity-command",
                "Completed 8 of 12 checks",
              ),
            ],
          }}
        />
      </MemoryRouter>,
    );
    expect(trigger).toHaveAttribute("title", "Codex: Searching");
    fireEvent.click(trigger);
    expect(screen.queryByText("Completed 8 of 12 checks")).toBeNull();

    expect(onViewActivity).toHaveBeenCalledWith(
      "run-status-1",
      expect.objectContaining({ id: "agent-1" }),
      "run-status-1",
    );
    expect(
      screen.queryByRole("dialog", { name: "Agents working" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    [
      "command",
      { command: "git status --short", status_steps: ["Checking changes"] },
      "Checking changes",
    ],
    [
      "read",
      { file_path: "src/app.tsx", status_steps: ["Reading app.tsx"] },
      "Reading app.tsx",
    ],
    [
      "tool",
      {
        command: "teamhub agent create --name Juno",
        status_steps: ["Creating Juno"],
      },
      "Creating Juno",
    ],
    [
      "command",
      {
        command: "curl -s https://fares.test",
        status_title: "Fetch the fares",
      },
      "Fetch the fares",
    ],
    ["search", { pattern: "activity" }, "Searching"],
    ["tool", { server: "computer", arguments: {} }, "Running step"],
  ] as const)(
    "names the %s action in the streaming dock",
    (kind, input, text) => {
      render(
        <MemoryRouter>
          <AgentStreamingStatusDock
            runStatuses={[runStatus()]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": [
                runtimeStatusRecord("1", "working"),
                runtimeActivityStartedRecord(
                  "2",
                  "action",
                  kind,
                  "native_tool",
                  "segment-1",
                  [
                    {
                      label: "Input",
                      format: "json",
                      content: JSON.stringify(input),
                    },
                  ],
                ),
              ],
            }}
          />
        </MemoryRouter>,
      );
      expect(
        screen.getByTestId("agent-streaming-status-dock"),
      ).toHaveTextContent(text);
    },
  );

  it("opens View activity in the Room sidebar before a formal Agent Message exists", () => {
    const onViewActivity = vi.fn();
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          onViewActivity={onViewActivity}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              runtimeStatusRecord("1", "working"),
              runtimeActivityStartedRecord(
                "2",
                "activity-command",
                "command",
                "exec_command",
              ),
            ],
          }}
        />
      </MemoryRouter>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open Agents working activity" }),
    );

    expect(onViewActivity).toHaveBeenCalledWith(
      "run-status-1",
      expect.objectContaining({ id: "agent-1" }),
      "run-status-1",
    );
    expect(
      screen.queryByRole("region", { name: "Activity details" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Agents working" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    [
      "en",
      { status_actions: [{ id: "git_check_changes" }] },
      "Checking changes",
    ],
    [
      "zh-CN",
      { status_actions: [{ id: "git_check_changes" }] },
      zhCN.runtimeStatus.git_check_changes,
    ],
    ["en", { status_steps: ["Checking changes"] }, "Checking changes"],
    [
      "zh-CN",
      { status_steps: ["Checking changes"] },
      zhCN.runtimeStatus.git_check_changes,
    ],
  ] as const)(
    "shares the active step between the Dock and Activity in %s",
    async (language, input, label) => {
      await setLanguage(language);
      const records = [
        runtimeActivityStartedRecord(
          "1",
          "git",
          "command",
          "exec_command",
          "segment-1",
          inputBlock(input),
        ),
      ];
      render(
        <MemoryRouter>
          <AgentStreamingStatusDock
            runStatuses={[runStatus()]}
            runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
          />
          <RuntimeActivityPath embedded records={records} />
        </MemoryRouter>,
      );
      expect(
        within(screen.getByTestId("agent-streaming-status-dock")).getByText(
          label,
        ),
      ).toBeVisible();
      expect(within(screen.getByRole("list")).getByText(label)).toBeVisible();
    },
  );

  it.each([
    ["thinking to tool", "Thinking", "Reading notes.md"],
    ["tool to thinking", "Reading notes.md", "Thinking"],
    ["tool to tool", "Reading notes.md", "Searching"],
  ] as const)(
    "keeps the same stationary icon slot through a %s roll",
    (direction, from, to) => {
      vi.useFakeTimers();
      const thinking = runtimeStatusRecord("1", "thinking");
      const tool = runtimeActivityStartedRecord(
        "2",
        "reader",
        "read",
        "Read",
        "segment-1",
        inputBlock({ file_path: "notes.md" }),
      );
      const finalEvent =
        direction === "tool to thinking"
          ? runtimeStatusRecord("3", "thinking")
          : runtimeActivityStartedRecord("3", "searcher", "search", "Search");
      const before = direction === "thinking to tool" ? [thinking] : [tool];
      const after =
        direction === "thinking to tool"
          ? [thinking, tool]
          : [tool, finalEvent];
      const view = (records: TeamHubRuntimePresentationEventRecord[]) => (
        <MemoryRouter>
          <AgentStreamingStatusDock
            runStatuses={[runStatus()]}
            runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
          />
        </MemoryRouter>
      );
      const { rerender } = render(view(before));
      expect(screen.getByText(from)).toBeVisible();
      const stack = screen
        .getByText(from)
        .closest(".town-status-roll-in")?.parentElement;
      const iconSlot = stack?.previousElementSibling;
      expect(stack).toHaveClass("grid-cols-1");
      expect(stack?.parentElement).toHaveClass("gap-[7px]");
      expect(iconSlot).toHaveClass(
        "size-[15px]",
        "shrink-0",
        "text-app-activity-muted",
      );
      expect(iconSlot).toHaveAttribute("aria-hidden", "true");
      const expectStationaryIcon = () => {
        expect(stack?.previousElementSibling).toBe(iconSlot);
        expect(stack?.parentElement?.children).toHaveLength(2);
        expect(stack?.querySelectorAll("svg")).toHaveLength(0);
        expect(iconSlot?.querySelectorAll("svg")).toHaveLength(1);
        expect(iconSlot?.querySelector("svg")).toHaveAttribute("width", "14");
      };
      expectStationaryIcon();
      const fromGlyph = iconSlot?.querySelector("svg")?.innerHTML;
      rerender(view(after));
      expectStationaryIcon();
      act(() => {
        vi.advanceTimersByTime(AGENT_STATUS_LINE_TIMING.minShowMs);
      });

      const incoming = screen.getByText(to).closest(".town-status-roll-in");
      const outgoing = screen.getByText(from).closest(".town-status-roll-out");
      expect(incoming).toHaveClass("col-start-1", "row-start-1");
      expect(outgoing).toHaveClass("col-start-1", "row-start-1");
      expect(incoming?.parentElement).toBe(stack);
      expect(outgoing?.parentElement).toBe(stack);
      expectStationaryIcon();
      expect(iconSlot?.querySelector("svg")?.innerHTML).not.toBe(fromGlyph);

      act(() => {
        vi.advanceTimersByTime(
          AGENT_STATUS_LINE_TIMING.rollMs + AGENT_STATUS_LINE_TIMING.tickMs,
        );
      });
      expect(screen.queryByText(from)).toBeNull();
      expect(
        screen.getByText(to).closest(".town-status-roll-in")?.parentElement,
      ).toBe(stack);
      expectStationaryIcon();
    },
  );

  it.each([
    ["Thinking", { status: "thinking" }],
    [
      "Loading local model…",
      { status: "queued", stage: "loading_local_model" },
    ],
    ["Waiting for background task", { status: "waiting_background" }],
  ] as const)("uses the Activity Sidebar glyph for %s", (label, status) => {
    const records: TeamHubRuntimePresentationEventRecord[] = [
      {
        event: { type: "status.changed", ...status },
        event_ordinal: "1",
        segment_id: "segment-1",
      },
    ];
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus({ visibility_kind: "starting" })]}
          runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
        />
        <RuntimeActivityPath embedded records={records} />
      </MemoryRouter>,
    );
    const dock = within(screen.getByTestId("agent-streaming-status-dock"));
    const text = dock.getByText(label);
    const stack = text.closest(".grid-cols-1");
    const glyph = stack?.previousElementSibling?.querySelector("svg");
    const sidebarGlyph = screen.getByRole("listitem").querySelector("svg");
    expect(text).toHaveClass("town-status-shimmer");
    expect(stack?.querySelectorAll("svg")).toHaveLength(0);
    expect(glyph).toBeInTheDocument();
    expect(sidebarGlyph).toBeInTheDocument();
    expect(glyph?.innerHTML).toBe(sidebarGlyph?.innerHTML);
  });

  describe("server Run state", () => {
    function dockElement(
      props: ComponentProps<typeof AgentStreamingStatusDock> = {},
    ) {
      return (
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <AgentStreamingStatusDock
              cancelRoomRun={vi.fn()}
              runStatuses={[runStatus({ run_id: "run-1" })]}
              {...props}
            />
          </MemoryRouter>
        </QueryClientProvider>
      );
    }

    it("observes Dock disappearance with the prior run identity after the DOM changes", () => {
      const log = vi
        .spyOn(console, "debug")
        .mockImplementation((_event, fields) => {
          if (fields?.surface === "dock" && fields.phase === "dom_committed")
            expect(
              screen.queryByTestId("agent-streaming-status-dock") !== null,
            ).toBe(fields.result === "working");
        });
      try {
        const view = render(dockElement());
        view.rerender(dockElement({ runStatuses: [] }));
        expect(log).toHaveBeenLastCalledWith(
          "room.render_timing",
          expect.objectContaining({
            surface: "dock",
            result: "stopped",
            previous: expect.objectContaining({ runIds: ["run-1"] }),
          }),
        );
      } finally {
        log.mockRestore();
      }
    });

    it("shows a Run from its start through its progress to its end", () => {
      const view = render(dockElement());
      // Start: an active Run before its first event.
      expect(shownStatus()).toBe("Codex: Starting");
      expect(stopButton("Stop Codex's task")).toBeVisible();

      // In progress: the Run's own activity.
      view.rerender(
        dockElement({
          runStatuses: [runStatus({ run_id: "run-1", revision: 2 })],
          runtimePresentationEventsByRunStatusId: {
            "run-status-1": [
              runtimeStatusRecord("1", "working"),
              runtimeActivityStartedRecord("2", "search-1", "search", "Search"),
            ],
          },
        }),
      );
      expect(shownStatus()).toBe("Codex: Searching");
      expect(stopButton("Stop Codex's task")).toBeVisible();

      // End: the pushed Run status completes.
      view.rerender(
        dockElement({
          runStatuses: [
            runStatus({ run_id: "run-1", revision: 3, status: "completed" }),
          ],
        }),
      );
      expect(screen.queryByTestId("agent-streaming-status-dock")).toBeNull();
      expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    });

    it("moves an aborted Run whose outcome has not loaded to a stopped timeline notice without Stop", () => {
      const aborted = [
        runStatus({ run_id: "run-1", revision: 2, status: "aborted" }),
      ];
      const view = render(dockElement());
      view.rerender(
        <>
          {dockElement({ runStatuses: aborted })}
          <MemoryRouter>
            <AgentTerminalRunNotices runStatuses={aborted} />
          </MemoryRouter>
        </>,
      );
      expect(screen.queryByTestId("agent-streaming-status-dock")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent(
        "Codex: Run stopped",
      );
      expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    });

    it.each([
      { replied: true, status: "active" as const },
      { replied: false, status: "completed" as const },
    ])("hides a Run whose Run status says %j", (change) => {
      render(
        dockElement({
          runStatuses: [runStatus({ run_id: "run-1", ...change })],
          runtimePresentationEventsByRunStatusId: {
            "run-status-1": [runtimeStatusRecord("1", "working")],
          },
        }),
      );
      expect(screen.queryByTestId("agent-streaming-status-dock")).toBeNull();
      expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    });

    it("removes a replied Run and shows it again when TeamHub revokes replied", () => {
      const events = {
        "run-status-1": [
          runtimeStatusRecord("1", "working"),
          runtimeMessageOutputRecord("2", "reply-1"),
          runtimeActivityStartedRecord("3", "search-1", "search", "Search"),
        ],
      };
      const view = render(
        dockElement({
          runStatuses: [runStatus({ run_id: "run-1", replied: true })],
          runtimePresentationEventsByRunStatusId: events,
        }),
      );
      expect(screen.queryByTestId("agent-streaming-status-dock")).toBeNull();
      expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();

      view.rerender(
        dockElement({
          runStatuses: [
            runStatus({ run_id: "run-1", replied: false, revision: 2 }),
          ],
          runtimePresentationEventsByRunStatusId: events,
        }),
      );
      expect(shownStatus()).toBe("Codex: Searching");
      expect(stopButton("Stop Codex's task")).toBeVisible();
    });

    it("shows a local typing Agent as starting without Stop or activity", () => {
      render(
        dockElement({
          runStatuses: [],
          typingAgent: { display_name: "Another Me", id: "agent-me" },
        }),
      );
      expect(shownStatus()).toBe("Another Me: Starting");
      expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
      expect(
        screen.getByRole("button", { name: "Open Agents working activity" }),
      ).toBeDisabled();
    });
  });

  it("keeps Working through a queued run and queued runtime events", () => {
    const view = (phase: number) => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={
            phase === 2
              ? { "run-status-1": [runtimeStatusRecord("1", "queued")] }
              : {}
          }
        />
      </MemoryRouter>
    );
    const { rerender } = render(view(1));
    for (const phase of [1, 2]) {
      rerender(view(phase));
      expect(shownStatus()).toBe("Codex: Starting");
      expect(screen.queryByText(/Waiting/)).not.toBeInTheDocument();
    }
  });

  it.each([true, false])(
    "prioritizes recovery and clears it when caught up (replayed activity: %s)",
    (hasReplayedActivity) => {
      vi.useFakeTimers();
      const recovery = runtimeActivityStartedRecord(
        "2",
        "recovery",
        "recovery",
        "Recovering run status",
      );
      const view = (finished: boolean) => (
        <MemoryRouter>
          <AgentStreamingStatusDock
            runStatuses={[runStatus()]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": [
                runtimeStatusRecord("1", "working"),
                recovery,
                ...(hasReplayedActivity
                  ? [
                      runtimeActivityStartedRecord(
                        "3",
                        "tool",
                        "tool",
                        "Using old tool",
                      ),
                    ]
                  : []),
                ...(finished
                  ? [
                      {
                        ...recovery,
                        event_ordinal: "4",
                        event: {
                          type: "activity.finished" as const,
                          activity_id: "recovery",
                          outcome: "succeeded" as const,
                        },
                      },
                    ]
                  : []),
              ],
            }}
          />
        </MemoryRouter>
      );
      const { rerender } = render(view(false));
      expect(shownStatus()).toBe("Codex: Recovering the task");
      rerender(view(true));
      passLineHolds();
      expect(shownStatus()).toBe(
        hasReplayedActivity ? "Codex: Running step" : "Codex: Working",
      );
    },
  );

  it.each([
    ["phase-call", "tool", "compose_command", "Preparing command"],
    ["startup-retry", "recovery", "model_retry", "Retrying model request…"],
    ["compaction", "recovery", "context_compaction", "Compacting context"],
    ["permission", "review", "permission_review", "Reviewing permission"],
    ["response", "response", "awaiting_model", "Waiting for model"],
  ] as const)(
    "labels %s in the Dock with stripped content",
    (id, kind, title, label) => {
      render(
        <MemoryRouter>
          <AgentStreamingStatusDock
            runStatuses={[runStatus()]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": [
                runtimeStatusRecord("1", "working"),
                runtimeActivityStartedRecord("2", id, kind, title),
              ],
            }}
          />
        </MemoryRouter>,
      );
      expect(shownStatus()).toBe(`Codex: ${label}`);
    },
  );

  it.each(["separate", "batched"] as const)(
    "commits short tools, model waits, typing and stop reviews together with %s finishes",
    (arrival) => {
      vi.useFakeTimers();
      const captured: { dock: string | null; sidebar: string | null }[] = [];
      function Surfaces({
        records,
      }: {
        records: TeamHubRuntimePresentationEventRecord[];
      }) {
        useLayoutEffect(() => {
          const log = screen.getByRole("list", { name: "Activity log" });
          captured.push({
            dock: shownStatus(),
            sidebar:
              log.lastElementChild?.querySelector(
                ".activity-morph-stack > :last-child",
              )?.textContent ?? null,
          });
        }, [records]);
        return (
          <>
            <AgentStreamingStatusDock
              runStatuses={[runStatus()]}
              runtimePresentationEventsByRunStatusId={{
                "run-status-1": records,
              }}
            />
            <RuntimeActivityPath
              embedded
              emptyLiveStatus="Working"
              records={records}
            />
          </>
        );
      }
      let ordinal = 0;
      let records: TeamHubRuntimePresentationEventRecord[] = [];
      const element = () => (
        <MemoryRouter>
          <Surfaces records={records} />
        </MemoryRouter>
      );
      const view = render(element());
      function publish(label: string) {
        view.rerender(element());
        expect(captured.at(-1)).toEqual({
          dock: `Codex: ${label}`,
          sidebar: label,
        });
      }
      const phases = [
        ["phase-compose", "tool", "compose_tool", "Preparing tool", 691],
        ["ui", "tool", "mcp__computer__ui_exec", "Ui exec", 119],
        ["wait", "response", "awaiting_model", "Waiting for model", 1413],
        ["type", "response", "responding", "Typing", 863],
        ["review", "review", "stop_review", "Checking completion", 4],
        ["next", "response", "awaiting_model", "Waiting for model", 1809],
      ] as const;
      for (const [id, kind, title, label, duration] of phases) {
        records = [
          ...records,
          runtimeActivityStartedRecord(String(++ordinal), id, kind, title),
        ];
        publish(label);
        act(() => {
          vi.advanceTimersByTime(duration);
        });
        records = [
          ...records,
          runtimeActivityFinishedRecord(
            String(++ordinal),
            id,
            id === "review" ? "declined" : "succeeded",
          ),
        ];
        if (arrival === "separate") {
          publish(kind === "tool" ? label : "Working");
          act(() => {
            vi.advanceTimersByTime(15);
          });
        }
      }
    },
  );

  it.each(["awaiting_model", "responding"] as const)(
    "uses the same notice glyph for the %s phase",
    (title) => {
      const records = [
        runtimeActivityStartedRecord("1", "phase", "response", title),
      ];
      render(
        <MemoryRouter>
          <AgentStreamingStatusDock
            runStatuses={[runStatus()]}
            runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
          />
          <RuntimeActivityPath embedded records={records} />
        </MemoryRouter>,
      );
      const stack = screen
        .getByTestId("agent-streaming-status-dock")
        .querySelector(".town-status-shimmer")
        ?.closest(".grid-cols-1");
      const glyph = stack?.previousElementSibling?.querySelector("svg");
      expect(glyph).toBeInTheDocument();
      expect(glyph?.innerHTML).toBe(
        screen.getByRole("listitem").querySelector("svg")?.innerHTML,
      );
    },
  );

  it("prefers a live input wait over typing and lets a new tool displace a queue notice", () => {
    const records = [
      runtimeActivityStartedRecord("1", "typing", "response", "responding"),
    ];
    const element = () => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [...records],
          }}
        />
        <RuntimeActivityPath
          embedded
          emptyLiveStatus="Working"
          records={[...records]}
        />
      </MemoryRouter>
    );
    const { rerender } = render(element());
    function checkFrontier(label: string) {
      const log = screen.getByRole("list", { name: "Activity log" });
      expect(
        log.lastElementChild?.querySelector(
          ".activity-morph-stack > :last-child",
        )?.textContent,
      ).toBe(label);
      expect(shownStatus()).toBe(`Codex: ${label}`);
    }
    checkFrontier("Typing");
    records.push(
      runtimeActivityStartedRecord("2", "input", "interaction", "input"),
    );
    rerender(element());
    checkFrontier("Waiting for your input");
    records.push(runtimeActivityFinishedRecord("3", "input", "succeeded"));
    rerender(element());
    checkFrontier("Typing");
    records.push(runtimeStatusRecord("4", "queued"));
    rerender(element());
    checkFrontier("Starting");
    records.push(
      runtimeActivityFinishedRecord("5", "typing", "succeeded"),
      runtimeActivityStartedRecord(
        "6",
        "call",
        "tool",
        "mcp__computer__ui_exec",
      ),
    );
    rerender(element());
    checkFrontier("Ui exec");
  });

  it("keeps the last meaningful thinking title when the provider repeats an untitled thinking status", () => {
    const records = [
      runtimeStatusRecord("1", "thinking", "Inspecting the route"),
      runtimeStatusRecord("2", "thinking"),
    ];
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
        />
        <RuntimeActivityPath embedded records={records} />
      </MemoryRouter>,
    );
    expect(shownStatus()).toBe("Codex: Inspecting the route");
    expect(
      within(screen.getByRole("list")).getByText("Inspecting the route"),
    ).toBeVisible();
  });

  it("skips a completed intermediate file edit on the way to the running command", () => {
    vi.useFakeTimers();
    const records = [
      runtimeActivityStartedRecord(
        "1",
        "file",
        "file_change",
        "write",
        "segment-1",
        inputBlock({
          status_actions: [{ id: "write_files", target: "index.html" }],
        }),
      ),
    ];
    const view = (page: TeamHubRuntimePresentationEventRecord[]) => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{ "run-status-1": page }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(view(records));
    expect(shownStatus()).toBe("Codex: Writing index.html");
    act(() => {
      vi.advanceTimersByTime(5);
    });
    rerender(
      view([
        ...records,
        runtimeActivityFinishedRecord("2", "file", "succeeded"),
        runtimeActivityStartedRecord(
          "3",
          "script",
          "command",
          "bash",
          "segment-1",
          inputBlock({ status_steps: ["Running a script"] }),
        ),
        runtimeActivityFinishedRecord("4", "script", "succeeded"),
        runtimeActivityStartedRecord(
          "5",
          "teamhub",
          "tool",
          "bash",
          "segment-1",
          inputBlock({ status_steps: ["Using TeamHub"] }),
        ),
      ]),
    );
    expect(shownStatus()).toBe("Codex: Using TeamHub");
  });

  it("keeps the Dock and Sidebar aligned through a multi-turn Pi tool sequence", () => {
    vi.useFakeTimers();
    let records = [
      runtimeActivityStartedRecord("1", "wait-1", "response", "awaiting_model"),
    ];
    const view = () => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
        />
        <RuntimeActivityPath
          embedded
          emptyLiveStatus="Working"
          records={records}
        />
      </MemoryRouter>
    );
    const { rerender } = render(view());
    const log = screen.getByRole("list", { name: "Activity log" });
    function check(label: string) {
      expect(shownStatus()).toBe(`Codex: ${label}`);
      expect(
        log.lastElementChild?.querySelector(
          ".activity-morph-stack > :last-child",
        )?.textContent,
      ).toBe(label);
    }
    function update(
      ms: number,
      label: string,
      ...events: TeamHubRuntimePresentationEventRecord[]
    ) {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
      records = [...records, ...events];
      rerender(view());
      check(label);
    }
    const min = AGENT_STATUS_LINE_TIMING.minShowMs;
    check("Waiting for model");
    update(
      min,
      "Working",
      runtimeActivityFinishedRecord("2", "wait-1", "succeeded"),
    );
    update(
      420,
      "Preparing file edit",
      runtimeActivityStartedRecord(
        "3",
        "phase-edit",
        "tool",
        "compose_file_change",
      ),
    );
    update(
      15,
      "Preparing file edit",
      runtimeActivityFinishedRecord("4", "phase-edit", "succeeded"),
    );
    update(
      37,
      "Writing index.html",
      runtimeActivityStartedRecord(
        "5",
        "write",
        "file_change",
        "write",
        "segment-1",
        inputBlock({
          status_actions: [{ id: "write_files", target: "index.html" }],
        }),
      ),
    );
    update(
      min,
      "Waiting for model",
      runtimeActivityFinishedRecord("6", "write", "succeeded"),
      runtimeActivityStartedRecord("7", "wait-2", "response", "awaiting_model"),
    );
    update(
      min,
      "Working",
      runtimeActivityFinishedRecord("8", "wait-2", "succeeded"),
    );
    update(
      300,
      "Preparing command",
      runtimeActivityStartedRecord(
        "9",
        "phase-command",
        "tool",
        "compose_command",
      ),
    );
    update(
      20,
      "Preparing command",
      runtimeActivityFinishedRecord("10", "phase-command", "succeeded"),
    );
    update(
      37,
      "Running tests",
      runtimeActivityStartedRecord(
        "11",
        "bash",
        "command",
        "bash",
        "segment-1",
        inputBlock({ status_actions: [{ id: "run_tests" }] }),
      ),
    );
    update(
      min,
      "Waiting for model",
      runtimeActivityFinishedRecord("12", "bash", "succeeded"),
      runtimeActivityStartedRecord(
        "13",
        "wait-3",
        "response",
        "awaiting_model",
      ),
    );
    update(
      min,
      "Working",
      runtimeActivityFinishedRecord("14", "wait-3", "succeeded"),
    );
    update(
      350,
      "Typing",
      runtimeActivityStartedRecord("15", "response", "response", "responding"),
    );
  });

  it("drops finished composition at message delivery and retains running tools across a phase", () => {
    const records = [
      runtimeActivityStartedRecord("1", "read", "read", "read"),
      runtimeActivityStartedRecord(
        "2",
        "phase-command",
        "tool",
        "compose_command",
      ),
      runtimeActivityFinishedRecord("3", "phase-command", "succeeded"),
      runtimeActivityStartedRecord("4", "send", "message", "send"),
    ];
    const queueKeys = () =>
      buildRuntimeTimelineViews({
        cache: new Map(),
        runStatuses: [runStatus()],
        runtimePresentationEventsByRunStatusId: { "run-status-1": records },
        t: translate,
      })[0]?.lineQueue?.map((item) => item.key);
    expect(queueKeys()).toEqual(["read:0"]);
    records.push(
      runtimeActivityStartedRecord(
        "5",
        "bash",
        "command",
        "bash",
        "segment-1",
        inputBlock({ status_actions: [{ id: "run_tests" }] }),
      ),
    );
    expect(queueKeys()).toEqual(["read:0", "bash:0"]);
    records.push(
      runtimeActivityFinishedRecord("6", "bash", "succeeded"),
      runtimeActivityStartedRecord("7", "wait", "response", "awaiting_model"),
      runtimeActivityFinishedRecord("8", "wait", "succeeded"),
    );
    expect(queueKeys()).toEqual(["read:0"]);
  });

  it("prioritizes a pending review over recovery and a response over stale thinking", () => {
    vi.useFakeTimers();
    const phases = [
      runtimeActivityStartedRecord("2", "response", "response", "responding"),
      runtimeActivityStartedRecord(
        "3",
        "compact",
        "recovery",
        "context_compaction",
      ),
      runtimeActivityStartedRecord(
        "4",
        "review",
        "review",
        "permission_review",
      ),
      runtimeActivityStartedRecord("5", "command", "tool", "run"),
      runtimeStatusRecord("6", "thinking", "Old summary"),
    ];
    const view = (finished: string[]) => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              runtimeStatusRecord("1", "working"),
              ...phases,
              ...finished.map((id, i) => ({
                segment_id: "segment-1",
                event_ordinal: String(7 + i),
                event: {
                  type: "activity.finished" as const,
                  activity_id: id,
                  outcome: "succeeded" as const,
                },
              })),
            ],
          }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(view([]));
    expect(shownStatus()).toBe("Codex: Reviewing permission");
    rerender(view(["review"]));
    passLineHolds();
    expect(shownStatus()).toBe("Codex: Compacting context");
    rerender(view(["review", "compact", "command"]));
    passLineHolds();
    expect(shownStatus()).toBe("Codex: Typing");
  });

  it("shows a structured model retry status instead of bare waiting dots and updates when reason changes", () => {
    vi.useFakeTimers();
    const retryNetwork = runtimeActivityStartedRecord(
      "2",
      "retry-1",
      "recovery",
      "model_retry",
      "segment-1",
      [
        {
          format: "json",
          label: "Retry",
          content: JSON.stringify({
            retry_reason: "network_error",
            error_code: "responseStreamDisconnected",
            attempt: 1,
          }),
        },
      ],
    );
    const retryRateLimit = runtimeActivityStartedRecord(
      "4",
      "retry-2",
      "recovery",
      "model_retry",
      "segment-1",
      [
        {
          format: "json",
          label: "Retry",
          content: JSON.stringify({
            retry_reason: "rate_limited",
            http_status: 429,
            attempt: 2,
          }),
        },
      ],
    );
    const view = (phase: "network" | "rate_limited" | "recovered") => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              runtimeStatusRecord("1", "working"),
              retryNetwork,
              ...(phase === "rate_limited" || phase === "recovered"
                ? [
                    {
                      ...retryNetwork,
                      event_ordinal: "3",
                      event: {
                        type: "activity.finished" as const,
                        activity_id: "retry-1",
                        outcome: "failed" as const,
                      },
                    },
                    retryRateLimit,
                  ]
                : []),
              ...(phase === "recovered"
                ? [
                    {
                      ...retryRateLimit,
                      event_ordinal: "5",
                      event: {
                        type: "activity.finished" as const,
                        activity_id: "retry-2",
                        outcome: "succeeded" as const,
                      },
                    },
                  ]
                : []),
            ],
          }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(view("network"));
    expect(shownStatus()).toBe("Codex: Model connection failed, retrying…");
    rerender(view("rate_limited"));
    passLineHolds();
    expect(shownStatus()).toBe("Codex: Model rate limit hit, retrying…");
    rerender(view("recovered"));
    passLineHolds();
    expect(shownStatus()).toBe("Codex: Working");
  });

  it("only shows an explicit input wait while an interaction is active", () => {
    vi.useFakeTimers();
    const start = runtimeActivityStartedRecord(
      "2",
      "input",
      "interaction",
      "Confirm the next step",
    );
    const view = (finished: boolean) => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              runtimeStatusRecord("1", "working"),
              start,
              ...(finished
                ? [
                    {
                      ...start,
                      event_ordinal: "3",
                      event: {
                        type: "activity.finished" as const,
                        activity_id: "input",
                        outcome: "succeeded" as const,
                      },
                    },
                  ]
                : []),
            ],
          }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(view(false));
    expect(shownStatus()).toBe("Codex: Waiting for your input");
    rerender(view(true));
    passLineHolds();
    expect(shownStatus()).toBe("Codex: Working");
  });

  it.each(["succeeded", "failed", "canceled", "declined"] as const)(
    "keeps naming a command after it %s until the next status, including replay",
    (outcome) => {
      vi.useFakeTimers();
      const events = [
        runtimeStatusRecord("1", "working"),
        runtimeActivityStartedRecord(
          "2",
          "command",
          "command",
          "exec_command",
          "segment-1",
          inputBlock({ command: "pnpm test", status_steps: ["Running tests"] }),
        ),
      ];
      const element = (finished: boolean) => (
        <MemoryRouter>
          <AgentStreamingStatusDock
            runStatuses={[runStatus()]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": [
                ...events,
                ...(finished
                  ? [runtimeActivityFinishedRecord("3", "command", outcome)]
                  : []),
              ],
            }}
          />
        </MemoryRouter>
      );
      const view = render(element(false));
      const currentStatus = () =>
        screen.getByRole("button", { name: "Open Agents working activity" });
      expect(currentStatus()).toHaveAttribute("title", "Codex: Running tests");
      view.rerender(element(true));
      expect(
        currentStatus().querySelector(
          ".town-status-roll-in .town-status-shimmer",
        ),
      ).toBeNull();
      expect(currentStatus()).toHaveAttribute("title", "Codex: Running tests");
      passLineHolds();
      expect(currentStatus()).toHaveAttribute("title", "Codex: Running tests");
      view.unmount();
      // Seen only after it finished, as a quick tool between two updates.
      render(element(true));
      passLineHolds();
      expect(currentStatus()).toHaveAttribute("title", "Codex: Running tests");
    },
  );

  it("keeps a concurrent activity current until it ends, then follows explicit thinking", () => {
    vi.useFakeTimers();
    const events = [
      runtimeStatusRecord("1", "working"),
      runtimeActivityStartedRecord("2", "search", "search", "Search"),
      runtimeActivityStartedRecord("3", "command", "command", "exec_command"),
      runtimeActivityFinishedRecord("4", "command", "succeeded"),
    ];
    const element = (records: TeamHubRuntimePresentationEventRecord[]) => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
        />
      </MemoryRouter>
    );
    const view = render(element(events));
    const currentStatus = () =>
      screen.getByRole("button", { name: "Open Agents working activity" });
    expect(currentStatus()).toHaveAttribute("title", "Codex: Searching");
    view.rerender(
      element([
        ...events,
        runtimeActivityFinishedRecord("5", "search", "succeeded"),
        runtimeStatusRecord("6", "thinking", "Preparing a response"),
      ]),
    );
    passLineHolds();
    expect(currentStatus()).toHaveAttribute(
      "title",
      "Codex: Preparing a response",
    );
  });

  it.each([
    [
      "dots before the Agent's first event",
      [runtimeStatusRecord("1", "working")],
      "Codex: Starting",
    ],
    [
      "Thinking for thinking without a summary",
      [
        runtimeStatusRecord("1", "working"),
        runtimeStatusRecord("2", "thinking"),
      ],
      "Codex: Thinking",
    ],
    [
      "the complete thinking summary",
      [
        runtimeStatusRecord("1", "working"),
        runtimeStatusRecord("2", "thinking", "Checking fares. Then booking."),
      ],
      "Codex: Checking fares. Then booking.",
    ],
    [
      "Working once a message has gone out",
      [
        runtimeStatusRecord("1", "working"),
        runtimeActivityStartedRecord("2", "command", "command", "exec_command"),
        runtimeActivityFinishedRecord("3", "command", "succeeded"),
        runtimeActivityStartedRecord("4", "send", "message", "exec_command"),
        runtimeMessageOutputRecord("5", "reply-1"),
        runtimeActivityFinishedRecord("6", "send", "succeeded", "segment-2"),
      ],
      "Codex: Working",
    ],
  ] as const)("shows %s", (_name, records, title) => {
    vi.useFakeTimers();
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [...records],
          }}
        />
      </MemoryRouter>,
    );
    passLineHolds();
    const trigger = screen.getByRole("button", {
      name: "Open Agents working activity",
    });
    expect(trigger).toHaveAttribute("title", title);
    if (title !== "Codex: Starting") {
      expect(trigger).toHaveTextContent(title.slice("Codex: ".length));
    }
  });

  it("plays a group's steps in order, then keeps the last", () => {
    vi.useFakeTimers();
    const thinking = [
      runtimeStatusRecord("1", "working"),
      runtimeStatusRecord("2", "thinking", "Checking fares"),
    ];
    const element = (records: TeamHubRuntimePresentationEventRecord[]) => (
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{ "run-status-1": records }}
        />
      </MemoryRouter>
    );
    const view = render(element(thinking));
    expect(shownStatus()).toBe("Codex: Checking fares");
    view.rerender(
      element([
        ...thinking,
        runtimeActivityStartedRecord(
          "3",
          "fetch",
          "command",
          "exec_command",
          "segment-1",
          inputBlock({
            command: "curl -s https://fares.test -o f.json; python3 parse.py",
            status_steps: ["Fetching fares.test", "Running a script"],
          }),
        ),
      ]),
    );
    expect(shownStatus()).toBe("Codex: Checking fares");
    passLineHolds();
    expect(shownStatus()).toBe("Codex: Fetching fares.test");
    passLineHolds();
    expect(shownStatus()).toBe("Codex: Running a script");
    passLineHolds();
    expect(shownStatus()).toBe("Codex: Running a script");
  });

  it("keeps the last text, without minutes, for a command it cannot name", () => {
    vi.useFakeTimers();
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              runtimeStatusRecord("1", "working"),
              runtimeStatusRecord("2", "thinking", "Checking fares"),
              runtimeStatusRecord("3", "working"),
              runtimeActivityStartedRecord(
                "4",
                "unknown",
                "command",
                "exec_command",
                "segment-1",
                inputBlock({ command: "some-unknown-tool --flag" }),
              ),
            ],
          }}
        />
      </MemoryRouter>,
    );
    act(() => {
      vi.advanceTimersByTime(60_000 + AGENT_STATUS_LINE_TIMING.tickMs);
    });
    expect(shownStatus()).toBe("Codex: Checking fares");
    expect(screen.queryByText("· 1m")).toBeNull();
  });

  it("puts a long-running Activity's minutes right after its text", () => {
    vi.useFakeTimers();
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              runtimeStatusRecord("1", "working"),
              runtimeActivityStartedRecord(
                "2",
                "command",
                "command",
                "exec_command",
                "segment-1",
                inputBlock({
                  command: "pnpm test",
                  status_steps: ["Running tests"],
                }),
              ),
            ],
          }}
        />
      </MemoryRouter>,
    );
    act(() => {
      vi.advanceTimersByTime(60_000 + AGENT_STATUS_LINE_TIMING.tickMs);
    });
    // Inside the rolling text, not after the stretched roll.
    expect(
      screen.getByText("· 1m").closest(".town-status-roll-in"),
    ).toHaveTextContent("Running tests· 1m");
  });

  it("does not repeat the queued prompt in the composer dock", () => {
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus()]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [runtimeStatusRecord("1", "queued")],
          }}
        />
      </MemoryRouter>,
    );

    expect(shownStatus()).toBe("Codex: Starting");
    expect(
      screen.queryByText("Queued, waiting to run"),
    ).not.toBeInTheDocument();
  });

  it("keeps an unconfirmed follow-up visible in the timeline after success without Stop or spinner", () => {
    const onOpenAgentActivity = vi.fn();
    const terminal = runtimeTerminalStatusRecord("2", "completed");
    render(
      <MemoryRouter>
        <AgentTerminalRunNotices
          onOpenAgentActivity={onOpenAgentActivity}
          runStatuses={[runStatus({ status: "completed" })]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              {
                ...terminal,
                event: {
                  type: "status.changed",
                  status: "stopped",
                  outcome: "completed",
                  unconfirmed_input_ids: ["follow-up"],
                },
              },
            ],
          }}
        />
      </MemoryRouter>,
    );
    const trigger = screen.getByRole("button", {
      name: /Your follow-up may not have arrived/,
    });
    expect(trigger.querySelector(".town-dots, .town-spinner")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    expect(onOpenAgentActivity).toHaveBeenCalledWith(
      "agent-1",
      "run-status-1",
      "run-status-1",
    );
  });

  it("offers Resend only for an unconfirmed follow-up of a known Run", async () => {
    const queryClient = new QueryClient();
    const redeliverRoomRun = vi.fn(() =>
      Promise.resolve({
        run_id: "run-status-1",
        status: "redelivered" as const,
        redelivered_count: 1,
      }),
    );
    const unconfirmed = {
      "run-status-1": [
        {
          ...runtimeTerminalStatusRecord("2", "completed"),
          event: {
            type: "status.changed" as const,
            status: "stopped" as const,
            outcome: "completed" as const,
            unconfirmed_input_ids: ["follow-up"],
          },
        },
      ],
    };
    const notices = (
      props: Partial<ComponentProps<typeof AgentTerminalRunNotices>>,
    ) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentTerminalRunNotices
            redeliverRoomRun={redeliverRoomRun}
            {...props}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const resend = () =>
      screen.queryByRole("button", {
        name: "Resend unconfirmed follow-up to Codex",
      });
    const { rerender } = render(notices({ runStatuses: [runStatus()] }));
    expect(resend()).toBeNull();
    // An aborted Run whose outcome has not loaded shows as stopped.
    rerender(notices({ runStatuses: [runStatus({ status: "aborted" })] }));
    expect(screen.getByRole("status")).toHaveTextContent("Codex: Run stopped");
    expect(resend()).toBeNull();
    rerender(
      notices({
        runStatuses: [runStatus({ status: "completed", run_id: undefined })],
        runtimePresentationEventsByRunStatusId: unconfirmed,
      }),
    );
    expect(resend()).toBeNull();
    rerender(
      notices({
        runStatuses: [runStatus({ status: "completed" })],
        runtimePresentationEventsByRunStatusId: unconfirmed,
        redeliverRoomRun: undefined,
      }),
    );
    expect(resend()).toBeNull();
    rerender(
      notices({
        runStatuses: [runStatus({ status: "completed" })],
        runtimePresentationEventsByRunStatusId: unconfirmed,
      }),
    );
    fireEvent.click(resend()!);
    expect(await screen.findByText("Resent")).toBeInTheDocument();
    expect(resend()).toBeNull();
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);
    expect(redeliverRoomRun).toHaveBeenCalledWith("run-status-1");
    queryClient.clear();
  });

  it("offers Resend for a failed Run only when its follow-ups are unconfirmed", () => {
    const failedWith = (unconfirmed_input_ids?: string[]) => ({
      "run-status-1": [
        {
          ...runtimeTerminalStatusRecord("2", "failed"),
          event: {
            type: "status.changed" as const,
            status: "stopped" as const,
            outcome: "failed" as const,
            ...(unconfirmed_input_ids ? { unconfirmed_input_ids } : {}),
          },
        },
      ],
    });
    const notices = (events: ReturnType<typeof failedWith>) => (
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AgentTerminalRunNotices
            redeliverRoomRun={vi.fn()}
            runStatuses={[runStatus({ status: "aborted" })]}
            runtimePresentationEventsByRunStatusId={events}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const resend = () =>
      screen.queryByRole("button", {
        name: "Resend unconfirmed follow-up to Codex",
      });
    const { rerender } = render(notices(failedWith()));
    expect(screen.getByRole("alert")).toHaveTextContent(
      /^Codex: Couldn't finish/,
    );
    expect(resend()).toBeNull();
    rerender(notices(failedWith(["follow-up"])));
    expect(screen.getByRole("alert")).toHaveTextContent(
      /^Codex: Couldn't finish\. Your follow-up may not have arrived\./,
    );
    expect(resend()).toBeInTheDocument();
  });

  const reasoningEffortRejection =
    "400 Model grok-4.20-0309-reasoning does not support parameter reasoningEffort.";
  const terminalFailureCases = [
    {
      code: "execution_failed",
      detail: reasoningEffortRejection,
      reason: reasoningEffortRejection,
    },
    {
      code: "cleanup_unconfirmed",
      detail: "Provider cancellation cleanup is unconfirmed",
      reason:
        "Couldn't confirm it stopped. Check what it did, then restart Linger on its computer before retrying.",
    },
  ] as const;

  it.each(terminalFailureCases)("explains $code on the timeline", (failure) => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AgentTerminalRunNotices
            runStatuses={[runStatus({ status: "aborted" })]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": [
                {
                  ...runtimeTerminalStatusRecord("2", "failed"),
                  event: {
                    type: "status.changed",
                    status: "stopped",
                    outcome: "failed",
                    failure: {
                      code: failure.code,
                      runtime_type: "pi",
                      detail: failure.detail,
                    },
                  },
                },
              ],
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      `Codex: Couldn't finish. ${failure.reason}`,
    );
  });

  it("shows a failed Run whose Agent awaits a decision card in the dock instead of the timeline", () => {
    const failed = {
      "run-status-1": [
        {
          ...runtimeTerminalStatusRecord("2", "failed"),
          event: {
            type: "status.changed" as const,
            status: "stopped" as const,
            outcome: "failed" as const,
          },
        },
      ],
    };
    const combined = (waiting?: ReadonlyMap<string, string>) => (
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AgentTerminalRunNotices
            runStatuses={[runStatus({ status: "aborted" })]}
            runtimePresentationEventsByRunStatusId={failed}
            {...(waiting ? { waitingDecisionSince: waiting } : {})}
          />
          <AgentStreamingStatusDock
            runStatuses={[runStatus({ status: "aborted" })]}
            runtimePresentationEventsByRunStatusId={failed}
            {...(waiting ? { waitingDecisionSince: waiting } : {})}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { unmount } = render(combined());
    expect(screen.getByRole("alert")).toHaveTextContent(
      /^Codex: Couldn't finish/,
    );
    expect(screen.queryByTestId("agent-streaming-status-dock")).toBeNull();
    unmount();
    // A card from before the Run did not stop it.
    const stale = render(
      combined(new Map([["agent-1", "2026-08-13T23:59:59Z"]])),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      /^Codex: Couldn't finish/,
    );
    expect(screen.queryByTestId("agent-streaming-status-dock")).toBeNull();
    stale.unmount();
    render(combined(new Map([["agent-1", "2026-08-14T00:00:00Z"]])));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(shownStatus()).toBe("Codex: Waiting for you to answer its request");
  });

  it("rotates from a working Agent to a clickable decision wait on another Agent", () => {
    vi.useFakeTimers();
    const working = runStatus({
      id: "working-status",
      agent: { id: "worker", display_name: "Reviewer", kind: "agent" },
    });
    const waiting = runStatus({ status: "aborted" });
    const records = {
      [working.id]: [runtimeStatusRecord("1", "thinking", "Reviewing")],
      [waiting.id]: [runtimeTerminalStatusRecord("1", "failed")],
    };
    const since = new Map([[waiting.agent.id, waiting.created_at]]);
    const onViewActivity = vi.fn();
    render(
      <MemoryRouter>
        <AgentTerminalRunNotices
          runStatuses={[working, waiting]}
          runtimePresentationEventsByRunStatusId={records}
          waitingDecisionSince={since}
        />
        <AgentStreamingStatusDock
          runStatuses={[working, waiting]}
          runtimePresentationEventsByRunStatusId={records}
          waitingDecisionSince={since}
          onViewActivity={onViewActivity}
        />
      </MemoryRouter>,
    );
    expect(shownStatus()).toBe("Reviewer: Reviewing");
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(AGENT_STATUS_LINE_TIMING.turnMs);
    });
    expect(shownStatus()).toBe("Codex: Waiting for you to answer its request");
    const decision = screen.getByText("Waiting for you to answer its request");
    const decisionLine = decision.closest(".town-status-roll-in");
    expect(decisionLine?.parentElement?.previousElementSibling).toBeNull();
    expect(decisionLine?.querySelector(".bg-app-warning")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Open Agent status activity" }),
    );
    expect(onViewActivity).toHaveBeenCalledExactlyOnceWith(
      waiting.id,
      waiting.agent,
      waiting.run_id,
    );
    act(() => {
      vi.advanceTimersByTime(AGENT_STATUS_LINE_TIMING.turnMs);
    });
    expect(shownStatus()).toBe("Reviewer: Reviewing");
  });

  it.each([
    ["interrupted", "status", "warning", /^Codex: The run was interrupted/],
    ["execution_failed", "alert", "danger", /^Codex: Couldn't finish/],
  ] as const)(
    "renders %s with its timeline dot and no Dock icon",
    (code, role, dotTone, expected) => {
      const props: ComponentProps<typeof AgentStreamingStatusDock> = {
        runStatuses: [runStatus({ status: "aborted" })],
        runtimePresentationEventsByRunStatusId: {
          "run-status-1": [
            {
              ...runtimeTerminalStatusRecord("2", "failed"),
              event: {
                type: "status.changed",
                status: "stopped",
                outcome: "failed",
                failure: { code, runtime_type: "claude" },
              },
            },
          ],
        },
      };
      render(
        <MemoryRouter>
          <AgentTerminalRunNotices {...props} />
          <AgentStreamingStatusDock {...props} />
        </MemoryRouter>,
      );
      const notice = screen.getByRole(role);
      expect(notice).toHaveTextContent(expected);
      expect(notice).not.toHaveTextContent("Claude:");
      expect(notice.querySelector(`.bg-app-${dotTone}`)).toBeInTheDocument();
      expect(notice.querySelector("svg")).toBeNull();
      expect(screen.queryByTestId("agent-streaming-status-dock")).toBeNull();
    },
  );

  it("tells an interrupted Run with an unconfirmed follow-up to resend it", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AgentTerminalRunNotices
            runStatuses={[runStatus({ status: "aborted" })]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": [
                {
                  ...runtimeTerminalStatusRecord("2", "failed"),
                  event: {
                    type: "status.changed",
                    status: "stopped",
                    outcome: "failed",
                    failure: { code: "interrupted" },
                    unconfirmed_input_ids: ["follow-up"],
                  },
                },
              ],
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent(
      /^Codex: The run was interrupted.* Your follow-up may not have arrived\.$/,
    );
    expect(notice).not.toHaveTextContent(/Couldn't finish|\.\./);
  });

  it("shows the latest failure in the timeline and clears it after success", () => {
    const failed = runStatus({ id: "failed", status: "aborted" });
    const { rerender } = render(
      <MemoryRouter>
        <AgentTerminalRunNotices runStatuses={[failed]} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Codex: Run stopped");
    rerender(
      <MemoryRouter>
        <AgentTerminalRunNotices
          runStatuses={[
            failed,
            runStatus({
              id: "success",
              created_at: "2026-08-15T00:00:00Z",
              status: "completed",
            }),
          ]}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps one latest failure per Agent in the timeline with activity access and no Stop or spinner", () => {
    const onOpenAgentActivity = vi.fn();
    render(
      <MemoryRouter>
        <AgentTerminalRunNotices
          onOpenAgentActivity={onOpenAgentActivity}
          runStatuses={[
            runStatus({ id: "older", status: "aborted" }),
            runStatus({
              id: "latest",
              status: "aborted",
              created_at: "2026-08-15T00:00:00Z",
            }),
          ]}
        />
      </MemoryRouter>,
    );
    const trigger = screen.getByRole("button", {
      name: "Codex: Run stopped",
    });
    expect(trigger).toHaveAttribute("title", "Codex: Run stopped");
    expect(trigger.querySelector(".town-dots, .town-spinner")).toBeNull();
    expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    expect(screen.getAllByText(/Run stopped/)).toHaveLength(1);
    fireEvent.click(trigger);
    expect(onOpenAgentActivity).toHaveBeenCalledWith(
      "agent-1",
      "latest",
      "latest",
    );
  });

  it("shows two Agents' failures only after a third Agent stops working", () => {
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[
            runStatus({ id: "failed-a", status: "aborted" }),
            runStatus({
              id: "failed-b",
              status: "aborted",
              agent: { id: "agent-b", kind: "agent", display_name: "Other" },
            }),
            runStatus({
              id: "working-c",
              agent: { id: "agent-c", kind: "agent", display_name: "Working" },
            }),
          ]}
        />
      </MemoryRouter>,
    );
    expect(shownStatus()).toBe("Working: Starting");
    expect(screen.queryByText(/Run failed/)).toBeNull();
  });

  it("replaces a historical failure when the Agent's next Run starts", () => {
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[
            runStatus({ status: "aborted" }),
            runStatus({ id: "new-run", created_at: "2026-08-15T00:00:00Z" }),
          ]}
        />
      </MemoryRouter>,
    );
    expect(shownStatus()).toBe("Codex: Starting");
    expect(screen.queryByText(/Run failed/)).not.toBeInTheDocument();
  });

  it("keeps an older working Run and its Stop over a newer ended one", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AgentStreamingStatusDock
            cancelRoomRun={vi.fn()}
            runStatuses={[
              runStatus({ id: "still-ending" }),
              runStatus({
                id: "newer-aborted",
                status: "aborted",
                created_at: "2026-08-15T00:00:00Z",
              }),
            ]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(shownStatus()).toBe("Codex: Starting");
    expect(screen.queryByText(/Run failed/)).not.toBeInTheDocument();
    fireEvent.pointerEnter(screen.getByTestId("agent-streaming-status-dock"));
    expect(stopButton("Stop Codex's task")).toBeVisible();
  });

  it("replaces the Agent's old failure with a local typing state", () => {
    render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          runStatuses={[runStatus({ status: "aborted" })]}
          typingAgent={{ display_name: "Codex", id: "agent-1" }}
        />
      </MemoryRouter>,
    );
    expect(shownStatus()).toBe("Codex: Starting");
    expect(screen.queryByText(/Run failed/)).not.toBeInTheDocument();
  });

  it("switches the status text, Activity and Stop to the same Agent's new Run within 200ms", async () => {
    vi.useFakeTimers();
    const first = runStatus({ id: "status-a", run_id: "run-a" });
    const second = runStatus({ id: "status-b", run_id: "run-b" });
    const onViewActivity = vi.fn();
    const cancelRoomRun = vi.fn().mockResolvedValue({
      run_id: second.run_id,
      status: "cancel_requested",
      agent_actor_id: second.agent.id,
      message_ids: [],
    });
    const queryClient = new QueryClient();
    const view = (status: TeamHubRunStatus, title: string) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentStreamingStatusDock
            runStatuses={[status]}
            runtimePresentationEventsByRunStatusId={{
              [status.id]: [runtimeStatusRecord("1", "thinking", title)],
            }}
            onViewActivity={onViewActivity}
            cancelRoomRun={cancelRoomRun}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { rerender } = render(view(first, "Planning Run 1"));
    expect(screen.getByText("Planning Run 1")).toBeVisible();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    rerender(view(second, "Planning Run 2"));
    expect(screen.queryByText("Planning Run 1")).toBeNull();
    expect(screen.getByText("Planning Run 2")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Open Agents working activity" }),
    );
    expect(onViewActivity).toHaveBeenCalledExactlyOnceWith(
      second.id,
      second.agent,
      second.run_id,
    );
    await act(async () => fireEvent.click(stopButton("Stop Codex's task")));
    expect(cancelRoomRun).toHaveBeenCalledExactlyOnceWith(
      "run-b",
      expect.any(String),
    );

    rerender(
      <MemoryRouter>
        <AgentStreamingStatusDock
          typingAgent={{ id: second.agent.id, display_name: "Codex" }}
        />
      </MemoryRouter>,
    );
    const typing = screen.getByRole("button", {
      name: "Open Agents working activity",
    });
    expect(typing).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
  });

  it("starts the same Agent's next task with a fresh Stop", async () => {
    const cancelRoomRun = vi.fn().mockResolvedValue({
      run_id: "run-a",
      status: "cancel_requested",
      agent_actor_id: "agent-1",
      message_ids: ["message-a"],
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = (runId: string) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentStreamingStatusDock
            cancelRoomRun={cancelRoomRun}
            runStatuses={[runStatus({ id: runId })]}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { rerender } = render(view("run-a"));
    fireEvent.click(stopButton("Stop Codex's task"));
    await waitFor(() =>
      expect(stopButton("Stop Codex's task")).toHaveTextContent("Stopping"),
    );
    rerender(view("run-b"));
    expect(stopButton("Stop Codex's task")).toHaveTextContent(/^Stop$/);
    expect(stopButton("Stop Codex's task")).toBeEnabled();
    fireEvent.click(stopButton("Stop Codex's task"));
    await waitFor(() => expect(cancelRoomRun).toHaveBeenCalledTimes(2));
    const [first, second] = cancelRoomRun.mock.calls;
    expect(second?.[0]).toBe("run-b");
    // A new task's stop is a new request, not a retry of the last one.
    expect(second?.[1]).not.toBe(first?.[1]);
  });

  it("stops only the Agent shown on the status line", async () => {
    const cancelRoomRun = vi.fn().mockResolvedValue({
      run_id: "run-a",
      status: "cancel_requested",
      agent_actor_id: "agent-1",
      message_ids: ["message-a"],
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentStreamingStatusDock
            cancelRoomRun={cancelRoomRun}
            runStatuses={[
              runStatus({ run_id: "run-a" }),
              runStatus({
                id: "run-b",
                agent: {
                  display_name: "Reviewer",
                  id: "agent-reviewer",
                  kind: "agent",
                },
              }),
            ]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": [
                runtimeStatusRecord("1", "working"),
                runtimeActivityStartedRecord(
                  "2",
                  "activity-command",
                  "command",
                  "exec_command",
                ),
              ],
            }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(stopButton("Stop Codex's task"));
    await waitFor(() =>
      expect(cancelRoomRun).toHaveBeenCalledWith("run-a", expect.any(String)),
    );
    expect(cancelRoomRun).toHaveBeenCalledTimes(1);
  });

  it("hides stale Failed and Stopped timeline notices after a runtime update while keeping Needs attention and live Runs visible", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrap = (node: ReactNode) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{node}</MemoryRouter>
      </QueryClientProvider>
    );
    const failed = runStatus({
      id: "run-status-failed",
      run_id: "run-failed",
      status: "aborted",
      updated_at: "2026-09-01T15:40:00Z",
    });
    const failedEvents: Record<
      string,
      readonly TeamHubRuntimePresentationEventRecord[]
    > = {
      "run-status-failed": [
        {
          ...runtimeTerminalStatusRecord("2", "failed"),
          event: {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure: { code: "model_unavailable" },
          },
        },
      ],
    };
    const { rerender } = render(
      wrap(
        <AgentTerminalRunNotices
          agentRuntimeUpdatedAtByActorId={{ "agent-1": "2026-09-01T15:39:00Z" }}
          runStatuses={[failed]}
          runtimePresentationEventsByRunStatusId={failedEvents}
        />,
      ),
    );
    expect(screen.getByRole("alert")).toBeVisible();

    // Updating the Agent runtime after the Failed Run hides the stale failure.
    rerender(
      wrap(
        <AgentTerminalRunNotices
          agentRuntimeUpdatedAtByActorId={{ "agent-1": "2026-09-01T15:41:00Z" }}
          runStatuses={[failed]}
          runtimePresentationEventsByRunStatusId={failedEvents}
        />,
      ),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // A Stopped Run older than the runtime change is also hidden.
    const stopped = runStatus({
      id: "run-status-stopped",
      run_id: "run-stopped",
      status: "aborted",
      updated_at: "2026-09-01T15:40:00Z",
    });
    rerender(
      wrap(
        <AgentTerminalRunNotices
          agentRuntimeUpdatedAtByActorId={{ "agent-1": "2026-09-01T15:41:00Z" }}
          runStatuses={[stopped]}
        />,
      ),
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Needs attention is never auto-hidden so Resend stays reachable.
    const needsAttention = runStatus({
      id: "run-status-attention",
      run_id: "run-attention",
      status: "completed",
      updated_at: "2026-09-01T15:40:00Z",
    });
    const attentionEvents: Record<
      string,
      readonly TeamHubRuntimePresentationEventRecord[]
    > = {
      "run-status-attention": [
        {
          ...runtimeTerminalStatusRecord("2", "completed"),
          event: {
            type: "status.changed",
            status: "stopped",
            outcome: "completed",
            unconfirmed_input_ids: ["follow-up-1"],
          },
        },
      ],
    };
    const redeliverRoomRun = vi.fn();
    rerender(
      wrap(
        <AgentTerminalRunNotices
          agentRuntimeUpdatedAtByActorId={{ "agent-1": "2026-09-01T15:45:00Z" }}
          redeliverRoomRun={redeliverRoomRun}
          runStatuses={[needsAttention]}
          runtimePresentationEventsByRunStatusId={attentionEvents}
        />,
      ),
    );
    expect(screen.getByRole("status")).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Resend unconfirmed follow-up to Codex",
      }),
    ).toBeVisible();

    // A live Run is never hidden by a runtime update timestamp.
    rerender(
      wrap(
        <AgentStreamingStatusDock
          agentRuntimeUpdatedAtByActorId={{ "agent-1": "2026-09-01T15:45:00Z" }}
          runStatuses={[
            runStatus({
              id: "run-status-live",
              run_id: "run-live",
              status: "active",
              updated_at: "2026-09-01T15:40:00Z",
            }),
          ]}
        />,
      ),
    );
    expect(screen.getByTestId("agent-streaming-status-dock")).toBeVisible();
  });

  it("tracks only runtime changes (not avatar or description edits) for stale timeline notice hiding", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const makeAgent = (
      overrides: Partial<TeamHubTenantAgent> = {},
    ): TeamHubTenantAgent => ({
      actor: {
        created_at: "2026-09-01T15:00:00Z",
        display_name: "Codex",
        id: "agent-1",
        kind: "agent",
        tenant_id: "tenant-1",
      },
      agent_management_id: "mgmt-1",
      agent_type: "general",
      avatar_key: "figure:beat_03:E8F0FE",
      configuration_revision: 1,
      created_at: "2026-09-01T15:00:00Z",
      created_by: {
        display_name: "Alice",
        id: "human-1",
        kind: "human",
        tenant_id: "tenant-1",
      },
      description: "Initial description",
      instructions: "Initial instructions",
      runtime: {
        model: "gpt-5.4",
        reasoning_effort: "medium",
        placement: {
          type: "local",
          computer_id: "computer-1",
          runtime_type: "codex",
          workspace_grant_id: "grant-1",
        },
      },
      skill_bindings: [],
      updated_at: "2026-09-01T15:30:00Z",
      visibility_scope: "workspace",
      ...overrides,
    });

    function TrackedNotices({
      redeliverRoomRun,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
    }: {
      redeliverRoomRun?: ComponentProps<
        typeof AgentTerminalRunNotices
      >["redeliverRoomRun"];
      runStatuses: readonly TeamHubRunStatus[];
      runtimePresentationEventsByRunStatusId?: ComponentProps<
        typeof AgentTerminalRunNotices
      >["runtimePresentationEventsByRunStatusId"];
    }) {
      const agentRuntimeUpdatedAtByActorId =
        useAgentRuntimeUpdatedAtByActorId("tenant-1");
      return (
        <AgentTerminalRunNotices
          agentRuntimeUpdatedAtByActorId={agentRuntimeUpdatedAtByActorId}
          redeliverRoomRun={redeliverRoomRun}
          runStatuses={runStatuses}
          runtimePresentationEventsByRunStatusId={
            runtimePresentationEventsByRunStatusId
          }
        />
      );
    }

    const failed = runStatus({
      id: "run-status-failed-tracked",
      run_id: "run-failed-tracked",
      status: "aborted",
      updated_at: "2026-09-01T15:40:00Z",
    });
    const attention = runStatus({
      agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
      id: "run-status-attention-tracked",
      run_id: "run-attention-tracked",
      status: "completed",
      updated_at: "2026-09-01T15:40:00Z",
    });
    const attentionEvents: Record<
      string,
      readonly TeamHubRuntimePresentationEventRecord[]
    > = {
      "run-status-attention-tracked": [
        {
          ...runtimeTerminalStatusRecord("2", "completed"),
          event: {
            type: "status.changed",
            status: "stopped",
            outcome: "completed",
            unconfirmed_input_ids: ["follow-up-2"],
          },
        },
      ],
    };

    queryClient.setQueryData(tenantAgentsQueryKey("tenant-1"), {
      items: [makeAgent()],
      page: { has_more: false },
    });

    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TrackedNotices runStatuses={[failed]} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(screen.getByRole("status")).toBeVisible();

    // Editing avatar, description, and instructions bumps updated_at without changing runtime.
    act(() => {
      queryClient.setQueryData(tenantAgentsQueryKey("tenant-1"), {
        items: [
          makeAgent({
            avatar_key: "figure:beat_01:FFE4E6",
            description: "Updated bio",
            instructions: "Updated instructions",
            updated_at: "2026-09-01T15:42:00Z",
          }),
        ],
        page: { has_more: false },
      });
    });
    expect(screen.getByRole("status")).toBeVisible();

    // Unmount (e.g. navigating to Settings) and change runtime config; remounting hides stale Failed.
    view.unmount();
    queryClient.setQueryData(tenantAgentsQueryKey("tenant-1"), {
      items: [
        makeAgent({
          avatar_key: "figure:beat_01:FFE4E6",
          runtime: {
            model: "gpt-5.4",
            reasoning_effort: "high",
            placement: {
              type: "local",
              computer_id: "computer-1",
              runtime_type: "codex",
              workspace_grant_id: "grant-1",
            },
          },
          updated_at: "2026-09-01T15:45:00Z",
        }),
      ],
      page: { has_more: false },
    });

    const remounted = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TrackedNotices runStatuses={[failed]} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Needs attention remains visible with Resend even after the runtime change.
    remounted.rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TrackedNotices
            redeliverRoomRun={vi.fn()}
            runStatuses={[attention]}
            runtimePresentationEventsByRunStatusId={attentionEvents}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(screen.getByRole("status")).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Resend unconfirmed follow-up to Codex",
      }),
    ).toBeVisible();

    // A later profile edit does not advance the runtime-change timestamp over a newer failure.
    const newerFailed = runStatus({
      id: "run-status-failed-newer",
      run_id: "run-failed-newer",
      status: "aborted",
      updated_at: "2026-09-01T15:46:00Z",
    });
    remounted.rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TrackedNotices runStatuses={[newerFailed]} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(screen.getByRole("status")).toBeVisible();
    act(() => {
      queryClient.setQueryData(tenantAgentsQueryKey("tenant-1"), {
        items: [
          makeAgent({
            avatar_key: "figure:band_08:DCFCE7",
            runtime: {
              model: "gpt-5.4",
              reasoning_effort: "high",
              placement: {
                type: "local",
                computer_id: "computer-1",
                runtime_type: "codex",
                workspace_grant_id: "grant-1",
              },
            },
            updated_at: "2026-09-01T15:50:00Z",
          }),
        ],
        page: { has_more: false },
      });
    });
    expect(screen.getByRole("status")).toBeVisible();
  });

  it("renders starting queue hints, denoised background wakes, and foreground upgrades", () => {
    vi.useFakeTimers();
    const advanceStatusRoll = () => {
      act(() => {
        vi.advanceTimersByTime(
          AGENT_STATUS_LINE_TIMING.minShowMs + AGENT_STATUS_LINE_TIMING.tickMs,
        );
      });
    };
    const cancelRoomRun = vi.fn().mockResolvedValue({
      run_id: "run-1",
      canceled: true,
    });
    const queryClient = new QueryClient();
    const startingWithoutAhead = runStatus({
      visibility_kind: "starting",
      queue_ahead: 0,
    });
    const renderDockView = (
      runStatuses: TeamHubRunStatus[],
      runtimePresentationEventsByRunStatusId?: Record<
        string,
        TeamHubRuntimePresentationEventRecord[]
      >,
    ) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentStreamingStatusDock
            cancelRoomRun={cancelRoomRun}
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={
              runtimePresentationEventsByRunStatusId
            }
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { container, rerender } = render(
      renderDockView([startingWithoutAhead], {
        "run-status-1": [runtimeStatusRecord("1", "queued")],
      }),
    );
    const clipGrid = container.querySelector(".town-dots")?.closest(".grid");
    expect(clipGrid).toHaveClass("self-stretch", "overflow-hidden");
    expect(clipGrid?.parentElement).toHaveClass("h-[21px]");
    expect(screen.queryByText(/Queued/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Stop Codex's task" }),
    ).toBeVisible();

    rerender(
      renderDockView(
        [runStatus({ visibility_kind: "starting", queue_ahead: 2 })],
        { "run-status-1": [runtimeStatusRecord("1", "queued")] },
      ),
    );
    expect(container.querySelector(".town-dots")).not.toBeNull();
    expect(screen.getByText("Queued · 2 ahead")).toBeVisible();
    const queued = screen.getByText("Queued · 2 ahead").closest(".grid-cols-1");
    expect(queued?.previousElementSibling).toBeNull();
    expect(queued?.querySelector(".town-dots")).toBeInTheDocument();

    rerender(
      renderDockView(
        [
          runStatus({
            visibility_kind: "background_callback",
            visibility_title: "Voxel pelican diorama",
          }),
        ],
        {
          "run-status-1": [
            runtimeStatusRecord("1", "working"),
            runtimeActivityStartedRecord(
              "2",
              "activity-1",
              "command",
              "Inspecting files",
            ),
          ],
        },
      ),
    );
    expect(
      screen.getByText("Reviewing “Voxel pelican diorama”…"),
    ).toBeVisible();
    expect(container.querySelector(".town-status-shimmer")).toBeNull();

    advanceStatusRoll();
    rerender(
      renderDockView([runStatus({ visibility_kind: "background_callback" })]),
    );
    expect(screen.getByText("Reviewing task update…")).toBeVisible();

    advanceStatusRoll();
    rerender(
      renderDockView([runStatus({ visibility_kind: "background_check" })], {
        "run-status-1": [runtimeStatusRecord("1", "thinking")],
      }),
    );
    expect(
      screen.getByText("Checking background task progress…"),
    ).toBeVisible();

    advanceStatusRoll();
    rerender(
      renderDockView([runStatus({ visibility_kind: "background_proactive" })]),
    );
    expect(screen.getByText("Checking new updates…")).toBeVisible();

    advanceStatusRoll();
    rerender(
      renderDockView([runStatus({ visibility_kind: "background_routine" })]),
    );
    const routine = screen.getByText("Checking scheduled reminder…");
    expect(routine).toBeVisible();
    const mutedLine = routine.closest(".town-status-roll-in");
    expect(mutedLine?.parentElement?.previousElementSibling).toBeNull();
    expect(mutedLine?.querySelectorAll("svg")).toHaveLength(1);

    advanceStatusRoll();
    rerender(
      renderDockView([
        runStatus({
          visibility_kind:
            "background_future_wake" as TeamHubRunStatus["visibility_kind"],
        }),
      ]),
    );
    expect(screen.getByText("Checking updates…")).toBeVisible();

    advanceStatusRoll();
    rerender(
      renderDockView([runStatus({ visibility_kind: "foreground" })], {
        "run-status-1": [runtimeStatusRecord("1", "thinking")],
      }),
    );
    const thinking = screen.getByText("Thinking");
    expect(thinking).toBeVisible();
    expect(thinking).toHaveClass("town-status-shimmer");
  });

  it("tracks dock entry visibility for live, typing, and decision-waiting Runs only", () => {
    const failed = runStatus({ id: "run-failed", status: "aborted" });
    expect(
      hasAgentStreamingStatusDockEntries({
        runStatuses: [failed],
        t: translate,
      }),
    ).toBe(false);
    expect(
      hasAgentStreamingStatusDockEntries({
        runStatuses: [failed],
        t: translate,
        waitingDecisionSince: new Map([["agent-1", "2026-08-14T00:00:00Z"]]),
      }),
    ).toBe(true);
    expect(
      hasAgentStreamingStatusDockEntries({
        runStatuses: [runStatus()],
        t: translate,
      }),
    ).toBe(true);
    expect(
      hasAgentStreamingStatusDockEntries({
        typingAgent: { display_name: "Codex", id: "agent-1" },
        t: translate,
      }),
    ).toBe(true);
  });

  it("reserves extra bottom clearance when the background tasks pill floats above the dock", () => {
    const message = ordinaryAgentMessage();
    const { container, rerender } = renderTimeline(message);
    expect(container.querySelector(".room-readable")).toHaveClass("pb-8");

    rerender(timelineElement(message, { bottomClearance: "pill" }));
    expect(container.querySelector(".room-readable")).toHaveClass("pb-12");

    rerender(timelineElement(message, { bottomClearance: "dock_with_pill" }));
    expect(container.querySelector(".room-readable")).toHaveClass("pb-20");
  });

  it("marks a working Agent's avatar live and keeps its activity out of the timeline", () => {
    const message = ordinaryAgentMessage();
    renderTimeline(message, {
      runStatuses: [runStatus()],
      runtimePresentationEventsByRunStatusId: {
        "run-status-1": [
          runtimeStatusRecord("1", "working"),
          runtimeActivityStartedRecord(
            "2",
            "activity-1",
            "search",
            "Searching the web",
          ),
        ],
      },
    });

    expect(
      within(messageRow(message)).getByRole("button", {
        name: "Open Codex status",
      }),
    ).not.toHaveAttribute("aria-describedby");
    expect(
      screen.queryByRole("article", { name: /Agent status from Codex/ }),
    ).toBeNull();
    expect(screen.queryByText("Searching the web")).toBeNull();
  });

  it("opens the running activity directly from the Agent avatar", () => {
    const onOpenAgentActivity = vi.fn();
    const message = ordinaryAgentMessage();
    renderTimeline(message, {
      onOpenAgentActivity,
      runStatuses: [runStatus({ run_id: "run-current" })],
      runtimePresentationEventsByRunStatusId: {
        "run-status-1": [runtimeStatusRecord("1", "working")],
      },
    });
    fireEvent.click(
      within(messageRow(message)).getByRole("button", {
        name: "Open Codex status",
      }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "View activity" }));
    expect(onOpenAgentActivity).toHaveBeenCalledWith(
      "agent-1",
      "run-status-1",
      "run-current",
    );
  });

  it("routes View activity by exact message provenance (voice_live and local_run_id) without jumping to an unrelated active Run", () => {
    const onOpenAgentActivity = vi.fn();
    const onOpenMessageActivity = vi.fn();
    const onOpenVoiceActivity = vi.fn();
    const activeUnrelatedRun = runStatus({
      id: "run-status-unrelated",
      run_id: "run-unrelated",
    });
    const voiceToolMessage: TeamHubMessage = {
      ...ordinaryAgentMessage(),
      id: "msg-voice-tool",
      voice_live: {
        owner_actor_id: "human-1",
        voice_session_id: "vs-1",
        turn_id: "lt_tools",
        role: "reply",
        tool_call_count: 2,
      },
    };
    const historicalRunMessage = {
      ...ordinaryAgentMessage(),
      id: "msg-old-run",
      local_run_id: "run-historical",
    };
    const interruptedVoiceReply: TeamHubMessage = {
      ...ordinaryAgentMessage(),
      id: "msg-voice-interrupted",
      voice_live: {
        owner_actor_id: "human-1",
        voice_session_id: "vs-1",
        turn_id: "lt_barge",
        role: "reply",
        interrupted: true,
        played_ms: 3657,
        tool_call_count: 0,
      },
    };
    const unlinkedLegacyMessage = {
      ...ordinaryAgentMessage(),
      id: "msg-legacy-no-run",
    };
    renderTimeline(
      [
        voiceToolMessage,
        historicalRunMessage,
        interruptedVoiceReply,
        unlinkedLegacyMessage,
      ],
      {
        onOpenAgentActivity,
        onOpenMessageActivity,
        onOpenVoiceActivity,
        runStatuses: [activeUnrelatedRun],
        runtimePresentationEventsByRunStatusId: {
          "run-status-unrelated": [runtimeStatusRecord("1", "working")],
        },
      },
    );

    function viewActivity(message: TeamHubMessage) {
      fireEvent.click(
        within(messageRow(message)).getByRole("button", {
          name: "Open Codex status",
        }),
      );
      fireEvent.click(screen.getByRole("menuitem", { name: "View activity" }));
    }
    viewActivity(voiceToolMessage);
    expect(onOpenVoiceActivity).toHaveBeenLastCalledWith(
      "agent-1",
      "vs-1",
      "lt_tools",
    );
    viewActivity(historicalRunMessage);
    expect(onOpenMessageActivity).toHaveBeenLastCalledWith(
      "agent-1",
      "msg-old-run",
    );
    expect(
      within(messageRow(interruptedVoiceReply)).getByText("Interrupted"),
    ).toBeVisible();
    viewActivity(interruptedVoiceReply);
    expect(onOpenVoiceActivity).toHaveBeenLastCalledWith(
      "agent-1",
      "vs-1",
      "lt_barge",
    );
    viewActivity(unlinkedLegacyMessage);
    expect(onOpenMessageActivity).toHaveBeenLastCalledWith(
      "agent-1",
      "msg-legacy-no-run",
    );
    expect(onOpenAgentActivity).not.toHaveBeenCalled();
  });

  it("coexists Voice Live direct tool activity alongside an active same-Agent Run in Dock without mounting Stop on voice activity", () => {
    const onViewVoiceActivity = vi.fn();
    const cancelRoomRun = vi.fn();
    const voiceOnly = render(
      <AgentStreamingStatusDock
        cancelRoomRun={cancelRoomRun}
        onViewVoiceActivity={onViewVoiceActivity}
        voiceLiveActivity={{
          active: true,
          activeTool: {
            callId: "call_1",
            summary: "Checking tasks",
            toolName: "list_tasks",
          },
          agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
          turnId: "lt_1",
          voiceSessionId: "vs-1",
        }}
      />,
    );
    expect(screen.getByText("Checking tasks")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Stop Codex/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Open .* activity/i }));
    expect(onViewVoiceActivity).toHaveBeenCalledWith("vs-1", "lt_1", {
      display_name: "Codex",
      id: "agent-1",
      kind: "agent",
    });
    voiceOnly.unmount();

    // Coexistence check: when the same Agent ALSO has an active Room Run, both
    // stay valid entries without crashing or clobbering the Run's Stop button.
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AgentStreamingStatusDock
          cancelRoomRun={cancelRoomRun}
          onViewVoiceActivity={onViewVoiceActivity}
          runStatuses={[runStatus({ run_id: "run-coexist" })]}
          runtimePresentationEventsByRunStatusId={{
            "run-status-1": [
              runtimeStatusRecord("1", "working", "Drafting doc"),
            ],
          }}
          voiceLiveActivity={{
            active: true,
            activeTool: {
              callId: "call_2",
              summary: "Reading page",
              toolName: "read_page",
            },
            agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
            turnId: "lt_2",
            voiceSessionId: "vs-1",
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("agent-streaming-status-dock")).toBeVisible();
    expect(screen.getByRole("button", { name: /Stop Codex/i })).toBeVisible();
  });

  it("does not present completed activity history as live", () => {
    const message = ordinaryAgentMessage();

    renderTimeline(message, {
      runStatuses: [
        runStatus({ id: "run-status-complete", status: "completed" }),
      ],
      runtimePresentationEventsByRunStatusId: {
        "run-status-complete": [
          runtimeStatusRecord("1", "working"),
          runtimeActivityStartedRecord(
            "2",
            "activity-search",
            "search",
            "Searching the Room",
          ),
          runtimeActivityUpdatedRecord(
            "3",
            "activity-search",
            "Found the related specification",
          ),
          runtimeActivityFinishedRecord("4", "activity-search", "succeeded"),
          runtimeTerminalStatusRecord("5", "completed"),
        ],
      },
    });

    const row = messageRow(message);
    fireEvent.pointerEnter(
      within(row).getByRole("button", { name: "Open Codex profile" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "View activity" }),
    ).toBeVisible();
    expect(screen.queryByText("Live activities")).toBeNull();
  });

  it("shows Reply inline and keeps Forward and Reply to thread in the More message menu", () => {
    const message = ordinaryAgentMessage();
    renderTimeline(message, {
      onForwardMessage: vi.fn(),
      onOpenThread: vi.fn(),
      onReply: vi.fn(),
    });

    expect(
      within(messageRow(message)).getByRole("button", {
        name: "Reply to message",
      }),
    ).toBeVisible();
    fireEvent.click(
      within(messageRow(message)).getByRole("button", {
        name: "More message actions",
      }),
    );
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Forward message", "Reply to thread"]);
  });

  it("keeps nested multi-Agent Runtime outputs in canonical Room order", () => {
    const request = ordinaryHumanMessage();
    const coordinatorReply = ordinaryAgentMessage();
    coordinatorReply.id = "message-coordinator";
    coordinatorReply.raw_message = "Coordinator assigned the research";
    coordinatorReply.segments = [
      { content: coordinatorReply.raw_message, type: "text" },
    ];
    coordinatorReply.reply_to_message_id = request.id;

    const analystReply = ordinaryAgentMessage();
    analystReply.author = {
      display_name: "Product Analyst",
      id: "agent-analyst",
      kind: "agent",
      tenant_id: "tenant-1",
    };
    analystReply.id = "message-analyst";
    analystReply.raw_message = "Product analysis is ready";
    analystReply.segments = [
      { content: analystReply.raw_message, type: "text" },
    ];
    analystReply.reply_to_message_id = coordinatorReply.id;

    const researcherReply = ordinaryAgentMessage();
    researcherReply.author = {
      display_name: "Product Researcher",
      id: "agent-researcher",
      kind: "agent",
      tenant_id: "tenant-1",
    };
    researcherReply.id = "message-researcher";
    researcherReply.raw_message = "Research evidence is ready";
    researcherReply.segments = [
      { content: researcherReply.raw_message, type: "text" },
    ];
    researcherReply.reply_to_message_id = coordinatorReply.id;

    renderTimeline([request, coordinatorReply, analystReply, researcherReply], {
      runStatuses: [
        runStatus({ id: "run-status-coordinator", status: "completed" }),
        runStatus({
          agent: {
            display_name: "Product Analyst",
            id: "agent-analyst",
            kind: "agent",
          },
          id: "run-status-analyst",
          status: "completed",
        }),
        runStatus({
          agent: {
            display_name: "Product Researcher",
            id: "agent-researcher",
            kind: "agent",
          },
          id: "run-status-researcher",
          status: "completed",
        }),
      ],
      runtimePresentationEventsByRunStatusId: {
        "run-status-analyst": [
          runtimeStatusRecord(
            "1",
            "thinking",
            "Analyzing product implications",
            "segment-analyst",
          ),
          runtimeOutputRecord("2", analystReply.id, "segment-analyst"),
        ],
        "run-status-coordinator": [
          runtimeStatusRecord(
            "1",
            "thinking",
            "Delegating the research",
            "segment-coordinator",
          ),
          runtimeOutputRecord("2", coordinatorReply.id, "segment-coordinator"),
        ],
        "run-status-researcher": [
          runtimeStatusRecord(
            "1",
            "thinking",
            "Collecting primary evidence",
            "segment-researcher",
          ),
          runtimeOutputRecord("2", researcherReply.id, "segment-researcher"),
        ],
      },
    });

    const rows = [
      messageRow(request),
      messageRow(coordinatorReply),
      messageRow(analystReply),
      messageRow(researcherReply),
    ];
    for (const message of [coordinatorReply, analystReply, researcherReply]) {
      const row = messageRow(message);
      expect(screen.getAllByText(message.raw_message)).toHaveLength(1);
      expect(row.querySelector('[id^="runtime-details-"]')).toBeNull();
      expect(
        within(row).queryByRole("button", {
          name: "Show activity details",
        }),
      ).toBeNull();
    }
    for (let index = 0; index < rows.length - 1; index += 1) {
      expect(
        rows[index]!.compareDocumentPosition(rows[index + 1]!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(
      screen.queryByRole("article", { name: /Agent status from/ }),
    ).toBeNull();
  });

  it.each(["completed", "failed", "canceled"] as const)(
    "hides an active stopped Run status with the %s outcome",
    (outcome) => {
      renderTimeline(ordinaryAgentMessage(), {
        runStatuses: [runStatus()],
        runtimePresentationEventsByRunStatusId: {
          "run-status-1": [runtimeTerminalStatusRecord("1", outcome)],
        },
      });

      expect(
        screen.queryByRole("article", { name: /Live Agent status/ }),
      ).toBeNull();
      expect(screen.queryByText(/runtime\.status/)).toBeNull();
    },
  );

  it("never inserts failed turns into chat messages", () => {
    const request = ordinaryHumanMessage();
    const firstFailedRunStatus = runStatus({
      stop_reason: "Codex leaked /private/runtime/path",
      id: "run-status-failed-1",
      status: "aborted",
    });
    const secondFailedRunStatus = runStatus({
      stop_reason: "Codex leaked /private/runtime/path-again",
      id: "run-status-failed-2",
      status: "aborted",
    });

    renderTimeline(request, {
      runStatuses: [firstFailedRunStatus, secondFailedRunStatus],
      runtimePresentationEventsByRunStatusId: {
        [firstFailedRunStatus.id]: [
          runtimeStatusRecord("1", "working"),
          runtimeTerminalStatusRecord("2", "failed"),
        ],
        [secondFailedRunStatus.id]: [
          runtimeStatusRecord("1", "working"),
          runtimeTerminalStatusRecord("2", "failed"),
        ],
      },
    });

    expect(
      screen.queryByRole("article", { name: "Agent status from Codex" }),
    ).toBeNull();
    expect(screen.queryByText("Run failed")).toBeNull();
    expect(screen.queryByText(/private\/runtime\/path/)).toBeNull();
    expect(screen.queryByText(/sensitive internal failure/)).toBeNull();
  });

  it("does not append failures without a visible message anchor", () => {
    const terminal = runtimeTerminalStatusRecord("1", "failed");
    renderTimeline(ordinaryHumanMessage(), {
      runStatuses: [
        runStatus({
          id: "startup-failed",
          status: "aborted",
          stop_reason: "private token",
        }),
      ],
      runtimePresentationEventsByRunStatusId: {
        "startup-failed": [
          {
            ...terminal,
            event: {
              type: "status.changed",
              status: "stopped",
              outcome: "failed",
              failure: {
                code: "session_not_found",
                runtime_type: "codex",
                runtime_version: "0.153.4",
              },
            },
          },
        ],
      },
    });
    expect(
      screen.queryByRole("article", { name: "Agent status from Codex" }),
    ).toBeNull();
    expect(
      screen.queryByText(
        /Session history could not be restored|private token|private runtime log/,
      ),
    ).toBeNull();
  });

  it("keeps historical failures out of chat after success and remount", () => {
    const request = ordinaryHumanMessage();
    const followUp: TeamHubMessage = {
      ...ordinaryHumanMessage(),
      id: "message-followup",
      raw_message: "Try again",
      segments: [{ type: "text", content: "Try again" }],
    };
    const response: TeamHubMessage = {
      ...ordinaryAgentMessage(),
      id: "message-success",
      raw_message: "It works now",
      segments: [{ type: "text", content: "It works now" }],
    };
    const failure = runStatus({
      id: "run-status-old-failure",
      status: "aborted",
    });
    const success = runStatus({
      id: "run-status-new-success",
      created_at: "2026-08-15T00:00:00Z",
      status: "completed",
    });
    const messages = [request, followUp, response];
    const props = { runStatuses: [success, failure] };
    const view = renderTimeline(messages, props);
    expect(
      screen.queryByRole("article", { name: "Agent status from Codex" }),
    ).toBeNull();
    view.unmount();
    renderTimeline(messages, props);
    expect(
      screen.queryByRole("article", { name: "Agent status from Codex" }),
    ).toBeNull();
  });

  it("renders a known Typed Card without repeating its fallback text", async () => {
    const message = roomCreationCardMessage();
    const onReply = vi.fn();
    renderTimeline(message, { onReply });

    const card = await screen.findByRole("region", { name: "Room creation" });
    expect(card).toBeVisible();
    expect(card.closest("article")).toHaveAttribute(
      "data-author-kind",
      "agent",
    );
    expect(card.closest("article")).toHaveAttribute(
      "data-current-actor",
      "false",
    );
    expect(screen.queryByText("Fallback: Room creation requested")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Reply to thread" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reply to message" }));
    expect(screen.getByRole("button", { name: "Copy message" })).toBeVisible();
    expect(onReply).toHaveBeenCalledWith(message);
    expect(screen.queryByRole("button", { name: "Helpful" })).toBeNull();
  });

  it("keeps fallback text for a future card without treating it as a Thread", () => {
    const message = unknownCardMessage();
    const onReply = vi.fn();
    renderTimeline(message, { onReply });

    expect(screen.getByText("Fallback: future card")).toBeVisible();
    expect(screen.queryByRole("region")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Reply to thread" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reply to message" }));
    expect(onReply).toHaveBeenCalledWith(message);
  });

  it("shows a recoverable error when a Message file preview cannot load", async () => {
    const message = ordinaryAgentMessage();
    message.segments.push({
      content: "conversation-context.md",
      document_id: "document-missing",
      document_version_id: "version-missing",
      type: "file",
    });
    renderTimeline(message, {
      onOpenMessageFile: vi.fn().mockRejectedValue(new Error("not found")),
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Preview conversation-context.md",
      }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "File preview is unavailable",
    );
  });

  it("keeps HTML fragments inline between surrounding text", () => {
    const message = ordinaryAgentMessage();
    message.raw_message =
      "Pick a style\nVisual fragment\nTell me once you choose";
    message.segments = [
      { content: "Pick a style\n", type: "text" },
      {
        content: "Visual fragment",
        html: "<div class='option'>Pine Green Strategy</div>",
        type: "html_fragment",
      },
      { content: "Tell me once you choose", type: "text" },
    ];
    renderTimeline(message);

    const intro = screen.getByText("Pick a style");
    const fragment = screen.getByTitle("Visual fragment");
    const outro = screen.getByText("Tell me once you choose");
    expect(fragment).toHaveAttribute("sandbox", "allow-scripts");
    expect(fragment.getAttribute("srcdoc")).toContain("Pine Green Strategy");
    expect(
      intro.compareDocumentPosition(fragment) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      fragment.compareDocumentPosition(outro) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps ordinary HTML file segments as downloadable file cards", () => {
    const message = ordinaryAgentMessage();
    message.raw_message = "Download fragment-flowchart.svg";
    message.segments = [
      { content: "Download fragment-flowchart.svg\n", type: "text" },
      {
        content: "Open the layout review",
        document_id: "document-html",
        document_version_id: "version-html",
        filename: "style-options.fragment.html",
        media_type: "text/html",
        type: "file",
      },
    ];
    renderTimeline(message, {
      documentMetadata: {
        "document-html": {
          title: "style-options.fragment.html",
          format: "html",
          representation_format: "html",
        },
      },
    });

    expect(
      screen.getByRole("button", {
        name: "Preview style-options.fragment.html",
      }),
    ).toBeVisible();
    expect(screen.getByText("HTML")).toBeVisible();
    expect(screen.queryByText("Open the layout review")).toBeNull();
    expect(screen.queryByTitle("style-options.fragment.html")).toBeNull();
  });
});

describe("Agent reply arrival", () => {
  it("pops in only the Messages that arrive after the Room opened", () => {
    const history = ordinaryAgentMessage();
    const view = renderTimeline(history);
    const arrived = {
      ...ordinaryAgentMessage(),
      id: "message-agent-arrived",
      raw_message: "A freshly arrived Agent answer",
      segments: [
        { type: "text" as const, content: "A freshly arrived Agent answer" },
      ],
      created_at: "2099-01-01T00:00:00Z",
    };
    const humanAfterOpen = {
      ...ordinaryHumanMessage(),
      id: "message-human-after-open",
      created_at: "2099-01-01T00:00:01Z",
    };
    view.rerender(timelineElement([history, arrived, humanAfterOpen]));

    // Only the reply that arrived pops in; history stays still, and the
    // person's own Message already popped as it was sent.
    const popped = document.querySelectorAll('[data-entering="true"]');
    expect(popped).toHaveLength(1);
    expect(popped[0]).toHaveTextContent("A freshly arrived Agent answer");
    // An Agent's words also sweep in as if typed, after the pop.
    expect(popped[0]!.querySelector(".message-text-sweep")).not.toBeNull();
    expect(messageRow(history)).not.toHaveAttribute("data-entering");
    expect(messageRow(humanAfterOpen)).not.toHaveAttribute("data-entering");
  });
});

function renderTimeline(
  message: TeamHubMessage | TeamHubMessage[],
  interactions: {
    bottomClearance?: ComponentProps<typeof MessageTimeline>["bottomClearance"];
    directPeerId?: string;
    documentMetadata?: ComponentProps<
      typeof MessageTimeline
    >["documentMetadata"];
    loadingDocumentIds?: ReadonlySet<string>;
    actorDisplayNames?: Readonly<Record<string, string>>;
    linkedSource?: ComponentProps<typeof MessageTimeline>["linkedSource"];
    memberActorIds?: ReadonlySet<string>;
    mentionableActorIds?: ReadonlySet<string>;
    messageFilePreview?: ComponentProps<
      typeof MessageTimeline
    >["messageFilePreview"];
    runStatuses?: TeamHubRunStatus[];
    runtimePresentationEventsByRunStatusId?: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    >;
    onMentionAuthor?: (actor: TeamHubMessage["author"]) => void;
    onOpenProfile?: (actorId: string) => void;
    onOpenAgentActivity?: ComponentProps<
      typeof MessageTimeline
    >["onOpenAgentActivity"];
    onOpenMessageActivity?: ComponentProps<
      typeof MessageTimeline
    >["onOpenMessageActivity"];
    onOpenVoiceActivity?: ComponentProps<
      typeof MessageTimeline
    >["onOpenVoiceActivity"];
    onForwardMessage?: (message: TeamHubMessage) => void;
    onOpenArtifact?: ComponentProps<typeof MessageTimeline>["onOpenArtifact"];
    onOpenMessageFile?: ComponentProps<
      typeof MessageTimeline
    >["onOpenMessageFile"];
    onOpenThread?: (message: TeamHubMessage) => void;
    onRecallMessage?: (message: TeamHubMessage) => Promise<void>;
    onReply?: (message: TeamHubMessage) => void;
    presentations?: ComponentProps<typeof MessageTimeline>["presentations"];
    workspaceAgentIds?: ComponentProps<
      typeof MessageTimeline
    >["workspaceAgentIds"];
  } = {},
) {
  return render(timelineElement(message, interactions));
}

function timelineElement(
  message: TeamHubMessage | TeamHubMessage[],
  interactions: Parameters<typeof renderTimeline>[1] = {},
) {
  const messages = Array.isArray(message) ? message : [message];
  return (
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter>
        <MessageTimeline
          canLoadOlder={false}
          currentActorId="human-1"
          loadingOlder={false}
          messages={messages}
          runStatuses={interactions.runStatuses}
          mentionableActorIds={new Set(messages.map((item) => item.author.id))}
          onCancel={vi.fn()}
          onCardDecision={vi.fn()}
          onCloseLinkedSource={vi.fn()}
          onOpenArtifact={interactions.onOpenArtifact ?? vi.fn()}
          onOpenMessageFile={interactions.onOpenMessageFile ?? vi.fn()}
          onOpenProfile={vi.fn()}
          onOpenThread={vi.fn()}
          {...interactions}
          onRetry={vi.fn()}
          pendingMessages={[]}
          presentations={interactions.presentations ?? {}}
          tenantId="tenant-1"
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

/** Lets the status line pass its minimum show and placeholder hold times. */
function passLineHolds() {
  act(() => {
    vi.advanceTimersByTime(
      AGENT_STATUS_LINE_TIMING.minShowMs + AGENT_STATUS_LINE_TIMING.tickMs,
    );
  });
}

function shownStatus() {
  return screen
    .getByRole("button", { name: /^Open Agents? (working|status) activity$/ })
    .getAttribute("title");
}

function stopButton(name: string) {
  return screen.getByRole("button", { name });
}

function runStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
    created_at: "2026-08-14T00:00:00Z",
    id: "run-status-1",
    run_id: overrides.id ?? "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    status: "active",
    updated_at: "2026-08-14T00:00:01Z",
    ...overrides,
  };
}

function ordinaryAgentMessage(): TeamHubMessage {
  const message = roomCreationCardMessage();
  delete message.card;
  message.raw_message = "An ordinary Agent answer";
  message.segments = [{ type: "text", content: message.raw_message }];
  return message;
}

function ordinaryHumanMessage(): TeamHubMessage {
  const message = ordinaryAgentMessage();
  message.author = {
    display_name: "Alice",
    id: "human-1",
    kind: "human",
    tenant_id: "tenant-1",
  };
  message.raw_message = "Please handle this here";
  message.segments = [{ type: "text", content: message.raw_message }];
  message.id = "message-human-1";
  return message;
}

function messageRow(message: TeamHubMessage): HTMLElement {
  const row = screen
    .getAllByRole("article")
    .find((candidate) => candidate.dataset.messageId === message.id);
  expect(row).toBeDefined();
  return row!;
}

function runtimeStatusRecord(
  eventOrdinal: string,
  status: "queued" | "working" | "thinking",
  title?: string,
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      status,
      ...(title === undefined ? {} : { title }),
      type: "status.changed",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function inputBlock(input: Record<string, unknown>) {
  return [
    { label: "Input", format: "json" as const, content: JSON.stringify(input) },
  ];
}

function runtimeActivityStartedRecord(
  eventOrdinal: string,
  activityId: string,
  kind: Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "activity.started" }
  >["kind"],
  title: string,
  segmentId = "segment-1",
  content?: NonNullable<
    Extract<
      TeamHubRuntimePresentationEventRecord["event"],
      { type: "activity.started" }
    >["content"]
  >,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      activity_id: activityId,
      ...(content === undefined ? {} : { content }),
      kind,
      title,
      type: "activity.started",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function runtimeActivityUpdatedRecord(
  eventOrdinal: string,
  activityId: string,
  detail: string,
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      activity_id: activityId,
      detail,
      type: "activity.updated",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function runtimeActivityFinishedRecord(
  eventOrdinal: string,
  activityId: string,
  outcome: Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "activity.finished" }
  >["outcome"],
  segmentId = "segment-1",
  content?: NonNullable<
    Extract<
      TeamHubRuntimePresentationEventRecord["event"],
      { type: "activity.finished" }
    >["content"]
  >,
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      activity_id: activityId,
      ...(content === undefined ? {} : { content }),
      outcome,
      type: "activity.finished",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function runtimeOutputRecord(
  eventOrdinal: string,
  messageId: string,
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      output_id: messageId,
      output_kind: "message",
      surface: "room_timeline",
      type: "presentation.output_created",
    },
    event_ordinal: eventOrdinal,
    message_id: messageId,
    segment_id: segmentId,
  };
}

function runtimeMessageOutputRecord(
  eventOrdinal: string,
  outputId: string,
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      output_id: outputId,
      output_kind: "message",
      surface: "room_timeline",
      type: "presentation.output_created",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function runtimeTerminalStatusRecord(
  eventOrdinal: string,
  outcome: "canceled" | "completed" | "failed",
  segmentId = "segment-1",
): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      outcome,
      status: "stopped",
      type: "status.changed",
    },
    event_ordinal: eventOrdinal,
    segment_id: segmentId,
  };
}

function roomCreationCardMessage(): TeamHubMessage {
  const author = {
    display_name: "Codex",
    id: "agent-1",
    kind: "agent" as const,
    tenant_id: "tenant-1",
  };
  const fallback = "Fallback: Room creation requested";
  return {
    attachments: [],
    author,
    card: {
      card_type: "personal_notice",
      decision_id: "coordination-42",
      status: "pending",
      decision_owner: { display_name: "Alice", id: "human-1", kind: "human" },
      intent: "decision_requested",
      kind: "room_creation",
      requester: { display_name: "Codex", id: "agent-1", kind: "agent" },
      title: "Request to create a collaboration room",
      room_creation: {
        initial_message_segments: [
          { content: "Start the incident review.", type: "text" },
        ],
        member_ids: ["agent-1", "human-1"],
        name: "incident-review",
        origin_room_id: "room-1",
      },
      version: 1,
    },
    created_at: "2026-07-30T08:00:00Z",
    id: "message-card-1",
    message_kind: "conversation",
    raw_message: fallback,
    room_id: "room-1",
    segments: [{ content: fallback, type: "text" as const }],
    tenant_id: "tenant-1",
  };
}

function unknownCardMessage(): TeamHubMessage {
  return {
    ...roomCreationCardMessage(),
    card: {
      card_type: "future_card",
      intent: "future_intent",
      version: 1,
    },
    raw_message: "Fallback: future card",
    segments: [{ content: "Fallback: future card", type: "text" }],
  } as unknown as TeamHubMessage;
}

function readDocumentVersion(client: TeamHubClient, documentVersionId: string) {
  return teamHubData(
    client.api.GET("/v0/document-versions/{documentVersionId}", {
      params: { path: { documentVersionId } },
    }),
  );
}

describe("Runtime timeline projection reuse", () => {
  it("re-projects only the Run whose status or events changed", () => {
    const first = runStatus({ id: "run-status-1" });
    const second = runStatus({
      agent: { display_name: "Claude", id: "agent-2", kind: "agent" },
      id: "run-status-2",
    });
    const firstEvents = [runtimeStatusRecord("1", "working", "Reading")];
    const secondEvents = [runtimeStatusRecord("1", "thinking")];
    const cache = new Map();
    const [firstView, secondView] = buildRuntimeTimelineViews({
      cache,
      runStatuses: [first, second],
      runtimePresentationEventsByRunStatusId: {
        "run-status-1": firstEvents,
        "run-status-2": secondEvents,
      },
      t: translate,
    });

    const next = buildRuntimeTimelineViews({
      cache,
      runStatuses: [first, second],
      runtimePresentationEventsByRunStatusId: {
        "run-status-1": firstEvents,
        "run-status-2": [
          ...secondEvents,
          runtimeStatusRecord("2", "working", "Writing"),
        ],
      },
      t: translate,
    });
    expect(next).toHaveLength(2);
    expect(next[0]).toBe(firstView);
    expect(next[1]).not.toBe(secondView);

    const revised = buildRuntimeTimelineViews({
      cache,
      runStatuses: [{ ...first, revision: 2 }],
      runtimePresentationEventsByRunStatusId: { "run-status-1": firstEvents },
      t: translate,
    });
    expect(revised[0]).not.toBe(firstView);
    // A Run that leaves the list leaves the cache too.
    expect([...cache.keys()]).toEqual(["run-status-1"]);
  });

  it("renders Loading local model with live shimmer while queued in loading_local_model stage", () => {
    const status = runStatus({
      id: "run-loading-1",
      visibility_kind: "starting",
      queue_ahead: 0,
    });
    const loadingEvent: TeamHubRuntimePresentationEventRecord = {
      event: {
        stage: "loading_local_model",
        status: "queued",
        type: "status.changed",
      },
      event_ordinal: "1",
      segment_id: "segment-1",
    };
    const [view] = buildRuntimeTimelineViews({
      cache: new Map(),
      runStatuses: [status],
      runtimePresentationEventsByRunStatusId: {
        "run-loading-1": [loadingEvent],
      },
      t: translate,
    });
    expect(view?.line).toEqual({
      indicator: "clock",
      phase: true,
      transient: "fallback",
      text: "Loading local model…",
      tone: "live",
    });
  });
});

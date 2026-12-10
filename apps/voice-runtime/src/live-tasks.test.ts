import { describe, expect, it } from "vitest";

import { TaskTracker } from "./live-tasks.js";

type State =
  | "pending"
  | "working"
  | "waiting_for_approval"
  | "reported"
  | "failed"
  | "canceled";

const task = (state: State, replies: string[] = [], started = true) => ({
  task_id: "t1",
  started_in_this_call: started,
  goal: "Compare prices",
  surface: "web" as const,
  state,
  replies: replies.map((text, index) => ({ message_id: `r${index}`, text })),
});

describe("TaskTracker", () => {
  it("tells each new report once, as soon as the task reports", () => {
    const tracker = new TaskTracker();
    tracker.started("t1");
    expect(tracker.active).toBe(true);
    expect(tracker.apply([task("working")]).updates).toEqual([]);
    const reported = tracker.apply([
      {
        ...task("reported", ["Sony at 1899 is the best fit"]),
        work_item_id: "work_123",
      },
    ]);
    expect(reported.notes.map((note) => note.replies)).toEqual([
      ["Sony at 1899 is the best fit"],
    ]);
    expect(reported.updates).toMatchObject([
      {
        taskId: "t1",
        workItemId: "work_123",
        kind: "report",
        replies: ["Sony at 1899 is the best fit"],
      },
    ]);
    expect(tracker.active).toBe(false);
    expect(
      tracker.apply([task("reported", ["Sony at 1899 is the best fit"])])
        .updates,
    ).toEqual([]);
  });

  it("tells a report that asks the user, and the next one after the answer", () => {
    const tracker = new TaskTracker();
    tracker.started("t1");
    expect(
      tracker.apply([
        task("reported", ["JD needs a new login: scan the QR code"]),
      ]).updates,
    ).toMatchObject([
      { kind: "report", replies: ["JD needs a new login: scan the QR code"] },
    ]);
    tracker.started("t1");
    expect(
      tracker.apply([
        task("working", ["JD needs a new login: scan the QR code"]),
      ]).updates,
    ).toEqual([]);
    expect(
      tracker.apply([
        task("reported", [
          "JD needs a new login: scan the QR code",
          "Order placed",
        ]),
      ]).updates,
    ).toMatchObject([{ kind: "report", replies: ["Order placed"] }]);
  });

  it("tells an approval wait once and a failure with its reason", () => {
    const tracker = new TaskTracker();
    tracker.started("t1");
    expect(tracker.apply([task("waiting_for_approval")]).updates).toMatchObject(
      [{ kind: "approval" }],
    );
    expect(tracker.apply([task("waiting_for_approval")]).updates).toEqual([]);
    expect(
      tracker.apply([task("failed", ["File not found"])]).updates,
    ).toMatchObject([{ kind: "failed", replies: ["File not found"] }]);
  });

  it("keeps reports from earlier calls as context and tells only approval waits", () => {
    const tracker = new TaskTracker();
    const earlier = tracker.apply([
      {
        ...task("reported", ["The report is written"], false),
        replies: [
          {
            message_id: "r0",
            text: "The report is written",
            delivered: false,
          },
        ],
      },
      { ...task("waiting_for_approval", [], false), task_id: "t2" },
    ]);
    expect(earlier.notes.map((note) => note.taskId)).toEqual(["t1"]);
    expect(earlier.updates).toMatchObject([{ taskId: "t2", kind: "approval" }]);
    const later = tracker.apply([
      {
        ...task(
          "reported",
          ["The report is written", "Added one more page"],
          false,
        ),
        replies: [
          {
            message_id: "r0",
            text: "The report is written",
            delivered: false,
          },
          {
            message_id: "r1",
            text: "Added one more page",
            delivered: false,
          },
        ],
      },
      { ...task("reported", ["The weekly report is sent"]), task_id: "t3" },
    ]);
    expect(later.updates.map((update) => update.taskId)).toEqual(["t1", "t3"]);
  });

  it("still tells this call's report after the worker restarts", () => {
    const restarted = new TaskTracker();
    expect(
      restarted.apply([task("reported", ["Sony at 1899 is the best fit"])])
        .updates,
    ).toMatchObject([{ taskId: "t1", kind: "report" }]);
  });

  it("still tells waiting_for_approval and failed on first snapshot after worker restart", () => {
    const restartedApproval = new TaskTracker();
    expect(
      restartedApproval.apply([task("waiting_for_approval")]).updates,
    ).toMatchObject([{ taskId: "t1", kind: "approval" }]);
    expect(
      restartedApproval.apply([task("waiting_for_approval")]).updates,
    ).toEqual([]);

    const restartedFailed = new TaskTracker();
    expect(
      restartedFailed.apply([task("failed", ["Browser crashed"])]).updates,
    ).toMatchObject([
      { taskId: "t1", kind: "failed", replies: ["Browser crashed"] },
    ]);
    expect(
      restartedFailed.apply([task("failed", ["Browser crashed"])]).updates,
    ).toEqual([]);
  });

  it("announces a report observed while working once the task transitions to reported", () => {
    const tracker = new TaskTracker();
    tracker.started("t1");
    // Report message lands in snapshot before task status flips from working -> reported.
    expect(
      tracker.apply([task("working", ["Draft ready to share"])]).updates,
    ).toEqual([]);
    // Once state flips to reported, the previously observed but unannounced report MUST be announced.
    expect(
      tracker.apply([task("reported", ["Draft ready to share"])]).updates,
    ).toMatchObject([
      { taskId: "t1", kind: "report", replies: ["Draft ready to share"] },
    ]);
    // Subsequent identical snapshot does not re-announce.
    expect(
      tracker.apply([task("reported", ["Draft ready to share"])]).updates,
    ).toEqual([]);
  });

  it("does not re-announce replies already marked delivered on restart", () => {
    const restarted = new TaskTracker();
    const res = restarted.apply([
      {
        ...task("reported", ["Already delivered"]),
        replies: [
          {
            message_id: "r0",
            text: "Already delivered",
            delivered: true,
          },
        ],
      },
    ]);
    expect(res.updates).toEqual([]);
    expect(res.notes.map((n) => n.replies)).toEqual([["Already delivered"]]);
  });

  it("tells an urgent app event once", () => {
    const tracker = new TaskTracker();
    const alert = { alert_id: "a1", text: "Lisa asks about the quote" };
    expect(tracker.apply([], [alert]).updates).toMatchObject([
      { kind: "alert", replies: ["Lisa asks about the quote"] },
    ]);
    expect(tracker.apply([], [alert]).updates).toEqual([]);
  });
});

describe("Room reports", () => {
  it("keeps two Rooms separate and emits each report once", () => {
    const tracker = new TaskTracker();
    const first = {
      message_id: "message_one",
      state: "waiting_for_user" as const,
      handoff_id: "handoff_one",
      room_id: "room_one",
      room_name: "Travel",
      text: "What is the budget?",
    };
    const second = {
      ...first,
      message_id: "message_two",
      handoff_id: "handoff_two",
      room_id: "room_two",
      room_name: "Finance",
    };
    const received = tracker.apply([], [], [first, second]);
    expect(received.updates).toMatchObject([
      { kind: "room", roomReport: first },
      { kind: "room", roomReport: second },
    ]);
    expect(received.notes).toEqual(received.updates);
    expect(tracker.apply([], [], [first, second])).toEqual({
      notes: [],
      updates: [],
    });
    const followup = {
      ...first,
      message_id: "message_three",
      text: "Booked within budget.",
    };
    expect(tracker.apply([], [], [followup]).updates).toMatchObject([
      { roomReport: followup },
    ]);
  });
});

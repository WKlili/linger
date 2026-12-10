import type {
  VoiceLiveAlert,
  VoiceLiveTask,
  VoiceLiveRoomReport,
} from "./live-client.js";

export interface TaskUpdate {
  taskId: string;
  /** Stable Room navigation ID. The model uses the short taskId handle. */
  workItemId?: string;
  goal: string;
  /**
   * report is a task's report to the live voice as its coordinator (a
   * result, or what it needs from the user); failed ends the work; approval
   * waits for a card in the chat.
   */
  kind: "report" | "failed" | "approval" | "alert" | "browser" | "room";
  roomReport?: VoiceLiveRoomReport;
  /** What to tell, full text: the reports or the failure. */
  replies: string[];
}

interface Tracked {
  /** Latest task state observed from TeamHub polling. */
  observedState: VoiceLiveTask["state"];
  /** Whether the current waiting_for_approval gate has been announced. */
  announcedApproval: boolean;
  /** Whether the current failure state has been announced. */
  announcedFailed: boolean;
  /** Report message IDs observed and emitted as context notes. */
  observedReports: Set<string>;
  /** Report message IDs already announced aloud during this call. */
  announcedReports: Set<string>;
  /** Report message IDs confirmed delivered by TeamHub (`delivered: true`). */
  acknowledgedReports: Set<string>;
}

/**
 * Turns successive task lists into what to say. The live voice coordinates
 * each task as a Meta does: every new report is returned once as a note, so
 * the live model can answer follow-ups from it, and told at once, for the
 * live model to judge whether it is a result or a question for the user.
 * Tasks from earlier calls are notes only, unless they wait for an approval.
 *
 * Observed, announced, and acknowledged states are tracked separately so:
 * - a restarted worker still announces this call's `waiting_for_approval` and
 *   `failed` states on its first snapshot;
 * - a report first observed while the task is still `working` is still
 *   announced once the task transitions to `reported`.
 */
export class TaskTracker {
  private readonly tasks = new Map<string, Tracked>();
  readonly #roomReports = new Set<string>();
  private readonly alerts = new Set<string>();

  /** Whether any task may still produce something to say. */
  get active() {
    for (const task of this.tasks.values())
      if (
        task.observedState === "pending" ||
        task.observedState === "working" ||
        task.observedState === "waiting_for_approval"
      )
        return true;
    return false;
  }

  /** A task was just started or answered in this call. */
  started(taskId: string) {
    const task = this.tasks.get(taskId);
    if (task) {
      task.observedState = "pending";
      task.announcedApproval = false;
      task.announcedFailed = false;
    } else {
      this.tasks.set(taskId, {
        observedState: "pending",
        announcedApproval: false,
        announcedFailed: false,
        observedReports: new Set(),
        announcedReports: new Set(),
        acknowledgedReports: new Set(),
      });
    }
  }

  /**
   * New notes (every unseen report) and updates to say, in task order. An
   * event from the user's apps worth telling now is said once.
   */
  apply(
    list: VoiceLiveTask[],
    alerts: VoiceLiveAlert[] = [],
    roomReports: VoiceLiveRoomReport[] = [],
  ): { notes: TaskUpdate[]; updates: TaskUpdate[] } {
    const notes: TaskUpdate[] = [];
    const updates: TaskUpdate[] = [];
    for (const alert of alerts) {
      if (this.alerts.has(alert.alert_id)) continue;
      this.alerts.add(alert.alert_id);
      const update: TaskUpdate = {
        taskId: alert.alert_id,
        goal: "",
        kind: "alert",
        replies: [alert.text],
      };
      notes.push(update);
      updates.push(update);
    }
    for (const report of roomReports) {
      if (this.#roomReports.has(report.message_id)) continue;
      this.#roomReports.add(report.message_id);
      const update: TaskUpdate = {
        taskId: report.message_id,
        goal: report.room_name,
        kind: "room",
        replies: [report.text],
        roomReport: report,
      };
      notes.push(update);
      updates.push(update);
    }
    for (const task of list) {
      let tracked = this.tasks.get(task.task_id);
      // Work from before this call is silent background context, not news to
      // announce on open or greeting (except open approvals). A restarted worker
      // still announces this call's own reports, approvals, and failures
      // (`started_in_this_call`), and any new report that arrives later during
      // this call still triggers once tracked.
      const earlier = !tracked && !task.started_in_this_call;
      if (!tracked) {
        tracked = {
          observedState: task.state,
          announcedApproval: false,
          announcedFailed: earlier,
          observedReports: new Set(),
          announcedReports: new Set(),
          acknowledgedReports: new Set(),
        };
        this.tasks.set(task.task_id, tracked);
      } else if (tracked.observedState !== task.state) {
        if (task.state !== "waiting_for_approval")
          tracked.announcedApproval = false;
        if (task.state !== "failed") tracked.announcedFailed = false;
      }
      const base = {
        taskId: task.task_id,
        workItemId: task.work_item_id,
        goal: task.goal,
      };
      for (const reply of task.replies) {
        if (reply.delivered === true) {
          tracked.acknowledgedReports.add(reply.message_id);
          tracked.announcedReports.add(reply.message_id);
        }
      }
      const unobserved = task.replies.filter(
        (reply) => !tracked.observedReports.has(reply.message_id),
      );
      for (const reply of unobserved) {
        tracked.observedReports.add(reply.message_id);
        if (earlier) tracked.announcedReports.add(reply.message_id);
      }
      const noteReplies = unobserved.map((reply) => reply.text);
      if (noteReplies.length)
        notes.push({ ...base, kind: "report", replies: noteReplies });
      tracked.observedState = task.state;
      if (task.state === "waiting_for_approval") {
        if (!tracked.announcedApproval) {
          tracked.announcedApproval = true;
          updates.push({ ...base, kind: "approval", replies: [] });
        }
        continue;
      }
      if (earlier) continue;
      if (task.state === "reported") {
        const unannounced = task.replies.filter(
          (reply) =>
            !tracked.announcedReports.has(reply.message_id) &&
            !tracked.acknowledgedReports.has(reply.message_id) &&
            reply.delivered !== true,
        );
        if (unannounced.length) {
          for (const reply of unannounced)
            tracked.announcedReports.add(reply.message_id);
          updates.push({
            ...base,
            kind: "report",
            replies: unannounced.map((reply) => reply.text),
          });
        }
      } else if (task.state === "failed" && !tracked.announcedFailed) {
        tracked.announcedFailed = true;
        const latest = task.replies.at(-1)?.text;
        updates.push({
          ...base,
          kind: "failed",
          replies: latest ? [latest] : [],
        });
      }
    }
    return { notes, updates };
  }
}

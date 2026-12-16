package jobs

import "github.com/riverqueue/river"

// DecisionRunArgs runs an approved decision, or hands off a decision that
// ended, after the decision commits. A run waits on other systems, and waking
// a delegated Task locks the Task, which the decision transaction must not do
// after it has locked the Room. Decisions end in more than one package (a
// Document access request ends its cards), so the job lives here; typedcard
// registers its worker.
type DecisionRunArgs struct {
	DecisionID string `json:"decision_id"`
}

// Kind names the job.
func (DecisionRunArgs) Kind() string { return "decision.run" }

// InsertOpts retries the job; the claim applies the executor's Rerun to a run
// that stopped midway. A Human who approves waits for the run, so it stays off
// the external queue, where imports and listener polls hold slots for minutes.
func (DecisionRunArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: QueueDefault, MaxAttempts: 5}
}

// StoppedRunApprovalsArgs expires pending connector_write confirmation cards
// created by a Room Run that was explicitly stopped by a Human, refreshing the
// Room cards without waking the stopped Run.
type StoppedRunApprovalsArgs struct {
	RunID string `json:"run_id"`
}

// Kind names the job.
func (StoppedRunApprovalsArgs) Kind() string { return "room_run.expire_stopped_approvals" }

// InsertOpts keeps one unfinished cleanup per stopped Run.
func (StoppedRunApprovalsArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: QueueDefault, MaxAttempts: 5, UniqueOpts: UniqueUnfinished}
}

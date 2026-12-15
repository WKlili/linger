package voicelive

import (
	"encoding/json"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Business tools TeamHub executes with the session Human's authority. Voice
// Runtime adds the browser-side read_page, page_action and end_voice_mode tools.
const (
	ToolSearchMeetings   = "search_meetings"
	ToolSearchMessages   = "search_messages"
	ToolFindRooms        = "find_rooms"
	ToolListWorkItems    = "list_work_items"
	ToolSearchDocuments  = "search_documents"
	ToolSendMessage      = "send_message"
	ToolAppendPocketNote = "append_pocket_note"
	ToolRecallMemory     = "recall_memory"
	ToolReadPocketNotes  = "read_pocket_notes"
	ToolDeletePocketNote = "delete_pocket_note"
	ToolCreateRoom       = "create_room"
	ToolHandOffToRoom    = "hand_off_to_room"
	ToolAddRoomMembers   = "add_room_members"
	ToolReadDocument     = "read_document"
	ToolCheckReminders   = "check_reminders"
)

// MaxDocumentRunes bounds the Document text read to the live model.
const MaxDocumentRunes = 3000

// ReadDocumentArguments selects an authorized document and optional text query.
type ReadDocumentArguments struct {
	DocumentID string `json:"document_id"`
	Query      string `json:"query"`
}

// Tool is a provider-independent tool schema served to Voice Runtime.
type Tool struct {
	Name        string
	Description string
	Parameters  map[string]any
}

func objectSchema(required []string, properties map[string]any) map[string]any {
	// The realtime model refuses the whole session for a null required list.
	if required == nil {
		required = []string{}
	}
	return map[string]any{"type": "object", "properties": properties, "required": required}
}

func stringProperty(description string) map[string]any {
	return map[string]any{"type": "string", "description": description}
}

// Tools contains the business tools executed with the session Human’s authority.
var Tools = append([]Tool{
	{
		Name:        ToolSearchMessages,
		Description: "Read recent chat messages or search message text. Searches the current Room by default; omit query (or pass an empty query) to read recent messages from before this call in this Room, pass room_id for another accessible Room, or set all_rooms=true with a query to search every Room the user is in. Attached notes and transcript text live on the recording.",
		Parameters: objectSchema([]string{}, map[string]any{
			"query":     stringProperty("Optional keywords to search for; omit or leave empty to list recent messages in this Room or room_id"),
			"room_id":   stringProperty("Optional accessible Room ID from find_rooms"),
			"all_rooms": map[string]any{"type": "boolean", "description": "Whether to search all Rooms"},
		}),
	},
	{
		Name:        ToolSearchMeetings,
		Description: "Find recorded meetings newest first, with Quick Notes and references to the same meeting's published Wiki summary and transcript when available. An empty call lists recent recordings in this room. For an overview use the first available text: Quick Notes (notes), wiki_summary, then transcript_excerpt. The newest match includes the best available body. When a source lacks the answer, read only the next available source, one at a time. Use the document IDs when needed. Set exact_words only if the user explicitly requests verbatim wording. The audio attachment has no readable text. A missing name in the notes does not exclude a meeting.",
		Parameters: objectSchema(nil, map[string]any{
			"topic":       stringProperty("Optional word or phrase in the notes or Wiki summary"),
			"overview":    map[string]any{"type": "string", "enum": []string{"single", "latest"}, "description": "Set only when the entire request is a brief overview of one meeting, optionally with its time or duration. Use latest only when the user specifically asks for the newest match. Omit for detailed questions, quotes, comparisons, or follow-up actions."},
			"exact_words": map[string]any{"type": "boolean", "description": "True only for an explicit request to quote what someone said. Omit when asking for facts, decisions or an overview."},
			"event_from":  stringProperty("Optional first recording date, YYYY-MM-DD"),
			"event_to":    stringProperty("Optional last recording date, YYYY-MM-DD"),
			"room_id":     stringProperty("Optional accessible room from find_rooms; defaults to the call's room"),
		}),
	},
	{
		Name:        ToolFindRooms,
		Description: "Find a Room or direct-chat contact the user belongs to by name and return its room_id, used to message another Room or person.",
		Parameters: objectSchema([]string{"query"}, map[string]any{
			"query": stringProperty("Part of the Room or contact name"),
		}),
	},
	{
		Name:        ToolListWorkItems,
		Description: "List the recent tasks and items the user can see, with their states. state is where an item stands (open, in_progress, resolved), not whether work runs now: execution_status says that (running; waiting_for_approval; idle, nothing runs and it waits for someone; failed; canceled). Say work is under way only when execution_status is running.",
		Parameters: objectSchema([]string{}, map[string]any{
			"state": map[string]any{"type": "string", "enum": []string{"open", "in_progress", "resolved"}, "description": "Optional: only this state"},
		}),
	},
	{
		Name: ToolCheckReminders,
		Description: "Read the user's own open tracked items: to-dos, meetings, things waiting on someone's reply, and so on. " +
			"Call it when the user asks what needs their attention, what to remind them of, or what is on today. It returns items (content, kind, and due when timed); an empty list means nothing needs attention right now. " +
			"Mention the most important few in a sentence or two instead of reading them all; if the user has an opinion about one (too late, no reminder needed, should have told me directly), just respond to it.",
		Parameters: objectSchema([]string{}, map[string]any{}),
	},
	{
		Name: ToolReadDocument,
		Description: "Read the body of a document or of a file in the chat (including canvases, such as an email draft the Agent wrote, and files someone uploaded or a task delivered, such as report.md). Call it when the user wants you to read, look at or explain what a document, file or draft says; never open the page to read the body. " +
			"With no arguments it reads the document or file most recently shared in the current room (such as a freshly delivered report); fill document_id when known (search_documents results include it), or query with the file or document name. " +
			"It returns title and text (up to 3000 characters; truncated=true means there is more); the canvas: lines at the top of a canvas are fields such as recipient and subject. Summarize the key points when reading, and read sentence by sentence only when asked. " +
			"images lists the image file names in the document: you cannot see image content, so only say how many there are and their names; when the user wants an image described, judged or changed, start a task for it with start_task. " +
			"audio_has_no_text means the audio file has no text body; for a meeting, use search_meetings. text_pending=true means the document body is not ready yet; use another available source before retrying; document_not_found means it was not found or the user may not view it.",
		Parameters: objectSchema([]string{}, map[string]any{
			"document_id": stringProperty("Optional document ID; omit both fields to read the most recently shared document in this room"),
			"query":       stringProperty("Optional part of the document name"),
		}),
	},
	{
		Name:        ToolSearchDocuments,
		Description: "Search documents and canvases shared in rooms by keyword and return titles and snippets. It does not search the Wiki, knowledge base or memory: when the user asks about the Wiki, knowledge base, memory, daily or weekly reports, project pages or someone's page, use recall_memory.",
		Parameters: objectSchema([]string{"query"}, map[string]any{
			"query": stringProperty("Keywords to search for"),
		}),
	},
	{
		Name: ToolSendMessage,
		Description: "Send a message as the user in a room of this app. To speak as yourself, coordinate Agents or follow the discussion, use hand_off_to_room. Without room_id it goes to the room this call belongs to (not the room open on the page); to message another Room or person here, get its room_id with find_rooms first. It cannot post outside this app: Slack is send_slack; new mail is open_email_canvas; email replies, Feishu chat and WeChat use start_task. " +
			"It posts the user's own words as the user; never use it to share a task's result, report or files: the Agent posts those in the chat with their files by itself. " +
			"This is a write: first call without confirmed, read back the room name and content from the returned summary and ask the user to confirm, and after they agree call again with the same room_id and text and confirmed=true. " +
			"Setting confirmed=true without first getting a summary returns needs_confirmation again and sends nothing. If the room is wrong, go through it again with another room_id.",
		Parameters: objectSchema([]string{"text", "confirmed"}, map[string]any{
			"text":      stringProperty("Message body"),
			"room_id":   stringProperty("Optional target Room ID from find_rooms; omit for this call's room"),
			"confirmed": map[string]any{"type": "boolean", "description": "Whether the user has confirmed out loud"},
		}),
	},
	{
		Name: ToolAppendPocketNote,
		Description: "Append a note to the end of the user's own Pocket Notes page for today, for requests to note something down or add it to Pocket Notes. " +
			"It only writes text and sets no alarm: a reminder at a set time is create_routine, and a note is never called a reminder. " +
			"When the user lists several things in a row (note this … and also …), merge them into one note and call once. " +
			"Runs right away when the user asks; no separate confirmation round is needed; it is noted only when the result is appended.",
		Parameters: objectSchema([]string{"text"}, map[string]any{
			"text": stringProperty("What to note, in the user's meaning, as one sentence or a few short lines"),
			"time": stringProperty("Optional time phrase kept as the user said it, such as “8 tonight”, not converted to a date format; it is written at the start of the note"),
		}),
	},
	{
		Name: ToolCreateRoom,
		Description: "Create a collaboration Room (group chat) as the user, who becomes its owner. Call it right away when the user asks to create a group, a new room or a project group; no separate confirmation round is needed. " +
			"name is required: if the user did not give one, ask what to call it; never make one up. members is optional: fill in the colleagues or Agents to add, as the user called them; if none were mentioned, leave it empty and do not ask. " +
			"It is created only when the result is created, after which you may ask whether to open it. " +
			"On room_name_taken, use find_rooms to locate the existing room if the user meant to add members there; ask for a different name only if they want a new room; on member_not_found or member_ambiguous, ask which person was meant using candidates; never guess.",
		Parameters: objectSchema([]string{"name"}, map[string]any{
			"name":        stringProperty("Room name as the user said it, at most 120 characters"),
			"description": stringProperty("Optional room description, only when the user said what it is for"),
			"members": map[string]any{
				"type": "array", "maxItems": MaxRoomMembers,
				"items":       map[string]any{"type": "string"},
				"description": "Optional names of people or Agents to add; the user and the call's Agent join automatically",
			},
		}),
	},
	{
		Name:        ToolHandOffToRoom,
		Description: "From the private chat with the user's AnotherMe, ask yourself in another group Room to speak, mention the relevant Agents, and follow the discussion. Use this for Room coordination; create_room and add_room_members stay direct tools. Both the user and you must be members of the target Room; if you are missing, add yourself with add_room_members. Only include the user's instruction and background they want shared. Call it right away when the user asks to pass a request or reply to that Room; no separate confirmation round is needed. Accepted means handed off, not finished. Questions and results arrive as Room reports; pass the user's answer with the same room_id and handoff_id. Use search_messages to read recent discussion when asked. Never use start_task to create a Room or speak in one.",
		Parameters: objectSchema([]string{"room_id", "instruction"}, map[string]any{
			"room_id":     stringProperty("Target group Room ID from find_rooms or create_room"),
			"instruction": stringProperty("Self-contained request, at most 8000 characters; share only relevant authorized context"),
			"handoff_id":  stringProperty("Existing handoff ID when answering a Room report or continuing that request"),
		}),
	},
	{
		Name: ToolAddRoomMembers,
		Description: "Add existing people or Agents to an existing group room as the user. Adding Agents runs right away; adding another person grants them the room's history and returns needs_confirmation first, so ask and call again with confirmed=true after the user agrees. Use the room_id from create_room or find_rooms and actor_ids from context or create_agent. When only names are known, pass them in members; clarify ambiguous matches. " +
			"Report membership only after status=updated.",
		Parameters: objectSchema([]string{"room_id"}, map[string]any{
			"room_id":   stringProperty("Existing target group Room ID"),
			"members":   map[string]any{"type": "array", "maxItems": MaxRoomMembers, "items": map[string]any{"type": "string"}, "description": "Spoken member names when their Actor IDs are unknown"},
			"actor_ids": map[string]any{"type": "array", "minItems": 1, "maxItems": MaxRoomMembers, "items": map[string]any{"type": "string"}, "description": "Existing Actor IDs to admit"},
			"confirmed": map[string]any{"type": "boolean", "description": "When adding another person: whether the user confirmed out loud after needs_confirmation"},
		}),
	},
	{
		Name: ToolReadPocketNotes,
		Description: "Read the user's own Pocket Notes, one page per local calendar day. " +
			"Call it when the user asks what is in their Pocket Notes or what they noted yesterday, today or last week; do not use recall_memory or search_documents instead. " +
			"date_from and date_to are local YYYY-MM-DD dates, resolving today and yesterday against the current local date the system gives; without them it returns the last 7 days. " +
			"Each page in the result has date and relative (today, yesterday, day_before); say which day something was noted only by date, and never present yesterday's notes as today's.",
		Parameters: objectSchema([]string{}, map[string]any{
			"date_from": stringProperty("Optional start local date YYYY-MM-DD"),
			"date_to":   stringProperty("Optional end local date YYYY-MM-DD (inclusive)"),
		}),
	},
	{
		Name: ToolDeletePocketNote,
		Description: "Delete a whole past day's page of the user's own Pocket Notes, for tidying requests like deleting yesterday's Pocket Notes or the page of October 3. " +
			"Only days before today can be deleted, never today's page; do not call it when the user only wants to change today's content. date is a local YYYY-MM-DD date, resolving yesterday and the day before against the current local date the system gives. " +
			"This is a write: first call without confirmed, read back which day it is and what was noted from the returned summary and ask the user to confirm, and after they agree call again with the same date and confirmed=true; it is deleted only when the result is deleted. " +
			"On not_found, say there were no notes that day; on today_not_deletable, say today's page cannot be deleted.",
		Parameters: objectSchema([]string{"date", "confirmed"}, map[string]any{
			"date":      stringProperty("Local date YYYY-MM-DD to delete, earlier than today"),
			"confirmed": map[string]any{"type": "boolean", "description": "Whether the user has confirmed out loud"},
		}),
	},
	{
		Name: ToolRecallMemory,
		Description: "Look up the user's own personal memory and Wiki (knowledge base), covering meeting notes, contacts, project pages and daily or weekly reports (overviews, decisions, to-dos) as well as the original chats, meetings and documents (details, exact words). " +
			"Use it when the user asks what is in their Wiki, knowledge base, memory or weekly reports, or about someone's page; never open the Wiki on the page to browse it, and never use search_documents for this. " +
			"Use it for missing facts about the user's past. Use the supplied conversation, notes and prior tool results when they already establish the answer. " +
			"Do not copy the user's sentence into query: write “key person/project/event + what is asked”, such as “<person> follow-ups” or “Q3 budget decision”, in the user's language. " +
			"For two people or two things, look each up separately. Only fill event_from/event_to when the question names a time (last week, early September, today, just now; set both to today's date for today or just now); never for something said before or the latest status. " +
			"When status is weak or empty, look up once more with different words (only the name, a synonym or the project name); if still missing, check the relevant original source. Report what that search covered. A weak result is only a lead: never present it as the answer. memory_unavailable means the user's memory cannot be searched right now: say so in a sentence. " +
			"When the dates include today, the result's today holds today's Pocket Notes not yet in memory (pocket_note) and today's messages in the user's rooms (messages, oldest first); answer from it, even when the memory part is memory_unavailable.",
		Parameters: objectSchema([]string{"query"}, map[string]any{
			"query":      stringProperty("The question to recall, in the user's meaning, keeping any time phrase"),
			"event_from": stringProperty("Optional start date YYYY-MM-DD the question is about"),
			"event_to":   stringProperty("Optional end date YYYY-MM-DD the question is about"),
		}),
	},
	EmailCanvasTool,
	EditEmailCanvasTool,
	AttachEmailFileTool,
	AgentTool,
}, slices.Concat(DocumentTools, RoutineTools, taskTools, []Tool{approvalTool})...)

// SearchArguments selects a query and its Room search scope.
type SearchArguments struct {
	Query    string `json:"query"`
	AllRooms bool   `json:"all_rooms"`
	RoomID   string `json:"room_id"`
}

// ListWorkItemsArguments filters the user’s visible Work Items by state.
type ListWorkItemsArguments struct {
	State string `json:"state"`
}

// LooseBool accepts JSON true/false and the string forms some live models
// emit for booleans ("true", "True", "false"). Anything else is false.
type LooseBool bool

// UnmarshalJSON accepts provider boolean values and their string forms.
func (b *LooseBool) UnmarshalJSON(raw []byte) error {
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	switch typed := value.(type) {
	case bool:
		*b = LooseBool(typed)
	case string:
		*b = LooseBool(strings.EqualFold(strings.TrimSpace(typed), "true"))
	default:
		*b = false
	}
	return nil
}

// DeletePocketNoteArguments selects a note date and explicit user confirmation.
type DeletePocketNoteArguments struct {
	Date      string    `json:"date"`
	Confirmed LooseBool `json:"confirmed"`
}

// AppendPocketNoteArguments holds note text and an optional time phrase.
type AppendPocketNoteArguments struct {
	Text string `json:"text"`
	Time string `json:"time"`
}

// ReadPocketNotesArguments bounds the note dates to read.
type ReadPocketNotesArguments struct {
	DateFrom string `json:"date_from"`
	DateTo   string `json:"date_to"`
}

// MaxRoomMembers bounds the people invited in one Live room operation.
const MaxRoomMembers = 20

// CreateRoomArguments holds the proposed Room and invited member names.
type CreateRoomArguments struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Members     []string `json:"members"`
}

// DirectoryActor is one person or Agent the session Human can see.
type DirectoryActor struct {
	ID, Name, Kind string
}

// MemberMatch is the outcome of resolving spoken member names.
type MemberMatch struct {
	IDs, Names []string
	// Problem is set when a name matches nobody or more than one actor; it
	// is returned to the model as is so it can ask the user.
	Problem map[string]any
}

// MatchMembers resolves spoken names to actors: an exact display name
// (ignoring case and spaces) wins, otherwise a single actor whose name
// contains the spoken one. The session Human is never added again.
func MatchMembers(spoken []string, directory []DirectoryActor, self string) MemberMatch {
	normalize := func(value string) string {
		return strings.ToLower(strings.Join(strings.Fields(value), ""))
	}
	var match MemberMatch
	seen := map[string]bool{self: true}
	for _, raw := range spoken {
		name := normalize(raw)
		if name == "" {
			continue
		}
		var exact, partial []DirectoryActor
		for _, actor := range directory {
			candidate := normalize(actor.Name)
			switch {
			case candidate == "":
			case candidate == name:
				exact = append(exact, actor)
			case strings.Contains(candidate, name):
				partial = append(partial, actor)
			}
		}
		found := exact
		if len(found) == 0 {
			found = partial
		}
		switch {
		case len(found) == 1:
			if !seen[found[0].ID] {
				seen[found[0].ID] = true
				match.IDs = append(match.IDs, found[0].ID)
				match.Names = append(match.Names, found[0].Name)
			}
		case len(found) == 0:
			match.Problem = map[string]any{"error": "member_not_found", "name": strings.TrimSpace(raw)}
			return match
		default:
			candidates := make([]string, 0, 5)
			for _, actor := range found[:min(5, len(found))] {
				candidates = append(candidates, actor.Name)
			}
			match.Problem = map[string]any{"error": "member_ambiguous", "name": strings.TrimSpace(raw), "candidates": candidates}
			return match
		}
	}
	return match
}

// SendMessageArguments holds a destination, text and explicit user confirmation.
type SendMessageArguments struct {
	Text      string    `json:"text"`
	RoomID    string    `json:"room_id"`
	Confirmed LooseBool `json:"confirmed"`
}

// DecodeArguments reads the model's JSON object text. Empty text means no arguments.
func DecodeArguments(raw string, target any) error {
	if strings.TrimSpace(raw) == "" {
		raw = "{}"
	}
	if err := json.Unmarshal([]byte(raw), target); err != nil {
		return ErrInvalid
	}
	return nil
}

// Output encodes a tool result as the JSON text returned to the live model.
func Output(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		encoded, _ = json.Marshal(map[string]string{"error": "internal_error"})
	}
	return string(encoded)
}

// DirectYesTools are writes the user can order outright: the user telling the
// model to do it in their own turn is their yes, unless that turn asked about
// it or wrote the content. Sending an email canvas shows exactly what goes out
// beside the chat. The others read their details back for a yes first.
var DirectYesTools = map[string]bool{ToolSendEmailCanvas: true}

// SentNext tells the live model to report a completed send: without it the
// model can take the result as context and stay silent.
const SentNext = "Tell the user in one warm, conversational sentence, in their language, that you sent it and to whom. Keep your friendly personality while leading with the confirmed result; a light touch is welcome when it fits, without forcing praise or a joke."

// DoneNext tells the live model to report a finished write in the voice's
// tone: without it the model improvises a bare status word, or repeats the
// acknowledgement it spoke before the call.
const DoneNext = "It is done. Tell the user in one warm, conversational first-person sentence, in their language, what you did and the part of the result that matters to them, such as the name and who is in it. If you already said you were doing it, go straight to the result without repeating that or adding another acknowledgement. A light touch is welcome when it fits; never a bare status word such as done or created."

// StartedNext acknowledges accepted work in the voice's own words without
// exposing implementation details or claiming that work has finished.
const StartedNext = "The work has started, not finished. If your preamble already explained what you will do, do not repeat it or add another acknowledgement. Otherwise acknowledge in a warm, relaxed first-person sentence what you are doing and its relevant goal or destination, with your usual light playfulness when the mood allows. Keep the meaning complete rather than reducing it to an action label. Report the result when it arrives; do not narrate intermediate steps or mention internal tasks, background processing or another worker."

// ErrorOutput encodes a structured tool error for the live model.
func ErrorOutput(code string) string {
	return Output(map[string]string{"error": code})
}

// ErrorDetailOutput encodes a structured tool error with a short recovery
// detail so models using compact tool catalogs still know how to recover.
func ErrorDetailOutput(code, detail string) string {
	return Output(map[string]string{"error": code, "detail": detail})
}

// NeedsConfirmation answers a write tool call the user has not confirmed yet.
// The yes must be the user's own, in their next turn: TeamHub refuses a
// confirmation from the turn that asked.
func NeedsConfirmation(summary string) string {
	return Output(map[string]string{
		"status": "needs_confirmation", "summary": summary,
		"next": "Ask the user this now, once, and end your turn. Ask the way a friend at their side would: a few words reacting to what they asked, then the details that matter (what, where, who) in your own words and their language, and a short question. Never read the summary out or translate it word for word, and never use a formal phrase such as please confirm. Never answer it for them, and do not say you are doing it yet. If the user already said yes to it while this call ran, do not ask again: call again with confirmed=true now. Otherwise call again with confirmed=true only after they say yes in their own next turn, and when its result comes, tell them in one warm sentence what came of it; never a bare progress word such as creating or sending.",
	})
}

// AwaitingAnswer tells the model it said yes for the user to the question
// it just asked: the question stands and the user's own answer decides.
func AwaitingAnswer() string {
	return Output(map[string]string{
		"status": "awaiting_answer",
		"next":   "You already asked the user this in this turn and they have not answered. Do not ask again and never answer for them: if your question was cut off, finish it in one short sentence, otherwise say nothing more. When they say yes in their next turn, call again with confirmed=true.",
	})
}

// Truncate keeps the first limit runes of text and says whether it cut any.
func Truncate(text string, limit int) (string, bool) {
	text = strings.TrimSpace(text)
	shortened := truncateRunes(text, limit)
	return shortened, len(shortened) < len(text)
}

// Snippet shortens Message or Document text read aloud by the live model.
func Snippet(text string) string {
	return truncateRunes(strings.Join(strings.Fields(text), " "), 300)
}

// ValidQuery checks the bounded nonempty query accepted by search tools.
func ValidQuery(query string) bool {
	query = strings.TrimSpace(query)
	return query != "" && len(query) <= 200
}

// RecallArguments holds the user’s question and optional event date range.
type RecallArguments struct {
	Query     string `json:"query"`
	EventFrom string `json:"event_from"`
	EventTo   string `json:"event_to"`
}

// RecallBudgetChars caps Memory's JSON layout budget for live voice recall so
// items, summaries (Wiki pages and reports), and facts are sized together by
// Memory rather than truncated downstream.
const RecallBudgetChars = 8000

// RecallEntry is one source in a Memory personal knowledge result list.
type RecallEntry struct {
	EvidenceID string `json:"evidenceId"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
	Content    string `json:"content"`
	Snippet    string `json:"snippet"`
	TimeHint   string `json:"timeHint"`
	RoomID     string `json:"roomId"`
}

// RecallMemoryResponse is the part of the Memory personal knowledge query
// response (queryPersonalKnowledge) the live recall reads: originals in
// items, Wiki pages and reports in summaries, and atomic event facts in facts.
type RecallMemoryResponse struct {
	Status    string        `json:"status"`
	Items     []RecallEntry `json:"items"`
	Summaries []RecallEntry `json:"summaries"`
	Facts     []struct {
		Text        string `json:"text"`
		MentionedAt string `json:"mentionedAt"`
		EvidenceID  string `json:"evidenceId"`
	} `json:"facts"`
}

const (
	maxRecallSummaries  = 2
	maxRecallFacts      = 3
	maxRecallOriginals  = 3
	maxWeakRecallLeads  = 2
	recallSummaryRunes  = 360
	recallFactRunes     = 200
	recallOriginalRunes = 240
)

// RecallSummary is one Wiki page or period report returned to the live model.
type RecallSummary struct {
	Kind  string `json:"kind,omitempty"`
	Title string `json:"title,omitempty"`
	Date  string `json:"date,omitempty"`
	Text  string `json:"text"`
}

// RecallFact is one atomic event fact returned to the live model.
type RecallFact struct {
	Date string `json:"date,omitempty"`
	Text string `json:"text"`
}

// RecallOriginal is one primary source excerpt returned to the live model.
type RecallOriginal struct {
	Kind   string `json:"kind,omitempty"`
	Title  string `json:"title,omitempty"`
	Date   string `json:"date,omitempty"`
	Room   string `json:"room,omitempty"`
	RoomID string `json:"room_id,omitempty"`
	Text   string `json:"text"`
}

// RecallEvidence is everything one live recall retrieved.
type RecallEvidence struct {
	Raw RecallMemoryResponse
	// Entities are the people named in the query, after name correction.
	Entities []string
}

// CompactRecall formats Memory's three independently ranked channels for the
// live model without letting facts or raw originals starve Wiki pages and
// period reports. When the query names directory people, each channel keeps
// only entries naming them; when nothing names them, at most two loose leads
// are returned under status "weak". Room IDs still pass the caller's Room
// membership check before they are offered.
func CompactRecall(evidence RecallEvidence, canOpenRoom func(roomID string) (string, bool)) map[string]any {
	hasEntities := len(evidence.Entities) > 0
	matched := hasEntities && RecallMentions(evidence)
	onlyMentioned := hasEntities && matched

	var summaries []RecallSummary
	seenSummaries := map[string]bool{}
	for _, entry := range evidence.Raw.Summaries {
		if onlyMentioned && !containsAnyFold(evidence.Entities, entry.Title, entry.Content, entry.Snippet) {
			continue
		}
		text := truncateRunes(spokenRecallText(firstNonEmpty(entry.Content, entry.Snippet)), recallSummaryRunes)
		if text == "" {
			continue
		}
		key := recallEntryDedupKey(entry, text)
		if seenSummaries[key] {
			continue
		}
		seenSummaries[key] = true
		summaries = append(summaries, RecallSummary{
			Kind:  entry.Kind,
			Title: truncateRunes(entry.Title, 80),
			Date:  truncateRunes(entry.TimeHint, 32),
			Text:  text,
		})
	}
	summaries = selectRecallSummaries(summaries, maxRecallSummaries)

	var facts []RecallFact
	// Multiple atomic facts share one source evidenceId, so deduplicate by
	// full date and normalized text instead of evidenceId or a short prefix.
	seenFacts := map[RecallFact]bool{}
	for _, fact := range evidence.Raw.Facts {
		if onlyMentioned && !containsAnyFold(evidence.Entities, fact.Text) {
			continue
		}
		text := truncateRunes(spokenRecallText(fact.Text), recallFactRunes)
		if text == "" {
			continue
		}
		date := ""
		if len(fact.MentionedAt) >= 10 {
			date = fact.MentionedAt[:10]
		}
		item := RecallFact{Date: date, Text: text}
		if seenFacts[item] {
			continue
		}
		seenFacts[item] = true
		facts = append(facts, item)
		if len(facts) >= maxRecallFacts {
			break
		}
	}

	var originals []RecallOriginal
	seenOriginals := map[string]bool{}
	openable, openableName := "", ""
	for _, entry := range evidence.Raw.Items {
		if onlyMentioned && !containsAnyFold(evidence.Entities, entry.Title, entry.Content, entry.Snippet) {
			continue
		}
		text := truncateRunes(spokenRecallText(firstNonEmpty(entry.Content, entry.Snippet)), recallOriginalRunes)
		if text == "" {
			continue
		}
		key := recallEntryDedupKey(entry, text)
		if seenOriginals[key] {
			continue
		}
		seenOriginals[key] = true
		item := RecallOriginal{
			Kind:  entry.Kind,
			Title: truncateRunes(entry.Title, 80),
			Date:  truncateRunes(entry.TimeHint, 32),
			Text:  text,
		}
		if entry.RoomID != "" && canOpenRoom != nil {
			if name, ok := canOpenRoom(entry.RoomID); ok {
				item.RoomID = entry.RoomID
				item.Room = name
				if openable == "" {
					openable, openableName = entry.RoomID, name
				}
			}
		}
		originals = append(originals, item)
		if len(originals) >= maxRecallOriginals {
			break
		}
	}

	if hasEntities && !matched {
		// Nothing names the person: offer at most two loose leads total.
		summaries, facts, originals = trimWeakRecallLeads(summaries, facts, originals, maxWeakRecallLeads)
		openable, openableName = firstOpenableRoom(originals)
	}

	total := len(summaries) + len(facts) + len(originals)
	result := map[string]any{"status": "empty"}
	if len(summaries) > 0 {
		result["summaries"] = summaries
	}
	if len(facts) > 0 {
		result["facts"] = facts
	}
	if len(originals) > 0 {
		result["originals"] = originals
	}
	switch {
	case total > 0 && (matched || !hasEntities):
		result["status"] = "found"
	case total > 0:
		result["status"] = "weak"
		result["note"] = "Nothing mentions " + strings.Join(evidence.Entities, ", ") + "; below are only possibly related leads, not an answer."
	}
	if openable != "" {
		result["openable_room_id"] = openable
		result["openable_room"] = openableName
	}
	return result
}

// recallEntryDedupKey keys a recall entry by its stable source evidenceId when
// present, or by its full title and normalized text so long titles sharing a
// prefix never collide.
func recallEntryDedupKey(entry RecallEntry, text string) string {
	if id := strings.TrimSpace(entry.EvidenceID); id != "" {
		return "id:" + id
	}
	return strings.TrimSpace(entry.Title) + "\x00" + text
}

// selectRecallSummaries keeps Memory's rank order within the slot cap while
// ensuring a matching Wiki page is not crowded out when earlier slots are all
// period summaries.
func selectRecallSummaries(entries []RecallSummary, limit int) []RecallSummary {
	if len(entries) <= limit || limit <= 0 {
		return entries
	}
	selected := slices.Clone(entries[:limit])
	for _, entry := range selected {
		if entry.Kind == "wiki" {
			return selected
		}
	}
	for _, entry := range entries[limit:] {
		if entry.Kind == "wiki" {
			selected[limit-1] = entry
			break
		}
	}
	return selected
}

func trimWeakRecallLeads(
	summaries []RecallSummary,
	facts []RecallFact,
	originals []RecallOriginal,
	limit int,
) ([]RecallSummary, []RecallFact, []RecallOriginal) {
	var outSummaries []RecallSummary
	var outFacts []RecallFact
	var outOriginals []RecallOriginal
	remaining := limit
	takeSummary := func() bool {
		if remaining <= 0 || len(outSummaries) >= len(summaries) {
			return false
		}
		outSummaries = append(outSummaries, summaries[len(outSummaries)])
		remaining--
		return true
	}
	takeOriginal := func() bool {
		if remaining <= 0 || len(outOriginals) >= len(originals) {
			return false
		}
		outOriginals = append(outOriginals, originals[len(outOriginals)])
		remaining--
		return true
	}
	takeFact := func() bool {
		if remaining <= 0 || len(outFacts) >= len(facts) {
			return false
		}
		outFacts = append(outFacts, facts[len(outFacts)])
		remaining--
		return true
	}
	for remaining > 0 {
		progressed := false
		if takeOriginal() {
			progressed = true
		}
		if takeSummary() {
			progressed = true
		}
		if takeFact() {
			progressed = true
		}
		if !progressed {
			break
		}
	}
	return outSummaries, outFacts, outOriginals
}

func firstOpenableRoom(originals []RecallOriginal) (string, string) {
	for _, item := range originals {
		if item.RoomID != "" && item.Room != "" {
			return item.RoomID, item.Room
		}
	}
	return "", ""
}

func isSpacedWordRune(r rune) bool {
	return unicode.Is(unicode.Latin, r) || unicode.Is(unicode.Cyrillic, r) || unicode.Is(unicode.Greek, r) || unicode.IsDigit(r)
}

func containsEntityFold(lowerText, lowerNeedle string) bool {
	if lowerNeedle == "" || lowerText == "" {
		return false
	}
	firstRune, _ := utf8.DecodeRuneInString(lowerNeedle)
	lastRune, _ := utf8.DecodeLastRuneInString(lowerNeedle)
	checkLeft := isSpacedWordRune(firstRune)
	checkRight := isSpacedWordRune(lastRune)
	if !checkLeft && !checkRight {
		return strings.Contains(lowerText, lowerNeedle)
	}
	for offset := 0; offset <= len(lowerText)-len(lowerNeedle); {
		rel := strings.Index(lowerText[offset:], lowerNeedle)
		if rel < 0 {
			return false
		}
		start := offset + rel
		end := start + len(lowerNeedle)
		leftOK := true
		if checkLeft && start > 0 {
			prev, _ := utf8.DecodeLastRuneInString(lowerText[:start])
			leftOK = !isSpacedWordRune(prev)
		}
		rightOK := true
		if checkRight && end < len(lowerText) {
			next, _ := utf8.DecodeRuneInString(lowerText[end:])
			rightOK = !isSpacedWordRune(next)
		}
		if leftOK && rightOK {
			return true
		}
		_, width := utf8.DecodeRuneInString(lowerText[start:])
		if width <= 0 {
			width = 1
		}
		offset = start + width
	}
	return false
}

func containsAnyFold(entities []string, texts ...string) bool {
	for _, entity := range entities {
		needle := strings.ToLower(strings.TrimSpace(entity))
		if needle == "" {
			continue
		}
		for _, text := range texts {
			if containsEntityFold(strings.ToLower(text), needle) {
				return true
			}
		}
	}
	return false
}

// RecallMentions reports whether any retrieved evidence names one of the
// query's people.
func RecallMentions(evidence RecallEvidence) bool {
	for _, fact := range evidence.Raw.Facts {
		if containsAnyFold(evidence.Entities, fact.Text) {
			return true
		}
	}
	for _, entry := range slices.Concat(evidence.Raw.Items, evidence.Raw.Summaries) {
		if containsAnyFold(evidence.Entities, entry.Title, entry.Content, entry.Snippet) {
			return true
		}
	}
	return false
}

// NamedPeople lists the directory names (people and Agents the Human can
// see) that the query contains, longest first, case-insensitively. Recall uses
// them only to rank evidence about those people first; the search itself is
// unchanged.
func NamedPeople(query string, directory []string) []string {
	lowerQuery := strings.ToLower(query)
	names := make([]string, 0, len(directory))
	for _, name := range directory {
		trimmed := strings.TrimSpace(name)
		if utf8.RuneCountInString(trimmed) >= 2 && containsEntityFold(lowerQuery, strings.ToLower(trimmed)) && !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	sort.SliceStable(names, func(i, j int) bool {
		return utf8.RuneCountInString(names[i]) > utf8.RuneCountInString(names[j])
	})
	return names
}

var (
	recallMarkup     = regexp.MustCompile(`#{1,6}\s+|\\|<[^>]{1,80}>|\|`)
	recallEmphasis   = regexp.MustCompile("[*`]+")
	recallTimestamps = regexp.MustCompile(`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*·?\s*|\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b\s*`)
)

// spokenRecallText strips Markdown marks, escaped line breaks and transcript
// timestamps so an excerpt reads as plain words.
func spokenRecallText(text string) string {
	text = recallTimestamps.ReplaceAllString(text, "")
	text = recallMarkup.ReplaceAllString(text, " ")
	text = recallEmphasis.ReplaceAllString(text, "")
	return strings.Join(strings.Fields(text), " ")
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

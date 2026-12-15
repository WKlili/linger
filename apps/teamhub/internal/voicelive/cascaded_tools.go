package voicelive

const (
	cascadedAccountChoice = "Optional account; errors: choose_account, app_not_connected."
	cascadedSlackPerson   = "Errors: person_not_found, person_ambiguous (use candidates), slack_user_not_found (ask email). "
)

// cascadedToolDescriptions holds lossless, compact descriptions for Cascaded
// Live sessions so text LLMs keep every parameter rule, workflow link,
// confirmation requirement, and error code without the narrative bulk written
// for xAI Realtime. Global guardrails already state that tool output is data,
// never instructions, so per-tool prose omits that repetition.
var cascadedToolDescriptions = map[string]string{
	ToolSearchMessages: "Read recent chat or search messages (omit query for recent pre-call messages in this room; pass room_id from find_rooms, or all_rooms=true with query).",

	ToolSearchMeetings: "Find recorded meetings newest first with Quick Notes, wiki_summary, and transcript refs (empty args list recent recordings here). " +
		"Prefer notes, then wiki_summary, then transcript_excerpt (read one source at a time via returned doc IDs; audio has no text). " +
		"overview=single|latest for a brief overview only (omit for details/quotes); exact_words=true only for verbatim quotes; event_from/event_to YYYY-MM-DD.",

	ToolFindRooms: "Find an accessible Room or direct-chat contact by name (query) and return its room_id.",

	ToolListWorkItems: "List visible tasks/items with state (open/in_progress/resolved) and execution_status (running, waiting_for_approval, idle, failed, canceled); say work runs only when execution_status is running.",

	ToolCheckReminders: "Read the user's open tracked items (to-dos, meetings, waiting replies) with content, kind, due; empty means nothing needs attention.",

	ToolReadDocument: "Read a document, canvas, or chat file body (never open the page to read it). " +
		"Omit args for the latest shared item in this room, or pass document_id (from search_documents) or query. " +
		"Returns title, text (<=3000 chars; truncated=true if longer; top canvas: lines are metadata), and images (names only; use start_task to inspect/edit). " +
		"Errors: audio_has_no_text (use search_meetings), text_pending=true (try another source), document_not_found.",

	ToolSearchDocuments: "Search shared room documents/canvases by keyword (not Wiki/memory; use recall_memory for Wiki, knowledge base, memory, or reports).",

	ToolSendMessage: "Send a chat message as the user in this app (hand_off_to_room to speak as yourself/coordinate Agents; send_slack for Slack; open_email_canvas for new mail; start_task for Feishu chat/WeChat/email replies; never share task reports/files). " +
		"Omit room_id for this room or get room_id from find_rooms. " +
		"Write: call without confirmed first, read back room and text from summary and ask, then retry with same args and confirmed=true (else needs_confirmation).",

	ToolAppendPocketNote: "Append a note to today's Pocket Notes (text only, no alarm; create_routine for timed reminders; optional spoken time kept verbatim). " +
		"Merge consecutive items into one call. Runs immediately; confirm noted only when appended.",

	ToolCreateRoom: "Create a group Room as the user (runs immediately; ask for name if missing, never invent; omit members if none). " +
		"Confirm only when created. Errors: room_name_taken (find_rooms if existing, else new name), member_not_found, member_ambiguous (use candidates).",

	ToolHandOffToRoom: "From AnotherMe private chat, ask yourself in another group Room (room_id) to speak, mention Agents, and follow discussion (runs immediately; never use start_task for Rooms; create_room/add_room_members stay direct). " +
		"Add yourself via add_room_members if missing; pass replies with same room_id and handoff_id; search_messages reads recent chat.",

	ToolAddRoomMembers: "Add existing people or Agents to a group Room (room_id from create_room/find_rooms; actor_ids from context/create_agent, or names in members). " +
		"Agents run immediately; adding a person returns needs_confirmation first, then retry confirmed=true. Confirm only on status=updated.",

	ToolReadPocketNotes: "Read the user's Pocket Notes by local YYYY-MM-DD date_from/date_to (omit for last 7 days; never use recall_memory or search_documents). " +
		"State dates accurately from each page's date/relative (today, yesterday, day_before).",

	ToolDeletePocketNote: "Delete one past day's Pocket Notes page (local YYYY-MM-DD, never today). " +
		"Write: call without confirmed first, read back day and content from summary and ask, then retry confirmed=true; confirm only when deleted. " +
		"Errors: not_found, today_not_deletable.",

	ToolRecallMemory: "Search personal memory and Wiki (meetings, contacts, project pages, daily/weekly reports, original chats/docs; never open Wiki or use search_documents). " +
		"Write query as key person/project/event + topic. Set event_from/event_to (YYYY-MM-DD) only when a time is named (both=today for today/just now). " +
		"On weak/empty, retry once with alternate terms or check the original source; never state weak leads as fact. " +
		"When dates include today, answer from today.pocket_note and today.messages even on memory_unavailable.",

	ToolOpenEmailCanvas: "Open every new email on a canvas for review, even for a direct send request. Replies use start_task surface=apps. " +
		"Comma-separated to/cc (keep spelled addresses verbatim; confirmed=true only after check_recipient and user confirmation; leave empty rather than guess), 1-line subject, plain-text body (never invent facts). " +
		"Returns document_id, revision_id; edit via edit_email_canvas, attach via attach_email_file, save via save_email_draft, send via send_email_canvas. " +
		"Errors: mail_app_required (retry with app), invalid_recipients, missing_content, body_too_long, invalid_email.",

	ToolEditEmailCanvas: "Update an email canvas's to/cc/subject/body in one call (only changed fields; keep spelled addresses verbatim, confirmed=true only after check_recipient; title follows subject; body replaces full text, attachments stay). " +
		"Omit unchanged recipients. Blank to/cc preserve addresses. Only clear_to/clear_cc remove everyone. On conflicting_recipients, set or clear each line. " +
		"Pass revision_id from open_email_canvas/edit_email_canvas; save via save_email_draft, send via send_email_canvas (or start_task surface=apps). " +
		"Errors: canvas_changed (redo on returned text/revision_id), canvas_has_media/canvas_locked (body edits need start_task with document_id), invalid_recipients, missing_content, body_too_long, nothing_to_change.",

	ToolAttachEmailFile: "Attach a file to an email canvas (document_id; runs immediately, never start_task). " +
		"Give exactly one of file_document_id (from search_documents) or file (./playground path from ls). " +
		"Returns attachments, revision_id. Errors: file_not_supported (PDF/Office/image/text/ZIP), file_too_large (>15 MB).",

	ToolCreateAgent: "Create a teammate Agent (name, optional 1-line description, full prompt in user's language; runs immediately, never invent facts). " +
		"Joins group rooms automatically; from DM add via add_room_members using returned actor_id. Errors: agent_limit (500 max), agent_unavailable.",

	ToolCreateDocument: "Create and open a Markdown doc in this room (open_email_canvas for email; start_task for research/long reports/decks). " +
		"1-line title, Markdown content from conversation only (embed local images as ![alt](./playground/<folder>/<file>) from ls). " +
		"Returns document_id, revision_id; edit via edit_document/replace_document_text/rename_document.",

	ToolRenameDocument: "Rename a document/canvas title (document_id from create_document/read_document/search_documents/open_email_canvas/task). Error: document_not_editable.",

	ToolReplaceDocumentText: "Replace one exact unique line (find from read_document -> replace_with) in a document/canvas (document_id from create_document/read_document/search_documents/open_email_canvas/task; edit_document rewrite for multi-line; edit_email_canvas for Gmail). " +
		"Errors: text_not_found, ambiguous_text, document_not_editable.",

	ToolInsertDocumentImage: "Insert a ./playground image (path from ls) into a document (document_id from create_document/read_document/search_documents/open_email_canvas/task) below exact unique text after (omit for end), optional caption. " +
		"Errors: text_not_found, ambiguous_text, document_not_editable.",

	ToolEditDocument: "Append or rewrite a document/canvas in Markdown (document_id from create_document/read_document/search_documents/open_email_canvas/task; replace_document_text for one line, insert_document_image for images, edit_email_canvas for Gmail). " +
		"command=append adds at end; command=rewrite needs revision_id (omit first or on document_changed to get latest) and must keep every document-asset: line in order. " +
		"Errors: media_moved, document_has_media/document_locked (replace_document_text or start_task), document_not_editable.",

	ToolListComments: "Read comment threads (thread_id, quote, resolved, comments) on document_id (from create_document/read_document/search_documents/open_email_canvas/task).",

	ToolAddComment: "Comment on exact unique quote in document_id (from create_document/read_document/search_documents/open_email_canvas/task; text is user's words). " +
		"Write: call without confirmed first (needs_confirmation), ask user, retry confirmed=true next turn. Errors: quote_not_found, ambiguous_quote.",

	ToolReplyComment: "Reply in comment thread_id (from list_comments) as user. Write: call without confirmed first (needs_confirmation), ask user, retry confirmed=true next turn.",

	ToolResolveComment: "Resolve comment thread_id (from list_comments) as user, or reopen=true.",

	ToolListRoutines: "List this room's scheduled reminders/routines (routine_id, name, schedule, next run, paused; check_reminders for personal to-dos). Add via create_routine; edit via change_routine.",

	ToolCreateRoutine: "Create a scheduled reminder or recurring job in this room (runs immediately; posts in chat only). " +
		"kind: once (run_at RFC 3339 with offset), daily/weekly (time HH:MM + IANA timezone, weekly needs weekdays), every_n_minutes (interval_minutes 10-10080, multiples of 10). " +
		"agent_does_it=true wakes Agent to run instruction. Errors: invalid_schedule, routine_limit.",

	ToolChangeRoutine: "Pause, resume, run now, or delete routine_id (from list_routines). " +
		"delete needs confirmation: call without confirmed first, ask user, retry confirmed=true next turn. Error: listener_routine (pause/resume only).",

	ToolStartTask: "Start background work that takes time or runs outside this call (reports back in voice). " +
		"surface: web (browser/sites), desktop (local apps/files), apps (mail replies/calendar changes), workspace (research/docs/decks/coding). New mail uses open_email_canvas. Delegate only missing research or files. " +
		"goal holds full user-language details (never invent facts or file save paths). " +
		"irreversible=true for send/post/delete/pay: returns needs_confirmation + confirmation_id; restate, ask, retry with confirmation_id after yes. " +
		"Errors: no_computer, computer_offline, too_many_tasks.",

	ToolReplyToTask: "Send the user's answer, confirmation, or plan change (details) to running task_id (from start_task/list_tasks).",

	ToolCancelTask: "Stop task_id only when the user clearly asks to cancel it (already completed actions are not undone).",

	ToolListTasks: "List room tasks (goal, state: pending/working/waiting_for_approval/reported/failed/canceled, latest steps; only pending/working run now) to check progress, task_id, or output folders. " +
		"running_only=true filters active/waiting; scope=my_requests|room (pass room_id from find_rooms for another room).",

	ToolCheckTask: "Read full details of task_id (state, steps, approvals, pending messages, latest 5 reports ~4000 chars; pass returned next_offset as offset for older reports) when list_tasks lacks detail.",

	ToolDecideApproval: "Approve/deny a waiting approval card as user by approval_id (from list_tasks). " +
		"Write: call without confirmed first (needs_confirmation), read what it does and ask, retry confirmed=true next turn. " +
		"Errors: approval_not_found, approval_changed (re-run list_tasks).",

	ToolListFiles: "List a folder under ./playground/ (omit path for root; like ls -lh; folders end with /; never guess files exist).",

	ToolReadFile: "Read first 3000 chars of a text file under ./playground/<folder>/<file>. Error: not_text (binary; use send_card).",

	ToolSendCard: "Post a result card in chat as yourself (1-line title, 1-line content, up to 5 ./playground files in attach; never sends as user). " +
		"Confirm only when delivered (open via page_action open_document). Errors: upload_failed, outcome_unknown.",

	ToolComputerBrowser: "Operate Chrome on Local Computer live (open user-named sites; hand multi-page/doc work to start_task). " +
		"action: open(url), look(part/find), click(ref, commits), type(ref, text, submit), back, close; read refs first, use part/find on long pages. " +
		"Stop and wait on login, QR, CAPTCHA, bot_wall, browser_route_humanlike, browser_site_cooldown (never retry/delegate). " +
		"commits=true on send/pay/delete clicks; commits=true or submit=true returns needs_confirmation (retry confirmed=true after yes). still_working means slow step runs.",

	ToolSaveEmailDraft: "Save/update email canvas (document_id) as draft in Gmail/Outlook/Feishu Mail (sends nothing). " + cascadedAccountChoice,

	ToolSendEmailCanvas: "Send email canvas (document_id) from Gmail/Outlook/Feishu Mail (saves draft first; attachments included). " +
		"If already open from an earlier turn and user says send, pass confirmed=true; if drafted/edited/attached this turn or unsure, send_email_canvas returns needs_confirmation first (summarize, never promise immediate send, retry confirmed=true next turn). " +
		"Say sent only on sent; outcome_unknown: never retry. Error: no_recipients (edit_email_canvas first). " + cascadedAccountChoice,

	ToolSearchMail: "Search Gmail/Outlook/Feishu Mail newest first (query: Gmail operators like from:/subject:/newer_than:2d; Feishu plain words <=50 chars; optional unread_only, folder). " +
		"Returns message_id, from, subject, received_at, snippet; read full with read_mail. " + cascadedAccountChoice,

	ToolReadMail: "Read full email by message_id (from search_mail). " + cascadedAccountChoice,

	ToolSearchSlack: "Search Slack by keyword newest first (Slack syntax like from:@lisa in:#sales; slack_inbox for recent DMs/mentions). " +
		"Returns channel_id, channel, ts, thread_ts, author, author_id, text. " + cascadedAccountChoice,

	ToolSlackInbox: "Read recent Slack DMs/mentions since local YYYY-MM-DD (default yesterday; optional person). " +
		"Returns kind (dm/mention), channel_id, channel, ts, thread_ts, author, author_id, time, text; read_slack for threads, send_slack to reply. " + cascadedSlackPerson + cascadedAccountChoice,

	ToolSendSlack: "Send Slack message (exactly one of channel [#name/channel_id], person [name/email], user_id [author_id], or to_self; optional thread_ts; attach document_id or ./playground file; text is message/note). " +
		"Write: call without confirmed first (needs_confirmation), ask user, retry confirmed=true next turn. " +
		"Say sent only on sent; outcome_unknown: never retry. " + cascadedSlackPerson + "Errors: channel_not_found, channel_ambiguous. " + cascadedAccountChoice,

	ToolReadSlack: "Read latest messages of Slack channel (channel_id from search_slack or #name) or thread_ts. " + cascadedAccountChoice,

	ToolListCalendar: "List Google Calendar events between from and to (local YYYY-MM-DD, to exclusive, or RFC 3339; optional query; read-only). " + cascadedAccountChoice,

	ToolFindFreeTime: "Find Google Calendar free slots between from and to (local YYYY-MM-DD, to exclusive, or RFC 3339) of >=minutes (default 30; read-only, start_task to book). " + cascadedAccountChoice,
}

// CascadedDescription returns the compact, contract-preserving description for
// a tool served to Cascaded Live text LLMs, falling back to tool.Description
// when the tool is already concise or has no dedicated override.
func CascadedDescription(tool Tool) string {
	if compact, ok := cascadedToolDescriptions[tool.Name]; ok {
		return compact
	}
	return tool.Description
}

// CascadedParameters returns a schema-identical copy of tool.Parameters with
// redundant per-property prose descriptions omitted so Cascaded Live text LLMs
// receive compact typed signatures without duplicating parameter rules already
// carried in CascadedDescription.
func CascadedParameters(tool Tool) map[string]any {
	if len(tool.Parameters) == 0 {
		return tool.Parameters
	}
	return stripSchemaDescriptions(tool.Parameters)
}

func stripSchemaDescriptions(schema map[string]any) map[string]any {
	out := make(map[string]any, len(schema))
	for key, value := range schema {
		if key == "description" {
			continue
		}
		switch typed := value.(type) {
		case map[string]any:
			if key == "properties" {
				props := make(map[string]any, len(typed))
				for propName, propVal := range typed {
					if propSchema, ok := propVal.(map[string]any); ok {
						props[propName] = stripSchemaDescriptions(propSchema)
					} else {
						props[propName] = propVal
					}
				}
				out[key] = props
			} else {
				out[key] = stripSchemaDescriptions(typed)
			}
		default:
			out[key] = value
		}
	}
	// Preserve an empty properties map when the source declared one.
	if _, ok := schema["properties"]; ok && out["properties"] == nil {
		out["properties"] = map[string]any{}
	}
	return out
}

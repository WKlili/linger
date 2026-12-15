package voice

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

// voiceLiveAgentCredentialTTL bounds the Agent credential one canvas tool
// call acts with; it never leaves TeamHub.
const voiceLiveAgentCredentialTTL = 10 * time.Minute

// voiceLiveCanvasTextRunes bounds the canvas text a changed canvas returns.
const voiceLiveCanvasTextRunes = 8000

var (
	errVoiceLiveAgentUnavailable = errors.New("live Agent has no active registration")
	errNotEmailCanvas            = errors.New("document is not a Gmail canvas")
)

// voiceLiveAgentPrincipal lets a canvas tool act as the call's Agent, the
// identity its CLI writes canvases with.
func (s *Service) voiceLiveAgentPrincipal(ctx context.Context, session voicelive.Session) (agentcredential.Principal, error) {
	principal, _, err := s.voiceLiveAgent(ctx, session)
	return principal, err
}

// voiceLiveAgent also returns the credential's token, which connected-app
// calls authorize with.
func (s *Service) voiceLiveAgent(ctx context.Context, session voicelive.Session) (agentcredential.Principal, string, error) {
	agent, err := s.queries.GetVoiceLiveAgentComputer(ctx, store.GetVoiceLiveAgentComputerParams{ActorID: session.Agent.ID, TenantID: session.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && agent.AgentManagementID == "" {
		return agentcredential.Principal{}, "", errVoiceLiveAgentUnavailable
	}
	if err != nil {
		return agentcredential.Principal{}, "", err
	}
	issued, err := agentcredential.New(s.pool).IssueManagedFor(ctx, agent.AgentManagementID, "voice-live:"+session.ID, voiceLiveAgentCredentialTTL)
	if errors.Is(err, agentcredential.ErrForbidden) {
		return agentcredential.Principal{}, "", errVoiceLiveAgentUnavailable
	}
	if err != nil {
		return agentcredential.Principal{}, "", err
	}
	principal, err := agentcredential.Authenticate(ctx, s.pool, issued.AccessToken)
	return principal, issued.AccessToken, err
}

// voiceLiveInvocationID names one tool call for idempotent Document writes.
func voiceLiveInvocationID(session voicelive.Session, request teamhubinternal.VoiceLiveToolCall) string {
	digest := sha256.Sum256([]byte(session.ID + "\x00" + request.CallId))
	return "voice_live_" + hex.EncodeToString(digest[:16])
}

// openVoiceLiveEmailCanvas writes the email as a Gmail canvas the Agent owns
// in the call's Room and opens it there, as the canvas Skill does.
func (s *Service) openVoiceLiveEmailCanvas(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall) (string, error) {
	var args voicelive.EmailCanvasArguments
	if voicelive.DecodeArguments(request.Arguments, &args) != nil {
		return "", voicelive.ErrInvalid
	}
	target, output, err := s.voiceLiveEmailCanvasTarget(ctx, session, args.App)
	if output != "" || err != nil {
		return output, err
	}
	if output, err := s.checkVoiceLiveRecipients(ctx, session, args.To, args.Cc, bool(args.Confirmed)); output != "" || err != nil {
		return output, err
	}
	canvas, problem := voicelive.EmailCanvas(args, target)
	if problem != "" {
		return voiceLiveEmailProblemOutput(problem), nil
	}
	created, output, err := s.openVoiceLiveCanvas(ctx, session, request, canvas.Title, canvas.Markdown, "invalid_email")
	if output != "" || err != nil {
		return output, err
	}
	return voicelive.Output(map[string]string{
		"status": "opened", "document_id": created.DocumentID, "revision_id": created.RevisionID,
		"next": "Hand it over like a friend would, in your own words with I as the subject: the gist of what you wrote in a few words (not every point), then that you put it beside the chat for them to change, and only then ask for anything missing, such as a recipient.",
	}), nil
}

// voiceLiveEmailCanvasTarget picks the mail app a new email canvas is sent
// from: the one the user named, or the only connected mail app. Multiple
// apps require the user to choose rather than silently picking a provider.
func (s *Service) voiceLiveEmailCanvasTarget(ctx context.Context, session voicelive.Session, named string) (string, string, error) {
	if normalized := normalizeVoiceLiveAppKey(named); normalized != "" {
		return selectVoiceLiveMailCanvasTarget(nil, normalized)
	}
	_, token, err := s.voiceLiveAgent(ctx, session)
	if errors.Is(err, errVoiceLiveAgentUnavailable) {
		return "", voicelive.ErrorOutput("agent_unavailable"), nil
	}
	if err != nil {
		return "", "", err
	}
	apps, err := s.agentConnectedApps.List(ctx, token)
	if err != nil {
		return "", "", err
	}
	return selectVoiceLiveMailCanvasTarget(apps, "")
}

func selectVoiceLiveMailCanvasTarget(apps []agentconnectedapps.ConnectedApp, named string) (string, string, error) {
	switch normalizeVoiceLiveAppKey(named) {
	case voicelive.EmailCanvasGmail:
		return voicelive.EmailCanvasGmail, "", nil
	case voicelive.EmailCanvasFeishu:
		return voicelive.EmailCanvasFeishu, "", nil
	case voicelive.EmailCanvasOutlook:
		return voicelive.EmailCanvasOutlook, "", nil
	case "":
	default:
		return "", "", voicelive.ErrInvalid
	}
	targets := map[string]bool{}
	for _, app := range apps {
		if agentconnectedapps.IsMailCanvasTarget(app.AppKey) {
			targets[app.AppKey] = true
		}
	}
	if len(targets) == 0 {
		return voicelive.EmailCanvasGmail, "", nil
	}
	if len(targets) > 1 {
		connectedApps := make([]string, 0, len(targets))
		for target := range targets {
			connectedApps = append(connectedApps, target)
		}
		slices.Sort(connectedApps)
		return "", voicelive.Output(map[string]any{
			"error":  "mail_app_required",
			"apps":   connectedApps,
			"detail": "Multiple mail apps are connected; ask which one to use and call open_email_canvas again with app.",
		}), nil
	}
	for target := range targets {
		return target, "", nil
	}
	return "", "", voicelive.ErrInvalid
}

func voiceLiveEmailProblemOutput(problem string) string {
	switch problem {
	case "invalid_recipients":
		return voicelive.ErrorDetailOutput(problem, "An address in to or cc is not a valid email address; ask the user for the exact email address.")
	case "missing_content":
		return voicelive.ErrorDetailOutput(problem, "Both subject and body must be non-empty; ask the user what the email should say.")
	case "body_too_long":
		return voicelive.ErrorDetailOutput(problem, "The email body exceeds the maximum length; shorten it and call again.")
	default:
		return voicelive.ErrorOutput(problem)
	}
}

// openVoiceLiveCanvas creates a Document the Agent owns in the call's Room
// and opens it beside the chat with the Agent's canvas message. invalid is
// what the live model is told when TeamHub refuses the title or body.
func (s *Service) openVoiceLiveCanvas(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall, title, markdown, invalid string) (document.CreateAgentDocumentResult, string, error) {
	principal, err := s.voiceLiveAgentPrincipal(ctx, session)
	if errors.Is(err, errVoiceLiveAgentUnavailable) {
		return document.CreateAgentDocumentResult{}, voicelive.ErrorOutput("agent_unavailable"), nil
	}
	if err != nil {
		return document.CreateAgentDocumentResult{}, "", err
	}
	created, err := s.documents.CreateAgentDocument(ctx, document.CreateAgentDocumentInput{
		Principal: &principal, TargetKind: "room", TargetID: session.RoomID,
		SourceInvocationID: voiceLiveInvocationID(session, request),
		Title:              title, Markdown: markdown,
	})
	if errors.Is(err, document.ErrInvalidInput) {
		return created, voicelive.ErrorOutput(invalid), nil
	}
	if errors.Is(err, document.ErrNotFound) {
		return created, voicelive.ErrorOutput("agent_unavailable"), nil
	}
	if err != nil {
		return created, "", err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return created, "", err
	}
	defer tx.Rollback(ctx)
	// A call that already handed over cannot post into the Room any more.
	current, err := s.queries.WithTx(tx).LockVoiceLiveSessionCurrent(ctx, session.ID)
	if err != nil {
		return created, "", err
	}
	if !current {
		return created, "", voicelive.ErrNotFound
	}
	content, err := messagecreation.Normalize([]messagecreation.Segment{{
		Type: "document", Content: title, DocumentID: created.DocumentID, Presentation: "canvas",
	}})
	if err != nil {
		return created, "", err
	}
	if _, err = messagecreation.Create(ctx, store.New(tx), messagecreation.Draft{
		TenantID: session.TenantID, RoomID: session.RoomID, Author: session.Agent, Content: content, SuppressMentionSignals: true,
	}); err != nil {
		return created, "", err
	}
	return created, "", tx.Commit(ctx)
}

// editVoiceLiveEmailCanvas changes the email on the canvas as the Agent. To,
// cc and subject change on the latest canvas; the body changes only while it
// is still the text the live model last read, so the user's own edits to it
// are returned to the model, never overwritten.
func (s *Service) editVoiceLiveEmailCanvas(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall) (string, error) {
	var args voicelive.EditEmailCanvasArguments
	if voicelive.DecodeArguments(request.Arguments, &args) != nil || args.DocumentID == "" {
		return "", voicelive.ErrInvalid
	}
	if output, err := s.checkVoiceLiveRecipients(ctx, session, args.To, args.Cc, bool(args.Confirmed)); output != "" || err != nil {
		return output, err
	}
	principal, err := s.voiceLiveAgentPrincipal(ctx, session)
	if errors.Is(err, errVoiceLiveAgentUnavailable) {
		return voicelive.ErrorOutput("agent_unavailable"), nil
	}
	if err != nil {
		return "", err
	}
	canvas, err := s.voiceLiveCanvas(ctx, principal, args.DocumentID)
	if output, handled := voiceLiveCanvasError(err); handled {
		return output, nil
	}
	if err != nil {
		return "", err
	}
	if args.Body != nil {
		// The model may copy an attachment line from the body it was shown.
		body := voiceLiveAttachmentLine.ReplaceAllString(*args.Body, "")
		args.Body = &body
	}
	// To, cc and subject each replace a whole line with what the user just
	// asked for, so they change on the latest canvas whatever changed since the
	// model read it, also by its own calls in parallel. The body is rewritten
	// from the text the model read, so it changes only while that text is
	// still the body; a body the user edited since comes back to be redone.
	for attempt := 0; ; attempt++ {
		if args.Body != nil {
			same, err := s.voiceLiveCanvasBodySince(ctx, args.RevisionID, canvas)
			if err != nil {
				return "", err
			}
			if !same {
				return canvas.changed(), nil
			}
			// A body rewrite is text: it replaces the text blocks and keeps the
			// attached files after them. Images or files among the text would be
			// lost, so that body changes through a task; the header can always change.
			if canvas.mediaInText {
				return voicelive.ErrorDetailOutput("canvas_has_media", "Inline images or files sit inside the body text; recipients and subject still change here, or use start_task with this document_id to change the body."), nil
			}
		}
		output, conflicted, err := s.applyVoiceLiveEmailEdit(ctx, session, request, principal, canvas, args, attempt)
		if err != nil || !conflicted {
			return output, err
		}
		// Another change landed while this one was made: read the canvas
		// again and redo it there, a few times at most.
		latest, readErr := s.voiceLiveCanvas(ctx, principal, args.DocumentID)
		if output, handled := voiceLiveCanvasError(readErr); handled {
			return output, nil
		}
		if readErr != nil {
			return "", readErr
		}
		if attempt+1 >= voiceLiveEmailEditAttempts {
			return latest.changed(), nil
		}
		canvas = latest
	}
}

// voiceLiveEmailEditAttempts bounds how often an email edit is redone on a
// canvas that changed while it was made.
const voiceLiveEmailEditAttempts = 3

// voiceLiveCanvasBodySince reports whether the canvas body is still the text
// it had at revisionID, the revision the live model last read.
func (s *Service) voiceLiveCanvasBodySince(ctx context.Context, revisionID string, canvas voiceLiveCanvasState) (bool, error) {
	if revisionID == canvas.revisionID {
		return true, nil
	}
	markdown, err := s.documents.RevisionMarkdown(ctx, canvas.documentID, revisionID)
	if errors.Is(err, document.ErrRevisionUnavailable) || errors.Is(err, document.ErrInvalidInput) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_, text := voiceLiveCanvasText(string(markdown))
	return text == canvas.text, nil
}

// applyVoiceLiveEmailEdit makes one email edit on the canvas as read. A
// native edit is one operation: the title, the header and the body's text
// change in turn, each against the revision the one before made. conflicted
// means another change landed first, after which part of it may be made.
func (s *Service) applyVoiceLiveEmailEdit(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall,
	principal agentcredential.Principal, canvas voiceLiveCanvasState, args voicelive.EditEmailCanvasArguments, attempt int) (string, bool, error) {
	_, header, problem := voicelive.EditedEmailCanvas(canvas.target, canvas.fields, canvas.text, args)
	if problem != "" {
		return voiceLiveEmailProblemOutput(problem), false, nil
	}
	edits := []map[string]string{}
	if args.Subject != nil && voicelive.EmailCanvasTitle(*args.Subject) != voicelive.EmailCanvasTitle(canvas.fields["subject"]) {
		// The canvas is named after its email, as open_email_canvas names it.
		// The title goes before the subject line, so a try redone after the
		// subject changed has already renamed it.
		edits = append(edits, map[string]string{"command": "set_title", "title": voicelive.EmailCanvasTitle(*args.Subject)})
	}
	if header != voicelive.EmailCanvasHeader(canvas.target, canvas.fields) {
		edits = append(edits, map[string]string{"command": "block_replace", "block_id": canvas.firstBlockID, "content": header})
	}
	if args.Body != nil {
		// The other text runs go first, last to first, and the attachments
		// between them stay; the new text then takes the first text's place,
		// or follows the header when an attachment comes first.
		body := strings.TrimSpace(*args.Body) + "\n"
		runs := canvas.textRuns
		replace := len(runs) > 0 && !canvas.attachmentFirst
		kept := 0
		if replace {
			kept = 1
		}
		for index := len(runs) - 1; index >= kept; index-- {
			edits = append(edits, voicelive.BlockRunEdit("block_delete", runs[index]))
		}
		if replace {
			edit := voicelive.BlockRunEdit("block_replace", runs[0])
			edit["content"] = body
			edits = append(edits, edit)
		} else {
			edits = append(edits, map[string]string{"command": "block_insert_after", "block_id": canvas.firstBlockID, "content": body})
		}
	}
	if len(edits) == 0 {
		return voicelive.ErrorOutput("nothing_to_change"), false, nil
	}
	revisionID := canvas.revisionID
	for index, edit := range edits {
		edit["kind"], edit["parser_version"] = "edit_document", "markdown-v1"
		change, err := json.Marshal([]map[string]string{edit})
		if err != nil {
			return "", false, err
		}
		// Each step of each try is its own operation: a retried call makes
		// it once, and a redone try never replays an earlier try's step.
		invocationID := voiceLiveInvocationID(session, request)
		if attempt > 0 {
			invocationID += "_r" + strconv.Itoa(attempt)
		}
		if index > 0 {
			invocationID += "_" + strconv.Itoa(index)
		}
		result, err := s.documents.ApplySemanticMutation(ctx, document.ApplySemanticMutationInput{
			Principal: &principal, TargetKind: "room", TargetID: session.RoomID,
			DocumentID: args.DocumentID, SourceInvocationID: invocationID,
			SchemaVersion: "blocknote-semantic-v1", ExpectedRevisionID: revisionID, SemanticChange: change,
		})
		switch {
		case errors.Is(err, document.ErrVersionConflict), errors.Is(err, document.ErrConflict),
			err == nil && result.Status == document.SemanticMutationConflicted:
			return "", true, nil
		case errors.Is(err, document.ErrInvalidInput):
			// Block edits cannot keep comments anchored in the canvas.
			return voicelive.ErrorDetailOutput("canvas_locked", "This canvas is locked for direct live edits; use start_task with this document_id instead."), false, nil
		case err != nil:
			return "", false, err
		}
		revisionID = result.RevisionID
	}
	return voicelive.Output(map[string]string{
		"status": "changed", "document_id": args.DocumentID, "revision_id": revisionID,
		"next": "Tell the user in one short, warm sentence of your own what you changed in the email, as something you did.",
	}), false, nil
}

// attachVoiceLiveEmailFile copies a file the Agent reads (a Document in a
// Room or the Library, or a task's output) into the canvas as an attachment
// after its last block, so the draft or send carries it.
func (s *Service) attachVoiceLiveEmailFile(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall) (string, error) {
	var args voicelive.AttachEmailFileArguments
	if voicelive.DecodeArguments(request.Arguments, &args) != nil {
		return "", voicelive.ErrInvalid
	}
	canvasID, fileID := strings.TrimSpace(args.DocumentID), strings.TrimSpace(args.FileDocumentID)
	file := strings.TrimSpace(args.File)
	if canvasID == "" || (fileID == "") == (file == "") {
		return "", voicelive.ErrInvalid
	}
	principal, err := s.voiceLiveAgentPrincipal(ctx, session)
	if errors.Is(err, errVoiceLiveAgentUnavailable) {
		return voicelive.ErrorOutput("agent_unavailable"), nil
	}
	if err != nil {
		return "", err
	}
	canvas, err := s.voiceLiveCanvas(ctx, principal, canvasID)
	if output, handled := voiceLiveCanvasError(err); handled {
		return output, nil
	}
	if err != nil {
		return "", err
	}
	attachment, output, err := s.voiceLiveFileAttachment(ctx, session, principal, fileID, file)
	if output != "" || err != nil {
		return output, err
	}
	name := strings.Join(strings.Fields(attachment.name), " ")
	if runes := []rune(name); len(runes) > 255 {
		name = string(runes[:255])
	}
	invocationID := voiceLiveInvocationID(session, request)
	asset, err := s.documents.CreateAgentAsset(ctx, document.CreateAgentAssetInput{
		TenantID: principal.TenantID, AgentID: principal.AgentID, DocumentID: canvasID,
		Filename: name, OperationID: invocationID, Contents: bytes.NewReader(attachment.content),
	})
	switch {
	case errors.Is(err, document.ErrAssetQuotaExceeded):
		return voicelive.ErrorDetailOutput("file_too_large", "The attachment exceeds the 15 MB email size limit."), nil
	case errors.Is(err, document.ErrInvalidInput):
		return voicelive.ErrorDetailOutput("file_not_supported", "Email attachments support PDF, Office, image, text, and ZIP files only."), nil
	case errors.Is(err, document.ErrNotFound):
		return voicelive.ErrorOutput("document_not_found"), nil
	case err != nil:
		return "", err
	}
	// The file goes after the canvas's last block, whatever the user changed
	// meanwhile; a last block they just deleted is read again once.
	for attempt := 0; ; attempt++ {
		change, err := json.Marshal([]map[string]string{{
			"kind": "edit_document", "parser_version": "markdown-v1", "command": "file_insert_after",
			"block_id": canvas.lastBlockID, "asset_id": asset.Asset.ID, "name": name,
		}})
		if err != nil {
			return "", err
		}
		result, err := s.documents.ApplySemanticMutation(ctx, document.ApplySemanticMutationInput{
			Principal: &principal, TargetKind: "room", TargetID: session.RoomID,
			DocumentID: canvasID, SourceInvocationID: invocationID + strings.Repeat("_retry", attempt),
			SchemaVersion: "blocknote-semantic-v1", SemanticChange: change,
		})
		conflicted := errors.Is(err, document.ErrVersionConflict) || errors.Is(err, document.ErrConflict) ||
			err == nil && result.Status == document.SemanticMutationConflicted
		switch {
		case conflicted && attempt == 0:
			if canvas, err = s.voiceLiveCanvas(ctx, principal, canvasID); err != nil {
				if output, handled := voiceLiveCanvasError(err); handled {
					return output, nil
				}
				return "", err
			}
			continue
		case conflicted:
			// The user keeps editing it: hand back the canvas as it is now.
			latest, readErr := s.voiceLiveCanvas(ctx, principal, canvasID)
			if output, handled := voiceLiveCanvasError(readErr); handled {
				return output, nil
			}
			if readErr != nil {
				return "", readErr
			}
			return latest.changed(), nil
		case errors.Is(err, document.ErrInvalidInput):
			return voicelive.ErrorDetailOutput("canvas_locked", "This canvas is locked for direct live edits; use start_task with this document_id instead."), nil
		case err != nil:
			return "", err
		}
		return voicelive.Output(map[string]any{
			"status": "attached", "document_id": canvasID, "revision_id": result.RevisionID,
			"attached": name, "attachments": append(canvas.attachments, name),
			"next": "Tell the user in one short sentence that the file is attached to the email.",
		}), nil
	}
}

func voiceLiveCanvasError(err error) (string, bool) {
	switch {
	case errors.Is(err, document.ErrNotFound):
		return voicelive.ErrorOutput("document_not_found"), true
	case errors.Is(err, errNotEmailCanvas):
		return voicelive.ErrorOutput("not_email_canvas"), true
	}
	return "", false
}

// voiceLiveCanvasState is one revision of a canvas as the Agent reads it.
type voiceLiveCanvasState struct {
	// target is the mail app the canvas is sent from.
	target                                            string
	documentID, revisionID, firstBlockID, lastBlockID string
	hasMedia                                          bool
	fields                                            map[string]string
	// body is the Markdown after the header, attachment lines included.
	body string
	// text is the body without its attachment lines: what the email says.
	text string
	// textRuns are the body's text blocks, in runs between attachments.
	textRuns [][]string
	// attachmentFirst is an attachment right after the header.
	attachmentFirst bool
	// attachments names the files the email attaches, in canvas order.
	attachments []string
	// mediaInText is an image among the text, or media inside a text block,
	// which a text rewrite of the body would lose.
	mediaInText bool
}

// voiceLiveAttachmentLine is one attachment as the Markdown export writes a
// file block: a whole line linking a Document Asset.
var voiceLiveAttachmentLine = regexp.MustCompile(`(?m)^[ \t]*\[[^\n]*\]\(document-asset:[A-Za-z0-9][A-Za-z0-9_-]{0,63}\)[ \t]*\n?`)

// draftDigest names what a draft saved from the canvas contains: its
// recipients, subject and body. The draft's own MIME boundary differs on
// every save, so the raw message cannot say whether the content changed.
func (c voiceLiveCanvasState) draftDigest() string {
	sum := sha256.Sum256([]byte(strings.Join([]string{c.fields["to"], c.fields["cc"], c.fields["subject"], c.body}, "\x00")))
	return hex.EncodeToString(sum[:])
}

// changed tells the live model the canvas is not as it last saw it.
func (c voiceLiveCanvasState) changed() string {
	body, truncated := voicelive.Truncate(c.text, voiceLiveCanvasTextRunes)
	output := map[string]any{
		"error": "canvas_changed", "revision_id": c.revisionID,
		"to": c.fields["to"], "cc": c.fields["cc"], "subject": c.fields["subject"], "body": body,
		"attachments": c.attachments,
	}
	if truncated {
		output["truncated"] = true
	}
	return voicelive.Output(output)
}

type voiceLiveCanvasBlock struct {
	ID    string `json:"id"`
	Type  string `json:"type"`
	Props struct {
		Name string `json:"name"`
		URL  string `json:"url"`
	} `json:"props"`
	Children []voiceLiveCanvasBlock `json:"children"`
}

func voiceLiveMediaBlock(block voiceLiveCanvasBlock) bool {
	switch block.Type {
	case "image", "file", "video", "audio":
		return true
	}
	return false
}

// voiceLiveCanvasBody splits a canvas's blocks after its header into runs
// of text and the attachments around them. A file, video or audio block is
// an attachment wherever it sits; an image is one only after all the text,
// since an image among the text is part of what the email shows.
func voiceLiveCanvasBody(blocks []voiceLiveCanvasBlock) (runs [][]string, attachmentFirst bool, attachments []string, mediaInText bool) {
	if len(blocks) < 2 {
		return nil, false, nil, false
	}
	body := blocks[1:]
	end := len(body)
	for end > 0 && voiceLiveMediaBlock(body[end-1]) && len(body[end-1].Children) == 0 {
		end--
	}
	attachment := func(index int) bool {
		block := body[index]
		if !voiceLiveMediaBlock(block) || len(block.Children) > 0 {
			return false
		}
		return index >= end || block.Type != "image"
	}
	var run []string
	for index, block := range body {
		if attachment(index) {
			if run != nil {
				runs, run = append(runs, run), nil
			}
			name := block.Props.Name
			if name == "" {
				name = block.Type
			}
			attachments = append(attachments, name)
			continue
		}
		run = append(run, block.ID)
		mediaInText = mediaInText || voiceLiveMediaBlock(block) || voiceLiveMedia(block.Children)
	}
	if run != nil {
		runs = append(runs, run)
	}
	return runs, attachment(0), attachments, mediaInText
}

// voiceLiveMedia says whether blocks hold an image or a file (an email
// canvas's attachment): a text rewrite of the body would turn them into text.
func voiceLiveMedia(blocks []voiceLiveCanvasBlock) bool {
	for _, block := range blocks {
		switch block.Type {
		case "image", "file", "video", "audio":
			return true
		}
		if voiceLiveMedia(block.Children) {
			return true
		}
	}
	return false
}

// voiceLiveDocumentState is one revision of a Document as the Agent reads it.
type voiceLiveDocumentState struct {
	documentID, revisionID, firstBlockID, lastBlockID string
	hasMedia                                          bool
	blocks, markdown                                  []byte
}

// voiceLiveDocument reads the latest Document as the Agent. The exports
// carry no revision, so they count only when the body's Revision is the same
// before and after them; a semantic change then names that Revision as its
// base.
func (s *Service) voiceLiveDocument(ctx context.Context, principal agentcredential.Principal, documentID string) (voiceLiveDocumentState, error) {
	head := func() (string, error) {
		revisionID, err := s.queries.SnapshotVoiceLiveCanvasRevision(ctx, store.SnapshotVoiceLiveCanvasRevisionParams{DocumentID: documentID, TenantID: principal.TenantID})
		if errors.Is(err, pgx.ErrNoRows) {
			return "", document.ErrNotFound
		}
		return revisionID, err
	}
	for attempt := 0; attempt < 3; attempt++ {
		before, err := head()
		if err != nil {
			return voiceLiveDocumentState{}, err
		}
		blocksExport, err := s.canvas.CanvasExport(ctx, principal.TenantID, principal.AgentID, documentID, "blocks")
		if err != nil {
			return voiceLiveDocumentState{}, err
		}
		markdown, err := s.canvas.CanvasExport(ctx, principal.TenantID, principal.AgentID, documentID, "markdown")
		if err != nil {
			return voiceLiveDocumentState{}, err
		}
		after, err := head()
		if err != nil {
			return voiceLiveDocumentState{}, err
		}
		if before != after {
			continue
		}
		var idBlocks struct {
			Blocks []voiceLiveCanvasBlock `json:"blocks"`
		}
		if json.Unmarshal(blocksExport, &idBlocks) != nil {
			return voiceLiveDocumentState{}, document.ErrRevisionUnavailable
		}
		state := voiceLiveDocumentState{
			documentID: documentID, revisionID: after, hasMedia: voiceLiveMedia(idBlocks.Blocks),
			blocks: blocksExport, markdown: markdown,
		}
		if len(idBlocks.Blocks) > 0 {
			state.firstBlockID, state.lastBlockID = idBlocks.Blocks[0].ID, idBlocks.Blocks[len(idBlocks.Blocks)-1].ID
		}
		return state, nil
	}
	return voiceLiveDocumentState{}, document.ErrRevisionUnavailable
}

// voiceLiveCanvasText is a canvas's Markdown without its header, and the
// text of that body without attachment lines, as the live model reads it.
func voiceLiveCanvasText(markdown string) (body, text string) {
	body = agentconnectedapps.CanvasHeaderFence.ReplaceAllString(markdown, "")
	return body, strings.TrimSpace(voiceLiveAttachmentLine.ReplaceAllString(body, "")) + "\n"
}

// voiceLiveCanvas reads the latest Gmail canvas as the Agent.
func (s *Service) voiceLiveCanvas(ctx context.Context, principal agentcredential.Principal, documentID string) (voiceLiveCanvasState, error) {
	state, err := s.voiceLiveDocument(ctx, principal, documentID)
	if err != nil {
		return voiceLiveCanvasState{}, err
	}
	var headerBlocks struct {
		Blocks []agentconnectedapps.CanvasBlock `json:"blocks"`
	}
	var idBlocks struct {
		Blocks []voiceLiveCanvasBlock `json:"blocks"`
	}
	if json.Unmarshal(state.blocks, &headerBlocks) != nil || json.Unmarshal(state.blocks, &idBlocks) != nil || state.firstBlockID == "" {
		return voiceLiveCanvasState{}, errNotEmailCanvas
	}
	runs, attachmentFirst, attachments, mediaInText := voiceLiveCanvasBody(idBlocks.Blocks)
	body, text := voiceLiveCanvasText(string(state.markdown))
	header, ok := agentconnectedapps.ReadCanvasHeader(headerBlocks.Blocks)
	if !ok || !agentconnectedapps.IsMailCanvasTarget(header.Target) {
		return voiceLiveCanvasState{}, errNotEmailCanvas
	}
	return voiceLiveCanvasState{
		target: header.Target, documentID: documentID, revisionID: state.revisionID, firstBlockID: state.firstBlockID, lastBlockID: state.lastBlockID,
		hasMedia: state.hasMedia, fields: header.Fields, body: body,
		text:     text,
		textRuns: runs, attachmentFirst: attachmentFirst, attachments: attachments, mediaInText: mediaInText,
	}, nil
}

package agentconnectedapps

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// draftReadTool reads the draft a send-draft call sends. The call names only
// the draft, so TeamHub reads it to show what will be sent.
var draftReadTool = map[string]string{
	"GMAIL_SEND_DRAFT":       "GMAIL_GET_DRAFT",
	"OUTLOOK_SEND_DRAFT":     "OUTLOOK_GET_MESSAGE",
	"FEISHU_MAIL_SEND_DRAFT": "FEISHU_MAIL_GET_DRAFT",
}

const (
	maxCardInput = 8000
	maxCardBody  = 20000
	maxCardValue = 4000
)

// describeConfirmation builds the card from the stored call alone. Titles and
// fields come from the call's own arguments, never from text the Agent wrote
// about the call. It returns complete=false when security-relevant targets or
// operations cannot be shown in full on the card.
func describeConfirmation(connection externalsource.AgentToolConnection, action confirmationAction) (typedcard.ConnectorWriteView, bool) {
	account := connection.IdentityLabel
	if account == "" {
		account = connection.DisplayName
	}
	card := typedcard.ConnectorWriteView{Kind: "change", App: connection.AppKey, Account: account}
	card.Tool = action.ToolSlug
	// A tool without its own layout below shows its exact arguments.
	card.Title = "Run " + action.ToolSlug
	args := action.Arguments
	structured := true
	complete := true
	omitRawInput := false
	switch action.ToolSlug {
	case "GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD":
		to := append(strs(args, "recipient_email"), strs(args, "extra_recipients")...)
		message := &typedcard.ConnectorWriteMessage{
			To: to, Cc: strs(args, "cc"), Bcc: strs(args, "bcc"), Subject: str(args, "subject"),
			Body: truncate(firstString(args, "body", "message_body"), maxCardBody), Format: htmlOrText(args["is_html"]),
			Attachments: fileNames(args["attachment"]),
		}
		card.Title = mailTitle("Send an email", to)
		if action.ToolSlug == "GMAIL_REPLY_TO_THREAD" {
			card.Title = mailTitle("Reply to an email", to)
			message.Destination = "Gmail thread " + str(args, "thread_id")
		}
		card.Kind, card.Message = "message", message
	case "OUTLOOK_SEND_EMAIL":
		to := strs(args, "to")
		card.Kind, card.Title = "message", mailTitle("Send an email", to)
		card.Message = &typedcard.ConnectorWriteMessage{
			To: to, Cc: strs(args, "cc_emails"), Bcc: strs(args, "bcc_emails"), Subject: str(args, "subject"),
			Body: truncate(str(args, "body"), maxCardBody), Format: htmlOrText(args["is_html"]),
		}
	case "GMAIL_SEND_DRAFT", "OUTLOOK_SEND_DRAFT", "FEISHU_MAIL_SEND_DRAFT":
		// The draft's content is read and filled in by the caller.
		card.Kind, card.Title = "message", "Send an email"
	case "SLACK_SEND_MESSAGE":
		card.Kind, card.Title = "message", "Send a Slack message"
		card.Message = &typedcard.ConnectorWriteMessage{
			Destination: slackDestination(str(args, "channel"), str(args, "thread_ts")),
			Body:        truncate(str(args, "markdown_text"), maxCardBody), Format: "markdown",
		}
	case "SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK":
		card.Kind, card.Title = "message", "Share files in Slack"
		card.Message = &typedcard.ConnectorWriteMessage{
			Destination: slackDestination(strings.Join(strs(args, "channels"), ", "), str(args, "thread_ts")),
			Body:        truncate(str(args, "initial_comment"), maxCardBody), Format: "mrkdwn", Attachments: fileNames(args["file"]),
		}
	case "GITHUB_CREATE_AN_ISSUE_COMMENT":
		target := githubRepo(args) + "#" + str(args, "issue_number")
		card.Kind, card.Title = "message", "Comment on "+target
		card.Message = &typedcard.ConnectorWriteMessage{
			Destination: "GitHub " + target, Body: truncate(str(args, "body"), maxCardBody), Format: "markdown",
		}
	case "GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST":
		target := githubRepo(args) + "#" + firstString(args, "pull_number", "pull_request_number")
		card.Kind, card.Title = "message", "Comment on "+target
		card.Message = &typedcard.ConnectorWriteMessage{
			Destination: "GitHub " + target, Body: truncate(str(args, "body"), maxCardBody), Format: "markdown",
		}
	case "GITHUB_CREATE_AN_ISSUE":
		repository := githubRepo(args)
		card.Kind, card.Title = "message", "Create an issue in "+repository
		card.Message = &typedcard.ConnectorWriteMessage{
			Destination: "GitHub " + repository, Subject: str(args, "title"),
			Body: truncate(str(args, "body"), maxCardBody), Format: "markdown",
		}
	case "GITHUB_CREATE_A_PULL_REQUEST":
		repository := githubRepo(args)
		card.Title = githubRepoTitle("Create a pull request", repository)
		card.Fields = fields(
			"Repository", repository,
			"Title", str(args, "title"),
			"Head", str(args, "head"),
			"Base", str(args, "base"),
			"Draft", str(args, "draft"),
			"Body", str(args, "body"),
		)
	case "GITHUB_UPDATE_A_PULL_REQUEST":
		repository := githubRepo(args)
		pullNumber := firstString(args, "pull_number", "pull_request_number")
		target := repository
		if pullNumber != "" {
			target = repository + "#" + pullNumber
		}
		card.Title = "Update pull request " + target
		card.Fields = fields(
			"Repository", repository,
			"Pull request", pullNumber,
			"Title", str(args, "title"),
			"State", str(args, "state"),
			"Base", str(args, "base"),
			"Body", str(args, "body"),
		)
	case "GITHUB_REQUEST_REVIEWERS_FOR_A_PULL_REQUEST":
		repository := githubRepo(args)
		pullNumber := firstString(args, "pull_number", "pull_request_number")
		target := repository
		if pullNumber != "" {
			target = repository + "#" + pullNumber
		}
		card.Title = "Request reviewers on " + target
		card.Fields = fields(
			"Repository", repository,
			"Pull request", pullNumber,
			"Reviewers", strings.Join(strs(args, "reviewers"), ", "),
			"Team reviewers", strings.Join(strs(args, "team_reviewers"), ", "),
		)
	case "GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM":
		repository := githubRepo(args)
		card.Title = githubRepoTitle("Sync fork branch", repository)
		card.Fields = fields(
			"Repository", repository,
			"Branch", str(args, "branch"),
		)
	case "GITHUB_CREATE_A_REFERENCE":
		repository := githubRepo(args)
		card.Title = githubRepoTitle("Create Git reference", repository)
		card.Fields = fields(
			"Repository", repository,
			"Ref", str(args, "ref"),
			"SHA", str(args, "sha"),
		)
	case "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS":
		if !argsOnlyHaveKeys(args, "owner", "repo", "path", "branch", "message", "content", "sha", "committer", "author") {
			structured = false
			break
		}
		repository := githubRepo(args)
		path := str(args, "path")
		if path != "" && repository != "" {
			card.Title = "Update " + path + " in " + repository
		} else {
			card.Title = githubRepoTitle("Update file", repository)
		}
		card.RequiresReview = true
		omitRawInput = true
		card.Fields = fields(
			"Repository", repository,
			"Path", path,
			"Branch", str(args, "branch"),
			"SHA", str(args, "sha"),
			"Commit message", str(args, "message"),
			"Content", githubFileContentPreview(str(args, "content")),
		)
	case "GITHUB_COMMIT_MULTIPLE_FILES":
		repository := githubRepo(args)
		card.Title = githubRepoTitle("Commit files", repository)
		card.RequiresReview = true
		omitRawInput = true
		summary, ok := githubCommitSummary(args)
		if !ok {
			structured = false
		} else {
			card.Fields = fields(
				"Repository", repository,
				"Branch", firstString(args, "branch", "base_branch"),
				"Force", summary.forceText,
				"Create branch", summary.createBranchText,
				"Commit message", firstString(args, "message", "commit_message"),
				"Deletes", summary.deletesText,
				"Upserts", summary.upsertsText,
			)
		}
	case "GITHUB_CREATE_A_TREE":
		if !argsOnlyHaveKeys(args, "owner", "repo", "base_tree", "tree") {
			structured = false
			break
		}
		repository := githubRepo(args)
		card.Title = githubRepoTitle("Create a Git tree", repository)
		card.RequiresReview = true
		omitRawInput = true
		entriesText, ok := githubTreeSummary(args)
		if !ok {
			structured = false
		} else {
			baseTree := str(args, "base_tree")
			if baseTree == "" {
				baseTree = "(none - full tree replacement)"
			}
			card.Fields = fields(
				"Repository", repository,
				"Base tree", baseTree,
				"Entries", entriesText,
			)
		}
	case "NOTION_CREATE_NOTION_PAGE":
		card.Title = "Create Notion page: " + str(args, "title")
		card.Fields = fields("Parent", str(args, "parent_id"), "Title", str(args, "title"), "Content", str(args, "markdown"))
	case "NOTION_ADD_MULTIPLE_PAGE_CONTENT":
		card.Title = "Append to a Notion page"
		card.Fields = fields("Page", str(args, "parent_block_id"), "Content", jsonValue(args["content_blocks"]))
	case "NOTION_UPDATE_PAGE_MARKDOWN":
		card.Title = "Edit a Notion page"
		card.Fields = fields("Page", str(args, "page_id"), "Changes", jsonValue(args["update_content"]))
	case "LINEAR_CREATE_ISSUE", "LINEAR_CREATE_LINEAR_ISSUE":
		title := str(args, "title")
		if title != "" {
			card.Title = "Create Linear issue: " + title
		} else {
			card.Title = "Create a Linear issue"
		}
		card.Fields = fields(
			"Team", firstString(args, "team_id", "teamId"),
			"Title", title,
			"Priority", str(args, "priority"),
			"Description", str(args, "description"),
		)
	case "LINEAR_UPDATE_ISSUE", "LINEAR_UPDATE_LINEAR_ISSUE":
		issue := firstString(args, "issue_id", "issueId", "id")
		if issue != "" {
			card.Title = "Update Linear issue " + issue
		} else {
			card.Title = "Update a Linear issue"
		}
		card.Fields = fields(
			"Issue", issue,
			"Title", str(args, "title"),
			"State", firstString(args, "state_id", "stateId", "state"),
			"Priority", str(args, "priority"),
			"Description", str(args, "description"),
		)
	case "LINEAR_CREATE_COMMENT", "LINEAR_CREATE_LINEAR_COMMENT":
		issue := firstString(args, "issue_id", "issueId")
		if issue != "" {
			card.Title = "Comment on Linear issue " + issue
		} else {
			card.Title = "Comment on a Linear issue"
		}
		card.Fields = fields(
			"Issue", issue,
			"Comment", str(args, "body"),
		)
	default:
		structured = false
	}
	if !structured {
		card.Title = "Run " + action.ToolSlug
		card.Fields = nil
		card.Message = nil
		fullJSON := jsonText(action.Arguments, math.MaxInt)
		card.Input = truncate(fullJSON, maxCardInput)
		complete = utf8.RuneCountInString(fullJSON) <= maxCardInput
	} else if omitRawInput {
		card.Input = ""
	} else {
		card.Input = jsonText(action.Arguments, maxCardInput)
	}
	card.Title = truncate(card.Title, 200)
	return card, complete
}

// readDraft reads the draft a send-draft call sends, in the shape the card shows.
func (s *Service) readDraft(ctx context.Context, connection externalsource.AgentToolConnection, action confirmationAction) (*typedcard.ConnectorWriteMessage, error) {
	read := draftReadTool[action.ToolSlug]
	if action.ToolSlug == "FEISHU_MAIL_SEND_DRAFT" {
		data, err := s.readTool(ctx, connection, read, action.ToolVersion, map[string]any{"draft_id": str(action.Arguments, "draft_id")})
		if err != nil {
			return nil, err
		}
		message, ok := data["message"].(map[string]any)
		if !ok {
			return nil, errDraftUnreadable
		}
		return feishuDraftMessage(message), nil
	}
	if action.ToolSlug == "GMAIL_SEND_DRAFT" {
		data, err := s.readTool(ctx, connection, read, action.ToolVersion, map[string]any{"draft_id": str(action.Arguments, "draft_id"), "format": "full"})
		if err != nil {
			return nil, err
		}
		message, ok := data["message"].(map[string]any)
		if !ok {
			return nil, errDraftUnreadable
		}
		return gmailDraftMessage(message)
	}
	id := str(action.Arguments, "message_id")
	data, err := s.readTool(ctx, connection, read, action.ToolVersion, map[string]any{"message_id": id})
	if err != nil {
		return nil, err
	}
	message := outlookDraftMessage(data)
	attachments, err := s.readTool(ctx, connection, "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS", action.ToolVersion,
		map[string]any{"message_id": id, "response_detail": "minimal", "top": 1000})
	if err != nil {
		return nil, err
	}
	if items, ok := attachments["value"].([]any); ok {
		message.Attachments = fileNames(items)
	}
	return message, nil
}

// feishuDraftMessage reads a Feishu draft, which TeamHub's own tool already
// returns in the CLI's mail shape.
func feishuDraftMessage(message map[string]any) *typedcard.ConnectorWriteMessage {
	addresses := func(key string) []string {
		list, _ := message[key].([]any)
		emails := make([]string, 0, len(list))
		for _, item := range list {
			if entry, ok := item.(map[string]any); ok && str(entry, "email") != "" {
				emails = append(emails, str(entry, "email"))
			}
		}
		return emails
	}
	draft := &typedcard.ConnectorWriteMessage{
		To: addresses("to"), Cc: addresses("cc"), Bcc: addresses("bcc"), Subject: str(message, "subject"),
		Body: truncate(str(message, "bodyText"), maxCardBody), Format: "text", Attachments: fileNames(message["attachments"]),
	}
	if html := str(message, "bodyHtml"); html != "" {
		draft.Body, draft.Format = truncate(html, maxCardBody), "html"
	}
	return draft
}

func gmailDraftMessage(message map[string]any) (*typedcard.ConnectorWriteMessage, error) {
	payload, _ := message["payload"].(map[string]any)
	header := func(name string) string {
		headers, _ := payload["headers"].([]any)
		for _, item := range headers {
			if entry, ok := item.(map[string]any); ok && strings.EqualFold(str(entry, "name"), name) {
				return str(entry, "value")
			}
		}
		return ""
	}
	result := &typedcard.ConnectorWriteMessage{
		To: addressList(header("to")), Cc: addressList(header("cc")), Bcc: addressList(header("bcc")),
		Subject: header("subject"), Format: "text",
	}
	var text, html string
	var visit func(part map[string]any) error
	visit = func(part map[string]any) error {
		body, _ := part["body"].(map[string]any)
		mime := str(part, "mimeType")
		if name := str(part, "filename"); name != "" {
			result.Attachments = append(result.Attachments, name)
		} else if data := str(body, "data"); data != "" && (mime == "text/plain" || mime == "text/html") {
			decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(data, "="))
			if err != nil || !utf8.Valid(decoded) {
				return errDraftUnreadable
			}
			if mime == "text/html" {
				html = string(decoded)
			} else {
				text = string(decoded)
			}
		}
		parts, _ := part["parts"].([]any)
		for _, item := range parts {
			if child, ok := item.(map[string]any); ok {
				if err := visit(child); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if payload != nil {
		if err := visit(payload); err != nil {
			return nil, err
		}
	}
	switch {
	case html != "":
		result.Body, result.Format = html, "html"
	case text != "":
		result.Body = text
	default:
		result.Body = str(message, "messageText")
	}
	result.Body = truncate(result.Body, maxCardBody)
	return result, nil
}

func outlookDraftMessage(data map[string]any) *typedcard.ConnectorWriteMessage {
	recipients := func(key string) []string {
		items, _ := data[key].([]any)
		addresses := make([]string, 0, len(items))
		for _, item := range items {
			entry, _ := item.(map[string]any)
			address, _ := entry["emailAddress"].(map[string]any)
			if value := str(address, "address"); value != "" {
				if name := str(address, "name"); name != "" && name != value {
					value = name + " <" + value + ">"
				}
				addresses = append(addresses, value)
			}
		}
		return addresses
	}
	body, _ := data["body"].(map[string]any)
	return &typedcard.ConnectorWriteMessage{
		To: recipients("toRecipients"), Cc: recipients("ccRecipients"), Bcc: recipients("bccRecipients"),
		Subject: str(data, "subject"), Body: truncate(str(body, "content"), maxCardBody),
		Format: htmlOrText(strings.EqualFold(str(body, "contentType"), "html")),
	}
}

func mailTitle(verb string, to []string) string {
	switch len(to) {
	case 0:
		return verb
	case 1:
		return verb + " to " + to[0]
	default:
		return fmt.Sprintf("%s to %s and %d others", verb, to[0], len(to)-1)
	}
}

func slackDestination(channel, thread string) string {
	destination := "Slack " + channel
	if thread != "" {
		destination += ", thread " + thread
	}
	return destination
}

// str reads an argument as display text; numbers keep their JSON form.
func str(values map[string]any, key string) string {
	switch value := values[key].(type) {
	case string:
		return value
	case json.Number:
		return value.String()
	case float64:
		return fmt.Sprint(int64(value))
	case nil:
		return ""
	default:
		return fmt.Sprint(value)
	}
}

func firstString(values map[string]any, keys ...string) string {
	for _, key := range keys {
		if value := str(values, key); value != "" {
			return value
		}
	}
	return ""
}

func strs(values map[string]any, key string) []string {
	switch value := values[key].(type) {
	case string:
		if value == "" {
			return nil
		}
		return []string{value}
	case []any:
		items := make([]string, 0, len(value))
		for _, item := range value {
			if text, ok := item.(string); ok && text != "" {
				items = append(items, text)
			}
		}
		return items
	case []string:
		return value
	default:
		return nil
	}
}

func addressList(header string) []string {
	var addresses []string
	for _, item := range strings.Split(header, ",") {
		if item = strings.TrimSpace(item); item != "" {
			addresses = append(addresses, item)
		}
	}
	return addresses
}

func fileNames(value any) []string {
	var items []any
	switch typed := value.(type) {
	case []any:
		items = typed
	case map[string]any:
		items = []any{typed}
	}
	names := make([]string, 0, len(items))
	for _, item := range items {
		if entry, ok := item.(map[string]any); ok {
			if name := str(entry, "name"); name != "" {
				names = append(names, name)
			}
		}
	}
	return names
}

func htmlOrText(html any) string {
	if html == true {
		return "html"
	}
	return "text"
}

// fields pairs labels with values and drops empty values.
func fields(pairs ...string) []typedcard.ConnectorWriteField {
	var result []typedcard.ConnectorWriteField
	for index := 0; index+1 < len(pairs); index += 2 {
		if strings.TrimSpace(pairs[index+1]) != "" {
			result = append(result, typedcard.ConnectorWriteField{Label: pairs[index], Value: truncate(pairs[index+1], maxCardValue)})
		}
	}
	return result
}

func jsonValue(value any) string {
	if value == nil {
		return ""
	}
	return jsonText(value, maxCardValue)
}

func jsonText(value any, limit int) string {
	encoded, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return ""
	}
	return truncate(string(encoded), limit)
}

func truncate(value string, limit int) string {
	if utf8.RuneCountInString(value) <= limit {
		return value
	}
	return string([]rune(value)[:limit]) + "…"
}

func githubRepo(args map[string]any) string {
	owner, repo := str(args, "owner"), str(args, "repo")
	if owner == "" && repo == "" {
		return ""
	}
	return owner + "/" + repo
}

func githubRepoTitle(verb, repository string) string {
	if repository == "" {
		return verb
	}
	return verb + " in " + repository
}

// githubFileContentPreview keeps a content digest and bounded preview so two
// different file writes never render identically on the confirmation card.
func githubFileContentPreview(raw string) string {
	if raw == "" {
		return ""
	}
	text := raw
	if decoded, err := base64.StdEncoding.DecodeString(strings.ReplaceAll(raw, "\n", "")); err == nil && utf8.Valid(decoded) && len(decoded) > 0 {
		text = string(decoded)
	}
	sum := sha256.Sum256([]byte(text))
	header := fmt.Sprintf("(%d bytes, sha256 %s)\n", len(text), hex.EncodeToString(sum[:6]))
	return header + truncate(text, maxCardValue-utf8.RuneCountInString(header)-1)
}

func argsOnlyHaveKeys(args map[string]any, allowed ...string) bool {
	for key := range args {
		matched := false
		for _, candidate := range allowed {
			if key == candidate {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

type githubCommitDisplay struct {
	upsertsText      string
	deletesText      string
	forceText        string
	createBranchText string
}

// githubCommitSummary enumerates every upsert, delete, and semantic flag in
// full. It returns ok=false if any argument key is unrecognized or if any path
// list would be truncated, forcing the caller to fall back to full JSON or
// refuse confirmation.
func githubCommitSummary(args map[string]any) (githubCommitDisplay, bool) {
	if !argsOnlyHaveKeys(args, "owner", "repo", "branch", "base_branch", "message", "commit_message", "upserts", "deletes", "files", "force", "create_branch") {
		return githubCommitDisplay{}, false
	}
	var out githubCommitDisplay
	if rawForce, exists := args["force"]; exists && rawForce != nil {
		flag, isBool := rawForce.(bool)
		if !isBool {
			return githubCommitDisplay{}, false
		}
		if flag {
			out.forceText = "true (force-update branch)"
		}
	}
	if rawCreate, exists := args["create_branch"]; exists && rawCreate != nil {
		flag, isBool := rawCreate.(bool)
		if !isBool {
			return githubCommitDisplay{}, false
		}
		if flag {
			out.createBranchText = "true"
		}
	}
	var upsertLines, deleteLines []string
	var sawRecognized bool

	if rawUpserts, exists := args["upserts"]; exists && rawUpserts != nil {
		items, isList := rawUpserts.([]any)
		if !isList {
			return githubCommitDisplay{}, false
		}
		sawRecognized = true
		for _, entry := range items {
			item, isMap := entry.(map[string]any)
			if !isMap || !argsOnlyHaveKeys(item, "path", "content", "encoding", "mode") {
				return githubCommitDisplay{}, false
			}
			path := strings.TrimSpace(str(item, "path"))
			if path == "" {
				return githubCommitDisplay{}, false
			}
			if content, hasContent := item["content"].(string); hasContent {
				upsertLines = append(upsertLines, fmt.Sprintf("%s (%d bytes)", path, len(content)))
			} else {
				upsertLines = append(upsertLines, path)
			}
		}
	}

	if rawDeletes, exists := args["deletes"]; exists && rawDeletes != nil {
		items, isList := rawDeletes.([]any)
		if !isList {
			return githubCommitDisplay{}, false
		}
		sawRecognized = true
		for _, entry := range items {
			switch typed := entry.(type) {
			case string:
				if strings.TrimSpace(typed) == "" {
					return githubCommitDisplay{}, false
				}
				deleteLines = append(deleteLines, strings.TrimSpace(typed))
			case map[string]any:
				if !argsOnlyHaveKeys(typed, "path") {
					return githubCommitDisplay{}, false
				}
				path := strings.TrimSpace(str(typed, "path"))
				if path == "" {
					return githubCommitDisplay{}, false
				}
				deleteLines = append(deleteLines, path)
			default:
				return githubCommitDisplay{}, false
			}
		}
	}

	if rawFiles, exists := args["files"]; exists && rawFiles != nil {
		items, isList := rawFiles.([]any)
		if !isList {
			return githubCommitDisplay{}, false
		}
		sawRecognized = true
		for _, entry := range items {
			item, isMap := entry.(map[string]any)
			if !isMap || !argsOnlyHaveKeys(item, "path", "content", "encoding", "mode", "action", "delete", "deleted") {
				return githubCommitDisplay{}, false
			}
			path := strings.TrimSpace(str(item, "path"))
			if path == "" {
				return githubCommitDisplay{}, false
			}
			action := strings.ToLower(strings.TrimSpace(str(item, "action")))
			if action == "delete" || item["delete"] == true || item["deleted"] == true {
				deleteLines = append(deleteLines, path)
				continue
			}
			if content, hasContent := item["content"].(string); hasContent {
				upsertLines = append(upsertLines, fmt.Sprintf("%s (%d bytes)", path, len(content)))
			} else {
				upsertLines = append(upsertLines, path)
			}
		}
	}

	if !sawRecognized || (len(upsertLines) == 0 && len(deleteLines) == 0) {
		return githubCommitDisplay{}, false
	}
	if len(upsertLines) > 0 {
		out.upsertsText = fmt.Sprintf("%d file(s):\n%s", len(upsertLines), strings.Join(upsertLines, "\n"))
		if utf8.RuneCountInString(out.upsertsText) > maxCardValue {
			return githubCommitDisplay{}, false
		}
	}
	if len(deleteLines) > 0 {
		out.deletesText = fmt.Sprintf("%d file(s) deleted:\n%s", len(deleteLines), strings.Join(deleteLines, "\n"))
		if utf8.RuneCountInString(out.deletesText) > maxCardValue {
			return githubCommitDisplay{}, false
		}
	}
	return out, true
}

// githubTreeSummary enumerates every Git tree entry in full, flagging explicit
// sha:null deletions. It returns ok=false when any entry key is unrecognized or
// when the list would be truncated.
func githubTreeSummary(args map[string]any) (string, bool) {
	rawTree, exists := args["tree"]
	if !exists || rawTree == nil {
		return "", false
	}
	items, isList := rawTree.([]any)
	if !isList || len(items) == 0 {
		return "", false
	}
	lines := make([]string, 0, len(items))
	for _, entry := range items {
		item, isMap := entry.(map[string]any)
		if !isMap || !argsOnlyHaveKeys(item, "path", "mode", "type", "sha", "content") {
			return "", false
		}
		path := strings.TrimSpace(str(item, "path"))
		if path == "" {
			return "", false
		}
		shaVal, hasSHA := item["sha"]
		if hasSHA && shaVal == nil {
			lines = append(lines, "[DELETE] "+path)
			continue
		}
		mode := str(item, "mode")
		kind := str(item, "type")
		meta := strings.TrimSpace(strings.TrimSpace(mode + " " + kind))
		if content, hasContent := item["content"].(string); hasContent {
			if meta != "" {
				lines = append(lines, fmt.Sprintf("%s (%s, %d bytes)", path, meta, len(content)))
			} else {
				lines = append(lines, fmt.Sprintf("%s (%d bytes)", path, len(content)))
			}
		} else if meta != "" {
			lines = append(lines, fmt.Sprintf("%s (%s)", path, meta))
		} else {
			lines = append(lines, path)
		}
	}
	summary := fmt.Sprintf("%d entry(s):\n%s", len(lines), strings.Join(lines, "\n"))
	if utf8.RuneCountInString(summary) > maxCardValue {
		return "", false
	}
	return summary, true
}

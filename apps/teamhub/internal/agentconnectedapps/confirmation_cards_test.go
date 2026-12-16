package agentconnectedapps

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

func TestDescribeConfirmationBuildsCardFromTheCall(t *testing.T) {
	connection := externalsource.AgentToolConnection{AppKey: "slack", IdentityLabel: "Acme"}
	card, complete := describeConfirmation(connection, confirmationAction{ToolSlug: "SLACK_SEND_MESSAGE", Arguments: map[string]any{
		"channel": "C123", "markdown_text": "**Ship it**", "thread_ts": "1700.1",
	}})
	if !complete || card.Kind != "message" || card.Title != "Send a Slack message" || card.Message.Format != "markdown" ||
		card.Message.Body != "**Ship it**" ||
		card.Message.Destination != "Slack C123, thread 1700.1" || card.Account != "Acme" {
		t.Fatalf("slack card %+v message %+v complete=%v", card, card.Message, complete)
	}

	github := externalsource.AgentToolConnection{AppKey: "github", IdentityLabel: "@alice"}
	card, complete = describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_AN_ISSUE_COMMENT", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "issue_number": float64(42), "body": "Looks good",
	}})
	if !complete || card.Kind != "message" || card.Title != "Comment on acme/api#42" || card.Message.Destination != "GitHub acme/api#42" ||
		card.Message.Body != "Looks good" || card.Message.Format != "markdown" {
		t.Fatalf("github comment card %+v message %+v complete=%v", card, card.Message, complete)
	}
	card, complete = describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_AN_ISSUE", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "title": "Login fails", "body": "Steps",
	}})
	if !complete || card.Kind != "message" || card.Title != "Create an issue in acme/api" || card.Message.Subject != "Login fails" ||
		card.Message.Destination != "GitHub acme/api" || card.Message.Body != "Steps" {
		t.Fatalf("github issue card %+v message %+v complete=%v", card, card.Message, complete)
	}

	linear := externalsource.AgentToolConnection{AppKey: "linear", IdentityLabel: "Acme Linear"}
	card, complete = describeConfirmation(linear, confirmationAction{ToolSlug: "LINEAR_UPDATE_LINEAR_ISSUE", Arguments: map[string]any{
		"issue_id": "ENG-42", "title": "Fix race", "state_id": "done",
	}})
	if !complete || card.Title != "Update Linear issue ENG-42" || len(card.Fields) != 3 {
		t.Fatalf("linear update card %+v complete=%v", card, complete)
	}
}

func TestDescribeConfirmationGitHubStructuredLayoutsAndCompleteness(t *testing.T) {
	github := externalsource.AgentToolConnection{AppKey: "github", IdentityLabel: "@alice"}

	// Large PR body > 8000 runes still renders cleanly with structured fields.
	prCard, ok := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_A_PULL_REQUEST", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "title": "Ship v2", "head": "feat/v2", "base": "main",
		"body": strings.Repeat("a", maxCardInput+500),
	}})
	if !ok || prCard.Title != "Create a pull request in acme/api" || len(prCard.Fields) < 4 {
		t.Fatalf("PR card=%+v ok=%v", prCard, ok)
	}

	// Commit with large file bodies (> 8000 chars) shows all paths and marks RequiresReview.
	commitCard, ok := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "feat/docs", "message": "Update docs",
		"upserts": []any{
			map[string]any{"path": "docs/a.md", "content": strings.Repeat("x", maxCardInput+1000)},
			map[string]any{"path": "docs/b.md", "content": "small"},
		},
		"deletes": []any{map[string]any{"path": "docs/old.md"}},
	}})
	if !ok || !commitCard.RequiresReview || commitCard.Input != "" || commitCard.Title != "Commit files in acme/api" {
		t.Fatalf("commit card=%+v ok=%v", commitCard, ok)
	}
	var sawDeletes, sawUpserts bool
	for _, field := range commitCard.Fields {
		if field.Label == "Deletes" && strings.Contains(field.Value, "docs/old.md") {
			sawDeletes = true
		}
		if field.Label == "Upserts" && strings.Contains(field.Value, "docs/a.md") && strings.Contains(field.Value, "docs/b.md") {
			sawUpserts = true
		}
	}
	if !sawDeletes || !sawUpserts {
		t.Fatalf("expected both Deletes and Upserts fields: %+v", commitCard.Fields)
	}

	// Oversized path list (> maxCardValue) MUST fail closed (complete=false) instead of truncating paths.
	manyDeletes := make([]any, 0, 200)
	for i := range 200 {
		manyDeletes = append(manyDeletes, map[string]any{"path": "very/long/directory/structure/file_" + strings.Repeat("z", 30) + string(rune('a'+i%26))})
	}
	_, ok = describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "message": "Bulk delete",
		"deletes": manyDeletes,
	}})
	if ok {
		t.Fatal("expected oversized delete list to fail completeness check instead of silently truncating")
	}

	// Single-file updates with different contents must never produce identical previews.
	fileA, okA := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "path": "README.md", "message": "Edit", "content": base64.StdEncoding.EncodeToString([]byte("version A")),
	}})
	fileB, okB := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "path": "README.md", "message": "Edit", "content": base64.StdEncoding.EncodeToString([]byte("version B")),
	}})
	if !okA || !okB || !fileA.RequiresReview || fileA.Fields[len(fileA.Fields)-1].Value == fileB.Fields[len(fileB.Fields)-1].Value {
		t.Fatalf("file previews should differ: A=%+v B=%+v", fileA.Fields, fileB.Fields)
	}

	// Create Tree flags sha:null deletion and missing base_tree explicitly.
	treeCard, ok := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_CREATE_A_TREE", Arguments: map[string]any{
		"owner": "acme", "repo": "api",
		"tree": []any{
			map[string]any{"path": "keep.txt", "mode": "100644", "type": "blob", "content": strings.Repeat("y", maxCardInput+200)},
			map[string]any{"path": "drop.txt", "mode": "100644", "type": "blob", "sha": nil},
		},
	}})
	if !ok || !treeCard.RequiresReview || treeCard.Input != "" {
		t.Fatalf("tree card=%+v ok=%v", treeCard, ok)
	}
	var sawBaseWarning, sawDeleteMarker bool
	for _, field := range treeCard.Fields {
		if field.Label == "Base tree" && strings.Contains(field.Value, "full tree replacement") {
			sawBaseWarning = true
		}
		if field.Label == "Entries" && strings.Contains(field.Value, "[DELETE] drop.txt") {
			sawDeleteMarker = true
		}
	}
	if !sawBaseWarning || !sawDeleteMarker {
		t.Fatalf("expected base_tree warning and [DELETE] marker in %+v", treeCard.Fields)
	}

	// force: true must be explicitly visible and distinct from force: false.
	forceTrueCard, okForce := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "message": "Update config", "force": true,
		"upserts": []any{map[string]any{"path": "config.json", "content": "{}"}},
	}})
	if !okForce {
		t.Fatalf("force=true commit card should be complete: %+v", forceTrueCard)
	}
	var sawForce bool
	for _, field := range forceTrueCard.Fields {
		if field.Label == "Force" && strings.Contains(field.Value, "true") {
			sawForce = true
		}
	}
	if !sawForce {
		t.Fatalf("expected Force field on force=true commit card: %+v", forceTrueCard.Fields)
	}

	// Unrecognized semantic arguments fall back to full JSON (and refuse if oversized).
	unknownKeyCard, okUnknownSmall := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "unexpected_flag": true,
		"upserts": []any{map[string]any{"path": "a.txt", "content": "hi"}},
	}})
	if !okUnknownSmall || unknownKeyCard.Title != "Run GITHUB_COMMIT_MULTIPLE_FILES" || !strings.Contains(unknownKeyCard.Input, "unexpected_flag") {
		t.Fatalf("expected full JSON fallback for unrecognized argument key: card=%+v ok=%v", unknownKeyCard, okUnknownSmall)
	}
	_, okUnknownLarge := describeConfirmation(github, confirmationAction{ToolSlug: "GITHUB_COMMIT_MULTIPLE_FILES", Arguments: map[string]any{
		"owner": "acme", "repo": "api", "branch": "main", "unexpected_flag": true,
		"upserts": []any{map[string]any{"path": "a.txt", "content": strings.Repeat("x", maxCardInput+100)}},
	}})
	if okUnknownLarge {
		t.Fatal("expected oversized commit with unrecognized argument key to fail completeness check")
	}
}

func TestGmailDraftMessagePrefersHTMLAndListsAttachments(t *testing.T) {
	encode := func(text string) string { return base64.RawURLEncoding.EncodeToString([]byte(text)) }
	message, err := gmailDraftMessage(map[string]any{"payload": map[string]any{
		"mimeType": "multipart/mixed",
		"headers": []any{
			map[string]any{"name": "To", "value": "Bob <bob@example.test>, carol@example.test"},
			map[string]any{"name": "Subject", "value": "Plan"},
		},
		"parts": []any{
			map[string]any{"mimeType": "text/plain", "body": map[string]any{"data": encode("Hello")}},
			map[string]any{"mimeType": "text/html", "body": map[string]any{"data": encode("<p>Hello</p>")}},
			map[string]any{"mimeType": "application/pdf", "filename": "plan.pdf", "body": map[string]any{"attachmentId": "a1"}},
		},
	}})
	if err != nil || message.Body != "<p>Hello</p>" || message.Format != "html" || len(message.To) != 2 ||
		message.Subject != "Plan" || len(message.Attachments) != 1 || message.Attachments[0] != "plan.pdf" {
		t.Fatalf("draft %+v err=%v", message, err)
	}
}

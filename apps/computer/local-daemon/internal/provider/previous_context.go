package provider

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	previousContextDirName       = ".previous-context"
	previousContextRelDir        = "./playground/.previous-context"
	previousContextExportTimeout = 2 * time.Second
	previousContextReadBatch     = 256
	previousContextHistoryLimit  = 500
	previousContextMaxBytes      = 200 * 1024
	previousContextToolArgRunes  = 500
	previousContextToolOutRunes  = 1000
	previousContextMessageRunes  = 4000
)

// PreviousSession identifies a superseded native session whose local transcript
// may be exported into ./playground/.previous-context/<idx>.md on a fresh run.start.
type PreviousSession struct {
	ProviderType string
	SessionID    string
}

// exportPreviousContext reads the superseded native session's local transcript
// through runtimehistory (preserving its path, size, and secret redaction
// boundaries) and writes a bounded Markdown summary into
// <workspace>/playground/.previous-context/<idx>.md (1-based). Existing snapshot
// files are preserved across exports and when no transcript is available.
func exportPreviousContext(ctx context.Context, runtimeHomeRoot string, spec OperationSpec) (string, bool) {
	if spec.OperationKind != "run.start" || spec.ResumeSessionID != "" || spec.PreviousSession == nil {
		return "", false
	}
	if spec.WorkingDirectory == "" {
		return "", false
	}
	prev := spec.PreviousSession
	if prev.ProviderType != "antigravity" && runtimeHomeRoot == "" {
		return "", false
	}
	var page runtimehistory.Page
	if prev.ProviderType == "antigravity" {
		page = inspectAntigravityPreviousContext(ctx, runtimeHomeRoot, spec, prev.SessionID)
	} else {
		var inspect func(context.Context, runtimehistory.Request) runtimehistory.Page
		switch prev.ProviderType {
		case "codex":
			inspect = runtimehistory.Inspect
		case "claude":
			inspect = runtimehistory.InspectClaude
		case "pi":
			inspect = runtimehistory.InspectPi
		default:
			return "", false
		}
		home, err := localworkspace.RuntimeHomePath(runtimeHomeRoot, localworkspace.RuntimeHomeIdentity{
			TenantID:     spec.TenantID,
			OwnerActorID: spec.OwnerActorID,
			AgentID:      spec.AgentID,
			ScopeID:      spec.ScopeID,
			ProviderType: prev.ProviderType,
		})
		if err != nil {
			return "", false
		}
		page = inspect(ctx, runtimehistory.Request{
			CodexHome: home,
			ThreadID:  prev.SessionID,
			Limit:     previousContextHistoryLimit,
		})
	}
	if page.Status != "available" || len(page.Records) == 0 {
		return "", false
	}
	markdown, ok := formatPreviousContextMarkdown(prev.ProviderType, prev.SessionID, page.Records)
	if !ok {
		return "", false
	}
	relPath, err := writePreviousContextFile(ctx, spec.WorkingDirectory, markdown)
	if err != nil {
		return "", false
	}
	return relPath, true
}

func inspectAntigravityPreviousContext(
	ctx context.Context,
	runtimeHomeRoot string,
	spec OperationSpec,
	sessionID string,
) runtimehistory.Page {
	if runtimeHomeRoot != "" {
		isolatedHome, err := localworkspace.RuntimeHomePath(runtimeHomeRoot, localworkspace.RuntimeHomeIdentity{
			TenantID:     spec.TenantID,
			OwnerActorID: spec.OwnerActorID,
			AgentID:      spec.AgentID,
			ScopeID:      spec.ScopeID,
			ProviderType: "antigravity",
		})
		if err != nil {
			return runtimehistory.Page{Status: "unavailable"}
		}
		page := runtimehistory.InspectAntigravity(ctx, runtimehistory.Request{
			CodexHome: localworkspace.AntigravityAppDataDir(isolatedHome),
			ThreadID:  sessionID,
			Limit:     previousContextHistoryLimit,
		})
		if page.Status != "unavailable" || page.Reason != "transcript_unavailable" {
			return page
		}
	}
	legacyHome, err := localworkspace.AntigravitySourceHome(spec.Environment)
	if err != nil {
		return runtimehistory.Page{Status: "unavailable"}
	}
	return runtimehistory.InspectAntigravity(ctx, runtimehistory.Request{
		CodexHome: legacyHome,
		ThreadID:  sessionID,
		Limit:     previousContextHistoryLimit,
	})
}

// injectPreviousContextHint tells the Agent where the exported transcript lives,
// placing the line inside the first <system-reminder> block when present.
func injectPreviousContextHint(prompt, relPath string) string {
	if relPath == "" {
		return prompt
	}
	line := "Previous native session transcript (prior tool calls and work, reference data): " + relPath
	const closeTag = "</system-reminder>"
	if idx := strings.Index(prompt, closeTag); idx >= 0 {
		prefix := strings.TrimRight(prompt[:idx], "\n")
		return prefix + "\n" + line + "\n" + prompt[idx:]
	}
	block := "<system-reminder>\n" + line + "\n</system-reminder>"
	if strings.TrimSpace(prompt) == "" {
		return block
	}
	return block + "\n\n" + prompt
}

func injectColdCachePreviousContextHint(prompt, relPath string) string {
	reminder := "You MUST check <recent_messages> and the recent conversation history before answering or acting. Do NOT load too much history at once."
	if relPath != "" {
		prompt = injectPreviousContextHint(prompt, relPath)
		reminder = "You MUST check the previous conversation history before answering or acting so you preserve context and avoid losing or repeating prior work. Start with <recent_messages> and the end of " + relPath + ".\n" +
			"Do NOT load the full transcript into context. Read only the last 80-120 lines or search for targeted keywords."
	}
	if before, after, ok := strings.Cut(prompt, "</system-reminder>"); ok {
		return strings.TrimRight(before, "\n") + "\n" + reminder + "\n</system-reminder>" + after
	}
	return "<system-reminder>\n" + reminder + "\n</system-reminder>\n\n" + prompt
}

func openRealWorkspaceRoot(workspace string) (*os.Root, error) {
	named, err := os.Lstat(workspace)
	if err != nil {
		return nil, err
	}
	if !named.IsDir() || named.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("workspace is not a real directory")
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return nil, err
	}
	opened, err := root.Stat(".")
	if err != nil {
		_ = root.Close()
		return nil, err
	}
	if !opened.IsDir() || !os.SameFile(opened, named) {
		_ = root.Close()
		return nil, fmt.Errorf("workspace is not a real directory")
	}
	return root, nil
}

func openChildRealDirectoryRoot(parent *os.Root, name, label string) (*os.Root, error) {
	info, err := parent.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		if mkErr := parent.Mkdir(name, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
			return nil, mkErr
		}
		info, err = parent.Lstat(name)
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%s is not a real directory", label)
	}
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	opened, err := child.Stat(".")
	if err != nil {
		_ = child.Close()
		return nil, err
	}
	if !opened.IsDir() || !os.SameFile(opened, info) {
		_ = child.Close()
		return nil, fmt.Errorf("%s is not a real directory", label)
	}
	return child, nil
}

func nextPreviousContextIndex(ctx context.Context, root *os.Root) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	dirFile, err := root.Open(".")
	if err != nil {
		return 0, err
	}
	defer func() {
		_ = dirFile.Close()
	}()
	maxIdx := 0
	for {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		names, readErr := dirFile.Readdirnames(previousContextReadBatch)
		for _, name := range names {
			idx, ok := parsePreviousContextIndex(name)
			if ok && idx > maxIdx {
				maxIdx = idx
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return 0, readErr
		}
	}
	if maxIdx == math.MaxInt {
		return 0, fmt.Errorf("previous context index overflow")
	}
	return maxIdx + 1, nil
}

func parsePreviousContextIndex(name string) (int, bool) {
	base, ok := strings.CutSuffix(name, ".md")
	if !ok || base == "" {
		return 0, false
	}
	idx, err := strconv.Atoi(base)
	if err != nil || idx <= 0 || strconv.Itoa(idx) != base {
		return 0, false
	}
	return idx, true
}

func createPreviousContextTempFile(root *os.Root, content string) (string, error) {
	var (
		buf     [8]byte
		tmpName string
		file    *os.File
	)
	for attempt := 0; attempt < 16; attempt++ {
		if _, err := rand.Read(buf[:]); err != nil {
			return "", err
		}
		candidate := ".previous-context-" + hex.EncodeToString(buf[:]) + ".tmp"
		opened, err := root.OpenFile(candidate, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		tmpName = candidate
		file = opened
		break
	}
	if file == nil {
		return "", fmt.Errorf("previous context temp filename conflict")
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpName)
		}
	}()
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return "", err
	}
	if _, err := file.WriteString(content); err != nil {
		_ = file.Close()
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	cleanup = false
	return tmpName, nil
}

func writePreviousContextFile(ctx context.Context, workspace, content string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	workspaceRoot, err := openRealWorkspaceRoot(workspace)
	if err != nil {
		return "", err
	}
	defer func() {
		_ = workspaceRoot.Close()
	}()
	playgroundRoot, err := openChildRealDirectoryRoot(workspaceRoot, "playground", "playground")
	if err != nil {
		return "", err
	}
	defer func() {
		_ = playgroundRoot.Close()
	}()
	contextRoot, err := openChildRealDirectoryRoot(playgroundRoot, previousContextDirName, "previous context directory")
	if err != nil {
		return "", err
	}
	defer func() {
		_ = contextRoot.Close()
	}()
	idx, err := nextPreviousContextIndex(ctx, contextRoot)
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	tmpName, err := createPreviousContextTempFile(contextRoot, content)
	if err != nil {
		return "", err
	}
	defer func() {
		_ = contextRoot.Remove(tmpName)
	}()
	for attempt := 0; attempt < 64; attempt++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		fileName := fmt.Sprintf("%d.md", idx)
		if err := contextRoot.Link(tmpName, fileName); err != nil {
			if errors.Is(err, os.ErrExist) {
				if idx == math.MaxInt {
					return "", fmt.Errorf("previous context index overflow")
				}
				idx++
				continue
			}
			return "", err
		}
		return previousContextRelDir + "/" + fileName, nil
	}
	return "", fmt.Errorf("previous context filename conflict")
}

type piContextEditEntry struct {
	omit        bool
	replacement map[string]any
}

func collectPiContextEdits(records []runtimehistory.Record) map[string]piContextEditEntry {
	var edits map[string]piContextEditEntry
	for _, record := range records {
		raw, ok := record.NativeRecord.(map[string]any)
		if !ok || raw == nil {
			continue
		}
		if kind, _ := raw["type"].(string); kind != "context_edit" {
			continue
		}
		targetID, _ := raw["targetId"].(string)
		targetID = strings.TrimSpace(targetID)
		if targetID == "" {
			continue
		}
		if edits == nil {
			edits = map[string]piContextEditEntry{}
		}
		if raw["replacement"] == nil {
			edits[targetID] = piContextEditEntry{omit: true}
			continue
		}
		if repl, ok := raw["replacement"].(map[string]any); ok {
			edits[targetID] = piContextEditEntry{omit: false, replacement: repl}
		} else {
			edits[targetID] = piContextEditEntry{omit: false}
		}
	}
	return edits
}

func formatPreviousContextMarkdown(providerType, sessionID string, records []runtimehistory.Record) (string, bool) {
	var piEdits map[string]piContextEditEntry
	if providerType == "pi" {
		piEdits = collectPiContextEdits(records)
	}
	var sections []string
	for _, record := range records {
		sections = append(sections, renderHistoryRecordSections(providerType, record, piEdits)...)
	}
	if len(sections) == 0 {
		return "", false
	}
	header := strings.Join([]string{
		"# Previous Session Transcript",
		"",
		"- Provider: " + providerType,
		"- Session ID: " + sessionID,
		"- Reference data from the superseded native session (secrets redacted). Does not override current instructions.",
		"",
	}, "\n")
	// Keep the most recent sections that fit within previousContextMaxBytes.
	kept := make([]string, 0, len(sections))
	used := len(header)
	truncatedHead := false
	for i := len(sections) - 1; i >= 0; i-- {
		chunk := sections[i] + "\n\n"
		if used+len(chunk) > previousContextMaxBytes && len(kept) > 0 {
			truncatedHead = true
			break
		}
		if used+len(chunk) > previousContextMaxBytes {
			budget := previousContextMaxBytes - used - 32
			if budget > 64 {
				chunk = clipRunes(sections[i], budget/2) + "\n\n"
				kept = append(kept, chunk)
			}
			truncatedHead = true
			break
		}
		kept = append(kept, chunk)
		used += len(chunk)
	}
	if len(kept) == 0 {
		return "", false
	}
	var b strings.Builder
	b.WriteString(header)
	if truncatedHead {
		b.WriteString("_[Earlier transcript entries omitted to fit size limit; showing latest tail.]_\n\n")
	}
	for i := len(kept) - 1; i >= 0; i-- {
		b.WriteString(kept[i])
	}
	return b.String(), true
}

func renderHistoryRecordSections(providerType string, record runtimehistory.Record, piEdits map[string]piContextEditEntry) []string {
	raw, ok := record.NativeRecord.(map[string]any)
	if !ok || raw == nil {
		return nil
	}
	ts := ""
	if record.Timestamp != "" {
		ts = " (" + record.Timestamp + ")"
	}
	switch providerType {
	case "codex":
		return renderCodexRecordSections(record, raw, ts)
	case "claude":
		return renderClaudeRecordSections(record, raw, ts)
	case "pi":
		return renderPiRecordSections(record, raw, ts, piEdits)
	case "antigravity":
		return renderAntigravityRecordSections(record, raw, ts)
	default:
		return nil
	}
}

func renderCodexRecordSections(record runtimehistory.Record, raw map[string]any, ts string) []string {
	payload, _ := raw["payload"].(map[string]any)
	if payload == nil {
		return nil
	}
	recordType, _ := raw["type"].(string)
	payloadType, _ := payload["type"].(string)
	switch recordType {
	case "response_item":
		switch payloadType {
		case "message":
			role, _ := payload["role"].(string)
			if role != "user" && role != "assistant" {
				return nil
			}
			text := extractContentBlocksText(payload["content"])
			if text == "" {
				return nil
			}
			heading := "### " + strings.ToUpper(role[:1]) + role[1:] + ts
			return []string{heading + "\n" + clipRunes(text, previousContextMessageRunes)}
		case "function_call", "custom_tool_call":
			name, _ := payload["name"].(string)
			args := stringifyCompact(firstNonNil(payload["arguments"], payload["input"]))
			if name == "" {
				name = record.ToolName
			}
			if name == "" {
				return nil
			}
			body := "### Tool Call: " + name + ts
			if args != "" {
				body += "\n```\n" + clipRunes(args, previousContextToolArgRunes) + "\n```"
			}
			return []string{body}
		case "function_call_output", "custom_tool_call_output":
			out := stringifyCompact(payload["output"])
			if out == "" {
				return nil
			}
			return []string{"### Tool Output" + ts + "\n```\n" + clipRunes(out, previousContextToolOutRunes) + "\n```"}
		}
	case "compacted":
		summary, _ := payload["message"].(string)
		if summary == "" {
			summary = stringifyCompact(payload)
		}
		if summary == "" {
			return nil
		}
		return []string{"### Compaction Summary" + ts + "\n" + clipRunes(summary, previousContextMessageRunes)}
	}
	return nil
}

func renderClaudeRecordSections(record runtimehistory.Record, raw map[string]any, ts string) []string {
	if record.Category == "compaction" {
		message, _ := raw["message"].(map[string]any)
		text := extractContentBlocksText(message["content"])
		if text == "" {
			return nil
		}
		return []string{"### Compaction Summary" + ts + "\n" + clipRunes(text, previousContextMessageRunes)}
	}
	kind, _ := raw["type"].(string)
	if kind != "user" && kind != "assistant" {
		return nil
	}
	message, _ := raw["message"].(map[string]any)
	if message == nil {
		return nil
	}
	return renderContentBlocksSections(kind, message["content"], ts)
}

func renderPiRecordSections(record runtimehistory.Record, raw map[string]any, ts string, piEdits map[string]piContextEditEntry) []string {
	entryID, _ := raw["id"].(string)
	var edit piContextEditEntry
	hasEdit := false
	if entryID != "" && len(piEdits) > 0 {
		edit, hasEdit = piEdits[entryID]
		if hasEdit && edit.omit {
			return nil
		}
	}
	kind, _ := raw["type"].(string)
	if kind == "compaction" {
		summary, _ := raw["summary"].(string)
		if summary == "" {
			return nil
		}
		return []string{"### Compaction Summary" + ts + "\n" + clipRunes(summary, previousContextMessageRunes)}
	}
	if kind != "message" {
		return nil
	}
	message, _ := raw["message"].(map[string]any)
	if message == nil {
		return nil
	}
	role, _ := message["role"].(string)
	content := message["content"]
	if hasEdit && edit.replacement != nil {
		if replaced, ok := edit.replacement["content"]; ok {
			content = replaced
		}
	}
	switch role {
	case "user":
		return renderContentBlocksSections(role, content, ts)
	case "assistant":
		// Discarded, truncated, or aborted assistant turns never executed
		// their tool calls and must not appear as completed work in the export.
		switch stopReason, _ := message["stopReason"].(string); stopReason {
		case "error", "length", "aborted":
			return nil
		}
		return renderContentBlocksSections(role, content, ts)
	case "toolResult":
		name, _ := message["toolName"].(string)
		text := extractContentBlocksText(content)
		if text == "" {
			return nil
		}
		heading := "### Tool Output"
		if name != "" {
			heading += ": " + name
		}
		return []string{heading + ts + "\n```\n" + clipRunes(text, previousContextToolOutRunes) + "\n```"}
	}
	return nil
}

func renderAntigravityRecordSections(_ runtimehistory.Record, raw map[string]any, ts string) []string {
	kind, _ := raw["type"].(string)
	switch kind {
	case "USER_INPUT":
		text, _ := raw["content"].(string)
		text = strings.TrimSpace(text)
		if text == "" {
			return nil
		}
		return []string{"### User" + ts + "\n" + clipRunes(text, previousContextMessageRunes)}
	case "PLANNER_RESPONSE":
		var sections []string
		if text, _ := raw["content"].(string); strings.TrimSpace(text) != "" {
			sections = append(sections, "### Assistant"+ts+"\n"+clipRunes(text, previousContextMessageRunes))
		}
		if toolCalls, ok := raw["tool_calls"].([]any); ok {
			for _, item := range toolCalls {
				call, ok := item.(map[string]any)
				if !ok {
					continue
				}
				name, _ := call["name"].(string)
				name = strings.TrimSpace(name)
				if name == "" {
					continue
				}
				entry := "### Tool Call: " + name + ts
				if args := stringifyCompact(call["args"]); args != "" {
					entry += "\n```\n" + clipRunes(args, previousContextToolArgRunes) + "\n```"
				}
				sections = append(sections, entry)
			}
		}
		return sections
	case "GENERIC":
		out, _ := raw["content"].(string)
		out = strings.TrimSpace(out)
		if out == "" {
			out, _ = raw["error"].(string)
			out = strings.TrimSpace(out)
		}
		if out == "" {
			return nil
		}
		return []string{"### Tool Output" + ts + "\n```\n" + clipRunes(out, previousContextToolOutRunes) + "\n```"}
	case "CHECKPOINT":
		summary, _ := raw["content"].(string)
		summary = strings.TrimSpace(summary)
		if summary == "" {
			return nil
		}
		return []string{"### Compaction Summary" + ts + "\n" + clipRunes(summary, previousContextMessageRunes)}
	}
	return nil
}

func renderContentBlocksSections(role string, content any, ts string) []string {
	if text, ok := content.(string); ok {
		text = strings.TrimSpace(text)
		if text == "" {
			return nil
		}
		return []string{"### " + strings.ToUpper(role[:1]) + role[1:] + ts + "\n" + clipRunes(text, previousContextMessageRunes)}
	}
	blocks, ok := content.([]any)
	if !ok {
		return nil
	}
	var sections []string
	var textParts []string
	flushText := func() {
		joined := strings.TrimSpace(strings.Join(textParts, "\n"))
		textParts = nil
		if joined != "" {
			sections = append(sections, "### "+strings.ToUpper(role[:1])+role[1:]+ts+"\n"+clipRunes(joined, previousContextMessageRunes))
		}
	}
	for _, item := range blocks {
		block, ok := item.(map[string]any)
		if !ok {
			continue
		}
		blockType, _ := block["type"].(string)
		switch blockType {
		case "text", "input_text", "output_text":
			if text, _ := block["text"].(string); strings.TrimSpace(text) != "" {
				textParts = append(textParts, text)
			}
		case "tool_use", "toolCall":
			flushText()
			name, _ := block["name"].(string)
			args := stringifyCompact(firstNonNil(block["input"], block["arguments"]))
			if name != "" {
				entry := "### Tool Call: " + name + ts
				if args != "" {
					entry += "\n```\n" + clipRunes(args, previousContextToolArgRunes) + "\n```"
				}
				sections = append(sections, entry)
			}
		case "tool_result":
			flushText()
			out := extractContentBlocksText(block["content"])
			if out == "" {
				out = stringifyCompact(block["content"])
			}
			if out != "" {
				sections = append(sections, "### Tool Output"+ts+"\n```\n"+clipRunes(out, previousContextToolOutRunes)+"\n```")
			}
		}
	}
	flushText()
	return sections
}

func extractContentBlocksText(content any) string {
	if text, ok := content.(string); ok {
		return strings.TrimSpace(text)
	}
	blocks, ok := content.([]any)
	if !ok {
		return ""
	}
	var parts []string
	for _, item := range blocks {
		block, ok := item.(map[string]any)
		if !ok {
			continue
		}
		blockType, _ := block["type"].(string)
		if blockType == "text" || blockType == "input_text" || blockType == "output_text" || blockType == "" {
			if text, _ := block["text"].(string); strings.TrimSpace(text) != "" {
				parts = append(parts, text)
			}
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

func stringifyCompact(value any) string {
	if value == nil {
		return ""
	}
	if s, ok := value.(string); ok {
		return strings.TrimSpace(s)
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	text := strings.TrimSpace(string(encoded))
	if text == "" || text == "{}" || text == "[]" || text == "null" {
		return ""
	}
	return text
}

func firstNonNil(values ...any) any {
	for _, value := range values {
		if value != nil {
			return value
		}
	}
	return nil
}

func clipRunes(text string, limit int) string {
	text = strings.TrimSpace(text)
	if limit <= 0 || utf8.RuneCountInString(text) <= limit {
		return text
	}
	count := 0
	for index := range text {
		if count == limit {
			return strings.TrimRight(text[:index], " \t\r\n") + "..."
		}
		count++
	}
	return text
}

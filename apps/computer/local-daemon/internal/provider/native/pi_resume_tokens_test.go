package native

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPiTextTokens(t *testing.T) {
	for _, tc := range []struct {
		text string
		want int
	}{
		{"", 0}, {"1234", 1}, {"12345", 2}, {"abc\x7f", 1},
		{"\u4f60", 1}, {"\u4f60\u597d", 2}, {"\u4f60\u597d\u5417", 2},
		{"abcd\u4f60\u597d\u5417", 3}, {"12345é🍐", 4},
		{strings.Repeat("a", 6144*4), 6144},
		{strings.Repeat("\u4f60", 9216), 6144},
		{strings.Repeat("\u4f60", 9217), 6145},
	} {
		if got := piTextTokens(tc.text); got != tc.want {
			t.Errorf("piTextTokens(%d bytes) = %d, want %d", len(tc.text), got, tc.want)
		}
	}
}

func piResumeFixture(t *testing.T) (RunSpec, string, string) {
	t.Helper()
	spec := RunSpec{RuntimeHome: t.TempDir(), Dir: t.TempDir(), ResumeID: "pi-session"}
	folder := filepath.Join(spec.RuntimeHome, "sessions", spec.ResumeID)
	if err := os.MkdirAll(folder, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(folder, "2026-10-20_"+spec.ResumeID+".jsonl")
	return spec, file, fmt.Sprintf(`{"type":"session","id":%q,"cwd":%q}`+"\n", spec.ResumeID, spec.Dir)
}

func TestPiResumeTokensActiveBranchAndCompaction(t *testing.T) {
	spec, file, header := piResumeFixture(t)
	spec.SystemPrompt = strings.Repeat("s", 4*(6144-10))
	// The active compaction keeps m1. Ignore the earlier summary and the
	// abandoned branch even though the last entry is metadata.
	lines := fmt.Sprintf(`{"type":"message","id":"old","message":{"role":"user","content":"%s"}}
{"type":"compaction","id":"c1","parentId":"old","summary":"older summary"}
{"type":"message","id":"m1","parentId":"c1","message":{"role":"assistant","content":"earlier work"}}
{"type":"compaction","id":"c2","parentId":"m1","firstKeptEntryId":"m1","summary":"12345"}
{"type":"message","id":"m2","parentId":"c2","message":{"role":"user","content":"\u4f60\u597d\u5417"}}
{"type":"compaction","id":"fork","parentId":"m2","summary":"%s"}
{"type":"message","id":"m3","parentId":"m2","message":{"role":"assistant","content":[{"type":"text","text":"abcd"}]}}
{"type":"message","id":"m4","parentId":"m3","message":{"role":"toolResult","content":[{"type":"text","text":"abcd"}]}}
{"type":"session_info","id":"meta","parentId":"m4"}`, strings.Repeat("a", 30000), strings.Repeat("b", 30000))
	if err := os.WriteFile(file, []byte(header+lines), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		prompt string
		want   int
	}{{"", 6143}, {"abcd", 6144}, {"abcde", 6145}} {
		if got, ok := EstimatePiResumeTokens(t.Context(), tc.prompt, spec); !ok || got != tc.want {
			t.Errorf("estimate with prompt %q = %d, %v, want %d, true", tc.prompt, got, ok, tc.want)
		}
	}
}

func TestPiResumeTokensEffectiveSystemPrompt(t *testing.T) {
	spec, file, header := piResumeFixture(t)
	base, developer := "base", "developer"
	spec.BaseInstructions, spec.DeveloperInstructions = &base, &developer
	spec.SystemPrompt = base + "\n\n" + developer
	lines := `{"type":"compaction","id":"c","summary":"kept","systemMessage":{"role":"system","content":"base"}}
{"type":"message","id":"s","parentId":"c","message":{"role":"system","sections":{"developer":"developer"}}}`
	if err := os.WriteFile(file, []byte(header+lines), 0600); err != nil {
		t.Fatal(err)
	}
	skill := filepath.Join(spec.Dir, ".agents", "skills", "example")
	if err := os.MkdirAll(skill, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skill, "SKILL.md"), []byte("Example"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		window  int
		disable bool
	}{{0, false}, {32768, false}, {32768, true}, {16384, true}} {
		spec.ContextWindow, spec.DisableMicroPrefix = tc.window, tc.disable
		want := piTextTokens(piEffectiveSystemPrompt(spec)) + piTextTokens("kept") + piTextTokens("next")
		if got, ok := EstimatePiResumeTokens(t.Context(), "next", spec); !ok || got != want {
			t.Errorf("window %d, disable micro prefix %t: got %d, %v, want %d, true", tc.window, tc.disable, got, ok, want)
		}
	}
	spec.SystemPrompt, spec.ContextWindow = "", 0
	want := piTextTokens(base) + piTextTokens(developer) + piTextTokens("kept")
	if got, ok := EstimatePiResumeTokens(t.Context(), "", spec); !ok || got != want {
		t.Errorf("transcript system messages = %d, %v, want %d, true", got, ok, want)
	}
}

func TestPiResumeTokensImages(t *testing.T) {
	spec, file, header := piResumeFixture(t)
	lines := `{"type":"message","id":"a","message":{"role":"user","content":[{"type":"image"},{"type":"image"}]}}
{"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[{"type":"image"},{"type":"image"}]}}
{"type":"message","id":"c","parentId":"b","message":{"role":"toolResult","content":[{"type":"image"},{"type":"image"}]}}`
	if err := os.WriteFile(file, []byte(header+lines), 0600); err != nil {
		t.Fatal(err)
	}
	if got, ok := EstimatePiResumeTokens(t.Context(), "", spec); !ok || got != 7200 {
		t.Errorf("six images = %d, %v, want 7200, true", got, ok)
	}
}

func TestPiResumeTokensLargeFinalLineWithoutNewline(t *testing.T) {
	spec, file, header := piResumeFixture(t)
	const size = 17 << 19 // 8.5 MiB
	line := `{"type":"message","id":"a","message":{"role":"toolResult","content":"` + strings.Repeat("x", size) + `"}}`
	if err := os.WriteFile(file, []byte(header+line), 0600); err != nil {
		t.Fatal(err)
	}
	if got, ok := EstimatePiResumeTokens(t.Context(), "", spec); !ok || got != size/4 {
		t.Errorf("large tool result = %d, %v, want %d, true", got, ok, size/4)
	}
}

func TestPiResumeTokensCompactionKeepsEditedTurns(t *testing.T) {
	spec, file, header := piResumeFixture(t)
	lines := `{"type":"message","id":"old","message":{"role":"user","content":"already summarized"}}
{"type":"message","id":"keep","parentId":"old","message":{"role":"user","content":"kept"}}
{"type":"message","id":"answer","parentId":"keep","message":{"role":"assistant","content":"original assistant message"}}
{"type":"message","id":"result","parentId":"answer","message":{"role":"toolResult","content":"deleted tool result"}}
{"type":"compaction","id":"c","parentId":"result","firstKeptEntryId":"keep","summary":"summary","systemMessage":{"role":"system","content":"system instructions"}}
{"type":"context_edit","id":"replace","parentId":"c","targetId":"answer","replacement":{"content":"replacement"}}
{"type":"context_edit","id":"delete","parentId":"replace","targetId":"result","replacement":null}
{"type":"message","id":"next","parentId":"delete","message":{"role":"user","content":"next question"}}`
	if err := os.WriteFile(file, []byte(header+lines), 0600); err != nil {
		t.Fatal(err)
	}
	want := piTextTokens("system instructions") + piTextTokens("summary") +
		piTextTokens("kept") + piTextTokens("replacement") + piTextTokens("next question")
	if got, ok := EstimatePiResumeTokens(t.Context(), "", spec); !ok || got != want {
		t.Errorf("estimate = %d, %v, want %d, true", got, ok, want)
	}
}

func TestPiResumeTokensUncompactedHistory(t *testing.T) {
	spec, file, header := piResumeFixture(t)
	lines := `{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"12345"}}
{"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[{"type":"thinking","thinking":"abcd"},{"type":"toolCall","name":"read","arguments":{}}]}}
{"type":"message","id":"c","parentId":"b","message":{"role":"toolResult","content":"discard this result"}}
{"type":"context_edit","id":"edit","parentId":"c","targetId":"c","replacement":null}
{"type":"custom_message","id":"d","parentId":"edit","content":"12345"}
{"type":"branch_summary","id":"e","parentId":"d","summary":"abcd"}`
	if err := os.WriteFile(file, []byte(header+lines), 0600); err != nil {
		t.Fatal(err)
	}
	if got, ok := EstimatePiResumeTokens(t.Context(), "", spec); !ok || got != 8 {
		t.Errorf("estimate = %d, %v, want 8, true", got, ok)
	}
}

func TestPiResumeTokensUnverifiedTranscript(t *testing.T) {
	spec, file, header := piResumeFixture(t)
	spec.SystemPrompt = strings.Repeat("s", 30000)
	assertInvalid := func(t *testing.T) {
		t.Helper()
		if got, ok := EstimatePiResumeTokens(t.Context(), "x", spec); ok || got != 0 {
			t.Fatalf("unverified transcript = %d, %v", got, ok)
		}
	}
	t.Run("missing", assertInvalid)
	for name, body := range map[string]string{
		"empty":           "",
		"wrong ID":        strings.Replace(header, spec.ResumeID, "other", 1),
		"wrong workspace": fmt.Sprintf(`{"type":"session","id":"pi-session","cwd":%q}`, t.TempDir()),
		"malformed":       header + "{",
		"invalid leaf":    header + `{"type":"message"}`,
		"missing parent":  header + `{"type":"message","id":"a","parentId":"gone"}`,
		"cycle":           header + `{"type":"message","id":"a","parentId":"a"}`,
		"duplicate":       header + strings.Repeat(`{"type":"message","id":"a"}`+"\n", 2),
		"second header":   header + header,
		"dangling before compaction": header + `{"type":"message","id":"a","parentId":"gone"}
{"type":"compaction","id":"c","parentId":"a"}`,
		"cycle across compaction": header + `{"type":"message","id":"a","parentId":"c"}
{"type":"compaction","id":"c","parentId":"a"}`,
		"cycle on another branch": header + `{"type":"message","id":"fork","parentId":"fork"}
{"type":"message","id":"active"}`,
	} {
		t.Run(name, func(t *testing.T) {
			if err := os.WriteFile(file, []byte(body), 0600); err != nil {
				t.Fatal(err)
			}
			assertInvalid(t)
		})
	}
	if err := os.Truncate(file, maxPiResumeBytes+1); err != nil {
		t.Fatal(err)
	}
	t.Run("too large", assertInvalid)
	if err := os.WriteFile(file, []byte(header), 0600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{file, filepath.Dir(file), filepath.Dir(filepath.Dir(file))} {
		t.Run("symlink "+filepath.Base(path), func(t *testing.T) {
			if err := os.Rename(path, path+".real"); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(path+".real", path); err != nil {
				t.Fatal(err)
			}
			assertInvalid(t)
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(path+".real", path); err != nil {
				t.Fatal(err)
			}
		})
	}
}

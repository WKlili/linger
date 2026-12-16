package native

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// piMinimalSkillsMaxContextWindow matches MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW
// in apps/node-services/src/agent/prompt/instruction-tier.ts: models at or below
// this window omit Pi's full-description --skill expansion and read a compact
// inline skill index instead. Keep both constants equal.
// Note: disabling micro_prefix on the Local Computer Daemon reverts only this
// local Pi skill-index cutoff to 16K; Agent Service's server-side 32K minimal
// prompt tier remains a static cross-service baseline.
const piMinimalSkillsMaxContextWindow = 32 * 1024
const piLegacyMinimalSkillsMaxContextWindow = 16 * 1024

const (
	piSkillFrontmatterReadLimit = 16 * 1024
	piSkillHintMaxRunes         = 160
	piSkillIndexMaxBytes        = 1500
	piSkillIndexMaxTokens       = 375 // Cost of a full ASCII index.
)

// UsesMinimalSkillIndex reports whether spec uses the compact inline skill
// index instead of passing --skill to Pi.
func UsesMinimalSkillIndex(spec RunSpec) bool {
	return usesMinimalSkillIndex(spec)
}

func usesMinimalSkillIndex(spec RunSpec) bool {
	limit := piMinimalSkillsMaxContextWindow
	if spec.DisableMicroPrefix {
		limit = piLegacyMinimalSkillsMaxContextWindow
	}
	return spec.ContextWindow > 0 && spec.ContextWindow <= limit
}

// EffectivePiSystemPrompt returns spec.SystemPrompt with the compact inline
// skill index appended when spec uses minimal skill indexing.
func EffectivePiSystemPrompt(spec RunSpec) string {
	return piEffectiveSystemPrompt(spec)
}

// piEffectiveSystemPrompt returns spec.SystemPrompt with the compact skill
// index appended at the end (after StaticPrefixEndMarker) for 16K-class models.
// Keeping it after the marker preserves KV prefix alignment with warmup.
func piEffectiveSystemPrompt(spec RunSpec) string {
	if !usesMinimalSkillIndex(spec) {
		return spec.SystemPrompt
	}
	index := piMinimalSkillIndex(spec.Dir)
	if index == "" {
		return spec.SystemPrompt
	}
	if strings.TrimSpace(spec.SystemPrompt) == "" {
		return index
	}
	return strings.TrimRight(spec.SystemPrompt, "\n") + "\n\n" + index
}

func piMinimalSkillIndex(dir string) string {
	if strings.TrimSpace(dir) == "" {
		return ""
	}
	skillsDir := filepath.Join(dir, ".agents", "skills")
	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		return ""
	}
	const header = "<skills>\nRead .agents/skills/<name>/SKILL.md when a task matches:\n"
	const footer = "</skills>"
	type skill struct{ name, hint string }
	var skills []skill
	var used piTextSize
	used.add(header + footer)
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		skillFile := filepath.Join(skillsDir, name, "SKILL.md")
		info, statErr := os.Stat(skillFile)
		if statErr != nil || info.IsDir() {
			continue
		}
		skills = append(skills, skill{name, piSkillHintFromMarkdown(skillFile)})
		used.add(name + "\n")
	}
	if len(skills) == 0 {
		return ""
	}

	// Short hints leave their unused share for longer ones, independent of name order.
	slices.SortStableFunc(skills, func(a, b skill) int { return len(a.hint) - len(b.hint) })
	lines := make([]string, len(skills))
	for i, s := range skills {
		lines[i] = s.name
		if hint := piFitSkillHint(s.hint, used, len(skills)-i); hint != "" {
			lines[i] += ": " + hint
			used.add(": " + hint)
		}
	}
	slices.Sort(lines)
	return header + strings.Join(lines, "\n") + "\n" + footer
}

// Measure against a copy so only the trimmed hint counts toward the next share.
func piFitSkillHint(hint string, used piTextSize, left int) string {
	tokens := used.tokens()
	if used.bytes >= piSkillIndexMaxBytes || tokens >= piSkillIndexMaxTokens {
		return ""
	}
	byteLimit := used.bytes + (piSkillIndexMaxBytes-used.bytes)/left
	tokenLimit := tokens + (piSkillIndexMaxTokens-tokens)/left
	used.add(": ")
	for i, r := range hint {
		used.addRune(r)
		if used.bytes > byteLimit || used.tokens() > tokenLimit {
			return piTrimSkillHint(hint, hint[:i])
		}
	}
	return hint
}

func piSkillHintFromMarkdown(skillFile string) string {
	file, err := os.Open(skillFile)
	if err != nil {
		return ""
	}
	defer file.Close()
	buf, err := io.ReadAll(io.LimitReader(file, piSkillFrontmatterReadLimit))
	if err != nil {
		return ""
	}
	text := strings.ReplaceAll(string(buf), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return ""
	}
	end := strings.Index(text[4:], "\n---\n")
	if end < 0 && strings.HasSuffix(text, "\n---") {
		end = len(text) - 4 - len("\n---")
	}
	if end <= 0 {
		return ""
	}
	frontmatter := text[4 : 4+end]
	if !utf8.ValidString(frontmatter) {
		return ""
	}
	var fm struct {
		Description string `yaml:"description"`
	}
	if err := yaml.Unmarshal([]byte(frontmatter), &fm); err != nil {
		return ""
	}
	description := strings.Join(strings.Fields(fm.Description), " ")
	hint := piFirstSentence(description)
	prefix := hint
	if runes := []rune(hint); len(runes) > piSkillHintMaxRunes {
		prefix = string(runes[:piSkillHintMaxRunes])
	}
	return piTrimSkillHint(hint, prefix)
}

func piTrimSkillHint(hint, prefix string) string {
	if len(prefix) < len(hint) && hint[len(prefix)] != ' ' {
		// Avoid discarding most of a short hint or a long stretch of unspaced text.
		if i := strings.LastIndexByte(prefix, ' '); i >= len(prefix)/2 && utf8.RuneCountInString(prefix[i+1:]) <= 32 {
			prefix = prefix[:i]
		}
	}
	return strings.TrimRight(prefix, " \t\r\n.,;:-–—。！？，；：、")
}

var piDottedInitials = regexp.MustCompile(`(?:^|[^\pL\pN])(?:\pL\.){2,}$`)

// piFirstSentence includes the terminator. CJK marks need no following space.
// Dotted initials can precede an uppercase routing term such as a file format.
func piFirstSentence(text string) string {
	for i, r := range text {
		switch r {
		case '。', '！', '？':
			return text[:i+utf8.RuneLen(r)]
		case '.', '!', '?':
			rest := text[i+1:]
			trimmed := strings.TrimLeftFunc(rest, unicode.IsSpace)
			if len(trimmed) == len(rest) || trimmed == "" {
				continue
			}
			next, _ := utf8.DecodeRuneInString(trimmed)
			if !unicode.IsUpper(next) && !unicode.IsDigit(next) {
				continue
			}
			word := text[strings.LastIndexByte(text[:i], ' ')+1 : i+1]
			if r == '.' && piDottedInitials.MatchString(word) {
				continue
			}
			return text[:i+1]
		}
	}
	return text
}

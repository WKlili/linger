package document

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/yuin/goldmark/ast"
	gmtext "github.com/yuin/goldmark/text"
)

var (
	fenceLine          = regexp.MustCompile("(?m)^[ \t]*(```|~~~)[^\n]*$")
	image              = regexp.MustCompile(`!\[([^\]]*)\]\([^)\n]*\)`)
	link               = regexp.MustCompile(`\[([^\]\n]+)\]\([^)\n]*\)`)
	htmlTag            = regexp.MustCompile(`</?[A-Za-z][^>\n]{0,200}>`)
	tableSeparator     = regexp.MustCompile(`(?m)^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|?)+[ \t]*$`)
	linePrefix         = regexp.MustCompile(`(?m)^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,3}[.)][ \t]+)`)
	emphasis           = regexp.MustCompile("\\*+|~~|__|`+")
	whitespace         = regexp.MustCompile(`\s+`)
	codePunctuation    = regexp.MustCompile(`[[:punct:]]`)
	escapedPunctuation = regexp.MustCompile(`\\[[:punct:]]`)
)

// MarkdownToSearchText flattens Markdown into one line of plain words for
// keyword matching and snippets. It drops syntax and link targets, keeps
// alt text and code contents, and leaves single underscores alone so
// identifiers such as room_id stay searchable.
func MarkdownToSearchText(markdown string) string {
	// PostgreSQL text rejects NUL; preserve the surrounding words as separate tokens.
	markdown = strings.ReplaceAll(markdown, "\x00", " ")
	markdown, escapes := protectSearchLiterals(markdown)
	text := fenceLine.ReplaceAllString(markdown, "")
	text = image.ReplaceAllString(text, " $1 ")
	text = link.ReplaceAllString(text, "$1")
	text = htmlTag.ReplaceAllString(text, " ")
	text = tableSeparator.ReplaceAllString(text, "")
	// Nested prefixes such as "> - [ ] item" or "- ## heading" need one pass per level.
	for range 3 {
		stripped := linePrefix.ReplaceAllString(text, "")
		if stripped == text {
			break
		}
		text = stripped
	}
	text = strings.ReplaceAll(text, "|", " ")
	text = emphasis.ReplaceAllString(text, "")
	if escapes != nil {
		text = escapes.Replace(text)
	}
	return strings.TrimSpace(whitespace.ReplaceAllString(text, " "))
}

func protectSearchLiterals(content string) (string, *strings.Replacer) {
	var code [][2]int
	// Plain table cells need no parse when neither code delimiters nor code indentation can occur.
	if strings.ContainsAny(content, "`\t") || strings.Contains(content, "~~~") || strings.Contains(content, "    ") {
		root := markdown.Parser().Parse(gmtext.NewReader([]byte(content)))
		_ = ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
			if entering {
				code = append(code, codeRanges(node)...)
			}
			return ast.WalkContinue, nil
		})
	}
	if len(code) == 0 && !escapedPunctuation.MatchString(content) {
		return content, nil
	}
	var replacements []string
	markers := make(map[byte]string)
	protect := func(match string) string {
		// Inside code all punctuation is literal. In prose only the character
		// following a Markdown escape survives.
		punctuation := match[len(match)-1]
		marker, exists := markers[punctuation]
		if !exists {
			// Input NULs are already gone, so these markers cannot collide with source text.
			marker = "\x00" + strconv.Itoa(len(markers)) + "\x00"
			markers[punctuation] = marker
			replacements = append(replacements, marker, string(punctuation))
		}
		return marker
	}
	var output strings.Builder
	offset := 0
	for _, span := range code {
		gap, literal := content[offset:span[0]], content[span[0]:span[1]]
		// Goldmark splits inline code around the escape before a GFM table
		// pipe. The omitted backslash is table syntax, not part of the code.
		if offset > 0 && gap == "\\" && strings.HasPrefix(literal, "|") {
			gap = ""
		}
		output.WriteString(escapedPunctuation.ReplaceAllStringFunc(gap, protect))
		output.WriteString(codePunctuation.ReplaceAllStringFunc(literal, protect))
		offset = span[1]
	}
	output.WriteString(escapedPunctuation.ReplaceAllStringFunc(content[offset:], protect))
	if len(replacements) == 0 {
		return content, nil
	}
	return output.String(), strings.NewReplacer(replacements...)
}

package computerconfig

import (
	"encoding/json"
	"strings"
)

// UIFeaturesEnvKey is the single process environment variable controlling
// rollback toggles for Computer-Use and Browser-Use optimizations.
const UIFeaturesEnvKey = "LINGER_COMPUTER_UI_FEATURES"

// UIFeatures holds the resolved rollout toggles for Local Computer UI
// execution. Every flag defaults to enabled so production behavior matches
// "all"; setting LINGER_COMPUTER_UI_FEATURES to "off" restores baseline
// behavior, and "-<flag>" disables individual slices without reverting others.
type UIFeatures struct {
	GuideV2       bool `json:"guide_v2"`
	SettleV2      bool `json:"settle_v2"`
	SaveV2        bool `json:"save_v2"`
	AXBoost       bool `json:"ax_boost"`
	BrowserFast   bool `json:"browser_fast"`
	Mask          bool `json:"mask"`
	ThinkGears    bool `json:"think_gears"`
	MicroPrefix   bool `json:"micro_prefix"`
	AppHints      bool `json:"app_hints"`
	PiP           bool `json:"pip"`
	WindowBinding bool `json:"window_binding"`
}

// DefaultUIFeatures returns the default toggle set with every slice enabled.
func DefaultUIFeatures() UIFeatures {
	return UIFeatures{
		GuideV2:       true,
		SettleV2:      true,
		SaveV2:        true,
		AXBoost:       true,
		BrowserFast:   true,
		Mask:          true,
		ThinkGears:    true,
		MicroPrefix:   true,
		AppHints:      true,
		PiP:           true,
		WindowBinding: true,
	}
}

// UIFeaturesFromEnv parses LINGER_COMPUTER_UI_FEATURES from environment.
func UIFeaturesFromEnv(environment map[string]string) UIFeatures {
	if len(environment) == 0 {
		return DefaultUIFeatures()
	}
	if raw, ok := environment["LINGER_COMPUTER_UI_FEATURES"]; ok {
		return ParseUIFeatures(raw)
	}
	for key, value := range environment {
		if strings.EqualFold(key, UIFeaturesEnvKey) {
			return ParseUIFeatures(value)
		}
	}
	return DefaultUIFeatures()
}

// ParseUIFeatures parses a comma- or whitespace-separated feature specification.
// Empty, "all", "on", "true", and "1" enable every slice; "off", "none",
// "false", and "0" disable every slice. Leading subtractions such as
// "-pip,-think_gears" start from all enabled; positive names start from all
// disabled unless "all" appears first. Unknown tokens are ignored for
// forward compatibility across rolling upgrades.
func ParseUIFeatures(raw string) UIFeatures {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return DefaultUIFeatures()
	}
	tokens := strings.FieldsFunc(trimmed, func(r rune) bool {
		return r == ',' || r == ';' || r == ' ' || r == '\t' || r == '\n' || r == '\r'
	})
	if len(tokens) == 0 {
		return DefaultUIFeatures()
	}
	hasPositive := false
	for _, token := range tokens {
		lower := strings.ToLower(strings.TrimSpace(token))
		if lower == "" {
			continue
		}
		if strings.HasPrefix(lower, "-") {
			continue
		}
		switch lower {
		case "off", "none", "false", "0":
			hasPositive = true
		default:
			hasPositive = true
		}
	}
	features := DefaultUIFeatures()
	if hasPositive {
		features = UIFeatures{}
	}
	for _, token := range tokens {
		lower := strings.ToLower(strings.TrimSpace(token))
		if lower == "" {
			continue
		}
		enable := true
		if strings.HasPrefix(lower, "-") {
			enable = false
			lower = strings.TrimPrefix(lower, "-")
		} else if strings.HasPrefix(lower, "+") {
			lower = strings.TrimPrefix(lower, "+")
		}
		switch lower {
		case "all", "on", "true", "1":
			if enable {
				features = DefaultUIFeatures()
			} else {
				features = UIFeatures{}
			}
		case "off", "none", "false", "0":
			if enable {
				features = UIFeatures{}
			}
		case "guide_v2":
			features.GuideV2 = enable
		case "settle_v2":
			features.SettleV2 = enable
		case "save_v2":
			features.SaveV2 = enable
		case "ax_boost":
			features.AXBoost = enable
		case "browser_fast":
			features.BrowserFast = enable
		case "mask":
			features.Mask = enable
		case "think_gears":
			features.ThinkGears = enable
		case "micro_prefix":
			features.MicroPrefix = enable
		case "app_hints":
			features.AppHints = enable
		case "pip":
			features.PiP = enable
		case "window_binding":
			features.WindowBinding = enable
		}
	}
	return features
}

// All reports whether every UI feature slice is enabled.
func (f UIFeatures) All() bool {
	return f == DefaultUIFeatures()
}

// Any reports whether at least one UI feature slice is enabled.
func (f UIFeatures) Any() bool {
	return f != (UIFeatures{})
}

// Encode serializes f into a canonical comma-separated specification ("all",
// "off", or sorted enabled feature names) for forwarding to child adapters.
func (f UIFeatures) Encode() string {
	if f.All() {
		return "all"
	}
	if !f.Any() {
		return "off"
	}
	enabled := make([]string, 0, 11)
	if f.GuideV2 {
		enabled = append(enabled, "guide_v2")
	}
	if f.SettleV2 {
		enabled = append(enabled, "settle_v2")
	}
	if f.SaveV2 {
		enabled = append(enabled, "save_v2")
	}
	if f.AXBoost {
		enabled = append(enabled, "ax_boost")
	}
	if f.BrowserFast {
		enabled = append(enabled, "browser_fast")
	}
	if f.Mask {
		enabled = append(enabled, "mask")
	}
	if f.ThinkGears {
		enabled = append(enabled, "think_gears")
	}
	if f.MicroPrefix {
		enabled = append(enabled, "micro_prefix")
	}
	if f.AppHints {
		enabled = append(enabled, "app_hints")
	}
	if f.PiP {
		enabled = append(enabled, "pip")
	}
	if f.WindowBinding {
		enabled = append(enabled, "window_binding")
	}
	return strings.Join(enabled, ",")
}

// EncodeJSON serializes f into pre-resolved JSON booleans so downstream JS
// adapters consume Go's single canonical parser output without re-parsing
// LINGER_COMPUTER_UI_FEATURES.
func (f UIFeatures) EncodeJSON() string {
	raw, err := json.Marshal(f)
	if err != nil {
		return "{}"
	}
	return string(raw)
}

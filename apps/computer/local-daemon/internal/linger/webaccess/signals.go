package webaccess

import (
	"net/url"
	"strings"
	"unicode/utf8"
)

const (
	// MinBodyLength is the minimum extracted readable text rune count required
	// to consider a page open successful rather than a short/empty shell.
	MinBodyLength = 200
	// MaxBodyLength caps extracted page body text returned to callers.
	MaxBodyLength = 20000

	// SignalOK indicates usable page or search results.
	SignalOK = "ok"
	// SignalLogin indicates an authentication wall detected via structured signals.
	SignalLogin = "login"
	// SignalCaptcha indicates an anti-bot challenge detected via structured signals.
	SignalCaptcha = "captcha"
	// SignalShortBody indicates the rendered page body is shorter than MinBodyLength.
	SignalShortBody = "short_body"
	// SignalError indicates a transport, timeout, or runtime failure for an engine.
	SignalError = "error"
)

// PageObservation carries only structured signals observed during a page load.
// Classification never matches natural-language page prose.
type PageObservation struct {
	URL                  string
	Title                string
	Text                 string
	HTTPStatus           int
	WWWAuthenticate      bool
	CFMitigatedChallenge bool
	HasPasswordInput     bool
	IframeURLs           []string
}

var ssoExactHosts = map[string]bool{
	"accounts.google.com":       true,
	"login.microsoftonline.com": true,
	"login.live.com":            true,
	"appleid.apple.com":         true,
	"idmsa.apple.com":           true,
	"login.salesforce.com":      true,
	"accounts.feishu.cn":        true,
	"accounts.larksuite.com":    true,
	"passport.feishu.cn":        true,
	"passport.larksuite.com":    true,
	"login.yahoo.com":           true,
	"signin.aws.amazon.com":     true,
	"sso.godaddy.com":           true,
	"id.atlassian.com":          true,
	"auth.atlassian.com":        true,
}

var ssoSuffixHosts = []string{
	".auth0.com",
	".okta.com",
	".oktapreview.com",
	".okta-emea.com",
	".onelogin.com",
	".duosecurity.com",
	".pingidentity.com",
	".b2clogin.com",
}

// isSSOHost reports whether host belongs to the structured SSO host list.
func isSSOHost(rawURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
	if host == "" {
		return false
	}
	if ssoExactHosts[host] {
		return true
	}
	for _, suffix := range ssoSuffixHosts {
		if strings.HasSuffix(host, suffix) || host == strings.TrimPrefix(suffix, ".") {
			return true
		}
	}
	return false
}

// isCaptchaURL reports whether rawURL points to a known captcha/challenge
// endpoint or iframe origin.
func isCaptchaURL(rawURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
	path := strings.ToLower(parsed.Path)
	if host == "" {
		return false
	}
	switch {
	case host == "challenges.cloudflare.com" || strings.HasSuffix(host, ".challenges.cloudflare.com"):
		return true
	case host == "hcaptcha.com" || strings.HasSuffix(host, ".hcaptcha.com"):
		return true
	case host == "recaptcha.net" || strings.HasSuffix(host, ".recaptcha.net"):
		return true
	case host == "geo.captcha-delivery.com" || host == "ct.captcha-delivery.com":
		return true
	case host == "www.google.com" || host == "google.com" || strings.HasPrefix(host, "www.google."):
		if strings.HasPrefix(path, "/sorry") || strings.HasPrefix(path, "/recaptcha") {
			return true
		}
	case strings.HasPrefix(host, "sorry.google."):
		return true
	case host == "wappass.baidu.com" || strings.HasSuffix(host, ".wappass.baidu.com"):
		return true
	case host == "bioc-static.cdn.bcebos.com" && strings.Contains(path, "ds_svcp"):
		return true
	case (host == "www.sogou.com" || host == "sogou.com") && (strings.HasPrefix(path, "/antispider") || strings.HasPrefix(path, "/captcha")):
		return true
	case (host == "yandex.com" || host == "www.yandex.com" || host == "yandex.ru" || host == "ya.ru") && strings.HasPrefix(path, "/showcaptcha"):
		return true
	}
	return false
}

// hasCaptchaSignal reports whether obs carries any structured captcha signal.
func hasCaptchaSignal(obs PageObservation) bool {
	if obs.HTTPStatus == 429 || obs.CFMitigatedChallenge {
		return true
	}
	if isCaptchaURL(obs.URL) {
		return true
	}
	for _, frameURL := range obs.IframeURLs {
		if isCaptchaURL(frameURL) {
			return true
		}
	}
	return false
}

// hasLoginSignal reports whether obs carries any structured login signal.
func hasLoginSignal(obs PageObservation) bool {
	if obs.HTTPStatus == 401 || obs.WWWAuthenticate {
		return true
	}
	if isSSOHost(obs.URL) {
		return true
	}
	if obs.HasPasswordInput && utf8.RuneCountInString(strings.TrimSpace(obs.Text)) < MinBodyLength {
		return true
	}
	return false
}

// ClassifyPage evaluates structured page signals and returns one of
// SignalCaptcha, SignalLogin, SignalShortBody, or SignalOK.
func ClassifyPage(obs PageObservation) string {
	if hasCaptchaSignal(obs) {
		return SignalCaptcha
	}
	if hasLoginSignal(obs) {
		return SignalLogin
	}
	if utf8.RuneCountInString(strings.TrimSpace(obs.Text)) < MinBodyLength {
		return SignalShortBody
	}
	return SignalOK
}

// ClassifySERP evaluates a search engine results page. A clean 0-result SERP
// without captcha signals returns SignalOK.
func ClassifySERP(obs PageObservation) string {
	if hasCaptchaSignal(obs) {
		return SignalCaptcha
	}
	return SignalOK
}

// truncateBody caps text at MaxBodyLength runes and reports whether truncation
// occurred.
func truncateBody(text string) (string, bool) {
	trimmed := strings.TrimSpace(text)
	if utf8.RuneCountInString(trimmed) <= MaxBodyLength {
		return trimmed, false
	}
	runes := []rune(trimmed)
	return strings.TrimSpace(string(runes[:MaxBodyLength])), true
}

package webaccess

import (
	"encoding/base64"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	defaultSearchLimit = 10
	maxSearchLimit     = 20
	// ChannelAnonymousHeadless names the anonymous CDP headless Chromium channel (CH2).
	ChannelAnonymousHeadless = "anonymous_headless"
	// ChannelAnonymousWindow names the anonymous zero-CDP real window channel (CH3).
	ChannelAnonymousWindow = "anonymous_window"
)

// SearchRequest holds parameters for a local anonymous web search.
type SearchRequest struct {
	Query       string   `json:"query"`
	Limit       int      `json:"limit,omitempty"`
	Recency     string   `json:"recency,omitempty"`
	Sites       []string `json:"sites,omitempty"`
	Channel     string   `json:"channel,omitempty"`
	Sources     []string `json:"sources,omitempty"`
	FreeSources []string `json:"free_sources,omitempty"`
	DeadlineMS  int      `json:"deadline_ms,omitempty"`
}

// SearchResult is one organic result extracted from a search engine page.
type SearchResult struct {
	Title      string `json:"title"`
	URL        string `json:"url"`
	Snippet    string `json:"snippet,omitempty"`
	Unresolved bool   `json:"-"`
}

// SearchResponse is returned by CH2/CH3 search operations.
type SearchResponse struct {
	Channel     string                `json:"channel"`
	Engine      string                `json:"engine"`
	EnginesUsed []string              `json:"engines_used,omitempty"`
	Engines     []EngineSearchOutcome `json:"engines,omitempty"`
	Query       string                `json:"query"`
	FinalURL    string                `json:"final_url,omitempty"`
	Signal      string                `json:"signal"`
	Results     []SearchResult        `json:"results"`
}

// OpenRequest holds parameters for a local anonymous page render.
type OpenRequest struct {
	URL     string `json:"url"`
	Channel string `json:"channel,omitempty"`
}

// OpenResponse is returned by CH2/CH3 page-open operations.
type OpenResponse struct {
	Channel    string `json:"channel"`
	URL        string `json:"url"`
	FinalURL   string `json:"final_url"`
	Title      string `json:"title"`
	Text       string `json:"text"`
	Truncated  bool   `json:"truncated"`
	HTTPStatus int    `json:"http_status"`
	Signal     string `json:"signal"`
}

type serpLink struct {
	Title      string `json:"title"`
	URL        string `json:"url"`
	Snippet    string `json:"snippet"`
	Unresolved bool   `json:"unresolved,omitempty"`
}

func normalizeSearchRequest(req SearchRequest) SearchRequest {
	req.Query = strings.TrimSpace(req.Query)
	if req.Limit <= 0 {
		req.Limit = defaultSearchLimit
	}
	if req.Limit > maxSearchLimit {
		req.Limit = maxSearchLimit
	}
	req.Recency = strings.ToLower(strings.TrimSpace(req.Recency))
	var cleanSites []string
	for _, s := range req.Sites {
		trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(s, "https://"), "http://"))
		trimmed = strings.TrimSuffix(trimmed, "/")
		if trimmed != "" {
			cleanSites = append(cleanSites, trimmed)
		}
	}
	req.Sites = cleanSites
	return req
}

func formatScopedQuery(query string, sites []string) string {
	if len(sites) == 0 {
		return query
	}
	parts := make([]string, 0, len(sites))
	for _, s := range sites {
		parts = append(parts, "site:"+s)
	}
	if len(parts) == 1 {
		return query + " " + parts[0]
	}
	return query + " (" + strings.Join(parts, " OR ") + ")"
}

func buildGoogleSearchURL(req SearchRequest) string {
	q := url.Values{}
	q.Set("q", formatScopedQuery(req.Query, req.Sites))
	q.Set("num", strconv.Itoa(min(max(req.Limit, 1), maxSearchLimit)))
	q.Set("hl", "en")
	q.Set("pws", "0")
	switch req.Recency {
	case "day":
		q.Set("tbs", "qdr:d")
	case "week":
		q.Set("tbs", "qdr:w")
	case "month":
		q.Set("tbs", "qdr:m")
	case "year":
		q.Set("tbs", "qdr:y")
	}
	return "https://www.google.com/search?" + q.Encode()
}

func buildBingSearchURL(req SearchRequest) string {
	q := url.Values{}
	q.Set("q", formatScopedQuery(req.Query, req.Sites))
	q.Set("count", strconv.Itoa(min(max(req.Limit, 1), maxSearchLimit)))
	q.Set("setlang", "en")
	switch req.Recency {
	case "day":
		q.Set("filters", `ex1:"ez1"`)
	case "week":
		q.Set("filters", `ex1:"ez2"`)
	case "month":
		q.Set("filters", `ex1:"ez3"`)
	case "year":
		endDay := time.Now().UTC().Unix() / 86400
		q.Set("filters", fmt.Sprintf(`ex1:"ez5_%d_%d"`, endDay-365, endDay))
	}
	return "https://www.bing.com/search?" + q.Encode()
}

// unwrapSearchResultURL resolves Google /url?q=... and Bing /ck/a?...u=a1...
// redirect wrappers back to their canonical destination URL.
func unwrapSearchResultURL(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	if (host == "www.google.com" || host == "google.com" || strings.HasPrefix(host, "www.google.")) && parsed.Path == "/url" {
		if target := strings.TrimSpace(parsed.Query().Get("q")); target != "" {
			return unwrapSearchResultURL(target)
		}
		if target := strings.TrimSpace(parsed.Query().Get("url")); target != "" {
			return unwrapSearchResultURL(target)
		}
		return ""
	}
	if (host == "www.bing.com" || host == "bing.com") && strings.HasPrefix(parsed.Path, "/ck/a") {
		if encoded := strings.TrimSpace(parsed.Query().Get("u")); strings.HasPrefix(encoded, "a1") && len(encoded) > 2 {
			rawPayload := encoded[2:]
			decoded, decErr := base64.RawURLEncoding.DecodeString(rawPayload)
			if decErr != nil {
				decoded, decErr = base64.URLEncoding.DecodeString(rawPayload)
			}
			if decErr == nil {
				return unwrapSearchResultURL(string(decoded))
			}
		}
	}
	if (host == "r.search.yahoo.com" || strings.HasSuffix(host, ".search.yahoo.com")) && strings.Contains(parsed.RawPath+parsed.Path, "/RU=") {
		rawPath := parsed.EscapedPath()
		if idx := strings.Index(rawPath, "/RU="); idx >= 0 {
			rest := rawPath[idx+4:]
			if end := strings.Index(rest, "/"); end >= 0 {
				rest = rest[:end]
			}
			if decoded, decErr := url.QueryUnescape(rest); decErr == nil && strings.HasPrefix(strings.ToLower(strings.TrimSpace(decoded)), "http") {
				return unwrapSearchResultURL(decoded)
			}
		}
	}
	return parsed.String()
}

func isSearchEngineInternalURL(engine, rawURL string) bool {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return true
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return true
	}
	if engine == "google" {
		if host == "google.com" || host == "www.google.com" || strings.HasSuffix(host, ".google.com") || strings.HasPrefix(host, "www.google.") || host == "gstatic.com" || strings.HasSuffix(host, ".gstatic.com") {
			switch host {
			case "www.google.com", "google.com", "accounts.google.com", "support.google.com", "policies.google.com", "maps.google.com", "translate.google.com", "webcache.googleusercontent.com", "consent.google.com":
				return true
			}
			if strings.HasPrefix(host, "www.google.") || strings.HasPrefix(host, "sorry.google.") {
				return true
			}
		}
	}
	if engine == "bing" {
		switch host {
		case "www.bing.com", "bing.com", "go.microsoft.com", "login.live.com", "cc.bingj.com", "cn.bing.com":
			return true
		}
	}
	if engine == "baidu" {
		switch host {
		case "www.baidu.com", "baidu.com", "passport.baidu.com", "wappass.baidu.com", "help.baidu.com", "ir.baidu.com":
			// Preserve opaque Baidu result redirects (/link?url=...) when DOM
			// resolution via the mu attribute is unavailable.
			if (host == "www.baidu.com" || host == "baidu.com") && strings.HasPrefix(parsed.Path, "/link") {
				return false
			}
			return true
		}
	}
	if engine == "brave_web" {
		switch host {
		case "search.brave.com", "brave.com", "www.brave.com", "account.brave.com":
			return true
		}
	}
	if engine == "sogou" {
		switch host {
		case "www.sogou.com", "sogou.com", "account.sogou.com", "help.sogou.com":
			if (host == "www.sogou.com" || host == "sogou.com") && strings.HasPrefix(parsed.Path, "/link") {
				return false
			}
			return true
		}
	}
	if engine == "yahoo" {
		switch host {
		case "search.yahoo.com", "www.yahoo.com", "yahoo.com", "login.yahoo.com", "guce.yahoo.com", "consent.yahoo.com", "help.yahoo.com":
			return true
		}
		if strings.HasSuffix(host, ".search.yahoo.com") && host != "r.search.yahoo.com" {
			return true
		}
	}
	if engine == "yandex" {
		switch host {
		case "yandex.com", "www.yandex.com", "yandex.ru", "www.yandex.ru", "passport.yandex.com", "passport.yandex.ru", "ya.ru":
			return true
		}
	}
	return false
}

func extractSERPResults(engine string, links []serpLink, limit int) []SearchResult {
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	seen := make(map[string]bool, limit)
	results := make([]SearchResult, 0, min(len(links), limit))
	for _, item := range links {
		resolved := unwrapSearchResultURL(item.URL)
		if resolved == "" || isSearchEngineInternalURL(engine, resolved) {
			continue
		}
		title := strings.TrimSpace(item.Title)
		if title == "" {
			continue
		}
		unresolved := item.Unresolved || isOpaqueRedirectURL(resolved)
		if !unresolved && seen[resolved] {
			continue
		}
		if !unresolved {
			seen[resolved] = true
		}
		results = append(results, SearchResult{
			Title:      title,
			URL:        resolved,
			Snippet:    strings.TrimSpace(item.Snippet),
			Unresolved: unresolved,
		})
		if len(results) >= limit {
			break
		}
	}
	return results
}

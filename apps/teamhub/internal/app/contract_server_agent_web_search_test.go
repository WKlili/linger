package app

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestWriteDefaultSearchFailureRustXNGHappyPathAndFallback(t *testing.T) {
	gin.SetMode(gin.TestMode)

	makeItems := func(n int) []map[string]any {
		items := make([]map[string]any, 0, n)
		for i := 0; i < n; i++ {
			items = append(items, map[string]any{
				"title":   "Result " + string(rune('A'+i)),
				"url":     "https://host-" + string(rune('a'+i)) + ".example.org/doc",
				"content": "Concise informative snippet for result.",
				"engines": []string{"bing", "keenable"},
			})
		}
		return items
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("q") == "sparse query" {
			_ = json.NewEncoder(w).Encode(map[string]any{"results": makeItems(2)})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"results": makeItems(8)})
	}))
	defer srv.Close()

	a := &App{
		logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		webSearch: websearch.New(nil, nil, websearch.Endpoints{RustXNG: srv.URL}, nil),
	}
	failure := &websearch.Failure{Code: websearch.CodeKeyRequired}

	// Happy path: RustXNG satisfies the quality gate and answers 200 OK with backend=rustxng.
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/search", nil)
	c.Set("request_id", "req-rustxng-ok")
	a.writeDefaultSearchFailure(c, agentauth.Authorization{}, websearch.Request{
		Command: websearch.CommandSearch,
		Query:   "rust axum middleware",
		Limit:   websearch.DefaultLimit,
	}, failure, true, false)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var okBody struct {
		Backend     string             `json:"backend"`
		EnginesUsed []string           `json:"engines_used"`
		Results     []websearch.Result `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &okBody); err != nil {
		t.Fatalf("decode 200 body: %v", err)
	}
	if okBody.Backend != string(websearch.RustXNG) || len(okBody.Results) != 8 || len(okBody.EnginesUsed) != 2 {
		t.Fatalf("unexpected rustxng response: %+v", okBody)
	}

	// Fallback path: RustXNG misses the quality gate (only 2 results) and escalates to 503 browser_search.
	recFallback := httptest.NewRecorder()
	cFallback, _ := gin.CreateTestContext(recFallback)
	cFallback.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/search", nil)
	cFallback.Set("request_id", "req-rustxng-fallback")
	a.writeDefaultSearchFailure(cFallback, agentauth.Authorization{}, websearch.Request{
		Command: websearch.CommandSearch,
		Query:   "sparse query",
		Limit:   websearch.DefaultLimit,
	}, failure, true, false)

	if recFallback.Code != http.StatusServiceUnavailable {
		t.Fatalf("fallback status = %d, want 503; body=%s", recFallback.Code, recFallback.Body.String())
	}
	assertAgentAPIError(t, recFallback, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)
	var errEnv teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recFallback.Body.Bytes(), &errEnv); err != nil {
		t.Fatalf("decode 503 body: %v", err)
	}
	if errEnv.Error.Details == nil || errEnv.Error.Details.Next == nil || len(*errEnv.Error.Details.Next) != 1 || (*errEnv.Error.Details.Next)[0] != teamhubagentapi.AgentApiErrorDetailsNextBrowserSearch {
		t.Fatalf("expected next=[browser_search], got %+v", errEnv.Error.Details)
	}
}

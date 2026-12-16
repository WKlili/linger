package agentconnectedapps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

func TestSearchToolsInterleavesToolkitsAndProjectsDelegatedConnections(t *testing.T) {
	provider := &fakeToolProvider{toolsByToolkit: map[string][]composio.Tool{
		"gmail": {tool("GMAIL_ONE", "gmail"), tool("GMAIL_TWO", "gmail")},
		"slack": {tool("SLACK_ONE", "slack"), tool("SLACK_TWO", "slack")},
	}}
	service := &Service{provider: provider}
	connections := []externalsource.AgentToolConnection{
		{ID: "connection-slack", AccountID: "owner", UserID: "linger:test:account:owner", UpstreamConnectionID: "ca-slack", AppKey: "slack", DisplayName: "Slack", ToolkitSlug: "slack"},
		{ID: "connection-gmail", AccountID: "owner", UserID: "linger:test:account:owner", UpstreamConnectionID: "ca-gmail", AppKey: "gmail", DisplayName: "Gmail", ToolkitSlug: "gmail"},
	}

	tools, err := service.searchTools(context.Background(), connections, "send", 3)
	if err != nil {
		t.Fatal(err)
	}
	if len(provider.searches) != 2 || provider.searches[0].UserID != "linger:test:account:owner" || provider.searches[0].ConnectedAccountID != "ca-gmail" || provider.searches[1].ConnectedAccountID != "ca-slack" {
		t.Fatalf("search must use the server-resolved owner and granted connection: %+v", provider.searches)
	}
	if len(tools) != 3 || tools[0].ToolSlug != "GMAIL_ONE" || tools[1].ToolSlug != "SLACK_ONE" || tools[2].ToolSlug != "GMAIL_TWO" {
		t.Fatalf("unexpected fair search result: %+v", tools)
	}
	if len(tools[0].AvailableConnections) != 1 || tools[0].AvailableConnections[0].ConnectionID != "connection-gmail" {
		t.Fatalf("unexpected delegated connection projection: %+v", tools[0].AvailableConnections)
	}
}

func TestSearchToolsDoesNotProjectUnrelatedToolkitsOrUnpinnedVersions(t *testing.T) {
	unversioned := tool("NOTION_READ", "notion")
	unversioned.Version = "latest"
	provider := &fakeToolProvider{toolsByToolkit: map[string][]composio.Tool{
		"notion": {tool("GMAIL_SEND_EMAIL", "gmail"), unversioned, tool("NOTION_GET_PAGE", "notion")},
	}}
	service := &Service{provider: provider}
	tools, err := service.searchTools(t.Context(), []externalsource.AgentToolConnection{{ID: "granted", AppKey: "notion", ToolkitSlug: "notion", AccountID: "owner", UpstreamConnectionID: "ca_granted"}}, "read Notion", 5)
	if err != nil || len(tools) != 1 || tools[0].ToolSlug != "NOTION_GET_PAGE" {
		t.Fatalf("tools=%+v err=%v", tools, err)
	}
	if tools[0].InputSchema["type"] != "object" {
		t.Fatal("discovery must retain complete inputs")
	}
	mapped := mapToolError(composio.ErrToolDiscovery, "search")
	if mapped.Code != "provider_unavailable" || !mapped.Retryable {
		t.Fatalf("discovery failure must not be mistaken for no capability: %+v", mapped)
	}
}

func TestSearchToolsKeepsAppsThatShareAToolkitApart(t *testing.T) {
	provider := &fakeToolProvider{toolsByToolkit: map[string][]composio.Tool{
		"outlook": {tool("OUTLOOK_SEND_EMAIL", "outlook"), tool("OUTLOOK_LIST_EVENTS", "outlook")},
	}}
	service := &Service{provider: provider}
	connections := []externalsource.AgentToolConnection{
		{ID: "connection-mail", AppKey: "outlook", ToolkitSlug: "outlook", UpstreamConnectionID: "ca-mail"},
		{ID: "connection-calendar", AppKey: "outlook_calendar", ToolkitSlug: "outlook", UpstreamConnectionID: "ca-calendar"},
	}
	tools, err := service.searchTools(t.Context(), connections, "events", 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(provider.searches) != 2 || provider.searches[1].ConnectedAccountID != "ca-calendar" || provider.searches[1].Limit != maxSearchLimit {
		t.Fatalf("each app must search with its own connection: %+v", provider.searches)
	}
	var calendar []string
	for _, found := range tools {
		if len(found.AvailableConnections) != 1 || found.AvailableConnections[0].AppKey != found.AppKey {
			t.Fatalf("a tool must list only its own app's connections: %+v", found)
		}
		if found.AppKey == "outlook_calendar" {
			calendar = append(calendar, found.ToolSlug)
		}
	}
	if len(tools) != 3 || !reflect.DeepEqual(calendar, []string{"OUTLOOK_LIST_EVENTS"}) {
		t.Fatalf("Outlook Calendar must offer only calendar tools: %+v", tools)
	}
}

func TestOutlookCalendarAllowsOnlyCalendarTools(t *testing.T) {
	for slug, want := range map[string]bool{
		"OUTLOOK_LIST_EVENTS": true, "OUTLOOK_CALENDAR_CREATE_EVENT": true, "OUTLOOK_GET_SCHEDULE": true,
		"OUTLOOK_FIND_MEETING_TIMES": true, "OUTLOOK_LIST_REMINDERS": true, "OUTLOOK_GET_SUPPORTED_TIME_ZONES": true,
		"OUTLOOK_SEND_EMAIL": false, "OUTLOOK_LIST_MESSAGES": false, "OUTLOOK_CREATE_CONTACT": false,
		"OUTLOOK_CREATE_TASK": false, "GOOGLECALENDAR_EVENTS_LIST": false,
	} {
		if got := appAllowsTool("outlook_calendar", slug); got != want {
			t.Errorf("appAllowsTool(outlook_calendar, %s) = %t", slug, got)
		}
	}
	if !appAllowsTool("outlook", "OUTLOOK_LIST_EVENTS") || !appAllowsTool("outlook", "OUTLOOK_SEND_EMAIL") {
		t.Error("Outlook Mail keeps every Outlook tool")
	}
}

func TestExecutionErrorsAreNeverRetryableAfterDispatch(t *testing.T) {
	for _, cause := range []error{
		nil, errors.New("private provider error"), &composio.RateLimitError{},
		context.Canceled, context.DeadlineExceeded,
		composioHTTPError(t, http.StatusUnprocessableEntity),
		composioHTTPError(t, http.StatusServiceUnavailable),
	} {
		err := uncertainExecutionError(cause)
		if err.Code != "tool_execution_failed" || err.Retryable || err.Message != uncertainExecutionMessage || !errors.Is(err, cause) && cause != nil {
			t.Fatalf("unexpected execution error: %+v", err)
		}
	}
}

func TestOversizedResponseNamesItsIssue(t *testing.T) {
	oversized := dispatchedError(fmt.Errorf("execute: %w", composio.ErrResponseTooLarge))
	if oversized.Code != "tool_execution_failed" || oversized.Retryable || len(oversized.Issues) != 1 || oversized.Issues[0].Code != "response_too_large" {
		t.Fatalf("oversized response: %+v", oversized)
	}
	if codes := issueCodes(oversized); !reflect.DeepEqual(codes, []any{"issue_codes", []string{"response_too_large"}}) {
		t.Fatalf("call log codes=%v", codes)
	}
	if other := dispatchedError(errors.New("private provider error")); len(other.Issues) != 0 || issueCodes(other) != nil {
		t.Fatalf("other failures name no issue: %+v", other)
	}
}

func TestSanitizeValueRemovesSensitiveFieldsRecursively(t *testing.T) {
	value := map[string]any{
		"email": "alice@example.test", "api_key": "secret",
		"nested": map[string]any{
			"accessToken": "oauth-secret", "connected-account-id": "upstream-secret",
			"items": []any{map[string]any{"client_secret": "secret", "count": float64(3)}},
		},
	}
	want := map[string]any{
		"email":  "alice@example.test",
		"nested": map[string]any{"items": []any{map[string]any{"count": float64(3)}}},
	}
	if got := sanitizeValue(value); !reflect.DeepEqual(got, want) {
		t.Fatalf("sanitized=%#v want=%#v", got, want)
	}
}

func TestMapToolErrorBeforeDispatch(t *testing.T) {
	tests := []struct {
		name, phase, operation, code string
		status                       int
		retryable                    bool
	}{
		{"expired connection", "connection_status", "execute", "provider_auth_failed", http.StatusForbidden, false},
		{"pre-dispatch outage", "get_tool", "execute", "provider_unavailable", http.StatusServiceUnavailable, true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			mapped := mapToolError(&providerOperationError{phase: test.phase, err: composioHTTPError(t, test.status)}, test.operation)
			if mapped.Code != test.code || mapped.Retryable != test.retryable {
				t.Fatalf("mapped=%+v want code=%q retryable=%t", mapped, test.code, test.retryable)
			}
		})
	}
}

func composioHTTPError(t *testing.T, statusCode int) error {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		response.WriteHeader(statusCode)
	}))
	t.Cleanup(server.Close)
	client, err := composio.New(composio.Config{
		BaseURL: server.URL, APIKey: "restricted-key", EnvironmentKey: "test", HTTPClient: server.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.GetTool(context.Background(), "GMAIL_GET_PROFILE", "20260721_00")
	if err == nil {
		t.Fatal("expected Composio HTTP error")
	}
	return err
}

type fakeToolProvider struct {
	toolsByToolkit map[string][]composio.Tool
	searches       []composio.ToolSearchRequest
}

func (provider *fakeToolProvider) SearchTools(_ context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
	provider.searches = append(provider.searches, input)
	return provider.toolsByToolkit[input.ToolkitSlug], nil
}
func (*fakeToolProvider) GetTool(context.Context, string, string) (composio.Tool, error) {
	return composio.Tool{}, nil
}
func (*fakeToolProvider) ExecuteTool(context.Context, string, string, string, string, map[string]any) (composio.ToolExecution, error) {
	return composio.ToolExecution{}, nil
}
func (*fakeToolProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	return composio.ConnectionActive, nil
}

func (*fakeToolProvider) GetDiscordChannelGuild(context.Context, string, string) (string, error) {
	return "", errors.New("unexpected Discord channel lookup")
}

func tool(slug, toolkit string) composio.Tool {
	result := composio.Tool{
		Slug: slug, Version: "20260817_01", Name: slug,
		InputParameters: map[string]any{"type": "object"},
	}
	result.Toolkit.Slug = toolkit
	return result
}

func TestPinnedToolNamesAnUnavailableVersion(t *testing.T) {
	connection := externalsource.AgentToolConnection{ToolkitSlug: "gmail"}
	current := tool("GMAIL_SEND_EMAIL", "gmail")
	deprecated, newer := current, current
	deprecated.IsDeprecated = true
	newer.Version = "20261101_00"
	for name, provider := range map[string]*pinnedToolProvider{
		"deprecated":      {tool: deprecated},
		"another version": {tool: newer},
		"missing":         {err: composioHTTPError(t, http.StatusNotFound)},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := (&Service{provider: provider}).pinnedTool(t.Context(), connection, current.Slug, current.Version, "execute")
			var domain *Error
			if !errors.As(err, &domain) || domain.Code != "tool_not_found" || len(domain.Issues) != 1 ||
				domain.Issues[0].Code != "tool_version_unavailable" || domain.Issues[0].Path != "tool_version" ||
				!strings.Contains(domain.Issues[0].Message, current.Slug) || !strings.Contains(domain.Issues[0].Message, current.Version) {
				t.Fatalf("err=%+v", err)
			}
		})
	}
	other := current
	other.Toolkit.Slug = "outlook"
	if _, err := (&Service{provider: &pinnedToolProvider{tool: other}}).pinnedTool(t.Context(), connection, current.Slug, current.Version, "execute"); !errors.Is(err, errToolNotFound) {
		t.Fatalf("a tool of another toolkit: err=%v", err)
	}
	if got, err := (&Service{provider: &pinnedToolProvider{tool: current}}).pinnedTool(t.Context(), connection, current.Slug, current.Version, "execute"); err != nil || got.Slug != current.Slug {
		t.Fatalf("tool=%+v err=%v", got, err)
	}
	calendar := externalsource.AgentToolConnection{AppKey: "outlook_calendar", ToolkitSlug: "outlook"}
	mail := tool("OUTLOOK_SEND_EMAIL", "outlook")
	mail.Version = current.Version
	if _, err := (&Service{provider: &pinnedToolProvider{tool: mail}}).pinnedTool(t.Context(), calendar, mail.Slug, mail.Version, "execute"); !errors.Is(err, errToolNotFound) {
		t.Fatalf("a mail tool on an Outlook Calendar connection: err=%v", err)
	}
}

type pinnedToolProvider struct {
	fakeToolProvider
	tool composio.Tool
	err  error
}

func (provider *pinnedToolProvider) GetTool(context.Context, string, string) (composio.Tool, error) {
	return provider.tool, provider.err
}

type reconcileCall struct {
	connectionID string
	revision     int64
}

type fakeConnectionAuthority struct {
	calls []reconcileCall
	err   error
}

func (*fakeConnectionAuthority) ListGrantedAgentToolConnectionsInTx(context.Context, pgx.Tx, string, string, string, string) ([]externalsource.AgentToolConnection, error) {
	return nil, nil
}

func (*fakeConnectionAuthority) LockGrantedAgentToolConnectionInTx(context.Context, pgx.Tx, string, string, string) (externalsource.AgentToolConnection, error) {
	return externalsource.AgentToolConnection{}, nil
}

func (*fakeConnectionAuthority) SetAutoRemindersTx(context.Context, pgx.Tx, string, string, bool) error {
	return nil
}

func (f *fakeConnectionAuthority) ScheduleConnectionReconcile(_ context.Context, connectionID string, expectedRevision int64) error {
	f.calls = append(f.calls, reconcileCall{connectionID: connectionID, revision: expectedRevision})
	return f.err
}

type statusToolProvider struct {
	fakeToolProvider
	status composio.ConnectionStatus
	err    error
}

func (p *statusToolProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	return p.status, p.err
}

func TestLiveStatusCheckSchedulesReconcileOnlyForNonActiveOrTerminalErrors(t *testing.T) {
	connection := externalsource.AgentToolConnection{
		ID:                   "conn_gmail_1",
		Revision:             7,
		AppKey:               "gmail",
		ToolkitSlug:          "gmail",
		UpstreamConnectionID: "ca_gmail_1",
	}
	composio401 := composioHTTPError(t, http.StatusUnauthorized)
	composio403 := composioHTTPError(t, http.StatusForbidden)
	composio404 := composioHTTPError(t, http.StatusNotFound)
	composio410 := composioHTTPError(t, http.StatusGone)
	composio503 := composioHTTPError(t, http.StatusServiceUnavailable)
	netErr := &net.DNSError{Err: "lookup failed", Name: "composio.example"}
	rateLimitErr := &composio.RateLimitError{RetryAfter: time.Minute}

	tests := []struct {
		name              string
		status            composio.ConnectionStatus
		statusErr         error
		reconcileErr      error
		wantScheduled     bool
		wantCheckCode     string
		wantSearchCode    string
		wantSearchSucceed bool
	}{
		{
			name:              "active does not schedule",
			status:            composio.ConnectionActive,
			wantScheduled:     false,
			wantSearchSucceed: true,
		},
		{
			name:           "expired schedules reconcile",
			status:         composio.ConnectionExpired,
			wantScheduled:  true,
			wantCheckCode:  "connection_not_active",
			wantSearchCode: "app_not_connected",
		},
		{
			name:           "failed schedules reconcile",
			status:         composio.ConnectionFailed,
			wantScheduled:  true,
			wantCheckCode:  "connection_not_active",
			wantSearchCode: "app_not_connected",
		},
		{
			name:           "404 gone schedules reconcile",
			statusErr:      composio404,
			wantScheduled:  true,
			wantCheckCode:  "provider_auth_failed",
			wantSearchCode: "provider_auth_failed",
		},
		{
			name:           "410 gone schedules reconcile",
			statusErr:      composio410,
			wantScheduled:  true,
			wantCheckCode:  "provider_auth_failed",
			wantSearchCode: "provider_auth_failed",
		},
		{
			name:           "connection scope schedules reconcile",
			statusErr:      composio.ErrConnectionScope,
			wantScheduled:  true,
			wantCheckCode:  "internal_error",
			wantSearchCode: "internal_error",
		},
		{
			name:           "composio api key 401 does not schedule",
			statusErr:      composio401,
			wantScheduled:  false,
			wantCheckCode:  "provider_auth_failed",
			wantSearchCode: "provider_auth_failed",
		},
		{
			name:           "composio api key 403 does not schedule",
			statusErr:      composio403,
			wantScheduled:  false,
			wantCheckCode:  "provider_auth_failed",
			wantSearchCode: "provider_auth_failed",
		},
		{
			name:           "rate limit 429 does not schedule",
			statusErr:      rateLimitErr,
			wantScheduled:  false,
			wantCheckCode:  "provider_rate_limited",
			wantSearchCode: "provider_rate_limited",
		},
		{
			name:           "503 outage does not schedule",
			statusErr:      composio503,
			wantScheduled:  false,
			wantCheckCode:  "provider_unavailable",
			wantSearchCode: "provider_unavailable",
		},
		{
			name:           "network error does not schedule",
			statusErr:      netErr,
			wantScheduled:  false,
			wantCheckCode:  "internal_error",
			wantSearchCode: "internal_error",
		},
		{
			name:           "schedule error never masks tool error",
			statusErr:      composio404,
			reconcileErr:   errors.New("db temporarily busy"),
			wantScheduled:  true,
			wantCheckCode:  "provider_auth_failed",
			wantSearchCode: "provider_auth_failed",
		},
	}

	assertScheduled := func(t *testing.T, calls []reconcileCall, want bool) {
		t.Helper()
		if !want {
			if len(calls) != 0 {
				t.Fatalf("ScheduleConnectionReconcile called %+v, want none", calls)
			}
			return
		}
		if len(calls) != 1 || calls[0].connectionID != connection.ID || calls[0].revision != connection.Revision {
			t.Fatalf("ScheduleConnectionReconcile calls = %+v, want [{%s %d}]", calls, connection.ID, connection.Revision)
		}
	}

	assertErrorCode := func(t *testing.T, err error, wantCode string) {
		t.Helper()
		if wantCode == "" {
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			return
		}
		var domain *Error
		if !errors.As(err, &domain) || domain.Code != wantCode {
			t.Fatalf("err = %v, want *Error{Code:%q}", err, wantCode)
		}
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Run("liveConnectionStatus", func(t *testing.T) {
				authority := &fakeConnectionAuthority{err: tc.reconcileErr}
				svc := &Service{
					logger:                slog.New(slog.DiscardHandler),
					connections:           authority,
					provider:              &statusToolProvider{status: tc.status, err: tc.statusErr},
					statusCheckRetryDelay: time.Millisecond,
				}
				gotStatus, err := svc.liveConnectionStatus(t.Context(), connection)
				if tc.statusErr != nil {
					if !errors.Is(err, tc.statusErr) || gotStatus != "" {
						t.Fatalf("liveConnectionStatus = (%q, %v), want (\"\", %v)", gotStatus, err, tc.statusErr)
					}
				} else if err != nil || gotStatus != tc.status {
					t.Fatalf("liveConnectionStatus = (%q, %v), want (%q, nil)", gotStatus, err, tc.status)
				}
				assertScheduled(t, authority.calls, tc.wantScheduled)
			})

			t.Run("checkConnectionActive", func(t *testing.T) {
				authority := &fakeConnectionAuthority{err: tc.reconcileErr}
				svc := &Service{
					logger:                slog.New(slog.DiscardHandler),
					connections:           authority,
					provider:              &statusToolProvider{status: tc.status, err: tc.statusErr},
					statusCheckRetryDelay: time.Millisecond,
				}
				err := svc.checkConnectionActive(t.Context(), connection)
				assertErrorCode(t, err, tc.wantCheckCode)
				assertScheduled(t, authority.calls, tc.wantScheduled)
			})

			t.Run("filterActiveConnections", func(t *testing.T) {
				authority := &fakeConnectionAuthority{err: tc.reconcileErr}
				svc := &Service{
					logger:                slog.New(slog.DiscardHandler),
					connections:           authority,
					provider:              &statusToolProvider{status: tc.status, err: tc.statusErr},
					statusCheckRetryDelay: time.Millisecond,
				}
				active, err := svc.filterActiveConnections(t.Context(), []externalsource.AgentToolConnection{connection})
				if tc.wantSearchSucceed {
					if err != nil || len(active) != 1 || active[0].ID != connection.ID {
						t.Fatalf("active=%+v err=%v", active, err)
					}
				} else {
					assertErrorCode(t, err, tc.wantSearchCode)
				}
				assertScheduled(t, authority.calls, tc.wantScheduled)
			})
		})
	}
}

type flakyStatusProvider struct {
	fakeToolProvider
	statuses []composio.ConnectionStatus
	errs     []error
	calls    int
}

func (p *flakyStatusProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	idx := p.calls
	p.calls++
	var status composio.ConnectionStatus
	var err error
	if idx < len(p.statuses) {
		status = p.statuses[idx]
	}
	if idx < len(p.errs) {
		err = p.errs[idx]
	}
	return status, err
}

func TestLiveConnectionStatusRetriesOnceOnTransientErrorsOnly(t *testing.T) {
	connection := externalsource.AgentToolConnection{
		ID: "connection_1", Revision: 1, AppKey: "github", ToolkitSlug: "github", UpstreamConnectionID: "ca_1",
	}

	// Transient 503 recovers on the single retry.
	flaky := &flakyStatusProvider{
		statuses: []composio.ConnectionStatus{"", composio.ConnectionActive},
		errs:     []error{composioHTTPError(t, http.StatusServiceUnavailable), nil},
	}
	svc := &Service{logger: slog.New(slog.DiscardHandler), provider: flaky, statusCheckRetryDelay: time.Millisecond}
	got, err := svc.liveConnectionStatus(t.Context(), connection)
	if err != nil || got != composio.ConnectionActive || flaky.calls != 2 {
		t.Fatalf("transient 503 recovery: status=%q err=%v calls=%d", got, err, flaky.calls)
	}

	// Auth error 401 is never retried.
	authFail := &flakyStatusProvider{
		errs: []error{composioHTTPError(t, http.StatusUnauthorized), nil},
	}
	svc = &Service{logger: slog.New(slog.DiscardHandler), provider: authFail, statusCheckRetryDelay: time.Millisecond}
	if _, err := svc.liveConnectionStatus(t.Context(), connection); err == nil || authFail.calls != 1 {
		t.Fatalf("401 must not retry: err=%v calls=%d", err, authFail.calls)
	}
}

type confirmedExecProvider struct {
	recordingProvider
	status     composio.ConnectionStatus
	statusErr  error
	onStatus   func()
	statusSeen int
}

func (p *confirmedExecProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	p.statusSeen++
	if p.onStatus != nil {
		p.onStatus()
	}
	if p.statusErr != nil {
		return "", p.statusErr
	}
	if p.status != "" {
		return p.status, nil
	}
	return composio.ConnectionActive, nil
}

func TestExecuteConfirmedDistinguishesErrorsAndRevalidatesGrant(t *testing.T) {
	connection := externalsource.AgentToolConnection{
		ID: "connection_1", Revision: 3, AppKey: "github", ToolkitSlug: "github",
		IdentityLabel: "@alice", UpstreamConnectionID: "ca_1", UserID: "owner",
	}
	prTool := tool("GITHUB_CREATE_A_PULL_REQUEST", "github")
	stored, err := json.Marshal(confirmationAction{
		ToolSlug: prTool.Slug, ToolVersion: prTool.Version,
		Arguments: map[string]any{"owner": "acme", "repo": "api"}, UpstreamConnectionID: "ca_1", IdentityLabel: "@alice",
	})
	if err != nil {
		t.Fatalf("marshal action: %v", err)
	}

	// Transient 503 reports unreachable rather than "account is not active".
	transientProvider := &confirmedExecProvider{
		recordingProvider: recordingProvider{tool: tool("GITHUB_CREATE_A_PULL_REQUEST", "github")},
		statusErr:         composioHTTPError(t, http.StatusServiceUnavailable),
	}
	svc := &Service{logger: slog.New(slog.DiscardHandler), provider: transientProvider, statusCheckRetryDelay: time.Millisecond}
	status, outcome, _ := svc.executeConfirmed(t.Context(), "dec_1", stored, func(context.Context) (externalsource.AgentToolConnection, error) {
		return connection, nil
	})
	if status != "failed" || !strings.Contains(outcome, "could not reach") || len(transientProvider.executed) != 0 {
		t.Fatalf("transient 503: status=%q outcome=%q executed=%v", status, outcome, transientProvider.executed)
	}

	// Inactive upstream status still reports account not active.
	inactiveProvider := &confirmedExecProvider{
		recordingProvider: recordingProvider{tool: tool("GITHUB_CREATE_A_PULL_REQUEST", "github")},
		status:            composio.ConnectionExpired,
	}
	svc = &Service{logger: slog.New(slog.DiscardHandler), provider: inactiveProvider, statusCheckRetryDelay: time.Millisecond}
	status, outcome, _ = svc.executeConfirmed(t.Context(), "dec_2", stored, func(context.Context) (externalsource.AgentToolConnection, error) {
		return connection, nil
	})
	if status != "failed" || outcome != "The connected account is not active." || len(inactiveProvider.executed) != 0 {
		t.Fatalf("expired connection: status=%q outcome=%q executed=%v", status, outcome, inactiveProvider.executed)
	}

	// Reauthorized connection pointing to a different remote principal is rejected.
	changedConn := connection
	changedConn.IdentityLabel = "@bob"
	okProvider := &confirmedExecProvider{recordingProvider: recordingProvider{tool: tool("GITHUB_CREATE_A_PULL_REQUEST", "github")}}
	svc = &Service{logger: slog.New(slog.DiscardHandler), provider: okProvider, statusCheckRetryDelay: time.Millisecond}
	status, outcome, _ = svc.executeConfirmed(t.Context(), "dec_3", stored, func(context.Context) (externalsource.AgentToolConnection, error) {
		return changedConn, nil
	})
	if status != "failed" || !strings.Contains(outcome, "changed after the card was posted") || len(okProvider.executed) != 0 {
		t.Fatalf("changed principal: status=%q outcome=%q executed=%v", status, outcome, okProvider.executed)
	}

	// Revocation during status verification blocks ExecuteTool (S09).
	revoked := false
	raceProvider := &confirmedExecProvider{
		recordingProvider: recordingProvider{tool: tool("GITHUB_CREATE_A_PULL_REQUEST", "github")},
		onStatus:          func() { revoked = true },
	}
	svc = &Service{logger: slog.New(slog.DiscardHandler), provider: raceProvider, statusCheckRetryDelay: time.Millisecond}
	status, outcome, _ = svc.executeConfirmed(t.Context(), "dec_4", stored, func(context.Context) (externalsource.AgentToolConnection, error) {
		if revoked {
			return externalsource.AgentToolConnection{}, externalsource.ErrNotFound
		}
		return connection, nil
	})
	if status != "failed" || !strings.Contains(outcome, "no longer use") || len(raceProvider.executed) != 0 {
		t.Fatalf("revoked during status check: status=%q outcome=%q executed=%v", status, outcome, raceProvider.executed)
	}
}

package app

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// webSearchAction is the business action every web search command runs as.
const webSearchAction = "web_search"

// authorizeWebSearch decodes a web search command and authorizes its Agent.
func (a *App) authorizeWebSearch(c *gin.Context, input any, optional bool) (string, agentauth.Authorization, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return "", agentauth.Authorization{}, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10))
	if err != nil || !(optional && len(body) == 0) && decodeStrictJSONBytes(body, input) != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid web search request")
		return "", agentauth.Authorization{}, false
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, webSearchAction)
	if a.writeAgentAuthError(c, "authorize web search", err) {
		return "", agentauth.Authorization{}, false
	}
	c.Header("Cache-Control", "no-store")
	return token, auth, true
}

func (a *App) searchAgentWeb(c *gin.Context) {
	var input api.WebSearchRequest
	token, auth, ok := a.authorizeWebSearch(c, &input, false)
	if !ok {
		return
	}
	request := websearch.Request{Command: websearch.CommandSearch, Query: input.Query}
	if input.Backend != nil {
		request.Backend = websearch.Backend(*input.Backend)
	}
	if input.Limit != nil {
		// Normalize reads 0 as "use the default"; an explicit 0 is out of range.
		request.Limit = *input.Limit
		if request.Limit == 0 {
			request.Limit = -1
		}
	}
	if input.Recency != nil {
		request.Recency = string(*input.Recency)
	}
	if input.Sites != nil {
		request.Sites = *input.Sites
	}
	clientFallbackReceipt := input.ClientFallbackReceipt != nil && *input.ClientFallbackReceipt
	explicitLimit := input.Limit != nil
	a.runAgentWebRequest(c, token, auth, request, clientFallbackReceipt, explicitLimit)
}

func (a *App) openAgentWebPage(c *gin.Context) {
	var input api.WebOpenRequest
	token, auth, ok := a.authorizeWebSearch(c, &input, false)
	if !ok {
		return
	}
	a.runAgentWebRequest(c, token, auth, websearch.Request{Command: websearch.CommandOpen, Backend: websearch.Backend(input.Backend), URL: input.Url}, false, false)
}

// runAgentWebRequest runs one search or page open. Named backends keep
// blocking key cards without fallback. Default searches (no named backend)
// never return 409 search_key_requested: they attach the sponsor Human's
// local_search preferences in details and return local_search_disabled when
// disabled, or 503/402 with details.next=["browser_search"]. Newer CLIs set
// client_fallback_receipt=true and report a lightweight Room notice only after
// local fallback search succeeds; legacy CLIs keep the non-blocking tip card.
func (a *App) runAgentWebRequest(c *gin.Context, token string, auth agentauth.Authorization, request websearch.Request, clientFallbackReceipt, explicitLimit bool) {
	normalized, err := websearch.Normalize(request)
	if errors.Is(err, websearch.ErrDeprecatedBackend) {
		next := []api.AgentApiErrorDetailsNext{api.AgentApiErrorDetailsNextBrowserSearch}
		if request.Command == websearch.CommandOpen {
			next = []api.AgentApiErrorDetailsNext{api.AgentApiErrorDetailsNextBrowserOpen}
		}
		a.writeAgentAPIErrorWithDetails(
			c,
			http.StatusBadRequest,
			api.AgentApiErrorCodeInvalidInput,
			fmt.Sprintf("%s web search backend has been removed. Omit --backend to use a connected search provider.", websearch.DisplayName(request.Backend)),
			&api.AgentApiErrorDetails{Backend: stringRef(string(request.Backend)), Next: &next},
		)
		return
	}
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid web search request")
		return
	}
	defaultSearchPath := normalized.Command == websearch.CommandSearch && normalized.Backend == ""
	outcome, err := a.webSearch.Run(c.Request.Context(), normalized)
	var failure *websearch.Failure
	switch {
	case err == nil && outcome.Page != nil:
		c.JSON(http.StatusOK, outcome.Page)
	case err == nil:
		results := outcome.Results
		if results == nil {
			results = []websearch.Result{}
		}
		resp := gin.H{"results": results, "backend": string(outcome.Backend)}
		if len(outcome.EnginesUsed) > 0 {
			resp["engines_used"] = outcome.EnginesUsed
		}
		c.JSON(http.StatusOK, resp)
	case !errors.As(err, &failure):
		a.logger.Error("web_search.request_failed", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Web search could not complete the request")
	case defaultSearchPath:
		a.writeDefaultSearchFailure(c, auth, normalized, failure, clientFallbackReceipt, explicitLimit)
	case failure.KeyFailure():
		a.requestSearchKey(c, token, failure, &normalized)
	default:
		code, status := webSearchFailureStatus(failure)
		details := &api.AgentApiErrorDetails{Backend: stringRef(string(failure.Backend))}
		if failure.Code == websearch.CodeQuotaExhausted || failure.Code == websearch.CodeRateLimited {
			ready := make([]string, len(failure.Ready))
			for i, b := range failure.Ready {
				ready[i] = string(b)
			}
			details.ReadyBackends = &ready
		}
		if seconds := int(failure.RetryAfter.Seconds()); seconds > 0 {
			details.RetryAfterSeconds = &seconds
		}
		a.writeAgentAPIErrorWithDetails(c, status, code, webSearchFailureMessage(failure), details)
	}
}

func (a *App) writeDefaultSearchFailure(c *gin.Context, auth agentauth.Authorization, request websearch.Request, failure *websearch.Failure, clientFallbackReceipt, explicitLimit bool) {
	localCfg := websearch.DefaultLocalSearchConfig()
	if a.typedCards != nil {
		var err error
		localCfg, err = a.typedCards.GetWebLocalSearchConfig(c.Request.Context(), auth.TenantID, auth.SponsorActorID)
		if err != nil {
			a.logger.Warn("web_search.load_local_config_failed", "request_id", c.GetString("request_id"), "error", err.Error())
			localCfg = websearch.DefaultLocalSearchConfig()
		}
	}
	apiLocalCfg := toAgentAPILocalSearchConfig(localCfg)
	// Fast-first HTTP metasearch tier: when RustXNG is configured and local
	// search fallback is enabled, try RustXNG (with SWR cache, singleflight,
	// circuit breaker, weighted RRF, domain cap, and quality gate) before
	// escalating to the Local Computer's headless browser fallback.
	if localCfg.Enabled && a.webSearch.HasRustXNG() {
		rxReq := request
		if !explicitLimit && localCfg.Limit > 0 {
			rxReq.Limit = min(localCfg.Limit, websearch.MaxLimit)
		}
		if outcome, passed, rxErr := a.webSearch.RunRustXNG(c.Request.Context(), rxReq); rxErr == nil && passed {
			results := outcome.Results
			if results == nil {
				results = []websearch.Result{}
			}
			resp := gin.H{"results": results, "backend": string(outcome.Backend)}
			if len(outcome.EnginesUsed) > 0 {
				resp["engines_used"] = outcome.EnginesUsed
			}
			c.JSON(http.StatusOK, resp)
			return
		}
	}
	details := &api.AgentApiErrorDetails{LocalSearch: &apiLocalCfg}
	if localCfg.Enabled {
		next := []api.AgentApiErrorDetailsNext{api.AgentApiErrorDetailsNextBrowserSearch}
		details.Next = &next
	}
	if failure.Backend != "" {
		details.Backend = stringRef(string(failure.Backend))
	}
	if len(failure.Ready) > 0 {
		ready := make([]string, len(failure.Ready))
		for i, b := range failure.Ready {
			ready[i] = string(b)
		}
		details.ReadyBackends = &ready
	}
	if seconds := int(failure.RetryAfter.Seconds()); seconds > 0 {
		details.RetryAfterSeconds = &seconds
	}
	switch failure.Code {
	case websearch.CodeKeyRequired, websearch.CodeKeyRejected:
		if !localCfg.Enabled {
			a.writeAgentAPIErrorWithDetails(
				c,
				http.StatusServiceUnavailable,
				api.AgentApiErrorCodeLocalSearchDisabled,
				"No web search API key succeeded and local search fallback is disabled in Web search settings.",
				details,
			)
			return
		}
		details.Backend = nil
		if !clientFallbackReceipt && a.maybePostSearchTipCard(c.Request.Context(), auth, typedcard.SearchKeyReasonSetupTip, websearch.Exa) {
			posted := true
			details.TipPosted = &posted
		}
		a.writeAgentAPIErrorWithDetails(
			c,
			http.StatusServiceUnavailable,
			api.AgentApiErrorCodeDependencyUnavailable,
			"No web search API key is configured. Add a provider API key in Connectors -> Web search.",
			details,
		)
	case websearch.CodeQuotaExhausted:
		tipBackend := failure.Backend
		if !websearch.KeyBackend(tipBackend) {
			tipBackend = websearch.Exa
		}
		if !clientFallbackReceipt && a.maybePostSearchTipCard(c.Request.Context(), auth, typedcard.SearchKeyReasonQuotaTip, tipBackend) {
			posted := true
			details.TipPosted = &posted
		}
		a.writeAgentAPIErrorWithDetails(c, http.StatusPaymentRequired, api.AgentApiErrorCodeSearchQuotaExhausted, webSearchFailureMessage(failure), details)
	default:
		code, status := webSearchFailureStatus(failure)
		a.writeAgentAPIErrorWithDetails(c, status, code, webSearchFailureMessage(failure), details)
	}
}

const (
	searchKeySetupTipPrompt = "Add a web search API key for faster, cleaner results; Exa ($10/mo free, no card) or Tavily (1,000 credits/mo free) is suggested."
	searchKeyQuotaTipPrompt = "%s search quota is used up. Add another web search API key or top up your account (optional)."
)

// maybePostSearchTipCard posts a non-waking setup_tip or quota_tip search_key
// card for the Agent's Human at most once per 24 hours. Any refusal or failure
// is ignored so it never breaks or delays a search response.
func (a *App) maybePostSearchTipCard(ctx context.Context, auth agentauth.Authorization, reason string, backend websearch.Backend) bool {
	if a.webSearch == nil || !a.webSearch.CanSaveKeys() || a.typedCards == nil || auth.Principal == nil || auth.SponsorActorID == "" {
		return false
	}
	roomID := auth.RoomID
	var err error
	if auth.ParticipantTaskID != "" {
		roomID, err = a.sponsorConfirmationRoom(ctx, auth)
	} else if roomID == "" && auth.Target.Kind == "" {
		roomID, err = a.collaboration.CurrentDirectRoom(ctx, auth.TenantID, auth.SponsorActorID, auth.AgentActorID)
	}
	if err != nil || roomID == "" {
		return false
	}
	prompt := searchKeySetupTipPrompt
	if reason == typedcard.SearchKeyReasonQuotaTip {
		prompt = fmt.Sprintf(searchKeyQuotaTipPrompt, websearch.DisplayName(backend))
	}
	decision := &typedcard.SearchKeyDecision{
		Prompt:    prompt,
		Backend:   string(backend),
		Suggested: reason == typedcard.SearchKeyReasonSetupTip,
		Reason:    reason,
	}
	digest := sha256.Sum256([]byte(roomID + "\x00" + auth.AgentActorID + "\x00" + reason + "\x00" + decision.Prompt))
	key := "search-key-tip-" + idgen.New("request")
	result, err := a.typedCards.CreateDecision(ctx, roomID, auth.AgentID, key, digest[:], typedcard.DecisionCommand{
		Principal:      auth.Principal,
		DeciderActorID: auth.SponsorActorID,
		SearchKey:      decision,
	})
	if err != nil {
		a.logger.Debug("web_search.tip_skipped", "reason", reason, "error", err.Error())
		return false
	}
	return !result.Replay && result.MessageID != ""
}

// webSearchFailureStatus maps a call that failed other than on its key to
// the agent error code and HTTP status.
func webSearchFailureStatus(failure *websearch.Failure) (api.AgentApiErrorCode, int) {
	switch failure.Code {
	case websearch.CodeQuotaExhausted:
		return api.AgentApiErrorCodeSearchQuotaExhausted, http.StatusPaymentRequired
	case websearch.CodeRateLimited:
		return api.AgentApiErrorCodeProviderRateLimited, http.StatusTooManyRequests
	case websearch.CodeUnsupported:
		return api.AgentApiErrorCodeInvalidInput, http.StatusBadRequest
	case websearch.CodePageUnreadable:
		return api.AgentApiErrorCodeToolExecutionFailed, http.StatusUnprocessableEntity
	default:
		return api.AgentApiErrorCodeDependencyUnavailable, http.StatusServiceUnavailable
	}
}

func webSearchFailureMessage(failure *websearch.Failure) string {
	name := websearch.DisplayName(failure.Backend)
	switch failure.Code {
	case websearch.CodeQuotaExhausted:
		return fmt.Sprintf("The %s account has no credit or quota left. Try another ready backend, or tell the user.", name)
	case websearch.CodeRateLimited:
		return fmt.Sprintf("%s is rate limiting web search. Wait and retry, or use another ready backend.", name)
	case websearch.CodeUnsupported:
		return fmt.Sprintf("%s cannot run this command with these filters; run teamhub web list to see what each backend supports.", name)
	case websearch.CodePageUnreadable:
		return fmt.Sprintf("%s could not read this page. Try --backend direct or another backend.", name)
	default:
		return fmt.Sprintf("%s could not be reached. Try again later or use another ready backend.", name)
	}
}

// searchKeyReasons names a key failure on the card.
var searchKeyReasons = map[websearch.Code]string{
	websearch.CodeKeyRequired: "missing", websearch.CodeKeyRejected: "rejected",
}

// postSearchKeyCard posts, or reuses, the card asking the Agent's Human for a
// web search key. request is the call to replay once a key is added from the
// card; nil for a connect request. It writes the error response itself when
// no card could be posted.
func (a *App) postSearchKeyCard(c *gin.Context, token string, failure *websearch.Failure, request *websearch.Request) (string, typedcard.CreateResult, bool) {
	decision := &typedcard.SearchKeyDecision{
		Prompt: searchKeyPrompt(failure), Backend: string(failure.Backend), Suggested: failure.Suggested, Reason: searchKeyReasons[failure.Code],
	}
	if request != nil {
		decision.Request = &typedcard.SearchKeyRequest{
			Command: request.Command, Backend: string(request.Backend), Query: request.Query, Limit: request.Limit,
			Recency: request.Recency, Sites: request.Sites, URL: request.URL,
		}
	}
	return a.postConnectorCard(c, token, webSearchAction, decision.Prompt, typedcard.DecisionCommand{SearchKey: decision})
}

// requestSearchKey posts the key card for a failed call and answers
// search_key_requested with the card and the backend it shows.
func (a *App) requestSearchKey(c *gin.Context, token string, failure *websearch.Failure, request *websearch.Request) {
	roomID, card, ok := a.postSearchKeyCard(c, token, failure, request)
	if !ok {
		return
	}
	origin := api.AgentApiErrorDetailsOrigin("requested")
	if failure.Suggested {
		origin = "suggested"
	}
	detailReason := api.AgentApiErrorDetailsReason(searchKeyReasons[failure.Code])
	a.writeAgentAPIErrorWithDetails(c, http.StatusConflict, api.AgentApiErrorCodeSearchKeyRequested, searchKeyRequestedMessage(failure),
		&api.AgentApiErrorDetails{
			Backend: stringRef(string(failure.Backend)), Origin: &origin, Reason: &detailReason,
			RoomId: &roomID, MessageId: &card.MessageID, InteractionId: &card.DecisionID,
		})
}

// searchKeyRequestedMessage tells the Agent to wait for the card: a key saved
// from it replays the call and wakes the Agent with its results.
func searchKeyRequestedMessage(failure *websearch.Failure) string {
	name := websearch.DisplayName(failure.Backend)
	wait := "a card asking for it is in the chat. End your turn: the card's result wakes you with the results or what to run next. If the user declines, don't retry."
	switch failure.Code {
	case websearch.CodeKeyRejected:
		return fmt.Sprintf("Waiting for the user to replace the %s API key, which %s no longer accepts; %s", name, name, wait)
	default:
		return fmt.Sprintf("Waiting for the user to add a %s API key; %s", name, wait)
	}
}

// searchKeyPrompt is the Human-facing ask on the card.
func searchKeyPrompt(failure *websearch.Failure) string {
	name := websearch.DisplayName(failure.Backend)
	switch {
	case failure.Code == websearch.CodeKeyRejected:
		return fmt.Sprintf("%s refused the saved API key. Please add a new key so I can search the web.", name)
	default:
		return fmt.Sprintf("Please add a %s API key so I can search the web.", name)
	}
}

func (a *App) listAgentWebBackends(c *gin.Context) {
	var input api.WebBackendsQuery
	_, auth, ok := a.authorizeWebSearch(c, &input, true)
	if !ok {
		return
	}
	if input.Backend != nil && websearch.DeprecatedBackend(websearch.Backend(*input.Backend)) {
		next := []api.AgentApiErrorDetailsNext{api.AgentApiErrorDetailsNextBrowserSearch}
		a.writeAgentAPIErrorWithDetails(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "This web search backend has been removed",
			&api.AgentApiErrorDetails{Backend: stringRef(string(*input.Backend)), Next: &next})
		return
	}
	includeQuota := input.IncludeQuota == nil || *input.IncludeQuota
	list, err := a.webSearch.List(c.Request.Context(), includeQuota)
	if err != nil {
		a.logger.Error("web_search.list_failed", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Web search backends could not be listed")
		return
	}
	if localCfg, err := a.typedCards.GetWebLocalSearchConfig(c.Request.Context(), auth.TenantID, auth.SponsorActorID); err == nil {
		list.LocalSearch = &localCfg
	} else {
		a.logger.Warn("web_search.load_local_config_failed", "request_id", c.GetString("request_id"), "error", err.Error())
	}
	if input.Backend != nil {
		kept := []websearch.BackendView{}
		for _, view := range list.Backends {
			if string(view.ID) == string(*input.Backend) {
				kept = append(kept, view)
			}
		}
		if len(kept) == 0 {
			a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Unknown web search backend")
			return
		}
		list.Backends = kept
	}
	c.JSON(http.StatusOK, list)
}

// connectAgentWebBackend answers ready for a backend that can run now, and
// otherwise posts the card asking the Human for its key.
func (a *App) connectAgentWebBackend(c *gin.Context) {
	var input api.WebConnectRequest
	token, _, ok := a.authorizeWebSearch(c, &input, false)
	if !ok {
		return
	}
	backend := websearch.Backend(input.Backend)
	if websearch.DeprecatedBackend(backend) {
		next := []api.AgentApiErrorDetailsNext{api.AgentApiErrorDetailsNextBrowserSearch}
		a.writeAgentAPIErrorWithDetails(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "This web search backend has been removed",
			&api.AgentApiErrorDetails{Backend: stringRef(string(backend)), Next: &next})
		return
	}
	if !websearch.KeyBackend(backend) {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Unknown web search backend")
		return
	}
	view, err := a.webSearch.Backend(c.Request.Context(), backend)
	if err != nil {
		a.logger.Error("web_search.connect_failed", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Web search could not complete the request")
		return
	}
	if view.Status == "ready" {
		c.JSON(http.StatusOK, gin.H{"status": "ready", "backend": view})
		return
	}
	failure := &websearch.Failure{Code: websearch.CodeKeyRequired, Backend: backend}
	if view.Status == "key_rejected" {
		failure.Code = websearch.CodeKeyRejected
	}
	if roomID, card, ok := a.postSearchKeyCard(c, token, failure, nil); ok {
		c.JSON(http.StatusOK, gin.H{"status": "connection_requested", "room_id": roomID, "message_id": card.MessageID, "interaction_id": card.DecisionID})
	}
}

// checkAgentWebSiteAuthorization checks whether the Agent holds an active
// signed-in browsing grant from its Human for the URL's registrable domain.
// When unauthorized and request_if_missing is true (default), it posts or
// reuses a blocking web_site_auth card and answers 409 login_site_requested.
func (a *App) checkAgentWebSiteAuthorization(c *gin.Context) {
	var input api.WebSiteAuthCheckRequest
	token, auth, ok := a.authorizeWebSearch(c, &input, false)
	if !ok {
		return
	}
	siteDomain, err := typedcard.NormalizeSiteDomain(input.Url)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "URL must be a public http or https address with a registrable domain")
		return
	}
	if auth.SponsorActorID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Signed-in site authorization requires a Human sponsor")
		return
	}
	grant, found, err := a.typedCards.CheckWebSiteAuthorization(c.Request.Context(), auth.TenantID, auth.SponsorActorID, auth.AgentActorID, siteDomain)
	if err != nil {
		a.logger.Error("web_search.site_auth_check_failed", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Could not check website authorization")
		return
	}
	if found {
		scope := api.WebSiteAuthScope(grant.Scope)
		c.JSON(http.StatusOK, api.WebSiteAuthCheckResponse{
			Authorized: true,
			SiteDomain: grant.SiteDomain,
			Scope:      &scope,
			ExpiresAt:  grant.ExpiresAt,
			GrantId:    &grant.ID,
			TenantId:   &auth.TenantID,
			AgentId:    &auth.AgentID,
		})
		return
	}
	if input.RequestIfMissing != nil && !*input.RequestIfMissing {
		c.JSON(http.StatusOK, api.WebSiteAuthCheckResponse{
			Authorized: false,
			SiteDomain: siteDomain,
			TenantId:   &auth.TenantID,
			AgentId:    &auth.AgentID,
		})
		return
	}
	prompt := fmt.Sprintf("Allow me to read %s using your signed-in local browser?", siteDomain)
	roomID, card, ok := a.postConnectorCard(c, token, webSearchAction, prompt, typedcard.DecisionCommand{
		WebSiteAuth: &typedcard.WebSiteAuthDecision{
			Prompt:     prompt,
			SiteDomain: siteDomain,
			URL:        input.Url,
		},
	})
	if !ok {
		return
	}
	a.writeAgentAPIErrorWithDetails(
		c,
		http.StatusConflict,
		api.AgentApiErrorCodeLoginSiteRequested,
		fmt.Sprintf("Waiting for the user to authorize signed-in browser access to %s; a card asking for permission is in the chat. End your turn and wait for the decision.", siteDomain),
		&api.AgentApiErrorDetails{
			SiteDomain:    &siteDomain,
			RoomId:        &roomID,
			MessageId:     &card.MessageID,
			InteractionId: &card.DecisionID,
		},
	)
}

// recordAgentWebSiteReceipt records a non-waking Room receipt summarizing
// signed-in local browser reads on one site during the current Run.
func (a *App) recordAgentWebSiteReceipt(c *gin.Context) {
	var input api.WebSiteReceiptRequest
	_, auth, ok := a.authorizeWebSearch(c, &input, false)
	if !ok {
		return
	}
	siteDomain, err := typedcard.NormalizeSiteDomain(input.SiteDomain)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid site domain")
		return
	}
	increment := 1
	if input.PagesIncrement != nil {
		increment = *input.PagesIncrement
	}
	if increment < 1 || increment > 20 {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "pages_increment must be between 1 and 20")
		return
	}
	roomID := auth.RoomID
	if auth.ParticipantTaskID != "" {
		roomID, err = a.sponsorConfirmationRoom(c.Request.Context(), auth)
	} else if roomID == "" && auth.Target.Kind == "" && auth.SponsorActorID != "" {
		roomID, err = a.collaboration.CurrentDirectRoom(c.Request.Context(), auth.TenantID, auth.SponsorActorID, auth.AgentActorID)
	}
	if err != nil || roomID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Run this command from an eligible Room or Task chat to record a site access receipt")
		return
	}
	runKey := ""
	if input.RunId != nil {
		runKey = *input.RunId
	}
	receipt, err := a.typedCards.RecordWebSiteAccessReceipt(c.Request.Context(), auth.TenantID, roomID, auth.AgentActorID, runKey, siteDomain, increment)
	if errors.Is(err, typedcard.ErrInvalid) {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid site access receipt")
		return
	}
	if errors.Is(err, typedcard.ErrForbidden) {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Cannot record site access receipt for this Agent")
		return
	}
	if err != nil {
		a.logger.Error("web_search.site_receipt_failed", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Could not record website access receipt")
		return
	}
	resp := api.WebSiteReceiptResponse{
		SiteDomain: receipt.SiteDomain,
		PageCount:  receipt.PageCount,
	}
	if receipt.MessageID != "" {
		resp.MessageId = &receipt.MessageID
	}
	c.JSON(http.StatusOK, resp)
}

// configureAgentWebLocalSearch reads or updates the sponsor Human's per-tenant
// local search preferences. Any mutation requires a live direct-chat Run
// initiated by that Human so untrusted web content or background turns cannot
// disable or alter local search settings.
func (a *App) configureAgentWebLocalSearch(c *gin.Context) {
	var input api.UpdateWebLocalSearchConfigRequest
	_, auth, ok := a.authorizeWebSearch(c, &input, true)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	patch := localSearchPatchFromAgentRequest(input)
	if patch.Empty() {
		cfg, err := a.typedCards.GetWebLocalSearchConfig(ctx, auth.TenantID, auth.SponsorActorID)
		if err != nil {
			a.logger.Error("web_search.load_local_config_failed", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
			a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Could not read local search configuration")
			return
		}
		c.JSON(http.StatusOK, toAgentAPILocalSearchConfig(cfg))
		return
	}
	if auth.SponsorActorID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Updating local search preferences requires a Human sponsor")
		return
	}
	directRoomID, err := a.collaboration.CurrentDirectRoom(ctx, auth.TenantID, auth.SponsorActorID, auth.AgentActorID)
	if err != nil || directRoomID == "" || auth.RoomID != directRoomID {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Local search preferences can only be updated from your direct chat with the Human")
		return
	}
	updated, err := a.typedCards.UpdateWebLocalSearchConfigByAgent(ctx, auth.TenantID, directRoomID, auth.AgentActorID, auth.SponsorActorID, patch)
	if errors.Is(err, typedcard.ErrForbidden) {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Local search preferences can only be updated during a turn started by the Human in direct chat")
		return
	}
	if errors.Is(err, typedcard.ErrInvalid) {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Local search configuration values are invalid")
		return
	}
	if err != nil {
		a.logger.Error("web_search.update_local_config_failed", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Could not update local search configuration")
		return
	}
	c.JSON(http.StatusOK, toAgentAPILocalSearchConfig(updated))
}

// recordAgentWebSearchNotice posts a throttled (once per 24h per Human and
// kind) non-waking Room notice after local/free fallback search succeeds.
func (a *App) recordAgentWebSearchNotice(c *gin.Context) {
	var input api.WebSearchNoticeRequest
	_, auth, ok := a.authorizeWebSearch(c, &input, false)
	if !ok {
		return
	}
	kind := string(input.Kind)
	if kind != string(api.WebSearchNoticeKindSetupTip) && kind != string(api.WebSearchNoticeKindQuotaTip) {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid search notice kind")
		return
	}
	ctx := c.Request.Context()
	if auth.SponsorActorID == "" {
		c.JSON(http.StatusOK, api.WebSearchNoticeResponse{Posted: false})
		return
	}
	roomID := auth.RoomID
	var err error
	if auth.ParticipantTaskID != "" {
		roomID, err = a.sponsorConfirmationRoom(ctx, auth)
	} else if roomID == "" && auth.Target.Kind == "" {
		roomID, err = a.collaboration.CurrentDirectRoom(ctx, auth.TenantID, auth.SponsorActorID, auth.AgentActorID)
	}
	if err != nil || roomID == "" {
		c.JSON(http.StatusOK, api.WebSearchNoticeResponse{Posted: false})
		return
	}
	backendName := ""
	if input.Backend != nil {
		candidate := websearch.Backend(*input.Backend)
		if !websearch.KeyBackend(candidate) {
			a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid search backend")
			return
		}
		backendName = websearch.DisplayName(candidate)
	}
	var enginesUsed []string
	if input.EnginesUsed != nil {
		sanitized, ok := websearch.SanitizeNoticeEngines(*input.EnginesUsed)
		if !ok {
			a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, "Invalid search engine list")
			return
		}
		enginesUsed = sanitized
	}
	result, err := a.typedCards.RecordWebSearchTipNotice(ctx, auth.TenantID, roomID, auth.AgentActorID, auth.SponsorActorID, kind, backendName, enginesUsed)
	if err != nil {
		a.logger.Error("web_search.notice_create_failed", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Could not post search notice")
		return
	}
	resp := api.WebSearchNoticeResponse{Posted: result.Posted}
	if result.MessageID != "" {
		resp.MessageId = &result.MessageID
	}
	c.JSON(http.StatusOK, resp)
}

func localSearchPatchFromAgentRequest(req api.UpdateWebLocalSearchConfigRequest) websearch.LocalSearchPatch {
	patch := websearch.LocalSearchPatch{
		Enabled: req.Enabled,
		Limit:   req.Limit,
	}
	if req.Sources != nil {
		sources := make([]string, 0, len(*req.Sources))
		for _, item := range *req.Sources {
			sources = append(sources, string(item))
		}
		patch.Sources = &sources
	}
	if req.FreeSources != nil {
		free := make([]string, 0, len(*req.FreeSources))
		for _, item := range *req.FreeSources {
			free = append(free, string(item))
		}
		patch.FreeSources = &free
	}
	return patch
}

func toAgentAPILocalSearchConfig(cfg websearch.LocalSearchConfig) api.WebLocalSearchConfig {
	sources := make([]api.WebLocalSearchEngine, 0, len(cfg.Sources))
	for _, s := range cfg.Sources {
		sources = append(sources, api.WebLocalSearchEngine(s))
	}
	availEngines := make([]api.WebLocalSearchEngine, 0, len(cfg.AvailableEngines))
	for _, s := range cfg.AvailableEngines {
		availEngines = append(availEngines, api.WebLocalSearchEngine(s))
	}
	free := make([]api.WebFreeSearchSource, 0, len(cfg.FreeSources))
	for _, s := range cfg.FreeSources {
		free = append(free, api.WebFreeSearchSource(s))
	}
	availFree := make([]api.WebFreeSearchSource, 0, len(cfg.AvailableFreeSources))
	for _, s := range cfg.AvailableFreeSources {
		availFree = append(availFree, api.WebFreeSearchSource(s))
	}
	return api.WebLocalSearchConfig{
		Enabled:              cfg.Enabled,
		Sources:              sources,
		FreeSources:          free,
		Limit:                cfg.Limit,
		AvailableEngines:     availEngines,
		AvailableFreeSources: availFree,
		MaxEngines:           cfg.MaxEngines,
	}
}

func stringRef(value string) *string { return &value }

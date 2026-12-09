// Package websearch runs the Agents' web searches and page reads through
// provider APIs (Tavily, Brave, Firecrawl, Exa), with API keys saved in the
// product and sealed with the secret box. A key serves the whole deployment
// and is read from the database at each call, so a save applies on every
// replica at once. TeamHub calls only the providers' fixed API hosts: it never
// requests a page URL itself, and direct or local anonymous browser access
// runs on the Agent's computer.
package websearch

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Backend names one web search backend; the values are the contract's.
type Backend string

// The backends. Direct opens pages on the Agent's computer and never reaches
// TeamHub's calls. You and DuckDuckGo are deprecated and removed; they remain
// defined only so handlers can recognize legacy requests and return 400.
const (
	Tavily     Backend = "tavily"
	Brave      Backend = "brave"
	Firecrawl  Backend = "firecrawl"
	Exa        Backend = "exa"
	RustXNG    Backend = "rustxng"
	You        Backend = "you"
	DuckDuckGo Backend = "duckduckgo"
	Direct     Backend = "direct"
)

// keyOrder is TeamHub's default order: a search without a backend uses the
// chosen default when usable, else the first backend with a usable key in this
// order.
var keyOrder = []Backend{Tavily, Brave, Firecrawl, Exa}

// searchOrder is every active backend that searches, in the order lists show them.
var searchOrder = slices.Clone(keyOrder)

// DeprecatedBackend reports whether b is a retired backend kept in the
// contract enum only for backward compatibility.
func DeprecatedBackend(b Backend) bool { return b == You || b == DuckDuckGo }

// KeyBackend reports whether b is an active backend that takes an API key saved
// in the product.
func KeyBackend(b Backend) bool { return slices.Contains(keyOrder, b) }

// SearchBackend reports whether b is an active backend that runs searches.
func SearchBackend(b Backend) bool { return slices.Contains(searchOrder, b) }

// DisplayName is the provider's name as people know it.
func DisplayName(b Backend) string {
	switch b {
	case RustXNG:
		return "RustXNG"
	case You:
		return "You.com"
	case DuckDuckGo:
		return "DuckDuckGo"
	default:
		return definitions[b].name
	}
}

// The commands and filters a backend may support.
const (
	CommandSearch = "search"
	CommandOpen   = "open"
	FilterRecency = "recency"
	FilterSite    = "site"
)

// The tiers a backend runs at now.
const (
	TierKey  = "key"
	TierNone = "none"
)

// Bounds of the commands; the contract states the same.
const (
	MaxKeyBytes     = 512
	DefaultLimit    = 10
	MaxLimit        = 20
	MaxQueryRunes   = 400
	MaxURLBytes     = 2048
	MaxMarkdown     = 20000
	maxTitleRunes   = 300
	maxSnippetRunes = 500
	maxDateRunes    = 64
	// quotaTimeout bounds the live quota reads of one listing; a provider
	// slower than that reports provider_unavailable.
	quotaTimeout = 5 * time.Second
)

type definition struct {
	name string
	// description is the provider's own one-line pitch, for its card.
	description   string
	commands      []string
	filters       []string
	maxLimit      int
	maxSites      int
	keyless       bool
	officialCheck bool
	freeTier      string
	keyURL        string
}

// definitions is the static text and capability of each backend. Firecrawl
// and You.com take no site filter because their APIs document none. Brave and
// Exa have no endpoint that checks a key or reports what is left on it.
var definitions = map[Backend]definition{
	Tavily: {name: "Tavily", description: "The real-time search engine for AI agents.",
		commands: []string{CommandSearch, CommandOpen}, filters: []string{FilterRecency, FilterSite},
		maxLimit: 20, maxSites: 10, officialCheck: true,
		freeTier: "1,000 free API credits every month.", keyURL: "https://app.tavily.com/home"},
	Brave: {name: "Brave Search", description: "Enterprise-grade web search API with an index of 40+ billion pages.",
		commands: []string{CommandSearch}, filters: []string{FilterRecency, FilterSite},
		maxLimit: 20, maxSites: 1,
		freeTier: "$5 of free credit every month; sign-up needs a credit card.", keyURL: "https://api-dashboard.search.brave.com/app/keys"},
	Firecrawl: {name: "Firecrawl", description: "Web data API for AI agents.",
		commands: []string{CommandSearch, CommandOpen}, filters: []string{FilterRecency},
		maxLimit: 20, officialCheck: true,
		freeTier: "1,000 free credits every month.", keyURL: "https://www.firecrawl.dev/app/api-keys"},
	Exa: {name: "Exa", description: "Search API for AI agents that need real-time web data.",
		commands: []string{CommandSearch, CommandOpen}, filters: []string{FilterRecency, FilterSite},
		maxLimit: 20, maxSites: 10,
		freeTier: "$10 of free credit every month; no card needed.", keyURL: "https://dashboard.exa.ai/api-keys"},
	Direct: {name: "Direct", description: "Reads pages from the Agent's own computer.",
		commands: []string{CommandOpen}, keyless: true},
}

// Save and settings refusals; the handlers map each to an error code.
var (
	ErrInvalid             = errors.New("the web search request is invalid")
	ErrDeprecatedBackend   = errors.New("the web search backend has been removed")
	ErrStorageMissing      = errors.New("the deployment has no secret encryption key")
	ErrKeyRejected         = errors.New("the provider rejected the API key")
	ErrProviderUnavailable = errors.New("the provider could not be reached")
	ErrNotReady            = errors.New("the backend has no usable key")
)

// Code classifies a failed provider call.
type Code string

// The failures of a call. The key failures ask the Human for a key; the
// others go back to the Agent.
const (
	CodeKeyRequired         Code = "key_required"
	CodeKeyRejected         Code = "key_rejected"
	CodeQuotaExhausted      Code = "quota_exhausted"
	CodeRateLimited         Code = "rate_limited"
	CodeUnsupported         Code = "unsupported"
	CodePageUnreadable      Code = "page_unreadable"
	CodeProviderUnavailable Code = "provider_unavailable"
)

// Failure is a call that did not return results. Errors never carry a key,
// a query, a URL or provider text.
type Failure struct {
	Code Code
	// Backend failed, or for a key failure is the backend the card shows.
	Backend Backend
	// Suggested marks a key failure whose command named no backend, so
	// TeamHub picked the first backend that still needs a key.
	Suggested bool
	// RetryAfter is the provider's wait for a rate limit, when it said.
	RetryAfter time.Duration
	// Ready lists the other backends that could run the command now, for a
	// quota or rate limit.
	Ready []Backend
	// proved reports that the provider identified the account while refusing
	// the call, as a quota or rate limit does.
	proved bool
}

func (f *Failure) Error() string {
	return fmt.Sprintf("web search %s failed: %s", f.Backend, f.Code)
}

// KeyFailure reports whether the failure asks the Human for a key.
func (f *Failure) KeyFailure() bool {
	return f.Code == CodeKeyRequired || f.Code == CodeKeyRejected
}

// Request is one search or page open.
type Request struct {
	Command string   `json:"command"`
	Backend Backend  `json:"backend,omitempty"`
	Query   string   `json:"query,omitempty"`
	Limit   int      `json:"limit,omitempty"`
	Recency string   `json:"recency,omitempty"`
	Sites   []string `json:"sites,omitempty"`
	URL     string   `json:"url,omitempty"`
}

// Result is one search result.
type Result struct {
	Title       string `json:"title"`
	URL         string `json:"url"`
	Snippet     string `json:"snippet"`
	PublishedAt string `json:"published_at,omitempty"`
}

// Page is one opened page, cut at MaxMarkdown characters.
type Page struct {
	URL       string `json:"url"`
	Title     string `json:"title,omitempty"`
	Markdown  string `json:"markdown"`
	Truncated bool   `json:"truncated"`
}

// Outcome is what a call returned: Results for a search, Page for an open.
type Outcome struct {
	Backend     Backend
	EnginesUsed []string
	Results     []Result
	Page        *Page
}

// Quota is what is left on a backend's account.
type Quota struct {
	From       string     `json:"from"`
	Remaining  *float64   `json:"remaining,omitempty"`
	Limit      *float64   `json:"limit,omitempty"`
	Unit       string     `json:"unit,omitempty"`
	Plan       string     `json:"plan,omitempty"`
	ResetsAt   *time.Time `json:"resets_at,omitempty"`
	ObservedAt *time.Time `json:"observed_at,omitempty"`
	Reason     string     `json:"reason,omitempty"`
}

// BackendView is one backend as the contract's WebSearchBackend.
type BackendView struct {
	ID               Backend  `json:"id"`
	Name             string   `json:"name"`
	Description      string   `json:"description"`
	Tier             string   `json:"tier"`
	TierText         string   `json:"tier_text,omitempty"`
	Commands         []string `json:"commands"`
	Filters          []string `json:"filters"`
	MaxLimit         int      `json:"max_limit"`
	MaxSites         int      `json:"max_sites"`
	Keyless          bool     `json:"keyless"`
	OfficialKeyCheck bool     `json:"official_key_check"`
	FreeTier         string   `json:"free_tier,omitempty"`
	KeyURL           string   `json:"key_url,omitempty"`
	Status           string   `json:"status"`
	KeyState         string   `json:"key_state"`
	Quota            Quota    `json:"quota,omitzero"`
}

// List is every active backend as the contract's WebSearchBackendList.
type List struct {
	DefaultSearch     Backend            `json:"default_search,omitempty"`
	ChosenDefault     Backend            `json:"chosen_default_search,omitempty"`
	DefaultOpen       Backend            `json:"default_open"`
	CanSaveKeys       bool               `json:"can_save_keys"`
	AllowProviderOpen bool               `json:"allow_provider_open"`
	LocalSearch       *LocalSearchConfig `json:"local_search,omitempty"`
	Backends          []BackendView      `json:"backends"`
}

// Default is the contract's WebSearchDefault.
type Default struct {
	DefaultSearch Backend `json:"default_search,omitempty"`
	ChosenDefault Backend `json:"chosen_default_search,omitempty"`
}

// Settings is the contract's WebSearchSettings.
type Settings struct {
	AllowProviderOpen bool `json:"allow_provider_open"`
}

// Store is the key and settings tables; *store.Queries implements it.
type Store interface {
	ListWebSearchKeys(ctx context.Context) ([]store.ListWebSearchKeysRow, error)
	UpsertWebSearchKey(ctx context.Context, arg store.UpsertWebSearchKeyParams) error
	DeleteWebSearchKey(ctx context.Context, backend string) error
	MarkWebSearchKeyRejected(ctx context.Context, arg store.MarkWebSearchKeyRejectedParams) error
	RecordWebSearchKeyAnswer(ctx context.Context, arg store.RecordWebSearchKeyAnswerParams) error
	GetWebSearchSettings(ctx context.Context) (store.GetWebSearchSettingsRow, error)
	SetWebSearchDefaultBackend(ctx context.Context, defaultBackend pgtype.Text) error
	SetWebSearchAllowProviderOpen(ctx context.Context, allowProviderOpen bool) error
	ClearWebSearchDefaultBackend(ctx context.Context, backend string) error
}

// Service runs searches and manages the saved keys.
type Service struct {
	store     Store
	box       *secretbox.Box
	providers *providers
	rustxng   *rustXNGClient
	logger    *slog.Logger

	mu sync.Mutex
	// unreadable is the digest of the last row per backend that would not
	// open, so its warning is logged once.
	unreadable map[Backend]string
}

// New returns a Service. A nil box means keys can be neither saved nor read;
// zero Endpoints fields use the providers' APIs. A nil logger logs to
// slog.Default.
func New(keys Store, box *secretbox.Box, endpoints Endpoints, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		store:      keys,
		box:        box,
		providers:  newProviders(endpoints),
		rustxng:    newRustXNGClient(endpoints.RustXNG, endpoints.Client, logger),
		logger:     logger,
		unreadable: map[Backend]string{},
	}
}

// HasRustXNG reports whether a managed RustXNG metasearch sidecar is configured.
func (s *Service) HasRustXNG() bool { return s != nil && s.rustxng != nil }

// RunRustXNG runs the fast HTTP RustXNG metasearch funnel (SWR cache,
// singleflight, circuit breaker, weighted RRF, domain cap, and quality gate).
// It returns passed=false when RustXNG is unavailable or does not satisfy the
// quality gate so callers can seamlessly fall back to Local Computer search.
func (s *Service) RunRustXNG(ctx context.Context, request Request) (Outcome, bool, error) {
	if s == nil || s.rustxng == nil || request.Command != CommandSearch {
		return Outcome{}, false, nil
	}
	return s.rustxng.Search(ctx, request)
}

// CanSaveKeys reports whether the deployment has an encryption key to seal
// saved API keys.
func (s *Service) CanSaveKeys() bool { return s != nil && s.box != nil }

// UsableKeyBackends returns the sorted IDs of active backends that currently
// have a usable saved API key (readable under the current encryption key and
// not rejected). It never calls external providers.
func (s *Service) UsableKeyBackends(ctx context.Context) ([]Backend, error) {
	if s == nil || s.box == nil {
		return []Backend{}, nil
	}
	ring, err := s.keys(ctx)
	if err != nil {
		return nil, err
	}
	usable := make([]Backend, 0, len(keyOrder))
	for _, b := range keyOrder {
		if ring.usable(b) {
			usable = append(usable, b)
		}
	}
	slices.Sort(usable)
	return usable, nil
}

// savedKey is one stored key, opened.
type savedKey struct {
	key      string
	sealed   []byte
	state    string
	row      store.ListWebSearchKeysRow
	unusable bool
}

type keyring map[Backend]savedKey

// usable reports whether b has a saved key the provider has not refused.
func (k keyring) usable(b Backend) bool {
	saved, ok := k[b]
	return ok && !saved.unusable && saved.state != "rejected"
}

// status is the contract's backend status.
func (k keyring) status(b Backend) string {
	saved, ok := k[b]
	switch {
	case b == Direct, k.usable(b):
		return "ready"
	case ok && !saved.unusable && saved.state == "rejected":
		return "key_rejected"
	default:
		return "key_required"
	}
}

func (s *Service) keys(ctx context.Context) (keyring, error) {
	rows, err := s.store.ListWebSearchKeys(ctx)
	if err != nil {
		return nil, err
	}
	ring := keyring{}
	for _, row := range rows {
		b := Backend(row.Backend)
		saved := savedKey{sealed: row.ApiKeyCiphertext, state: row.State, row: row}
		opened, openErr := []byte(nil), ErrStorageMissing
		if s.box != nil {
			opened, openErr = s.box.Open(row.ApiKeyCiphertext)
		}
		if openErr != nil {
			// A key sealed under another encryption key is unusable; the
			// backend counts as having none, so a new save replaces it.
			saved.unusable = true
			s.warnUnreadable(b, row.ApiKeyCiphertext)
		} else {
			saved.key = string(opened)
		}
		ring[b] = saved
	}
	return ring, nil
}

func (s *Service) warnUnreadable(b Backend, sealed []byte) {
	if s.box == nil {
		return
	}
	digest := string(sealed)
	s.mu.Lock()
	logged := s.unreadable[b] == digest
	s.unreadable[b] = digest
	s.mu.Unlock()
	if !logged {
		s.logger.Warn("web_search.key_unreadable", "backend", string(b))
	}
}

func (s *Service) settings(ctx context.Context) (chosen Backend, allowProviderOpen bool, err error) {
	row, err := s.store.GetWebSearchSettings(ctx)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	b := Backend(row.DefaultBackend)
	// Legacy persisted defaults for retired backends are treated as unset.
	if !SearchBackend(b) {
		b = ""
	}
	return b, row.AllowProviderOpen, nil
}

// defaultSearch is the backend a search without one uses now: the chosen
// default when it has a usable key, else the first active backend with a
// usable key in keyOrder, else empty (triggering local anonymous fallback).
func defaultSearch(ring keyring, chosen Backend) Backend {
	if chosen != "" && ring.usable(chosen) {
		return chosen
	}
	for _, b := range keyOrder {
		if ring.usable(b) {
			return b
		}
	}
	return ""
}

// List returns every active backend, with its live quota when withQuota is
// set; without it no provider is called and every quota is left out.
func (s *Service) List(ctx context.Context, withQuota bool) (List, error) {
	ring, err := s.keys(ctx)
	if err != nil {
		return List{}, err
	}
	chosen, allowProviderOpen, err := s.settings(ctx)
	if err != nil {
		return List{}, err
	}
	order := append(slices.Clone(searchOrder), Direct)
	views := make([]BackendView, len(order))
	var wg sync.WaitGroup
	quotaCtx, cancel := context.WithTimeout(ctx, quotaTimeout)
	defer cancel()
	for i, b := range order {
		views[i] = s.view(ring, b)
		if !withQuota {
			views[i].Quota = Quota{}
			continue
		}
		if !ring.usable(b) || !definitions[b].officialCheck {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			views[i].Quota = s.providers.quota(quotaCtx, b, ring[b].key)
		}()
	}
	wg.Wait()
	list := List{
		DefaultSearch:     defaultSearch(ring, chosen),
		DefaultOpen:       Direct,
		CanSaveKeys:       s.box != nil,
		AllowProviderOpen: allowProviderOpen,
		Backends:          views,
	}
	if chosen != "" {
		list.ChosenDefault = chosen
	}
	return list, nil
}

// SetAllowProviderOpen updates whether public web pages that cannot be read
// locally may be sent to a connected provider extractor.
func (s *Service) SetAllowProviderOpen(ctx context.Context, allow bool) (Settings, error) {
	if err := s.store.SetWebSearchAllowProviderOpen(ctx, allow); err != nil {
		return Settings{}, err
	}
	return Settings{AllowProviderOpen: allow}, nil
}

// view is a backend's static text and state; quota is what needs no call.
func (s *Service) view(ring keyring, b Backend) BackendView {
	def := definitions[b]
	view := BackendView{
		ID: b, Name: def.name, Description: def.description, Tier: TierKey, Commands: def.commands, Filters: def.filters,
		MaxLimit: def.maxLimit, MaxSites: def.maxSites, Keyless: def.keyless, OfficialKeyCheck: def.officialCheck,
		FreeTier: def.freeTier, KeyURL: def.keyURL, Status: ring.status(b), KeyState: "none",
		Quota: Quota{From: "unavailable", Reason: "no_key"},
	}
	if view.Filters == nil {
		view.Filters = []string{}
	}
	if saved, ok := ring[b]; ok && !saved.unusable {
		view.KeyState = saved.state
	}
	switch {
	case b == Direct:
		view.Tier, view.Quota.Reason = TierNone, "not_reported"
	case view.KeyState == "rejected":
		view.Quota.Reason = "key_rejected"
	case b == Brave && ring.usable(Brave):
		view.Quota = braveStoredQuota(ring[Brave].row)
	case ring.usable(b) && !def.officialCheck:
		view.Quota.Reason = "not_reported"
	}
	return view
}

// braveStoredQuota reads the rate-limit headers of Brave's last answer.
func braveStoredQuota(row store.ListWebSearchKeysRow) Quota {
	if !row.QuotaObservedAt.Valid {
		return Quota{From: "unavailable", Reason: "not_observed"}
	}
	observed := row.QuotaObservedAt.Time
	quota := Quota{From: "last_response", Unit: "requests", ObservedAt: &observed}
	if row.QuotaRemaining.Valid {
		quota.Remaining = &row.QuotaRemaining.Float64
	}
	if row.QuotaLimit.Valid {
		quota.Limit = &row.QuotaLimit.Float64
	}
	if row.QuotaResetsAt.Valid {
		resets := row.QuotaResetsAt.Time
		quota.ResetsAt = &resets
	}
	return quota
}

// Backend returns one backend's state without asking any provider for its
// quota.
func (s *Service) Backend(ctx context.Context, b Backend) (BackendView, error) {
	if _, ok := definitions[b]; !ok {
		return BackendView{}, ErrInvalid
	}
	list, err := s.List(ctx, false)
	if err != nil {
		return BackendView{}, err
	}
	for _, view := range list.Backends {
		if view.ID == b {
			return view, nil
		}
	}
	return BackendView{}, ErrInvalid
}

func validKey(key string) (string, bool) {
	key = strings.TrimSpace(key)
	return key, key != "" && len(key) <= MaxKeyBytes && strings.IndexFunc(key, unicode.IsSpace) < 0 &&
		strings.IndexFunc(key, unicode.IsControl) < 0
}

// SaveKey checks key with the provider's official endpoint when it has one,
// then seals and stores it; a Brave key is stored unverified and proven by
// its first call. It returns the backend after saving.
func (s *Service) SaveKey(ctx context.Context, b Backend, key string) (BackendView, error) {
	key, ok := validKey(key)
	switch {
	case !KeyBackend(b) || !ok:
		return BackendView{}, ErrInvalid
	case s.box == nil:
		return BackendView{}, ErrStorageMissing
	}
	state := "unverified"
	var quota *Quota
	if definitions[b].officialCheck {
		checked, err := s.providers.check(ctx, b, key)
		if err != nil {
			return BackendView{}, err
		}
		state, quota = "verified", &checked
	}
	if err := s.saveSealed(ctx, b, key, state); err != nil {
		return BackendView{}, err
	}
	ring, err := s.keys(ctx)
	if err != nil {
		return BackendView{}, err
	}
	view := s.view(ring, b)
	if quota != nil {
		view.Quota = *quota
	}
	return view, nil
}

// Replay is a stored request run with a candidate key before it was saved.
type Replay struct {
	View    BackendView
	Outcome Outcome
	// Failure is how the call failed, other than refusing the key; the key
	// was saved anyway.
	Failure *Failure
}

// SaveReplayed runs request against b with the candidate key and saves the
// key unless the provider refused it (ErrKeyRejected). A call that answered,
// or a quota or rate limit that identified the account, saves the key
// verified; any other failure saves it unverified.
func (s *Service) SaveReplayed(ctx context.Context, b Backend, key string, request Request) (Replay, error) {
	key, ok := validKey(key)
	switch {
	case !KeyBackend(b) || !ok:
		return Replay{}, ErrInvalid
	case s.box == nil:
		return Replay{}, ErrStorageMissing
	}
	request.Backend = b
	outcome, observed, err := s.providers.run(ctx, b, key, request)
	var failure *Failure
	state := "verified"
	if err != nil {
		if !errors.As(err, &failure) {
			return Replay{}, err
		}
		if failure.Code == CodeKeyRejected {
			return Replay{}, ErrKeyRejected
		}
		if !failure.proved {
			state = "unverified"
		}
	}
	if err := s.saveSealed(ctx, b, key, state); err != nil {
		return Replay{}, err
	}
	ring, err := s.keys(ctx)
	if err != nil {
		return Replay{}, err
	}
	if observed != nil && ring.usable(b) {
		s.recordAnswer(ctx, ring[b], b, observed)
		if ring, err = s.keys(ctx); err != nil {
			return Replay{}, err
		}
	}
	return Replay{View: s.view(ring, b), Outcome: outcome, Failure: failure}, nil
}

func (s *Service) saveSealed(ctx context.Context, b Backend, key, state string) error {
	sealed, err := s.box.Seal([]byte(key))
	if err != nil {
		return err
	}
	return s.store.UpsertWebSearchKey(ctx, store.UpsertWebSearchKeyParams{Backend: string(b), ApiKeyCiphertext: sealed, State: state})
}

// RemoveKey deletes b's key and drops b as the chosen default. Removing a key
// that is not saved succeeds.
func (s *Service) RemoveKey(ctx context.Context, b Backend) error {
	if !KeyBackend(b) {
		return ErrInvalid
	}
	if err := s.store.DeleteWebSearchKey(ctx, string(b)); err != nil {
		return err
	}
	return s.store.ClearWebSearchDefaultBackend(ctx, string(b))
}

// SetDefault makes b the backend a search without one uses; b must be ready.
func (s *Service) SetDefault(ctx context.Context, b Backend) (Default, error) {
	if !SearchBackend(b) {
		return Default{}, ErrInvalid
	}
	ring, err := s.keys(ctx)
	if err != nil {
		return Default{}, err
	}
	if ring.status(b) != "ready" {
		return Default{}, ErrNotReady
	}
	if err := s.store.SetWebSearchDefaultBackend(ctx, pgtype.Text{String: string(b), Valid: true}); err != nil {
		return Default{}, err
	}
	return Default{DefaultSearch: defaultSearch(ring, b), ChosenDefault: b}, nil
}

// ClearDefault returns searches without a backend to TeamHub's order.
func (s *Service) ClearDefault(ctx context.Context) (Default, error) {
	if err := s.store.SetWebSearchDefaultBackend(ctx, pgtype.Text{}); err != nil {
		return Default{}, err
	}
	ring, err := s.keys(ctx)
	if err != nil {
		return Default{}, err
	}
	return Default{DefaultSearch: defaultSearch(ring, "")}, nil
}

// Normalize checks a request's shape and applies the default limit. It does
// not check the backend's capabilities, which depend on the backend that
// finally runs it. Retired backends return ErrDeprecatedBackend so callers can
// answer with 400 invalid_input and a browser fallback hint.
func Normalize(request Request) (Request, error) {
	request.Query = strings.TrimSpace(request.Query)
	request.URL = strings.TrimSpace(request.URL)
	if DeprecatedBackend(request.Backend) {
		return Request{}, ErrDeprecatedBackend
	}
	switch request.Command {
	case CommandSearch:
		if request.Query == "" || len([]rune(request.Query)) > MaxQueryRunes || request.URL != "" ||
			request.Backend != "" && !SearchBackend(request.Backend) || request.Limit < 0 || request.Limit > MaxLimit ||
			len(request.Sites) > 10 {
			return Request{}, ErrInvalid
		}
		if request.Limit == 0 {
			request.Limit = DefaultLimit
		}
		switch request.Recency {
		case "", "day", "week", "month", "year":
		default:
			return Request{}, ErrInvalid
		}
		for i, site := range request.Sites {
			site = strings.ToLower(strings.TrimSpace(site))
			if !validHost(site) || slices.Contains(request.Sites[:i], site) {
				return Request{}, ErrInvalid
			}
			request.Sites[i] = site
		}
	case CommandOpen:
		if request.Query != "" || request.Limit != 0 || request.Recency != "" || len(request.Sites) > 0 ||
			!webURL(request.URL) || !KeyBackend(request.Backend) || request.Backend == Brave {
			return Request{}, ErrInvalid
		}
	default:
		return Request{}, ErrInvalid
	}
	return request, nil
}

// supports refuses, before any call, a request the backend cannot honor.
func supports(b Backend, request Request) bool {
	def := definitions[b]
	if !slices.Contains(def.commands, request.Command) {
		return false
	}
	if request.Command != CommandSearch {
		return true
	}
	return request.Limit <= def.maxLimit &&
		(request.Recency == "" || slices.Contains(def.filters, FilterRecency)) &&
		(len(request.Sites) == 0 || slices.Contains(def.filters, FilterSite) && len(request.Sites) <= def.maxSites)
}

// Run runs a normalized request with the saved keys. Without a backend a
// search tries the chosen default (when usable) followed by each remaining
// usable backend in keyOrder that supports the request, failing over across
// providers before returning an error for local anonymous fallback; with no
// usable key it makes no external call and returns CodeKeyRequired with
// Suggested set. Named backends keep strict key errors without fallback.
func (s *Service) Run(ctx context.Context, request Request) (Outcome, error) {
	ring, err := s.keys(ctx)
	if err != nil {
		return Outcome{}, err
	}
	if request.Backend == "" {
		return s.runDefaultSearch(ctx, ring, request)
	}
	b := request.Backend
	if !supports(b, request) {
		return Outcome{}, &Failure{Code: CodeUnsupported, Backend: b, Ready: readyOthers(ring, b, request)}
	}
	if !ring.usable(b) {
		code := CodeKeyRequired
		if ring.status(b) == "key_rejected" {
			code = CodeKeyRejected
		}
		return Outcome{}, &Failure{Code: code, Backend: b}
	}
	return s.runSingleBackend(ctx, ring, b, false, request)
}

func (s *Service) runDefaultSearch(ctx context.Context, ring keyring, request Request) (Outcome, error) {
	chosen, _, err := s.settings(ctx)
	if err != nil {
		return Outcome{}, err
	}
	usableOrder := make([]Backend, 0, len(keyOrder))
	if chosen != "" && ring.usable(chosen) {
		usableOrder = append(usableOrder, chosen)
	}
	for _, b := range keyOrder {
		if b != chosen && ring.usable(b) {
			usableOrder = append(usableOrder, b)
		}
	}
	if len(usableOrder) == 0 {
		return Outcome{}, &Failure{Code: CodeKeyRequired, Suggested: true}
	}
	candidates := make([]Backend, 0, len(usableOrder))
	for _, b := range usableOrder {
		if supports(b, request) {
			candidates = append(candidates, b)
		}
	}
	if len(candidates) == 0 {
		return Outcome{}, &Failure{Code: CodeUnsupported, Backend: usableOrder[0], Suggested: true}
	}
	var quotaFailure *Failure
	var nonRejectedFailure *Failure
	var lastFailure *Failure
	for _, b := range candidates {
		outcome, runErr := s.runSingleBackend(ctx, ring, b, true, request)
		if runErr == nil {
			return outcome, nil
		}
		var failure *Failure
		if !errors.As(runErr, &failure) {
			return Outcome{}, runErr
		}
		if failure.Code == CodeKeyRejected {
			saved := ring[b]
			saved.state = "rejected"
			ring[b] = saved
		} else if nonRejectedFailure == nil {
			nonRejectedFailure = failure
		}
		if failure.Code == CodeQuotaExhausted && quotaFailure == nil {
			quotaFailure = failure
		}
		lastFailure = failure
	}
	if quotaFailure != nil {
		quotaFailure.Ready = nil
		return Outcome{}, quotaFailure
	}
	if nonRejectedFailure != nil {
		nonRejectedFailure.Ready = nil
		return Outcome{}, nonRejectedFailure
	}
	if lastFailure != nil {
		lastFailure.Ready = nil
		return Outcome{}, lastFailure
	}
	return Outcome{}, &Failure{Code: CodeKeyRequired, Suggested: true}
}

func (s *Service) runSingleBackend(ctx context.Context, ring keyring, b Backend, suggested bool, request Request) (Outcome, error) {
	outcome, observed, err := s.providers.run(ctx, b, ring[b].key, request)
	var failure *Failure
	switch {
	case err == nil:
		s.recordAnswer(ctx, ring[b], b, observed)
		outcome.Backend = b
		return outcome, nil
	case !errors.As(err, &failure):
		return Outcome{}, err
	case failure.Code == CodeKeyRejected:
		failure.Suggested = suggested
		if markErr := s.store.MarkWebSearchKeyRejected(ctx, store.MarkWebSearchKeyRejectedParams{
			Backend: string(b), ApiKeyCiphertext: ring[b].sealed,
		}); markErr != nil {
			return Outcome{}, markErr
		}
		failure.Ready = readyOthers(ring, b, request)
	case failure.Code == CodeQuotaExhausted || failure.Code == CodeRateLimited || failure.Code == CodeProviderUnavailable:
		if observed != nil {
			s.recordAnswer(ctx, ring[b], b, observed)
		}
		failure.Ready = readyOthers(ring, b, request)
	}
	failure.Backend = b
	return Outcome{}, failure
}

// readyOthers lists the active backends other than failed that can honor the
// full request now, in TeamHub's order.
func readyOthers(ring keyring, failed Backend, request Request) []Backend {
	ready := []Backend{}
	for _, b := range keyOrder {
		if b != failed && ring.status(b) == "ready" && supports(b, request) {
			ready = append(ready, b)
		}
	}
	return ready
}

// recordAnswer proves a key that answered and keeps Brave's rate-limit
// headers. It only logs a failure: the call already succeeded.
func (s *Service) recordAnswer(ctx context.Context, saved savedKey, b Backend, observed *Quota) {
	if saved.state == "verified" && observed == nil {
		return
	}
	params := store.RecordWebSearchKeyAnswerParams{Backend: string(b), ApiKeyCiphertext: saved.sealed}
	if observed != nil {
		params.HasQuota = true
		if observed.Remaining != nil {
			params.QuotaRemaining = pgtype.Float8{Float64: *observed.Remaining, Valid: true}
		}
		if observed.Limit != nil {
			params.QuotaLimit = pgtype.Float8{Float64: *observed.Limit, Valid: true}
		}
		if observed.ResetsAt != nil {
			params.QuotaResetsAt = pgtype.Timestamptz{Time: *observed.ResetsAt, Valid: true}
		}
	}
	if err := s.store.RecordWebSearchKeyAnswer(ctx, params); err != nil {
		s.logger.Warn("web_search.key_answer_not_recorded", "backend", string(b), "error_type", fmt.Sprintf("%T", err))
	}
}

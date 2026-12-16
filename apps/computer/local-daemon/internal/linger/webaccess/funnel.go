package webaccess

import (
	"context"
	"errors"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var errLocalQueueWait = errors.New("local concurrency wait failed")

const (
	localCacheSoftTTL       = 3 * time.Minute
	localCacheHardTTL       = 15 * time.Minute
	localCacheCapacity      = 512
	localMaxPerDomain       = 2
	localQualityMinResults  = 5
	localFilteredMinResults = 2
	httpFirstMaxWait        = 5 * time.Second
	errorBreakerThreshold   = 3
)

var (
	captchaCooldownTiers = []time.Duration{
		60 * time.Second,
		5 * time.Minute,
		15 * time.Minute,
	}
	errorCooldownTiers = []time.Duration{
		30 * time.Second,
		2 * time.Minute,
	}
)

type engineBreakerState struct {
	mu               sync.Mutex
	openUntil        time.Time
	captchaTier      int
	errorTier        int
	consecutiveError int
	lastSignal       string
	halfOpenProbing  bool
}

type engineBreakerRegistry struct {
	mu      sync.Mutex
	states  map[string]*engineBreakerState
	nowFunc func() time.Time
}

func newEngineBreakerRegistry() *engineBreakerRegistry {
	return &engineBreakerRegistry{
		states:  make(map[string]*engineBreakerState),
		nowFunc: time.Now,
	}
}

func (r *engineBreakerRegistry) stateFor(engine string) *engineBreakerState {
	r.mu.Lock()
	defer r.mu.Unlock()
	st, ok := r.states[engine]
	if !ok {
		st = &engineBreakerState{}
		r.states[engine] = st
	}
	return st
}

func (r *engineBreakerRegistry) allow(engine string) (allowed bool, isProbe bool, skippedSignal string) {
	if r == nil {
		return true, false, ""
	}
	st := r.stateFor(engine)
	now := r.nowFunc()
	st.mu.Lock()
	defer st.mu.Unlock()

	if st.openUntil.IsZero() {
		return true, false, ""
	}
	sig := st.lastSignal
	if sig == "" {
		sig = SignalError
	}
	if now.Before(st.openUntil) {
		return false, false, sig
	}
	// Cooldown elapsed: permit exactly one half-open probe.
	if st.halfOpenProbing {
		return false, false, sig
	}
	st.halfOpenProbing = true
	return true, true, ""
}

func (r *engineBreakerRegistry) releaseProbe(engine string) {
	if r == nil {
		return
	}
	st := r.stateFor(engine)
	st.mu.Lock()
	st.halfOpenProbing = false
	st.mu.Unlock()
}

func (r *engineBreakerRegistry) record(engine string, out EngineSearchOutcome, isProbe bool) {
	if r == nil {
		return
	}
	st := r.stateFor(engine)
	now := r.nowFunc()
	st.mu.Lock()
	defer st.mu.Unlock()
	if isProbe {
		st.halfOpenProbing = false
	}

	switch {
	case out.Signal == SignalOK && out.Count > 0:
		st.openUntil = time.Time{}
		st.captchaTier = 0
		st.errorTier = 0
		st.consecutiveError = 0
		st.lastSignal = ""
	case out.Signal == SignalCaptcha:
		if !isProbe && !st.openUntil.IsZero() && now.Before(st.openUntil) {
			return
		}
		idx := min(st.captchaTier, len(captchaCooldownTiers)-1)
		st.openUntil = now.Add(captchaCooldownTiers[idx])
		if st.captchaTier < len(captchaCooldownTiers)-1 {
			st.captchaTier++
		}
		st.lastSignal = SignalCaptcha
	case out.Signal == SignalError:
		if !isProbe && !st.openUntil.IsZero() && now.Before(st.openUntil) {
			return
		}
		st.consecutiveError++
		if isProbe || st.consecutiveError >= errorBreakerThreshold {
			idx := min(st.errorTier, len(errorCooldownTiers)-1)
			st.openUntil = now.Add(errorCooldownTiers[idx])
			if st.errorTier < len(errorCooldownTiers)-1 {
				st.errorTier++
			}
			st.lastSignal = SignalError
		}
	default:
		// Clean 0-result OK clears error streaks and closes any half-open probe.
		st.consecutiveError = 0
		if isProbe {
			st.openUntil = time.Time{}
			st.captchaTier = 0
			st.errorTier = 0
			st.lastSignal = ""
		}
	}
}

type localCacheEntry struct {
	resp       SearchResponse
	softExpiry time.Time
	hardExpiry time.Time
	touchedAt  time.Time
}

type localFlight struct {
	done chan struct{}
	resp SearchResponse
	err  error
}

type searchFunnel struct {
	baseCtx  context.Context
	breakers *engineBreakerRegistry
	nowFunc  func() time.Time

	cacheMu sync.RWMutex
	cache   map[string]localCacheEntry

	flightMu sync.Mutex
	flights  map[string]*localFlight
}

func newSearchFunnel(baseCtx context.Context) *searchFunnel {
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	return &searchFunnel{
		baseCtx:  baseCtx,
		breakers: newEngineBreakerRegistry(),
		nowFunc:  time.Now,
		cache:    make(map[string]localCacheEntry, 64),
		flights:  make(map[string]*localFlight),
	}
}

func (f *searchFunnel) Search(
	ctx context.Context,
	headless *HeadlessPool,
	free *FreeSearchRunner,
	req SearchRequest,
) (SearchResponse, error) {
	req = normalizeSearchRequest(req)
	key := localSearchCacheKey(req)
	now := f.nowFunc()

	if cached, fresh, stale := f.getCache(key, now); fresh {
		return cached, nil
	} else if stale {
		go f.refreshDetached(key, headless, free, req)
		return cached, nil
	}

	return f.doCoalesced(ctx, key, headless, free, req)
}

func (f *searchFunnel) refreshDetached(
	key string,
	headless *HeadlessPool,
	free *FreeSearchRunner,
	req SearchRequest,
) {
	if f.baseCtx.Err() != nil {
		return
	}
	_, _ = f.doCoalesced(f.baseCtx, key, headless, free, req)
}

func (f *searchFunnel) doCoalesced(
	ctx context.Context,
	key string,
	headless *HeadlessPool,
	free *FreeSearchRunner,
	req SearchRequest,
) (SearchResponse, error) {
	f.flightMu.Lock()
	if existing, ok := f.flights[key]; ok {
		f.flightMu.Unlock()
		select {
		case <-ctx.Done():
			return SearchResponse{}, ctx.Err()
		case <-existing.done:
			return cloneSearchResponse(existing.resp), existing.err
		}
	}
	flight := &localFlight{done: make(chan struct{})}
	f.flights[key] = flight
	f.flightMu.Unlock()

	go func() {
		defer func() {
			f.flightMu.Lock()
			delete(f.flights, key)
			f.flightMu.Unlock()
			close(flight.done)
		}()
		deadline := effectiveMultiSearchDeadline(req)
		execCtx, cancel := context.WithTimeout(f.baseCtx, deadline)
		defer cancel()
		resp, err := searchMultiWithBreaker(execCtx, headless, free, f.breakers, req)
		if err == nil && resp.Signal == SignalOK && len(resp.Results) > 0 {
			f.putCache(key, resp, f.nowFunc())
		}
		flight.resp = resp
		flight.err = err
	}()

	select {
	case <-ctx.Done():
		return SearchResponse{}, ctx.Err()
	case <-flight.done:
		return cloneSearchResponse(flight.resp), flight.err
	}
}

func (f *searchFunnel) getCache(key string, now time.Time) (resp SearchResponse, fresh bool, stale bool) {
	f.cacheMu.RLock()
	entry, ok := f.cache[key]
	f.cacheMu.RUnlock()
	if !ok || !now.Before(entry.hardExpiry) {
		return SearchResponse{}, false, false
	}
	if now.Before(entry.softExpiry) {
		return cloneSearchResponse(entry.resp), true, false
	}
	return cloneSearchResponse(entry.resp), false, true
}

func (f *searchFunnel) putCache(key string, resp SearchResponse, now time.Time) {
	f.cacheMu.Lock()
	defer f.cacheMu.Unlock()
	if len(f.cache) >= localCacheCapacity {
		for k, v := range f.cache {
			if !now.Before(v.hardExpiry) {
				delete(f.cache, k)
			}
		}
		if len(f.cache) >= localCacheCapacity {
			var oldestKey string
			var oldestTime time.Time
			for k, v := range f.cache {
				if oldestKey == "" || v.touchedAt.Before(oldestTime) {
					oldestKey = k
					oldestTime = v.touchedAt
				}
			}
			if oldestKey != "" {
				delete(f.cache, oldestKey)
			}
		}
	}
	f.cache[key] = localCacheEntry{
		resp:       cloneSearchResponse(resp),
		softExpiry: now.Add(localCacheSoftTTL),
		hardExpiry: now.Add(localCacheHardTTL),
		touchedAt:  now,
	}
}

func cloneSearchResponse(in SearchResponse) SearchResponse {
	out := in
	out.EnginesUsed = slices.Clone(in.EnginesUsed)
	out.Engines = slices.Clone(in.Engines)
	out.Results = slices.Clone(in.Results)
	return out
}

func localSearchCacheKey(req SearchRequest) string {
	normQuery := strings.ToLower(strings.Join(strings.Fields(req.Query), " "))
	sites := slices.Clone(req.Sites)
	sort.Strings(sites)
	sources := slices.Clone(req.Sources)
	sort.Strings(sources)
	freeSources := slices.Clone(req.FreeSources)
	sort.Strings(freeSources)
	return strings.Join([]string{
		normQuery,
		strconv.Itoa(req.Limit),
		req.Recency,
		strings.Join(sites, ","),
		strings.Join(sources, ","),
		strings.Join(freeSources, ","),
	}, "|")
}

func passesLocalHTTPQualityGate(results []SearchResult, req SearchRequest) bool {
	minRequired := min(req.Limit, localQualityMinResults)
	if len(req.Sites) > 0 || req.Recency != "" {
		minRequired = min(req.Limit, localFilteredMinResults)
	}
	if minRequired <= 0 {
		minRequired = 1
	}
	if len(results) < minRequired {
		return false
	}
	nonEmptySnippets := 0
	for _, r := range results {
		if strings.TrimSpace(r.Snippet) != "" {
			nonEmptySnippets++
		}
	}
	return nonEmptySnippets*2 >= len(results)
}

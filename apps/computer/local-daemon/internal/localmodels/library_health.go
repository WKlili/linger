package localmodels

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"syscall"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// tolerantHealthAttempts, tolerantHealthAttemptTimeout, and
	// tolerantHealthBackoff bound standby health checks (IsLoadedHealthy) at
	// ~3.4s worst case so heavy inference jitter (>300ms /health responses)
	// does not falsely report a loaded model as standby, while ECONNREFUSED
	// still fails immediately on attempt 1.
	tolerantHealthAttempts                     = 3
	tolerantHealthAttemptTimeout               = time.Second
	tolerantHealthBackoff                      = 200 * time.Millisecond
	wsaeConnReset                syscall.Errno = 10054
)

type healthProbeResult uint8

const (
	healthProbeOK healthProbeResult = iota
	healthProbeRetryable
	healthProbeTerminal
)

func isConnectionReset(err error) bool {
	if errors.Is(err, syscall.ECONNRESET) {
		return true
	}
	var errno syscall.Errno
	return errors.As(err, &errno) && errno == wsaeConnReset
}

func probeGatewayHealth(ctx context.Context, healthURL string) healthProbeResult {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, healthURL, nil)
	if err != nil {
		return healthProbeTerminal
	}
	client := http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	response, err := client.Do(request)
	if err != nil {
		if isConnectionRefused(err) {
			return healthProbeTerminal
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return healthProbeRetryable
		}
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			return healthProbeRetryable
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || isConnectionReset(err) {
			return healthProbeRetryable
		}
		return healthProbeTerminal
	}
	_ = response.Body.Close()
	if response.StatusCode == http.StatusOK {
		return healthProbeOK
	}
	return healthProbeTerminal
}

// parseLoopbackHTTPURL accepts only direct HTTP loopback URLs so probes never
// leave the Computer or resolve through proxies.
func parseLoopbackHTTPURL(raw string, requirePort bool) (*url.URL, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, false
	}
	if requirePort && parsed.Port() == "" {
		return nil, false
	}
	host := parsed.Hostname()
	if !strings.EqualFold(host, "localhost") {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return nil, false
		}
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawPath = ""
	return parsed, true
}

// validatedLoopbackURL validates rawURL as a direct loopback HTTP URL with an
// explicit port and returns it normalized without a trailing slash, or "" when
// empty, invalid, or not on loopback.
func validatedLoopbackURL(rawURL string) string {
	parsed, ok := parseLoopbackHTTPURL(rawURL, true)
	if !ok {
		return ""
	}
	return parsed.Scheme + "://" + parsed.Host + parsed.Path
}

// loopbackHealthURL parses rawURL as a loopback HTTP endpoint with an explicit
// port and returns its /health URL, or an empty string when rawURL is empty,
// invalid, or not on loopback. When stripV1 is true, a trailing /v1 segment is
// removed first, matching localmodels' own engine health check.
func loopbackHealthURL(rawURL string, stripV1 bool) string {
	parsed, ok := parseLoopbackHTTPURL(rawURL, true)
	if !ok {
		return ""
	}
	path := parsed.Path
	if stripV1 {
		path = strings.TrimSuffix(path, "/v1")
	}
	return parsed.Scheme + "://" + parsed.Host + path + "/health"
}

// probeHealth checks a validated loopback /health URL with a 300ms timeout and
// no proxy, respecting Library.healthCheck when injected by tests.
func (l *Library) probeHealth(ctx context.Context, healthURL string) bool {
	if healthURL == "" {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, fastPathHealthTimeout)
	defer cancel()
	if l != nil && l.healthCheck != nil {
		return l.healthCheck(probeCtx, healthURL)
	}
	return gatewayAnswers(probeCtx, healthURL)
}

func (l *Library) tolerantHealthTimings() (attemptTimeout, backoff time.Duration) {
	attemptTimeout = tolerantHealthAttemptTimeout
	backoff = tolerantHealthBackoff
	if l != nil {
		if l.tolerantHealthAttemptTimeout > 0 {
			attemptTimeout = l.tolerantHealthAttemptTimeout
		}
		if l.tolerantHealthBackoff > 0 {
			backoff = l.tolerantHealthBackoff
		}
	}
	return attemptTimeout, backoff
}

// probeHealthTolerant checks a validated loopback /health URL for standby
// gating (IsLoadedHealthy). It tolerates slow responses and transient read
// jitter with bounded retries, while failing fast on connection refused or
// non-200 responses so dead or standby engines do not incur retry delay.
func (l *Library) probeHealthTolerant(ctx context.Context, healthURL string) bool {
	if healthURL == "" {
		return false
	}
	attemptTimeout, backoff := l.tolerantHealthTimings()
	for attempt := 0; attempt < tolerantHealthAttempts; attempt++ {
		if ctx.Err() != nil {
			return false
		}
		attemptCtx, cancel := context.WithTimeout(ctx, attemptTimeout)
		var outcome healthProbeResult
		if l != nil && l.healthCheck != nil {
			if l.healthCheck(attemptCtx, healthURL) {
				outcome = healthProbeOK
			} else if errors.Is(attemptCtx.Err(), context.DeadlineExceeded) {
				outcome = healthProbeRetryable
			} else {
				outcome = healthProbeTerminal
			}
		} else {
			outcome = probeGatewayHealth(attemptCtx, healthURL)
		}
		cancel()
		switch outcome {
		case healthProbeOK:
			return true
		case healthProbeTerminal:
			return false
		}
		if ctx.Err() != nil || attempt+1 >= tolerantHealthAttempts {
			return false
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return false
		case <-timer.C:
		}
	}
	return false
}

// resolvedCachedHealthURL returns the validated loopback health probe URL for
// a cached loaded row, preferring an explicit loopback health_url recorded from
// runtime-index.json when its base URL matches row.Endpoint.BaseURL.
func (l *Library) resolvedCachedHealthURL(row wire.LocalModel) string {
	if row.Endpoint == nil || row.Endpoint.BaseURL == "" {
		return ""
	}
	fallback := loopbackHealthURL(row.Endpoint.BaseURL, true)
	if fallback == "" {
		return ""
	}
	if l != nil && row.ID != "" {
		base := normalizeEndpointURL(row.Endpoint.BaseURL)
		l.mu.Lock()
		entry, ok := l.healthURLs[row.ID]
		l.mu.Unlock()
		if ok && entry.baseURL == base && entry.healthURL != "" {
			return entry.healthURL
		}
	}
	return fallback
}

// cachedLoadedHealthy probes a cached loaded model's loopback engine endpoint.
// Used only on the cached fast path to decide whether to run library status;
// the tool's own status decides whether the engine itself failed.
func (l *Library) cachedLoadedHealthy(ctx context.Context, row wire.LocalModel) bool {
	healthURL := l.resolvedCachedHealthURL(row)
	if healthURL == "" {
		return false
	}
	return l.probeHealth(ctx, healthURL)
}

// cachedLoadedHealthyTolerant probes a cached loaded model's loopback engine
// endpoint with bounded retry tolerance for standby checks (IsLoadedHealthy).
func (l *Library) cachedLoadedHealthyTolerant(ctx context.Context, row wire.LocalModel) bool {
	healthURL := l.resolvedCachedHealthURL(row)
	if healthURL == "" {
		return false
	}
	return l.probeHealthTolerant(ctx, healthURL)
}

// needsUnloadBeforeLoad reports whether modelID holds a stale failed record
// whose engine health check failed and must be reset to idle before reloading.
func (l *Library) needsUnloadBeforeLoad(_ context.Context, modelID string) bool {
	l.mu.Lock()
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == modelID })
	l.mu.Unlock()
	if row == nil {
		return false
	}
	return row.State == "failed" && row.Error != nil && row.Error.Code == "HEALTH_CHECK_FAILED"
}

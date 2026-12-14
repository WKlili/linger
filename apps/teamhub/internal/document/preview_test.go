package document

import (
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

func TestCanonicalRequestPath(t *testing.T) {
	tests := []struct {
		name  string
		input string
		want  string
		ok    bool
	}{
		{name: "file", input: "/assets/app.js", want: "assets/app.js", ok: true},
		{name: "unicode and spaces", input: "/Bilder-Größe/logo 1.png", want: "Bilder-Größe/logo 1.png", ok: true},
		{name: "literal percent in filename", input: "/Q3-100%-report.html", want: "Q3-100%-report.html", ok: true},
		{name: "literal percent with space", input: "/50% off.html", want: "50% off.html", ok: true},
		{name: "trailing percent", input: "/growth-25%.html", want: "growth-25%.html", ok: true},
		{name: "parent", input: "/../secret.txt"},
		{name: "nested parent", input: "/assets/../secret.txt"},
		{name: "backslash", input: `/assets\..\secret.txt`},
		{name: "encoded residue", input: "/%2e%2e/secret.txt"},
		{name: "encoded slash residue", input: "/assets/..%2fsecret.txt"},
		{name: "double-encoded percent residue", input: "/%252e/secret.txt"},
		{name: "double slash", input: "/assets//app.js"},
		{name: "dot", input: "/assets/./app.js"},
		{name: "empty", input: "/"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := canonicalRequestPath(test.input)
			if test.ok {
				if err != nil || got != test.want {
					t.Fatalf("canonicalRequestPath(%q)=(%q,%v) want (%q,nil)", test.input, got, err, test.want)
				}
				return
			}
			if err == nil {
				t.Fatalf("canonicalRequestPath(%q)=%q want error", test.input, got)
			}
		})
	}
}

func TestPreviewTokenExpiresAndNeedsIdentity(t *testing.T) {
	const maxBrowserTimeout = 2_147_483_647 * time.Millisecond
	if PreviewLinkTTL < 24*time.Hour || PreviewLinkTTL >= maxBrowserTimeout {
		t.Fatalf("PreviewLinkTTL=%v want in [24h, %v)", PreviewLinkTTL, maxBrowserTimeout)
	}
	if LocalPreviewLinkTTL < 7*24*time.Hour || LocalPreviewLinkTTL >= maxBrowserTimeout {
		t.Fatalf("LocalPreviewLinkTTL=%v want in [7d, %v)", LocalPreviewLinkTTL, maxBrowserTimeout)
	}

	now := time.Unix(1_700_000_000, 0).UTC()
	expiresAt := now.Add(LocalPreviewLinkTTL).Truncate(time.Second)
	formatted := expiresAt.Format(time.RFC3339)
	parsed, err := time.Parse(time.RFC3339, formatted)
	if err != nil || !parsed.Equal(expiresAt) {
		t.Fatalf("expiresAt RFC3339 round-trip failed: formatted=%q parsed=%v err=%v", formatted, parsed, err)
	}

	service := &PreviewService{key: []byte("preview-test-key"), ttl: LocalPreviewLinkTTL, now: func() time.Time { return now }}
	sign := func(token previewToken) string {
		value, err := secretbox.Sign(service.key, previewTokenDomain, token)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	token := sign(previewToken{
		AccountID: "account_alice", SessionID: "session_1", VersionID: "version_1", ExpiresAt: expiresAt.Unix(),
	})
	if signed, ok := service.verifyToken(token); !ok || signed.AccountID != "account_alice" ||
		signed.SessionID != "session_1" || signed.VersionID != "version_1" {
		t.Fatalf("verifyToken(signed)=(%+v,%t)", signed, ok)
	}
	if _, ok := service.verifyToken(sign(previewToken{ExpiresAt: expiresAt.Unix()})); ok {
		t.Error("token without account, session, and Version verified")
	}
	if _, ok := service.verifyToken(sign(previewToken{AccountID: "account_alice", VersionID: "version_1", ExpiresAt: expiresAt.Unix()})); ok {
		t.Error("legacy token without session verified")
	}
	other := &PreviewService{key: []byte("other-key"), now: service.now}
	if _, ok := other.verifyToken(token); ok {
		t.Error("token verified under another key")
	}
	for _, elapsed := range []time.Duration{
		10 * time.Minute,
		24 * time.Hour,
		LocalPreviewLinkTTL - time.Second,
	} {
		now = time.Unix(1_700_000_000, 0).UTC().Add(elapsed)
		if _, ok := service.verifyToken(token); !ok {
			t.Fatalf("token unexpectedly expired after %v", elapsed)
		}
	}
	now = expiresAt
	if _, ok := service.verifyToken(token); ok {
		t.Error("expired token verified")
	}
}

func TestPreviewServiceEffectiveExpiresAtCapsBySession(t *testing.T) {
	now := time.Unix(1_700_000_000, 500_000_000).UTC()
	localSvc := &PreviewService{ttl: LocalPreviewLinkTTL}
	remoteSvc := &PreviewService{ttl: PreviewLinkTTL}

	// Local 10-year session is capped by LocalPreviewLinkTTL (24 days, safely under 32-bit timer max).
	longSession := now.Add(10 * 365 * 24 * time.Hour)
	if got, ok := localSvc.effectiveExpiresAt(now, longSession); !ok || !got.Equal(now.Add(LocalPreviewLinkTTL).Truncate(time.Second)) {
		t.Fatalf("local effectiveExpiresAt=(%v,%t) want %v", got, ok, now.Add(LocalPreviewLinkTTL).Truncate(time.Second))
	}

	// Short login session caps preview link expiry so it never outlives the session.
	shortSession := now.Add(time.Hour)
	if got, ok := remoteSvc.effectiveExpiresAt(now, shortSession); !ok || !got.Equal(shortSession.Truncate(time.Second)) {
		t.Fatalf("session-capped effectiveExpiresAt=(%v,%t) want %v", got, ok, shortSession.Truncate(time.Second))
	}

	// Expired session cannot mint a preview link.
	if got, ok := remoteSvc.effectiveExpiresAt(now, now.Add(-time.Second)); ok {
		t.Fatalf("expired session minted preview expiry=%v", got)
	}
}

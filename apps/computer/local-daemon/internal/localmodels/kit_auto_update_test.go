package localmodels

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

type auditedOutboundRequest struct {
	Method   string
	Host     string
	Path     string
	RawQuery string
	Fragment string
	Headers  http.Header
	BodyLen  int
}

func newPrivacyAuditedTLSClient(ts *httptest.Server) *http.Client {
	routed := newRoutedTLSClient(ts)
	prod := newKitHTTPClient(nil)
	routed.Jar = prod.Jar
	routed.CheckRedirect = prod.CheckRedirect
	return routed
}

func TestKitUpdaterPrivacyZeroUploadAudit(t *testing.T) {
	// Verify default HTTP client sets no cookie jar and strips sensitive headers on redirects.
	prodClient := newKitHTTPClient(nil)
	if prodClient.Jar != nil {
		t.Fatal("expected nil CookieJar on kit HTTP client")
	}
	redirReq, err := http.NewRequest(http.MethodGet, "https://cdn.heylinger.com/cli/localmodels/0.2.1/pkg.tgz", nil)
	if err != nil {
		t.Fatal(err)
	}
	redirReq.Header.Set("Referer", "https://releases.heylinger.com/secret")
	redirReq.Header.Set("Cookie", "session=leak")
	redirReq.Header.Set("Authorization", "Bearer leak")
	redirReq.Header.Set("X-Forwarded-For", "192.168.1.50")
	redirReq.Header.Set("User-Agent", "Mozilla/5.0 custom")
	if err := prodClient.CheckRedirect(redirReq, []*http.Request{{}}); err != nil {
		t.Fatalf("CheckRedirect valid HTTPS: %v", err)
	}
	for _, forbidden := range []string{"Referer", "Cookie", "Authorization", "X-Forwarded-For"} {
		if got := redirReq.Header.Get(forbidden); got != "" {
			t.Fatalf("CheckRedirect failed to strip %s: got %q", forbidden, got)
		}
	}
	if got := redirReq.Header.Get("User-Agent"); got != kitHTTPUserAgent {
		t.Fatalf("CheckRedirect User-Agent = %q, want %q", got, kitHTTPUserAgent)
	}

	// End-to-end silent auto-update audit across manifest, signature, 302 redirect,
	// runtime tarball, and thin kit tarball.
	const secretComputerID = "comp-audit-never-send-998877"
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("a", 40), rt, fakeKitPythonConfig{})
	rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 300, kit, func(doc map[string]any) {
		doc["releaseNotes"] = map[string][]string{"en": {"Zero-upload silent update audit"}}
		doc["releaseNotesUrl"] = "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1"
	})

	var reqMu sync.Mutex
	var recorded []auditedOutboundRequest
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		reqMu.Lock()
		recorded = append(recorded, auditedOutboundRequest{
			Method:   r.Method,
			Host:     r.Host,
			Path:     r.URL.Path,
			RawQuery: r.URL.RawQuery,
			Fragment: r.URL.Fragment,
			Headers:  r.Header.Clone(),
			BodyLen:  len(body),
		})
		reqMu.Unlock()

		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			// Exercise redirect stripping too.
			w.Header().Set("Set-Cookie", "tracker=must-not-be-stored")
			http.Redirect(w, r, "https://cdn.heylinger.com/redirected/python/"+rt.version+"/"+target+".tgz", http.StatusFound)
		case "/redirected/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
			_, _ = w.Write(kit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         secretComputerID,
		LingerVersion:      "0.2.4",
		DaemonVersion:      "0.77.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newPrivacyAuditedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	updater.runBackgroundCycle(context.Background())

	st := updater.Status()
	if st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.2.1" || !st.AutoUpdated {
		t.Fatalf("expected silent auto-update to 0.2.1, got %+v", st)
	}

	reqMu.Lock()
	defer reqMu.Unlock()
	if len(recorded) < 5 {
		t.Fatalf("expected at least 5 audited requests (manifest, sig, redirect, runtime, kit), got %d", len(recorded))
	}
	for i, req := range recorded {
		if req.Method != http.MethodGet {
			t.Fatalf("req[%d] %s used non-GET method %q", i, req.Path, req.Method)
		}
		if req.BodyLen != 0 {
			t.Fatalf("req[%d] %s sent %d request body bytes", i, req.Path, req.BodyLen)
		}
		if req.RawQuery != "" || req.Fragment != "" {
			t.Fatalf("req[%d] %s carried query=%q fragment=%q", i, req.Path, req.RawQuery, req.Fragment)
		}
		if gotUA := req.Headers.Get("User-Agent"); gotUA != kitHTTPUserAgent {
			t.Fatalf("req[%d] %s User-Agent = %q, want %q", i, req.Path, gotUA, kitHTTPUserAgent)
		}
		for _, forbidden := range []string{"Cookie", "Authorization", "Referer", "X-Forwarded-For"} {
			if val := req.Headers.Get(forbidden); val != "" {
				t.Fatalf("req[%d] %s leaked forbidden header %s=%q", i, req.Path, forbidden, val)
			}
		}
		if strings.Contains(req.Host+req.Path, secretComputerID) {
			t.Fatalf("req[%d] leaked computerID in URL: %s%s", i, req.Host, req.Path)
		}
		for k, vals := range req.Headers {
			if strings.HasPrefix(strings.ToLower(k), "x-") {
				t.Fatalf("req[%d] %s sent unexpected X- header %s=%v", i, req.Path, k, vals)
			}
			for _, v := range vals {
				if strings.Contains(v, secretComputerID) {
					t.Fatalf("req[%d] %s leaked computerID in header %s=%q", i, req.Path, k, v)
				}
			}
		}
	}
}

func TestKitUpdaterSilentAutoUpdateStableThinKitOnly(t *testing.T) {
	t.Run("auto-applies stable v2 thin kit, survives restart hydration, and acknowledges on Dismiss", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("b", 40), rt, fakeKitPythonConfig{})
		releaseURL := "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1"
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 310, kit, func(doc map[string]any) {
			doc["releaseNotes"] = map[string][]string{
				"en":    {"Faster local tool calls"},
				"zh-CN": {"\u66f4\u5feb\u7684\u672c\u5730\u5de5\u5177\u8c03\u7528"},
			}
			doc["releaseNotesUrl"] = releaseURL
		})

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
				_, _ = w.Write(kit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		fixedNow := time.Date(2026, 12, 12, 9, 0, 0, 0, time.UTC)
		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-stable-v2",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
			Now:                func() time.Time { return fixedNow },
		})
		defer updater.Close()

		genBefore := env.handle.Generation()
		updater.runBackgroundCycle(context.Background())

		if env.handle.Generation() != genBefore+1 {
			t.Fatalf("expected atomic ToolHandle swap without restart: before=%d after=%d", genBefore, env.handle.Generation())
		}
		st := updater.Status()
		if st.State != KitUpdateStateUpToDate ||
			st.CurrentVersion != "0.2.1" ||
			st.CurrentOrigin != KitOriginActive ||
			!st.AutoUpdated ||
			st.AutoUpdatedAt != "2026-12-12T09:00:00Z" ||
			st.PreviousVersion != "0.2.0" ||
			!st.RollbackAvailable ||
			st.ReleaseNotesURL != releaseURL ||
			len(st.ReleaseNotes["en"]) != 1 {
			t.Fatalf("unexpected auto-updated status: %+v", st)
		}

		// Simulate Daemon restart: fresh KitUpdater must hydrate AutoUpdated + RollbackAvailable.
		restarted := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-stable-v2",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer restarted.Close()
		hyd := restarted.Status()
		if !hyd.AutoUpdated || hyd.PreviousVersion != "0.2.0" || !hyd.RollbackAvailable || hyd.ReleaseNotesURL != releaseURL {
			t.Fatalf("restart hydration lost auto-update metadata: %+v", hyd)
		}

		// Dismiss acknowledges the notice without revoking RollbackAvailable.
		dismissed := restarted.Dismiss()
		if dismissed.AutoUpdated || !dismissed.RollbackAvailable {
			t.Fatalf("expected Dismiss to clear AutoUpdated while preserving RollbackAvailable, got %+v", dismissed)
		}

		restartedAgain := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-stable-v2",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer restartedAgain.Close()
		if restartedAgain.Status().AutoUpdated {
			t.Fatalf("expected acknowledged notice to stay dismissed across restart, got %+v", restartedAgain.Status())
		}
		if !restartedAgain.Status().RollbackAvailable {
			t.Fatalf("expected RollbackAvailable to persist after Dismiss, got %+v", restartedAgain.Status())
		}
	})

	t.Run("never auto-applies next/RC prerelease channels", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0rc1")
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.0rc2", strings.Repeat("c", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 320, kit, nil)

		var tarballHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			default:
				if strings.HasSuffix(r.URL.Path, ".tgz") {
					tarballHits.Add(1)
				}
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-next-rc",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		updater.runBackgroundCycle(context.Background())
		st := updater.Status()
		if st.State != KitUpdateStateAvailable || st.AutoUpdateSkipReason != KitAutoUpdateSkipNonStable {
			t.Fatalf("expected non_stable_channel skip on next RC, got %+v", st)
		}
		if tarballHits.Load() != 0 {
			t.Fatalf("expected 0 tarball hits for next channel, got %d", tarballHits.Load())
		}
	})

	t.Run("never auto-applies legacy monolithic v1 packages even on stable", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		v1Arch := buildRunnableKitArchive(t, "0.2.2", strings.Repeat("d", 40), fakeKitPythonConfig{})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelStable, 330, v1Arch, nil, nil)

		var tarballHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			default:
				if strings.HasSuffix(r.URL.Path, ".tgz") {
					tarballHits.Add(1)
				}
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-v1-stable",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		updater.runBackgroundCycle(context.Background())
		st := updater.Status()
		if st.State != KitUpdateStateAvailable || st.AutoUpdateSkipReason != KitAutoUpdateSkipNonThinKit {
			t.Fatalf("expected non_thin_kit skip on v1 package, got %+v", st)
		}
		if tarballHits.Load() != 0 {
			t.Fatalf("expected 0 tarball hits for v1 package, got %d", tarballHits.Load())
		}
	})
}

func TestKitUpdaterAutoUpdateControlsAndPrecedence(t *testing.T) {
	t.Run("user opt-out persists 0600, falls back to check-only, and manual Apply still works", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("e", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 340, kit, nil)

		var tarballHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				tarballHits.Add(1)
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
				tarballHits.Add(1)
				_, _ = w.Write(kit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-opt-out",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		if !updater.Status().AutoUpdateEnabled || updater.Status().AutoUpdateEnvForced {
			t.Fatalf("expected default auto-update enabled and not env-forced, got %+v", updater.Status())
		}

		updated, err := updater.SetAutoUpdateEnabled(false)
		if err != nil || updated.AutoUpdateEnabled {
			t.Fatalf("SetAutoUpdateEnabled(false): st=%+v err=%v", updated, err)
		}
		if runtime.GOOS != "windows" {
			info, statErr := os.Stat(AutoUpdatePrefsFilePath(env.toolsRoot))
			if statErr != nil {
				t.Fatalf("stat auto-update.json: %v", statErr)
			}
			if perm := info.Mode().Perm(); perm != 0o600 {
				t.Fatalf("auto-update.json mode = %o, want 0600", perm)
			}
		}

		updater.runBackgroundCycle(context.Background())
		st := updater.Status()
		if st.State != KitUpdateStateAvailable || st.AutoUpdateSkipReason != KitAutoUpdateSkipDisabled {
			t.Fatalf("expected check-only available + disabled skip reason, got %+v", st)
		}
		if tarballHits.Load() != 0 {
			t.Fatalf("expected 0 tarball hits when disabled, got %d", tarballHits.Load())
		}

		// Manual Apply still works and marks AutoUpdated=false.
		applied, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || applied.State != KitUpdateStateUpToDate || applied.CurrentVersion != "0.2.1" || applied.AutoUpdated {
			t.Fatalf("manual Apply when auto-update disabled failed: st=%+v err=%v", applied, err)
		}
	})

	t.Run("env var LINGER_LOCALMODELS_KIT_AUTO_UPDATE=0 forces off and locks toggle", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("f", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 345, kit, nil)

		var tarballHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			default:
				if strings.HasSuffix(r.URL.Path, ".tgz") {
					tarballHits.Add(1)
				}
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		enabled, forced := ParseKitAutoUpdateEnv(map[string]string{KitAutoUpdateEnvVar: "0"})
		if enabled || !forced {
			t.Fatalf("ParseKitAutoUpdateEnv(0) = (%v, %v), want (false, true)", enabled, forced)
		}
		envOverride := enabled

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:            env.handle,
			BundledTool:           env.bundled,
			ToolsRoot:             env.toolsRoot,
			StateDirectory:        env.stateDir,
			BaseDirectory:         env.baseDir,
			ComputerID:            "comp-env-off",
			LingerVersion:         "0.2.4",
			DaemonVersion:         "0.77.0",
			PublicKeys:            env.signer.publicKeys(),
			HTTPClient:            newRoutedTLSClient(ts),
			DisableNpmFallback:    true,
			DisableAutoCheck:      true,
			AutoUpdateEnvOverride: &envOverride,
		})
		defer updater.Close()

		if updater.Status().AutoUpdateEnabled || !updater.Status().AutoUpdateEnvForced {
			t.Fatalf("expected env-forced disabled, got %+v", updater.Status())
		}
		if _, err := updater.SetAutoUpdateEnabled(true); !errors.Is(err, ErrKitAutoUpdateEnvForced) {
			t.Fatalf("expected ErrKitAutoUpdateEnvForced, got %v", err)
		}

		updater.runBackgroundCycle(context.Background())
		st := updater.Status()
		if st.State != KitUpdateStateAvailable || st.AutoUpdateSkipReason != KitAutoUpdateSkipEnvDisabled {
			t.Fatalf("expected env_disabled skip, got %+v", st)
		}
		if tarballHits.Load() != 0 {
			t.Fatalf("expected 0 tarball hits when env disabled, got %d", tarballHits.Load())
		}
	})

	t.Run("dev override LINGER_LOCALMODELS_DEV_PYTHON disables updater completely", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			Environment:      map[string]string{"LINGER_LOCALMODELS_DEV_PYTHON": "/usr/bin/python3"},
			DisableAutoCheck: true,
		})
		defer updater.Close()
		st := updater.Status()
		if st.State != KitUpdateStateDisabled || st.AutoUpdateEnabled {
			t.Fatalf("expected disabled updater under dev override, got %+v", st)
		}
		if _, err := updater.SetAutoUpdateEnabled(true); !errors.Is(err, ErrKitUpdateDisabled) {
			t.Fatalf("expected ErrKitUpdateDisabled under dev override, got %v", err)
		}
	})
}

func TestKitUpdaterSilentAutoUpdateWaitsForActiveJobsWithoutDisruption(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
	defer lib.Close()
	runtimeIndex := []byte(`{"schema":"localmodels.runtime-index/v1","models":[{"id":"qwen3-4b:Q4_K_M","state":"loaded","pool":"system","engine":"llama.cpp","base_url":"http://127.0.0.1:18080/v1","health_url":"http://127.0.0.1:18080/health"}]}`)
	if err := os.WriteFile(filepath.Join(env.stateDir, runtimeIndexFilename), runtimeIndex, 0o600); err != nil {
		t.Fatal(err)
	}
	lib.mu.Lock()
	lib.activity["qwen3-4b:Q4_K_M"] = &modelActivity{activeLeases: 1, lastUsedAt: time.Now()}
	lib.healthURLs["qwen3-4b:Q4_K_M"] = cachedHealthEndpoint{baseURL: "http://127.0.0.1:18080/v1", healthURL: "http://127.0.0.1:18080/health"}
	lib.jobs["qwen3-8b:Q4_K_M"] = &job{action: Action{Name: ActionDownload, Model: "qwen3-8b:Q4_K_M"}}
	lib.mu.Unlock()

	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("1", 40), rt, fakeKitPythonConfig{})
	rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 350, kit, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
			_, _ = w.Write(kit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		Library:            lib,
		ComputerID:         "comp-wait-jobs",
		LingerVersion:      "0.2.4",
		DaemonVersion:      "0.77.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		JobPollInterval:    20 * time.Millisecond,
		JobWaitTimeout:     5 * time.Second,
	})
	defer updater.Close()

	waitingCh := make(chan struct{}, 1)
	updater.OnStatus(func(st KitUpdateStatus) {
		if st.State == KitUpdateStateWaitingForJobs {
			select {
			case waitingCh <- struct{}{}:
			default:
			}
		}
	})

	done := make(chan struct{})
	go func() {
		defer close(done)
		updater.runBackgroundCycle(context.Background())
	}()

	select {
	case <-waitingCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for waiting_for_jobs during silent auto-update")
	}

	if env.handle.Generation() != 1 {
		t.Fatalf("ToolHandle swapped while CLI download job was still active (gen=%d)", env.handle.Generation())
	}

	// Drain CLI job while keeping active inference lease untouched.
	lib.mu.Lock()
	delete(lib.jobs, "qwen3-8b:Q4_K_M")
	lib.mu.Unlock()

	<-done
	st := updater.Status()
	if st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.2.1" || !st.AutoUpdated {
		t.Fatalf("expected silent auto-update to complete after job drain, got %+v", st)
	}
	if env.handle.Generation() != 2 {
		t.Fatalf("expected ToolHandle generation 2, got %d", env.handle.Generation())
	}

	lib.mu.Lock()
	act := lib.activity["qwen3-4b:Q4_K_M"]
	health := lib.healthURLs["qwen3-4b:Q4_K_M"]
	lib.mu.Unlock()
	if act == nil || act.activeLeases != 1 || health.healthURL != "http://127.0.0.1:18080/health" {
		t.Fatalf("active inference session disturbed by silent auto-update: act=%+v health=%+v", act, health)
	}
}

func TestKitUpdaterAutoUpdateAntiLoopBackoffAndSuppression(t *testing.T) {
	t.Run("transient download failures back off exponentially then suppress without looping", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("2", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 360, kit, nil)

		var tarballHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz",
				"/cli/localmodels/" + kit.version + "/" + target + ".tgz":
				tarballHits.Add(1)
				http.Error(w, "service unavailable", http.StatusServiceUnavailable)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		var clockMu sync.Mutex
		now := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
		advance := func(d time.Duration) {
			clockMu.Lock()
			now = now.Add(d)
			clockMu.Unlock()
		}

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:            env.handle,
			BundledTool:           env.bundled,
			ToolsRoot:             env.toolsRoot,
			StateDirectory:        env.stateDir,
			BaseDirectory:         env.baseDir,
			ComputerID:            "comp-backoff",
			LingerVersion:         "0.2.4",
			DaemonVersion:         "0.77.0",
			PublicKeys:            env.signer.publicKeys(),
			HTTPClient:            newRoutedTLSClient(ts),
			DisableNpmFallback:    true,
			DisableAutoCheck:      true,
			AutoUpdateRetryBase:   15 * time.Minute,
			AutoUpdateMaxAttempts: 3,
			Now: func() time.Time {
				clockMu.Lock()
				defer clockMu.Unlock()
				return now
			},
		})
		defer updater.Close()

		// Attempt 1 fails -> enters 15m retry backoff.
		updater.runBackgroundCycle(context.Background())
		if st := updater.Status(); st.AutoUpdateSkipReason != KitAutoUpdateSkipRetryBackoff {
			t.Fatalf("attempt 1 skip reason = %q, want %q (status=%+v)", st.AutoUpdateSkipReason, KitAutoUpdateSkipRetryBackoff, st)
		}
		hitsAfter1 := tarballHits.Load()
		if hitsAfter1 == 0 {
			t.Fatal("expected attempt 1 to attempt tarball download")
		}

		// Polling 5m later must skip without touching tarballs.
		advance(5 * time.Minute)
		updater.runBackgroundCycle(context.Background())
		if tarballHits.Load() != hitsAfter1 {
			t.Fatalf("expected 0 tarball hits during 15m backoff window, got delta=%d", tarballHits.Load()-hitsAfter1)
		}

		// Advance past 15m -> attempt 2 fails -> enters 1h retry backoff.
		advance(11 * time.Minute)
		updater.runBackgroundCycle(context.Background())
		hitsAfter2 := tarballHits.Load()
		if hitsAfter2 <= hitsAfter1 {
			t.Fatal("expected attempt 2 to retry after 15m backoff expired")
		}
		if st := updater.Status(); st.AutoUpdateSkipReason != KitAutoUpdateSkipRetryBackoff {
			t.Fatalf("attempt 2 skip reason = %q, want %q", st.AutoUpdateSkipReason, KitAutoUpdateSkipRetryBackoff)
		}

		// Polling 30m later must still be inside 1h backoff window.
		advance(30 * time.Minute)
		updater.runBackgroundCycle(context.Background())
		if tarballHits.Load() != hitsAfter2 {
			t.Fatalf("expected 0 tarball hits during 1h backoff window, got delta=%d", tarballHits.Load()-hitsAfter2)
		}

		// Advance past 1h -> attempt 3 fails -> permanently suppressed for this version+sha256.
		advance(35 * time.Minute)
		updater.runBackgroundCycle(context.Background())
		hitsAfter3 := tarballHits.Load()
		if hitsAfter3 <= hitsAfter2 {
			t.Fatal("expected attempt 3 to retry after 1h backoff expired")
		}
		if st := updater.Status(); st.AutoUpdateSkipReason != KitAutoUpdateSkipFailureSuppressed {
			t.Fatalf("attempt 3 skip reason = %q, want %q", st.AutoUpdateSkipReason, KitAutoUpdateSkipFailureSuppressed)
		}

		// Even 24h later, suppressed version never retries automatically.
		advance(24 * time.Hour)
		updater.runBackgroundCycle(context.Background())
		if tarballHits.Load() != hitsAfter3 {
			t.Fatalf("expected 0 tarball hits after failure suppression, got delta=%d", tarballHits.Load()-hitsAfter3)
		}
	})

	t.Run("smoke test failure suppresses immediately and records rejected.json", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		badKit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("3", 40), rt, fakeKitPythonConfig{
			CapabilitiesJSON: `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"99.0"}}`,
		})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 370, badKit, nil)

		var kitHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + badKit.version + "/" + target + ".tgz":
				kitHits.Add(1)
				_, _ = w.Write(badKit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-smoke-fail",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		updater.runBackgroundCycle(context.Background())
		st := updater.Status()
		if st.State != KitUpdateStateFailed || st.AutoUpdateSkipReason != KitAutoUpdateSkipFailureSuppressed {
			t.Fatalf("expected immediate failure_suppressed on smoke failure, got %+v", st)
		}
		if !IsKitRejected(env.toolsRoot, badKit.version, badKit.sha256) {
			t.Fatal("expected smoke-failed version recorded in rejected.json")
		}
		hitsAfter1 := kitHits.Load()

		// Subsequent background cycle must not re-download the rejected build.
		updater.runBackgroundCycle(context.Background())
		if kitHits.Load() != hitsAfter1 {
			t.Fatalf("expected 0 kit downloads on subsequent cycle after smoke rejection, got delta=%d", kitHits.Load()-hitsAfter1)
		}
	})

	t.Run("manual rollback clears AutoUpdated and prevents re-installing rolled-back version", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("4", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 380, kit, nil)

		var kitHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
				kitHits.Add(1)
				_, _ = w.Write(kit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-rollback",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		updater.runBackgroundCycle(context.Background())
		if st := updater.Status(); !st.AutoUpdated || !st.RollbackAvailable || st.CurrentVersion != "0.2.1" {
			t.Fatalf("expected auto-update to 0.2.1, got %+v", st)
		}

		rolled, err := updater.Rollback(context.Background())
		if err != nil || rolled.State != KitUpdateStateRolledBack || rolled.CurrentVersion != "0.2.0" || rolled.AutoUpdated || rolled.RollbackAvailable {
			t.Fatalf("unexpected rollback status: st=%+v err=%v", rolled, err)
		}
		if !IsKitRejected(env.toolsRoot, kit.version, kit.sha256) {
			t.Fatal("expected rolled-back version recorded in rejected.json")
		}

		hitsBeforeRecheck := kitHits.Load()
		updater.runBackgroundCycle(context.Background())
		if kitHits.Load() != hitsBeforeRecheck {
			t.Fatalf("expected rolled-back version never re-downloaded automatically, got delta=%d", kitHits.Load()-hitsBeforeRecheck)
		}
		if cur := updater.Status().CurrentVersion; cur != "0.2.0" {
			t.Fatalf("expected current version to remain 0.2.0 after recheck, got %q", cur)
		}
	})
}

func TestKitManifestReleaseNotesURLValidation(t *testing.T) {
	signer := newTestKitSigner(t, "test-release-notes-key", 0x55)
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("5", 40), rt, fakeKitPythonConfig{})
	opts := VerifyKitManifestOptions{
		PublicKeys: signer.publicKeys(),
		Target:     CurrentKitTarget(),
	}

	validURL := "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1"
	raw, sig := signV2KitManifestForArchive(t, signer, KitChannelStable, 400, kit, func(doc map[string]any) {
		doc["releaseNotesUrl"] = validURL
	})
	manifest, _, err := VerifyAndValidateKitManifest(raw, sig, opts)
	if err != nil {
		t.Fatalf("expected valid releaseNotesUrl accepted, got %v", err)
	}
	if manifest.ReleaseNotesURL != validURL {
		t.Fatalf("ReleaseNotesURL = %q, want %q", manifest.ReleaseNotesURL, validURL)
	}

	invalidURLs := []string{
		"http://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
		"https://github.com/simplexai-labs/localmodels/releases?tracking=1",
		"https://github.com/simplexai-labs/localmodels/releases#anchor",
		"https://user:pass@github.com/simplexai-labs/localmodels/releases",
		"https://127.0.0.1/releases",
		"https://github.com/" + strings.Repeat("a", 505),
	}
	for _, bad := range invalidURLs {
		rawBad, sigBad := signV2KitManifestForArchive(t, signer, KitChannelStable, 401, kit, func(doc map[string]any) {
			doc["releaseNotesUrl"] = bad
		})
		if _, _, err := VerifyAndValidateKitManifest(rawBad, sigBad, opts); err == nil {
			t.Fatalf("expected invalid releaseNotesUrl %q rejected", bad)
		}
	}
}

func TestKitUpdaterAutoUpdatePrefsSerializationConcurrency(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("6", 40), rt, fakeKitPythonConfig{})
	cand := &verifiedKitCandidate{
		manifest: KitManifestV2{
			Version:         kit.version,
			Channel:         KitChannelStable,
			ReleaseNotes:    map[string][]string{"en": {"Concurrent prefs serialization"}},
			ReleaseNotesURL: "https://github.com/simplexai-labs/localmodels/releases/tag/v0.2.1",
		},
		kit: KitManifestTarget{SHA256: kit.sha256},
	}

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-prefs-race",
		LingerVersion:      "0.2.4",
		DaemonVersion:      "0.77.0",
		PublicKeys:         env.signer.publicKeys(),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	// Repeatedly race SetAutoUpdateEnabled(false) against recordAutoUpdateFailure
	// and recordAutoUpdateSuccess. Neither the persisted opt-out nor the metadata
	// update may be clobbered.
	for i := range 20 {
		_ = os.Remove(AutoUpdatePrefsFilePath(env.toolsRoot))
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			if _, err := updater.SetAutoUpdateEnabled(false); err != nil {
				t.Errorf("iter %d SetAutoUpdateEnabled(false): %v", i, err)
			}
		}()
		go func() {
			defer wg.Done()
			updater.recordAutoUpdateFailure(cand, "download_http_error", "HTTP 503")
		}()
		go func() {
			defer wg.Done()
			_ = updater.Status()
		}()
		wg.Wait()

		prefs, err := ReadAutoUpdatePrefs(env.toolsRoot)
		if err != nil {
			t.Fatalf("iter %d ReadAutoUpdatePrefs: %v", i, err)
		}
		if prefs.Enabled == nil || *prefs.Enabled {
			t.Fatalf("iter %d lost opt-out toggle in auto-update.json: %+v", i, prefs)
		}
		if len(prefs.Failures) != 1 || prefs.Failures[0].Version != kit.version {
			t.Fatalf("iter %d lost failure record in auto-update.json: %+v", i, prefs)
		}

		// Also race SetAutoUpdateEnabled(false) against recordAutoUpdateSuccess.
		_ = os.Remove(AutoUpdatePrefsFilePath(env.toolsRoot))
		wg.Add(2)
		go func() {
			defer wg.Done()
			if _, err := updater.SetAutoUpdateEnabled(false); err != nil {
				t.Errorf("iter %d SetAutoUpdateEnabled(false) vs success: %v", i, err)
			}
		}()
		go func() {
			defer wg.Done()
			updater.recordAutoUpdateSuccess(cand, "0.2.0", "2026-12-12T09:00:00Z")
		}()
		wg.Wait()

		prefsAfterSuccess, err := ReadAutoUpdatePrefs(env.toolsRoot)
		if err != nil {
			t.Fatalf("iter %d ReadAutoUpdatePrefs after success: %v", i, err)
		}
		if prefsAfterSuccess.Enabled == nil || *prefsAfterSuccess.Enabled {
			t.Fatalf("iter %d lost opt-out toggle vs recordAutoUpdateSuccess: %+v", i, prefsAfterSuccess)
		}
		if prefsAfterSuccess.LastAutoUpdate == nil || prefsAfterSuccess.LastAutoUpdate.Version != kit.version {
			t.Fatalf("iter %d lost LastAutoUpdate vs SetAutoUpdateEnabled: %+v", i, prefsAfterSuccess)
		}
	}
}

func TestKitUpdaterSetAutoUpdateFalseAbortsMidFlightAutoApply(t *testing.T) {
	t.Run("aborts cleanly while waiting_for_jobs without activating or recording failure", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		lib := New(Options{ToolHandle: env.handle, JobDirectory: filepath.Join(t.TempDir(), "jobs")})
		defer lib.Close()
		lib.mu.Lock()
		lib.jobs["qwen3-8b:Q4_K_M"] = &job{action: Action{Name: ActionDownload, Model: "qwen3-8b:Q4_K_M"}}
		lib.mu.Unlock()

		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("7", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 410, kit, nil)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
				_, _ = w.Write(kit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			Library:            lib,
			ComputerID:         "comp-abort-wait",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
			JobPollInterval:    20 * time.Millisecond,
			JobWaitTimeout:     5 * time.Second,
		})
		defer updater.Close()

		waitingCh := make(chan struct{}, 1)
		var (
			statusMu    sync.Mutex
			lastEmitted KitUpdateStatus
			sawEmitted  bool
		)
		updater.OnStatus(func(st KitUpdateStatus) {
			statusMu.Lock()
			lastEmitted = st
			sawEmitted = true
			statusMu.Unlock()
			if st.State == KitUpdateStateWaitingForJobs {
				select {
				case waitingCh <- struct{}{}:
				default:
				}
			}
		})

		done := make(chan struct{})
		go func() {
			defer close(done)
			updater.runBackgroundCycle(context.Background())
		}()

		select {
		case <-waitingCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for waiting_for_jobs")
		}

		if _, err := updater.SetAutoUpdateEnabled(false); err != nil {
			t.Fatalf("SetAutoUpdateEnabled(false): %v", err)
		}

		// Release active job: activation MUST NOT proceed after user opted out.
		lib.mu.Lock()
		delete(lib.jobs, "qwen3-8b:Q4_K_M")
		lib.mu.Unlock()

		<-done

		if env.handle.Generation() != 1 {
			t.Fatalf("expected ToolHandle generation to stay 1 after opt-out abort, got %d", env.handle.Generation())
		}
		st := updater.Status()
		if st.State != KitUpdateStateAvailable || st.AutoUpdated || st.AutoUpdateEnabled || st.AutoUpdateSkipReason != KitAutoUpdateSkipDisabled {
			t.Fatalf("expected clean available(disabled) after opt-out abort, got %+v", st)
		}
		statusMu.Lock()
		finalEmitted := lastEmitted
		emitted := sawEmitted
		statusMu.Unlock()
		if !emitted || finalEmitted.State != KitUpdateStateAvailable || finalEmitted.AutoUpdateEnabled || finalEmitted.AutoUpdateSkipReason != KitAutoUpdateSkipDisabled {
			t.Fatalf("final OnStatus callback must be available(disabled), not stale waiting_for_jobs; got %+v", finalEmitted)
		}
		prefs, err := ReadAutoUpdatePrefs(env.toolsRoot)
		if err != nil {
			t.Fatalf("ReadAutoUpdatePrefs: %v", err)
		}
		if len(prefs.Failures) != 0 {
			t.Fatalf("opt-out abort must not record failure backoff, got %+v", prefs.Failures)
		}
	})

	t.Run("aborts cleanly while downloading tarball without activating or failing", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("8", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 415, kit, nil)

		dlStarted := make(chan struct{}, 1)
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
				select {
				case dlStarted <- struct{}{}:
				default:
				}
				<-r.Context().Done()
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-abort-dl",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		var (
			statusMu    sync.Mutex
			lastEmitted KitUpdateStatus
			sawEmitted  bool
		)
		updater.OnStatus(func(st KitUpdateStatus) {
			statusMu.Lock()
			lastEmitted = st
			sawEmitted = true
			statusMu.Unlock()
		})

		done := make(chan struct{})
		go func() {
			defer close(done)
			updater.runBackgroundCycle(context.Background())
		}()

		select {
		case <-dlStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for kit download start")
		}

		if _, err := updater.SetAutoUpdateEnabled(false); err != nil {
			t.Fatalf("SetAutoUpdateEnabled(false): %v", err)
		}

		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("background cycle did not abort after SetAutoUpdateEnabled(false)")
		}

		if env.handle.Generation() != 1 {
			t.Fatalf("expected ToolHandle generation 1 after download opt-out abort, got %d", env.handle.Generation())
		}
		st := updater.Status()
		if st.State != KitUpdateStateAvailable || st.AutoUpdated || st.AutoUpdateSkipReason != KitAutoUpdateSkipDisabled {
			t.Fatalf("expected available(disabled) after download opt-out abort, got %+v", st)
		}
		statusMu.Lock()
		finalEmitted := lastEmitted
		emitted := sawEmitted
		statusMu.Unlock()
		if !emitted || finalEmitted.State != KitUpdateStateAvailable || finalEmitted.AutoUpdateEnabled || finalEmitted.AutoUpdateSkipReason != KitAutoUpdateSkipDisabled {
			t.Fatalf("final OnStatus callback must be available(disabled), not stale downloading; got %+v", finalEmitted)
		}
		prefs, err := ReadAutoUpdatePrefs(env.toolsRoot)
		if err != nil {
			t.Fatalf("ReadAutoUpdatePrefs: %v", err)
		}
		if len(prefs.Failures) != 0 {
			t.Fatalf("download opt-out abort must not record failure backoff, got %+v", prefs.Failures)
		}
	})
}

func TestKitUpdaterManualForceRetryRecoversAndClearsRejected(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	goodKit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("9", 40), rt, fakeKitPythonConfig{})
	rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 420, goodKit, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + goodKit.version + "/" + target + ".tgz":
			_, _ = w.Write(goodKit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// Seed rejected.json as if an earlier smoke test had failed for this exact (version, sha256).
	if err := RecordRejectedKit(env.toolsRoot, RejectedKitEntry{
		Version:    goodKit.version,
		SHA256:     goodKit.sha256,
		Reason:     "smoke_test_failed: transient environment glitch",
		RejectedAt: "2026-12-12T08:00:00Z",
	}); err != nil {
		t.Fatal(err)
	}

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-force-retry",
		LingerVersion:      "0.2.4",
		DaemonVersion:      "0.77.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	// Non-forced Check skips rejected build.
	stSkip, err := updater.Check(context.Background(), KitCheckOptions{})
	if err != nil || stSkip.State != KitUpdateStateUpToDate {
		t.Fatalf("expected non-forced Check to skip rejected build, got st=%+v err=%v", stSkip, err)
	}

	// Manual force_retry Apply recovers cleanly and clears rejected.json.
	stApplied, err := updater.Apply(context.Background(), KitApplyOptions{ForceRetry: true})
	if err != nil || stApplied.State != KitUpdateStateUpToDate || stApplied.CurrentVersion != goodKit.version {
		t.Fatalf("expected force_retry Apply to recover, got st=%+v err=%v", stApplied, err)
	}
	if IsKitRejected(env.toolsRoot, goodKit.version, goodKit.sha256) {
		t.Fatal("expected successful activation to clear rejected.json entry")
	}

	// Also verify unconditional ClearRejectedKit even when ForceRetry is false on a cached candidate.
	kitNext := buildRunnableV2ThinKitArchive(t, "0.2.2", strings.Repeat("a", 40), rt, fakeKitPythonConfig{})
	rawNext, sigNext := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 421, kitNext, nil)
	ts2 := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(rawNext)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sigNext))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + kitNext.version + "/" + target + ".tgz":
			_, _ = w.Write(kitNext.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts2.Close()

	updater2 := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-force-retry",
		LingerVersion:      "0.2.4",
		DaemonVersion:      "0.77.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts2),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater2.Close()

	if _, err := updater2.Check(context.Background(), KitCheckOptions{}); err != nil {
		t.Fatalf("Check 0.2.2: %v", err)
	}
	// Inject stale rejected entry after candidate was cached.
	if err := RecordRejectedKit(env.toolsRoot, RejectedKitEntry{
		Version:    kitNext.version,
		SHA256:     kitNext.sha256,
		Reason:     "stale",
		RejectedAt: "2026-12-12T08:05:00Z",
	}); err != nil {
		t.Fatal(err)
	}
	if st, err := updater2.Apply(context.Background(), KitApplyOptions{ForceRetry: false}); err != nil || st.CurrentVersion != kitNext.version {
		t.Fatalf("Apply 0.2.2 failed: st=%+v err=%v", st, err)
	}
	if IsKitRejected(env.toolsRoot, kitNext.version, kitNext.sha256) {
		t.Fatal("expected unconditional ClearRejectedKit even when ForceRetry=false")
	}
}

func TestKitUpdaterDismissAndCheckClearStaleAutoUpdateMetadata(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit1 := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("b", 40), rt, fakeKitPythonConfig{})
	kit2 := buildRunnableV2ThinKitArchive(t, "0.2.2", strings.Repeat("c", 40), rt, fakeKitPythonConfig{})
	manifest1, sig1 := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 430, kit1, func(doc map[string]any) {
		doc["releaseNotes"] = map[string][]string{"en": {"First auto update"}}
	})
	manifest2, sig2 := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 431, kit2, func(doc map[string]any) {
		doc["releaseNotes"] = map[string][]string{"en": {"Newer available update"}}
	})

	var serveSecond atomic.Bool
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			if serveSecond.Load() {
				_, _ = w.Write(manifest2)
			} else {
				_, _ = w.Write(manifest1)
			}
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			if serveSecond.Load() {
				_, _ = w.Write([]byte(sig2))
			} else {
				_, _ = w.Write([]byte(sig1))
			}
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + kit1.version + "/" + target + ".tgz":
			_, _ = w.Write(kit1.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		ComputerID:         "comp-stale-clear",
		LingerVersion:      "0.2.4",
		DaemonVersion:      "0.77.0",
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	updater.runBackgroundCycle(context.Background())
	if !updater.Status().AutoUpdated {
		t.Fatalf("expected AutoUpdated=true after 0.2.1 auto-apply, got %+v", updater.Status())
	}

	// Seed a stale AutoUpdateLastError, then check for newer 0.2.2.
	updater.updateStatus(func(s *KitUpdateStatus) {
		s.AutoUpdateLastError = "stale previous error"
	})
	serveSecond.Store(true)
	stAvail, err := updater.Check(context.Background(), KitCheckOptions{})
	if err != nil || stAvail.State != KitUpdateStateAvailable || stAvail.AvailableVersion != "0.2.2" {
		t.Fatalf("expected available 0.2.2, got st=%+v err=%v", stAvail, err)
	}
	if stAvail.AutoUpdated || stAvail.AutoUpdateLastError != "" {
		t.Fatalf("expected Check(available) to clear stale AutoUpdated and AutoUpdateLastError, got %+v", stAvail)
	}

	// Dismissing available 0.2.2 must NEVER resurrect the old 0.2.1 AutoUpdated banner.
	stDismissed := updater.Dismiss()
	if stDismissed.State != KitUpdateStateIdle || stDismissed.AutoUpdated {
		t.Fatalf("expected clean idle with AutoUpdated=false after Dismiss, got %+v", stDismissed)
	}
}

func TestClipUTF8AndInvalidAutoUpdateEnvWarning(t *testing.T) {
	// 450 3-byte runes (1350 bytes) clipped to 400 runes must stay valid UTF-8.
	multibyte := strings.Repeat("\u3042", 450)
	clamped := clip(multibyte, 400)
	if !utf8.ValidString(clamped) {
		t.Fatal("clip split a multi-byte UTF-8 rune")
	}
	if got := utf8.RuneCountInString(clamped); got != 400 {
		t.Fatalf("clip rune count = %d, want 400", got)
	}

	if got := UnrecognizedKitAutoUpdateEnv(map[string]string{KitAutoUpdateEnvVar: "maybe"}); got != "maybe" {
		t.Fatalf("UnrecognizedKitAutoUpdateEnv = %q, want %q", got, "maybe")
	}
	if got := UnrecognizedKitAutoUpdateEnv(map[string]string{KitAutoUpdateEnvVar: "false"}); got != "" {
		t.Fatalf("UnrecognizedKitAutoUpdateEnv(false) = %q, want empty", got)
	}

	var logBuf bytes.Buffer
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		Environment:      map[string]string{KitAutoUpdateEnvVar: "invalid-token"},
		DisableAutoCheck: true,
		Logger:           slog.New(slog.NewTextHandler(&logBuf, nil)),
	})
	defer updater.Close()

	if !updater.Status().AutoUpdateEnabled || updater.Status().AutoUpdateEnvForced {
		t.Fatalf("expected unrecognized env value to fall back to default enabled, got %+v", updater.Status())
	}
	if !strings.Contains(logBuf.String(), "localmodels.kit_update.invalid_auto_update_env") {
		t.Fatalf("expected warning log for invalid %s, got %q", KitAutoUpdateEnvVar, logBuf.String())
	}

	if !isDeterministicKitAutoUpdateFailure("kit_migrate_failed") {
		t.Fatal("expected kit_migrate_failed to be classified as deterministic failure")
	}
	cand := &verifiedKitCandidate{
		manifest: KitManifestV2{Version: "0.2.9", Channel: KitChannelStable},
		kit:      KitManifestTarget{SHA256: strings.Repeat("b", 64)},
	}
	if skip := updater.recordAutoUpdateFailure(cand, "kit_migrate_failed", multibyte); skip != KitAutoUpdateSkipFailureSuppressed {
		t.Fatalf("recordAutoUpdateFailure(kit_migrate_failed) skip = %q, want %q", skip, KitAutoUpdateSkipFailureSuppressed)
	}
	prefs, err := ReadAutoUpdatePrefs(env.toolsRoot)
	if err != nil {
		t.Fatalf("ReadAutoUpdatePrefs: %v", err)
	}
	if len(prefs.Failures) != 1 || !utf8.ValidString(prefs.Failures[0].LastError) || utf8.RuneCountInString(prefs.Failures[0].LastError) != 400 {
		t.Fatalf("expected UTF-8 clipped 400-rune failure message, got %+v", prefs.Failures)
	}
}

func TestKitUpdaterNotifySeqDropsOutOfOrderSnapshots(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.0")
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		DisableAutoCheck: true,
	})
	defer updater.Close()

	var seen []KitUpdateState
	updater.OnStatus(func(st KitUpdateStatus) {
		seen = append(seen, st.State)
	})

	updater.notifySeq(5, KitUpdateStatus{State: KitUpdateStateAvailable})
	updater.notifySeq(4, KitUpdateStatus{State: KitUpdateStateDownloading})
	updater.notifySeq(5, KitUpdateStatus{State: KitUpdateStateWaitingForJobs})
	updater.notifySeq(6, KitUpdateStatus{State: KitUpdateStateUpToDate})

	if len(seen) != 2 || seen[0] != KitUpdateStateAvailable || seen[1] != KitUpdateStateUpToDate {
		t.Fatalf("expected strictly monotonic notifications [available up_to_date], got %v", seen)
	}
}

func TestKitUpdaterShutdownCancelNeverBlacklistsHealthyRelease(t *testing.T) {
	t.Run("errorCodeFor unwraps liveVerifyAbortError", func(t *testing.T) {
		wrapped := fmt.Errorf("kit activation aborted: %w", &liveVerifyAbortError{
			code: "library_stopping",
			err:  errors.New("local models library is stopping"),
		})
		if got := errorCodeFor(wrapped, "activate_failed"); got != "library_stopping" {
			t.Fatalf("errorCodeFor(wrapped liveVerifyAbortError) = %q, want %q", got, "library_stopping")
		}
	})

	t.Run("Close during background download never records backoff or rejection", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("d", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 430, kit, nil)

		dlStarted := make(chan struct{}, 1)
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
				select {
				case dlStarted <- struct{}{}:
				default:
				}
				<-r.Context().Done()
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-shutdown-dl",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})

		done := make(chan struct{})
		go func() {
			defer close(done)
			updater.runBackgroundCycle(context.Background())
		}()

		select {
		case <-dlStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for kit download")
		}

		updater.Close()
		<-done

		if IsKitRejected(env.toolsRoot, kit.version, kit.sha256) {
			t.Fatal("daemon shutdown during download must not record release in rejected.json")
		}
		prefs, err := ReadAutoUpdatePrefs(env.toolsRoot)
		if err != nil {
			t.Fatalf("ReadAutoUpdatePrefs: %v", err)
		}
		if len(prefs.Failures) != 0 {
			t.Fatalf("daemon shutdown during download must not record failure backoff/suppression, got %+v", prefs.Failures)
		}
	})

	t.Run("Close during background kit migrate never blacklists release", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		migrateMarker := filepath.Join(t.TempDir(), "migrate-started")
		migrateWait := filepath.Join(t.TempDir(), "migrate-release")
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{
			MigrateLogFile:  migrateMarker,
			MigrateWaitFile: migrateWait,
		})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("e", 40), rt, fakeKitPythonConfig{
			MigrateLogFile:  migrateMarker,
			MigrateWaitFile: migrateWait,
		})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 431, kit, nil)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
				_, _ = w.Write(kit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			ComputerID:         "comp-shutdown-migrate",
			LingerVersion:      "0.2.4",
			DaemonVersion:      "0.77.0",
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
			MigrateTimeout:     10 * time.Second,
		})

		done := make(chan struct{})
		go func() {
			defer close(done)
			updater.runBackgroundCycle(context.Background())
		}()

		deadline := time.Now().Add(10 * time.Second)
		for {
			if _, err := os.Stat(migrateMarker); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for kit migrate to start")
			}
			time.Sleep(15 * time.Millisecond)
		}

		// Simulate daemon shutdown while kit migrate is running.
		updater.Close()
		<-done

		if IsKitRejected(env.toolsRoot, kit.version, kit.sha256) {
			t.Fatal("daemon shutdown during kit migrate must not blacklist healthy release in rejected.json")
		}
		prefs, err := ReadAutoUpdatePrefs(env.toolsRoot)
		if err != nil {
			t.Fatalf("ReadAutoUpdatePrefs: %v", err)
		}
		if len(prefs.Failures) != 0 {
			t.Fatalf("daemon shutdown during kit migrate must not record suppression, got %+v", prefs.Failures)
		}
	})

	t.Run("canceled context during smoke test classifies as canceled instead of smoke_test_failed", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.0")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("f", 40), rt, fakeKitPythonConfig{})

		// Pre-unpack so stageAndVerifyCandidate enters the fast-path smoke test with a canceled context.
		rtPart := filepath.Join(t.TempDir(), "rt.tgz")
		kitPart := filepath.Join(t.TempDir(), "kit.tgz")
		if err := os.WriteFile(rtPart, rt.archiveBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(kitPart, kit.archiveBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		rtMeta := KitManifestPythonRuntime{
			Package:        rt.pkg,
			Version:        rt.version,
			URL:            "https://releases.heylinger.com/cli/localmodels/python/" + rt.version + "/" + target + ".tgz",
			Bytes:          rt.bytes,
			SHA256:         rt.sha256,
			ManifestSHA256: rt.manifestSHA256,
			Python:         rt.pythonRel,
		}
		rtPy, err := unpackAndVerifyRuntimeArchive(context.Background(), rtPart, env.toolsRoot, target, rtMeta)
		if err != nil {
			t.Fatalf("unpackAndVerifyRuntimeArchive: %v", err)
		}
		kitTarget := KitManifestTarget{
			URL:            "https://releases.heylinger.com/cli/localmodels/" + kit.version + "/" + target + ".tgz",
			Bytes:          kit.bytes,
			SHA256:         kit.sha256,
			SourceCommit:   kit.commit,
			ManifestSHA256: kit.manifestSHA256,
			PythonRuntime:  &rtMeta,
		}
		if _, err := unpackAndVerifyKitArchive(context.Background(), kitPart, env.toolsRoot, target, kitTarget, rtPy); err != nil {
			t.Fatalf("unpackAndVerifyKitArchive: %v", err)
		}

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			DisableAutoCheck: true,
		})
		defer updater.Close()

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		cand := &verifiedKitCandidate{
			manifest: KitManifestV2{Version: kit.version, Channel: KitChannelStable},
			target:   target,
			kit:      kitTarget,
		}
		_, stageErr := updater.stageAndVerifyCandidate(canceledCtx, cand, "0.2.0", KitOriginBundled)
		if stageErr == nil {
			t.Fatal("expected error with canceled context")
		}
		if got := errorCodeFor(stageErr, "stage_failed"); got != "canceled" {
			t.Fatalf("stageAndVerifyCandidate canceled error code = %q, want %q (err=%v)", got, "canceled", stageErr)
		}
		if IsKitRejected(env.toolsRoot, kit.version, kit.sha256) {
			t.Fatal("canceled smoke test must not write rejected.json")
		}
	})
}

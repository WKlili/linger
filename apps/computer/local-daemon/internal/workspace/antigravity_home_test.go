package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func antigravityTestIdentity() RuntimeHomeIdentity {
	return RuntimeHomeIdentity{
		TenantID:     "tenant-1",
		OwnerActorID: "owner-1",
		AgentID:      "agent-1",
		ScopeID:      "context-1",
		ProviderType: "antigravity",
	}
}

func TestAntigravityRuntimeHomeSeedsAndPreservesRefreshedToken(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sourceTokenPath := filepath.Join(sourceDir, antigravityOAuthTokenFile)
	sourceSettingsPath := filepath.Join(sourceDir, antigravitySettingsFile)
	if err := os.WriteFile(sourceTokenPath, []byte("initial-oauth-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sourceSettingsPath, []byte(`{"theme":"dark"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": userHome}
	identity := antigravityTestIdentity()

	retires := 0
	var retiredHomes []string
	retire := func(home string) error {
		retires++
		retiredHomes = append(retiredHomes, home)
		return nil
	}

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	homePath := home.Path
	if retires != 1 || len(retiredHomes) != 1 || retiredHomes[0] != homePath {
		t.Fatalf("first prepare retires=%d homes=%v, want 1 (%q)", retires, retiredHomes, homePath)
	}
	destAppData := AntigravityAppDataDir(homePath)
	if AntigravityGeminiDir(homePath) != filepath.Join(homePath, "gemini") ||
		destAppData != filepath.Join(homePath, "gemini", "antigravity-cli") ||
		AntigravityACPLogPath(homePath) != filepath.Join(homePath, "acp.log") {
		t.Fatalf("unexpected Antigravity path helpers for %q", homePath)
	}
	gotToken, err := os.ReadFile(filepath.Join(destAppData, antigravityOAuthTokenFile))
	if err != nil || string(gotToken) != "initial-oauth-token" {
		t.Fatalf("seeded token = %q err=%v", gotToken, err)
	}
	gotSettings, err := os.ReadFile(filepath.Join(destAppData, antigravitySettingsFile))
	if err != nil || string(gotSettings) != `{"theme":"dark"}` {
		t.Fatalf("seeded settings = %q err=%v", gotSettings, err)
	}

	// Simulate an in-home OAuth token refresh written by agy; user home stays untouched.
	if err := os.WriteFile(filepath.Join(destAppData, antigravityOAuthTokenFile), []byte("refreshed-in-home-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Repeated prepare with unchanged source keeps the refreshed token and never retires.
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("unchanged source retired %d times, want 0", retires)
	}
	gotToken, err = os.ReadFile(filepath.Join(destAppData, antigravityOAuthTokenFile))
	if err != nil || string(gotToken) != "refreshed-in-home-token" {
		t.Fatalf("refreshed token was overwritten: %q err=%v", gotToken, err)
	}
	userToken, err := os.ReadFile(sourceTokenPath)
	if err != nil || string(userToken) != "initial-oauth-token" {
		t.Fatalf("user source token was altered: %q err=%v", userToken, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Changing user source token retires once and replaces destination.
	if err := os.WriteFile(sourceTokenPath, []byte("new-account-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("changed token retired %d times, want 1", retires)
	}
	gotToken, err = os.ReadFile(filepath.Join(destAppData, antigravityOAuthTokenFile))
	if err != nil || string(gotToken) != "new-account-token" {
		t.Fatalf("updated token = %q err=%v", gotToken, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Deleting user source token retires once and removes destination.
	if err := os.Remove(sourceTokenPath); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("removed token retired %d times, want 1", retires)
	}
	if _, err := os.Lstat(filepath.Join(destAppData, antigravityOAuthTokenFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deleted source token survived in isolated home: err=%v", err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Preparing again while still absent does not retire or recreate the token.
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("steady absent token retired %d times, want 0", retires)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestAntigravityRuntimeHomeAbortsWithoutMutatingWhenRetireFails(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), []byte("token-v1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravitySettingsFile), []byte(`{"v":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": userHome}
	identity := antigravityTestIdentity()

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
	if err != nil {
		t.Fatal(err)
	}
	destAppData := AntigravityAppDataDir(home.Path)
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Change both files in user source, then fail retireResident.
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), []byte("token-v2"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravitySettingsFile), []byte(`{"v":2}`), 0o600); err != nil {
		t.Fatal(err)
	}
	retireErr := errors.New("resident exit unconfirmed")
	if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, func(string) error {
		return retireErr
	}); !errors.Is(err, retireErr) {
		t.Fatalf("err = %v, want %v", err, retireErr)
	}

	// Isolated files must remain untouched while the live resident could not be stopped.
	gotToken, err := os.ReadFile(filepath.Join(destAppData, antigravityOAuthTokenFile))
	if err != nil || string(gotToken) != "token-v1" {
		t.Fatalf("token mutated after retire error: %q err=%v", gotToken, err)
	}
	gotSettings, err := os.ReadFile(filepath.Join(destAppData, antigravitySettingsFile))
	if err != nil || string(gotSettings) != `{"v":1}` {
		t.Fatalf("settings mutated after retire error: %q err=%v", gotSettings, err)
	}
}

func TestAntigravityRuntimeHomeSyncsSettingsChangesAndDeletions(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	settingsSrc := filepath.Join(sourceDir, antigravitySettingsFile)
	if err := os.WriteFile(settingsSrc, []byte(`{"model":"a"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": userHome}
	identity := antigravityTestIdentity()

	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	destSettings := filepath.Join(AntigravityAppDataDir(home.Path), antigravitySettingsFile)
	if retires != 1 {
		t.Fatalf("initial settings retires = %d, want 1", retires)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Unchanged settings skip writes and retirement.
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("unchanged settings retires = %d, want 0", retires)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Modified settings retire once and update destination.
	if err := os.WriteFile(settingsSrc, []byte(`{"model":"b"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("modified settings retires = %d, want 1", retires)
	}
	got, err := os.ReadFile(destSettings)
	if err != nil || string(got) != `{"model":"b"}` {
		t.Fatalf("settings = %q err=%v", got, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Deleted settings retire once and remove destination.
	if err := os.Remove(settingsSrc); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("deleted settings retires = %d, want 1", retires)
	}
	if _, err := os.Lstat(destSettings); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deleted settings survived: err=%v", err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestAntigravityRuntimeHomeWorksWithoutUserGeminiDir(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	env := map[string]string{"USERPROFILE": userHome}
	identity := antigravityTestIdentity()

	retires := 0
	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, func(string) error {
		retires++
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer home.Close()
	if retires != 0 {
		t.Fatalf("absent user dir retired %d times, want 0", retires)
	}
	if _, err := os.Stat(filepath.Join(userHome, ".gemini")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("prepare must not create user .gemini dir: err=%v", err)
	}
	if info, err := os.Stat(AntigravityAppDataDir(home.Path)); err != nil || !info.IsDir() {
		t.Fatalf("isolated appDataDir missing: %v %v", info, err)
	}
}

func TestAntigravityRuntimeHomeEmptySourceTokenDoesNotChurn(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": userHome}
	identity := antigravityTestIdentity()

	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	destToken := filepath.Join(AntigravityAppDataDir(home.Path), antigravityOAuthTokenFile)
	data, err := os.ReadFile(destToken)
	if err != nil || len(data) != 0 {
		t.Fatalf("empty token seed = %q err=%v", data, err)
	}
	if retires != 1 {
		t.Fatalf("initial empty token seed retires = %d, want 1", retires)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("repeated empty token prepare retired %d times, want 0", retires)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestAntigravityRuntimeHomeRejectsUnsafePathsAndSeedFiles(t *testing.T) {
	t.Run("oversized_seed_file", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(sourceDir, 0o700); err != nil {
			t.Fatal(err)
		}
		oversized := bytes.Repeat([]byte("a"), antigravitySeedFileLimit+1)
		if err := os.WriteFile(filepath.Join(sourceDir, antigravitySettingsFile), oversized, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, map[string]string{"HOME": userHome}, antigravityTestIdentity(), nil); err == nil {
			t.Fatal("oversized seed file was accepted")
		}
	})

	t.Run("non_regular_seed_file", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(filepath.Join(sourceDir, antigravityOAuthTokenFile), 0o700); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, map[string]string{"HOME": userHome}, antigravityTestIdentity(), nil); err == nil {
			t.Fatal("directory seed file was accepted")
		}
	})

	t.Run("acp_log_directory", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		identity := antigravityTestIdentity()
		homePath, err := RuntimeHomePath(root, identity)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(AntigravityACPLogPath(homePath), 0o700); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, map[string]string{"HOME": userHome}, identity, nil); err == nil {
			t.Fatal("directory acp.log was accepted")
		}
	})

	t.Run("symlinks_inside_runtime_home", func(t *testing.T) {
		outside := t.TempDir()
		outsideFile := filepath.Join(outside, "target.log")
		if err := os.WriteFile(outsideFile, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}

		for _, tc := range []struct {
			name  string
			setup func(homePath string) error
		}{
			{
				name: "acp_log_symlink",
				setup: func(homePath string) error {
					if err := os.MkdirAll(homePath, 0o700); err != nil {
						return err
					}
					return os.Symlink(outsideFile, AntigravityACPLogPath(homePath))
				},
			},
			{
				name: "gemini_dir_symlink",
				setup: func(homePath string) error {
					if err := os.MkdirAll(homePath, 0o700); err != nil {
						return err
					}
					return createTestDirectoryLink(outside, AntigravityGeminiDir(homePath))
				},
			},
			{
				name: "app_data_dir_symlink",
				setup: func(homePath string) error {
					if err := os.MkdirAll(AntigravityGeminiDir(homePath), 0o700); err != nil {
						return err
					}
					return createTestDirectoryLink(outside, AntigravityAppDataDir(homePath))
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				root := filepath.Join(t.TempDir(), "runtime-homes")
				userHome := t.TempDir()
				identity := antigravityTestIdentity()
				homePath, err := RuntimeHomePath(root, identity)
				if err != nil {
					t.Fatal(err)
				}
				if err := tc.setup(homePath); err != nil {
					if runtime.GOOS == "windows" {
						t.Skipf("symlink unavailable on Windows: %v", err)
					}
					t.Fatal(err)
				}
				if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, map[string]string{"HOME": userHome}, identity, nil); err == nil {
					t.Fatalf("%s was accepted", tc.name)
				}
			})
		}
	})
}

func TestAntigravityUserAppDataDir(t *testing.T) {
	home := filepath.Join(t.TempDir(), "user-home")
	userProfile := filepath.Join(t.TempDir(), "user-profile")

	if got := AntigravityUserAppDataDir(map[string]string{"HOME": "  " + home + "  ", "USERPROFILE": userProfile}); got != filepath.Join(home, ".gemini", "antigravity-cli") {
		t.Fatalf("HOME dir = %q, want %q", got, filepath.Join(home, ".gemini", "antigravity-cli"))
	}
	if got := AntigravityUserAppDataDir(map[string]string{"HOME": "   ", "USERPROFILE": " " + userProfile + " "}); got != filepath.Join(userProfile, ".gemini", "antigravity-cli") {
		t.Fatalf("USERPROFILE fallback = %q, want %q", got, filepath.Join(userProfile, ".gemini", "antigravity-cli"))
	}
	if got := AntigravityUserAppDataDir(map[string]string{"UserProfile": " " + userProfile + " "}); got != filepath.Join(userProfile, ".gemini", "antigravity-cli") {
		t.Fatalf("case-insensitive UserProfile = %q, want %q", got, filepath.Join(userProfile, ".gemini", "antigravity-cli"))
	}
	if got := AntigravityUserAppDataDir(map[string]string{"Home": home, "UserProfile": userProfile}); got != filepath.Join(home, ".gemini", "antigravity-cli") {
		t.Fatalf("case-insensitive Home precedence = %q, want %q", got, filepath.Join(home, ".gemini", "antigravity-cli"))
	}
	if got := AntigravityUserAppDataDir(map[string]string{"HOME": home, "Home": userProfile}); got != filepath.Join(home, ".gemini", "antigravity-cli") {
		t.Fatalf("exact HOME precedence = %q, want %q", got, filepath.Join(home, ".gemini", "antigravity-cli"))
	}
	if got := AntigravityUserAppDataDir(map[string]string{"HOME": " ", "USERPROFILE": ""}); got != "" {
		t.Fatalf("empty env = %q, want empty", got)
	}
}

func TestSeedAntigravityAppDataDir(t *testing.T) {
	t.Run("copies_present_and_skips_missing", func(t *testing.T) {
		userHome := t.TempDir()
		sourceDir := AntigravityUserAppDataDir(map[string]string{"HOME": userHome})
		if err := os.MkdirAll(sourceDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), []byte("oauth-seed"), 0o600); err != nil {
			t.Fatal(err)
		}

		destDir := filepath.Join(t.TempDir(), "probe", "gemini", "antigravity-cli")
		if err := SeedAntigravityAppDataDir(destDir, map[string]string{"HOME": userHome}); err != nil {
			t.Fatal(err)
		}
		gotToken, err := os.ReadFile(filepath.Join(destDir, antigravityOAuthTokenFile))
		if err != nil || string(gotToken) != "oauth-seed" {
			t.Fatalf("seeded token = %q err=%v", gotToken, err)
		}
		if _, err := os.Lstat(filepath.Join(destDir, antigravitySettingsFile)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("missing settings file should be skipped, err=%v", err)
		}
	})

	t.Run("rejects_oversized_seed_file", func(t *testing.T) {
		userHome := t.TempDir()
		sourceDir := AntigravityUserAppDataDir(map[string]string{"HOME": userHome})
		if err := os.MkdirAll(sourceDir, 0o700); err != nil {
			t.Fatal(err)
		}
		oversized := bytes.Repeat([]byte("a"), antigravitySeedFileLimit+1)
		if err := os.WriteFile(filepath.Join(sourceDir, antigravitySettingsFile), oversized, 0o600); err != nil {
			t.Fatal(err)
		}
		destDir := filepath.Join(t.TempDir(), "app-data")
		if err := SeedAntigravityAppDataDir(destDir, map[string]string{"HOME": userHome}); err == nil {
			t.Fatal("oversized seed file was accepted")
		}
	})

	t.Run("rejects_non_regular_seed_file", func(t *testing.T) {
		userHome := t.TempDir()
		sourceDir := AntigravityUserAppDataDir(map[string]string{"HOME": userHome})
		if err := os.MkdirAll(filepath.Join(sourceDir, antigravityOAuthTokenFile), 0o700); err != nil {
			t.Fatal(err)
		}
		destDir := filepath.Join(t.TempDir(), "app-data")
		if err := SeedAntigravityAppDataDir(destDir, map[string]string{"HOME": userHome}); err == nil {
			t.Fatal("non-regular seed file was accepted")
		}
	})

	t.Run("rejects_seeding_into_source_dir", func(t *testing.T) {
		userHome := t.TempDir()
		sourceDir := AntigravityUserAppDataDir(map[string]string{"HOME": userHome})
		if err := os.MkdirAll(sourceDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := SeedAntigravityAppDataDir(sourceDir, map[string]string{"HOME": userHome}); err == nil {
			t.Fatal("seeding into user source dir was accepted")
		}
	})
}

func TestAntigravityAuthFingerprint(t *testing.T) {
	if got := AntigravityAuthFingerprint(map[string]string{}); got != "" {
		t.Fatalf("empty env fingerprint = %q, want empty", got)
	}
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	absent := AntigravityAuthFingerprint(env)
	if absent == "" {
		t.Fatal("absent fingerprint should be non-empty when HOME is set")
	}
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), []byte("tok-1"), 0o600); err != nil {
		t.Fatal(err)
	}
	withToken := AntigravityAuthFingerprint(env)
	if withToken == absent {
		t.Fatal("fingerprint did not change when token appeared")
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), []byte("tok-2"), 0o600); err != nil {
		t.Fatal(err)
	}
	if AntigravityAuthFingerprint(env) == withToken {
		t.Fatal("fingerprint did not change when token updated")
	}

	if err := os.WriteFile(filepath.Join(sourceDir, antigravityUnifiedOAuthTokenFile), []byte("unified-1"), 0o600); err != nil {
		t.Fatal(err)
	}
	withUnified := AntigravityAuthFingerprint(env)
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityUnifiedOAuthSessionFile), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if AntigravityAuthFingerprint(env) == withUnified {
		t.Fatal("fingerprint did not change when unified session marker appeared")
	}
}

func TestAntigravityRuntimeHomeSeedsAndReconcilesUnifiedTokenFiles(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	sourceDir := AntigravityUserAppDataDir(map[string]string{"HOME": userHome})
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	unifiedTokenPath := filepath.Join(sourceDir, antigravityUnifiedOAuthTokenFile)
	unifiedSessionPath := filepath.Join(sourceDir, antigravityUnifiedOAuthSessionFile)
	if err := os.WriteFile(unifiedTokenPath, []byte("unified-oauth-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unifiedSessionPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": userHome}
	identity := antigravityTestIdentity()

	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	destAppData := AntigravityAppDataDir(home.Path)
	if retires != 1 {
		t.Fatalf("first prepare retires = %d, want 1", retires)
	}
	gotToken, err := os.ReadFile(filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile))
	if err != nil || string(gotToken) != "unified-oauth-token" {
		t.Fatalf("seeded unified token = %q err=%v", gotToken, err)
	}
	if info, err := os.Lstat(filepath.Join(destAppData, antigravityUnifiedOAuthSessionFile)); err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatalf("seeded unified session marker info=%v err=%v", info, err)
	}

	// In-home refresh of the unified token survives unchanged source without retiring.
	if err := os.WriteFile(filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile), []byte("refreshed-unified"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("unchanged unified source retired %d times, want 0", retires)
	}
	gotToken, err = os.ReadFile(filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile))
	if err != nil || string(gotToken) != "refreshed-unified" {
		t.Fatalf("refreshed unified token was overwritten: %q err=%v", gotToken, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Removing the isolated session marker restores only that marker while keeping
	// the refreshed unified token when the user source digest is unchanged.
	if err := os.Remove(filepath.Join(destAppData, antigravityUnifiedOAuthSessionFile)); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("missing isolated session marker retired %d times, want 1", retires)
	}
	gotToken, err = os.ReadFile(filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile))
	if err != nil || string(gotToken) != "refreshed-unified" {
		t.Fatalf("refreshed unified token was overwritten during marker restore: %q err=%v", gotToken, err)
	}
	if info, err := os.Lstat(filepath.Join(destAppData, antigravityUnifiedOAuthSessionFile)); err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatalf("restored unified session marker info=%v err=%v", info, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Removing the session marker from user source retires once and deletes it from the isolated home.
	if err := os.Remove(unifiedSessionPath); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("removed unified session retired %d times, want 1", retires)
	}
	if _, err := os.Lstat(filepath.Join(destAppData, antigravityUnifiedOAuthSessionFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deleted unified session marker survived: err=%v", err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// SeedAntigravityAppDataDir also copies unified token and empty session marker.
	if err := os.WriteFile(unifiedSessionPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	probeDir := filepath.Join(t.TempDir(), "probe", "gemini", "antigravity-cli")
	if err := SeedAntigravityAppDataDir(probeDir, env); err != nil {
		t.Fatal(err)
	}
	gotProbeToken, err := os.ReadFile(filepath.Join(probeDir, antigravityUnifiedOAuthTokenFile))
	if err != nil || string(gotProbeToken) != "unified-oauth-token" {
		t.Fatalf("probe unified token = %q err=%v", gotProbeToken, err)
	}
	if info, err := os.Lstat(filepath.Join(probeDir, antigravityUnifiedOAuthSessionFile)); err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatalf("probe unified session marker info=%v err=%v", info, err)
	}
}

func TestAntigravityRuntimeHomeMigratesLegacyToUnifiedTokenFiles(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(sourceDir, antigravityOAuthTokenFile)
	if err := os.WriteFile(legacyPath, []byte("legacy-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	identity := antigravityTestIdentity()

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
	if err != nil {
		t.Fatal(err)
	}
	destAppData := AntigravityAppDataDir(home.Path)
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	if err := os.Remove(legacyPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityUnifiedOAuthTokenFile), []byte("unified-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityUnifiedOAuthSessionFile), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	retires := 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, func(string) error {
		retires++
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = home.Close() }()
	if retires != 1 {
		t.Fatalf("migration retired %d times, want 1", retires)
	}
	if _, err := os.Lstat(filepath.Join(destAppData, antigravityOAuthTokenFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("legacy token survived migration: err=%v", err)
	}
	gotUnified, err := os.ReadFile(filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile))
	if err != nil || string(gotUnified) != "unified-token" {
		t.Fatalf("migrated unified token = %q err=%v", gotUnified, err)
	}
	if info, err := os.Lstat(filepath.Join(destAppData, antigravityUnifiedOAuthSessionFile)); err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatalf("migrated unified session marker info=%v err=%v", info, err)
	}
}

func TestAntigravityRuntimeHomeKeepsRefreshedLegacyTokenAcrossDigestFormatUpgrade(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sourceTokenPath := filepath.Join(sourceDir, antigravityOAuthTokenFile)
	if err := os.WriteFile(sourceTokenPath, []byte("initial-oauth-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	identity := antigravityTestIdentity()
	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}

	// A home last written by a release that seeded only the legacy token keeps
	// a marker holding sha256("present\x00" + token), and agy has since refreshed
	// the token inside the home.
	legacySum := sha256.Sum256([]byte("present\x00initial-oauth-token"))
	legacyMarker := hex.EncodeToString(legacySum[:])
	prepareLegacyHome := func() string {
		t.Helper()
		home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
		if err != nil {
			t.Fatal(err)
		}
		destAppData := AntigravityAppDataDir(home.Path)
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(destAppData, antigravityOAuthTokenFile), []byte("refreshed-in-home-token"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(destAppData, antigravityAuthSourceFile), []byte(legacyMarker), 0o600); err != nil {
			t.Fatal(err)
		}
		return destAppData
	}

	destAppData := prepareLegacyHome()
	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("unchanged legacy source retired %d times after upgrade, want 0", retires)
	}
	gotToken, err := os.ReadFile(filepath.Join(destAppData, antigravityOAuthTokenFile))
	if err != nil || string(gotToken) != "refreshed-in-home-token" {
		t.Fatalf("refreshed token was overwritten on upgrade: %q err=%v", gotToken, err)
	}
	gotMarker, err := os.ReadFile(filepath.Join(destAppData, antigravityAuthSourceFile))
	if err != nil || string(gotMarker) != antigravityAuthSourcesDigest(map[string][]byte{antigravityOAuthTokenFile: []byte("initial-oauth-token")}) {
		t.Fatalf("marker after upgrade = %q err=%v, want the current digest", gotMarker, err)
	}

	// A changed legacy source still replaces the isolated token.
	if err := os.WriteFile(filepath.Join(destAppData, antigravityAuthSourceFile), []byte(legacyMarker), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sourceTokenPath, []byte("new-account-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("changed legacy source retired %d times, want 1", retires)
	}
	gotToken, err = os.ReadFile(filepath.Join(destAppData, antigravityOAuthTokenFile))
	if err != nil || string(gotToken) != "new-account-token" {
		t.Fatalf("changed legacy source token = %q err=%v", gotToken, err)
	}

	// Unified source files absent from the legacy format make the source new.
	if err := os.WriteFile(sourceTokenPath, []byte("initial-oauth-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityUnifiedOAuthTokenFile), []byte("unified-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(destAppData, antigravityAuthSourceFile), []byte(legacyMarker), 0o600); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("legacy marker with a unified source retired %d times, want 1", retires)
	}
	if got, err := os.ReadFile(filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile)); err != nil || string(got) != "unified-token" {
		t.Fatalf("unified token after legacy marker = %q err=%v", got, err)
	}
}

func TestAntigravityRuntimeHomeKeepsInHomeSiblingAuthFilesWhileSourceUnchanged(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sourceTokenPath := filepath.Join(sourceDir, antigravityOAuthTokenFile)
	if err := os.WriteFile(sourceTokenPath, []byte("legacy-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	identity := antigravityTestIdentity()
	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}
	prepare := func() {
		t.Helper()
		home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
		if err != nil {
			t.Fatal(err)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}
	}
	prepare()
	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
	if err != nil {
		t.Fatal(err)
	}
	destAppData := AntigravityAppDataDir(home.Path)
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	unifiedPath := filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile)
	sessionPath := filepath.Join(destAppData, antigravityUnifiedOAuthSessionFile)
	writeSiblings := func() {
		t.Helper()
		if err := os.WriteFile(unifiedPath, []byte("agy-written-unified"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(sessionPath, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	exists := func(path string) bool {
		_, err := os.Lstat(path)
		return err == nil
	}

	// Files agy creates in the home stay while the user's login is unchanged.
	writeSiblings()
	retires = 0
	prepare()
	prepare()
	if retires != 0 {
		t.Fatalf("in-home sibling files retired %d times, want 0", retires)
	}
	if got, err := os.ReadFile(unifiedPath); err != nil || string(got) != "agy-written-unified" {
		t.Fatalf("in-home unified token = %q err=%v", got, err)
	}
	if !exists(sessionPath) {
		t.Fatal("in-home session marker was deleted while the source was unchanged")
	}

	// A sibling that is not a regular file is removed.
	if err := os.Remove(sessionPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(sessionPath, 0o700); err != nil {
		t.Fatal(err)
	}
	retires = 0
	prepare()
	if retires != 1 || exists(sessionPath) {
		t.Fatalf("non-regular sibling: retires=%d exists=%v, want 1 and removed", retires, exists(sessionPath))
	}
	if !exists(unifiedPath) {
		t.Fatal("regular sibling was removed together with a non-regular one")
	}

	// A different login drops files that belong to the previous account.
	writeSiblings()
	if err := os.WriteFile(sourceTokenPath, []byte("other-account-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	retires = 0
	prepare()
	if retires != 1 || exists(unifiedPath) || exists(sessionPath) {
		t.Fatalf("changed source: retires=%d unified=%v session=%v, want 1 and both removed", retires, exists(unifiedPath), exists(sessionPath))
	}

	// Signing out of every source file clears the home.
	writeSiblings()
	if err := os.Remove(sourceTokenPath); err != nil {
		t.Fatal(err)
	}
	retires = 0
	prepare()
	if retires != 1 || exists(unifiedPath) || exists(sessionPath) || exists(filepath.Join(destAppData, antigravityOAuthTokenFile)) {
		t.Fatalf("signed out: retires=%d, want 1 with every auth file removed", retires)
	}
}

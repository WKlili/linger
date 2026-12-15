package localmodels

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

type manifestVectorsFixture struct {
	Schema                        string            `json:"schema"`
	ProductionKeyID               string            `json:"productionKeyId"`
	ProductionPublicKeySPKIBase64 string            `json:"productionPublicKeySpkiBase64"`
	Keys                          map[string]string `json:"keys"`
	ManifestCases                 []struct {
		Name        string `json:"name"`
		ManifestRaw string `json:"manifestRaw"`
		Signature   string `json:"signature"`
		Options     struct {
			Target                    string            `json:"target"`
			LingerVersion             string            `json:"lingerVersion"`
			DaemonVersion             string            `json:"daemonVersion"`
			AllowMissingLingerVersion bool              `json:"allowMissingLingerVersion"`
			AllowMissingDaemonVersion bool              `json:"allowMissingDaemonVersion"`
			MaxCatalogModelsCap       int               `json:"maxCatalogModelsCap"`
			MinimumRuntimeBaselines   map[string]string `json:"minimumRuntimeBaselines"`
		} `json:"options"`
		ExpectOk                 bool   `json:"expectOk"`
		ExpectErrorCode          string `json:"expectErrorCode"`
		ExpectCompatibilityError bool   `json:"expectCompatibilityError"`
		ExpectVersion            string `json:"expectVersion"`
		ExpectSHA256             string `json:"expectSha256"`
	} `json:"manifestCases"`
	VersionCases []struct {
		A             string `json:"a"`
		B             string `json:"b"`
		ExpectCompare int    `json:"expectCompare"`
	} `json:"versionCases"`
	ChannelCases []struct {
		Channel          string `json:"channel"`
		CandidateVersion string `json:"candidateVersion"`
		BaselineVersion  string `json:"baselineVersion"`
		ExpectAllowed    bool   `json:"expectAllowed"`
	} `json:"channelCases"`
	RolloutCases []struct {
		ComputerID     string `json:"computerId"`
		Salt           string `json:"salt"`
		Percent        int    `json:"percent"`
		ExpectBucket   int    `json:"expectBucket"`
		ExpectIncluded bool   `json:"expectIncluded"`
	} `json:"rolloutCases"`
}

func loadManifestVectors(t *testing.T) manifestVectorsFixture {
	t.Helper()
	fixturePath := filepath.Join("..", "..", "..", "..", "..", "contracts", "fixtures", "localmodels-manifest-vectors.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read shared vectors fixture %s: %v", fixturePath, err)
	}
	var fixture manifestVectorsFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse shared vectors fixture: %v", err)
	}
	return fixture
}

func TestSharedManifestVectors(t *testing.T) {
	fixture := loadManifestVectors(t)
	if fixture.ProductionKeyID != DefaultKitPublicKeyID {
		t.Fatalf("production keyId = %q, want %q", DefaultKitPublicKeyID, fixture.ProductionKeyID)
	}
	if fixture.ProductionPublicKeySPKIBase64 != DefaultKitPublicKeySPKIBase64 {
		t.Fatalf("production SPKI = %q, want %q", DefaultKitPublicKeySPKIBase64, fixture.ProductionPublicKeySPKIBase64)
	}
	prodKeys := ProductionKitPublicKeys()
	if len(prodKeys[DefaultKitPublicKeyID]) != ed25519.PublicKeySize {
		t.Fatalf("production Ed25519 public key did not initialize cleanly")
	}

	testKeys := make(map[string]ed25519.PublicKey, len(fixture.Keys))
	for id, spki := range fixture.Keys {
		pub, err := ParseEd25519SPKIBase64(spki)
		if err != nil {
			t.Fatalf("parse test key %q: %v", id, err)
		}
		testKeys[id] = pub
	}

	for _, tc := range fixture.ManifestCases {
		t.Run("manifest/"+tc.Name, func(t *testing.T) {
			manifest, kit, err := VerifyAndValidateKitManifest([]byte(tc.ManifestRaw), tc.Signature, VerifyKitManifestOptions{
				PublicKeys:                testKeys,
				Target:                    tc.Options.Target,
				LingerVersion:             tc.Options.LingerVersion,
				DaemonVersion:             tc.Options.DaemonVersion,
				AllowMissingLingerVersion: tc.Options.AllowMissingLingerVersion,
				AllowMissingDaemonVersion: tc.Options.AllowMissingDaemonVersion,
				MaxCatalogModelsCap:       tc.Options.MaxCatalogModelsCap,
				MinimumRuntimeBaselines:   tc.Options.MinimumRuntimeBaselines,
			})
			if tc.ExpectOk {
				if err != nil {
					t.Fatalf("expected success, got error: %v", err)
				}
				if manifest.Version != tc.ExpectVersion {
					t.Fatalf("version = %q, want %q", manifest.Version, tc.ExpectVersion)
				}
				if kit.SHA256 != tc.ExpectSHA256 {
					t.Fatalf("sha256 = %q, want %q", kit.SHA256, tc.ExpectSHA256)
				}
				return
			}
			if err == nil {
				t.Fatalf("expected error %q, got nil", tc.ExpectErrorCode)
			}
			var mErr *KitManifestError
			if !errors.As(err, &mErr) {
				t.Fatalf("expected *KitManifestError, got %T (%v)", err, err)
			}
			if string(mErr.Code) != tc.ExpectErrorCode {
				t.Fatalf("error code = %q, want %q (err=%v)", mErr.Code, tc.ExpectErrorCode, err)
			}
			if gotCompat := IsCompatibilityError(err); gotCompat != tc.ExpectCompatibilityError {
				t.Fatalf("IsCompatibilityError = %v, want %v", gotCompat, tc.ExpectCompatibilityError)
			}
		})
	}

	for _, tc := range fixture.VersionCases {
		t.Run("version/"+tc.A+"_vs_"+tc.B, func(t *testing.T) {
			got, err := CompareKitVersion(tc.A, tc.B)
			if err != nil {
				t.Fatalf("CompareKitVersion(%q, %q) failed: %v", tc.A, tc.B, err)
			}
			if got != tc.ExpectCompare {
				t.Fatalf("CompareKitVersion(%q, %q) = %d, want %d", tc.A, tc.B, got, tc.ExpectCompare)
			}
		})
	}

	for _, tc := range fixture.ChannelCases {
		t.Run("channel/"+tc.Channel+"_"+tc.CandidateVersion+"_over_"+tc.BaselineVersion, func(t *testing.T) {
			got := IsChannelAllowedForBaseline(tc.Channel, tc.CandidateVersion, tc.BaselineVersion)
			if got != tc.ExpectAllowed {
				t.Fatalf("IsChannelAllowedForBaseline(%q, %q, %q) = %v, want %v",
					tc.Channel, tc.CandidateVersion, tc.BaselineVersion, got, tc.ExpectAllowed)
			}
		})
	}

	for _, tc := range fixture.RolloutCases {
		t.Run("rollout/"+tc.ComputerID+"_"+tc.Salt, func(t *testing.T) {
			if gotBucket := RolloutBucket(tc.ComputerID, tc.Salt); gotBucket != tc.ExpectBucket {
				t.Fatalf("RolloutBucket(%q, %q) = %d, want %d", tc.ComputerID, tc.Salt, gotBucket, tc.ExpectBucket)
			}
			gotIncluded := IsInRollout(tc.ComputerID, KitManifestRollout{Percent: tc.Percent, Salt: tc.Salt})
			if gotIncluded != tc.ExpectIncluded {
				t.Fatalf("IsInRollout(%q, %d%%, %q) = %v, want %v",
					tc.ComputerID, tc.Percent, tc.Salt, gotIncluded, tc.ExpectIncluded)
			}
		})
	}
}

func TestKitManifestEdgeCases(t *testing.T) {
	if got := KitPlatformTarget("windows", "amd64"); got != "win32-x64" {
		t.Fatalf("windows/amd64 = %q, want win32-x64", got)
	}
	if got := KitPlatformTarget("darwin", "arm64"); got != "darwin-arm64" {
		t.Fatalf("darwin/arm64 = %q, want darwin-arm64", got)
	}
	if got := KitPlatformTarget("linux", "amd64"); got != "linux-x64" {
		t.Fatalf("linux/amd64 = %q, want linux-x64", got)
	}

	if _, err := VerifyKitManifestV2(nil, "", VerifyKitManifestOptions{}); err == nil {
		t.Fatal("expected empty manifest rejection")
	}
	oversized := make([]byte, MaxKitManifestBytes+1)
	if _, err := VerifyKitManifestV2(oversized, "", VerifyKitManifestOptions{}); err == nil {
		t.Fatal("expected oversized manifest rejection")
	}
	if _, err := VerifyKitManifestV2([]byte{0xff, 0xfe}, "", VerifyKitManifestOptions{}); err == nil {
		t.Fatal("expected invalid UTF-8 rejection")
	}

	// Empty explicit PublicKeys must fail closed instead of falling back to production keys.
	fixture := loadManifestVectors(t)
	first := fixture.ManifestCases[0]
	_, err := VerifyKitManifestV2([]byte(first.ManifestRaw), first.Signature, VerifyKitManifestOptions{
		PublicKeys: map[string]ed25519.PublicKey{},
	})
	var mErr *KitManifestError
	if !errors.As(err, &mErr) || mErr.Code != ErrCodeUnknownKeyID {
		t.Fatalf("expected unknown_key_id with empty PublicKeys, got %v", err)
	}

	if got := AllowedChannelsForBaseline("0.1.0"); len(got) != 1 || got[0] != KitChannelStable {
		t.Fatalf("AllowedChannelsForBaseline(0.1.0) = %v, want [stable]", got)
	}
	if got := AllowedChannelsForBaseline("0.1.0.dev112"); len(got) != 2 || got[0] != KitChannelNext || got[1] != KitChannelStable {
		t.Fatalf("AllowedChannelsForBaseline(0.1.0.dev112) = %v, want [next stable]", got)
	}

	// Verify @linger/computer package.json version uses the real daemon semver
	// namespace and that manifests requiring a higher minDaemonVersion are rejected.
	pkgPath := filepath.Join("..", "..", "..", "package.json")
	pkgRaw, readErr := os.ReadFile(pkgPath)
	if readErr != nil {
		t.Fatalf("read %s: %v", pkgPath, readErr)
	}
	var computerPkg struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(pkgRaw, &computerPkg); err != nil {
		t.Fatalf("parse %s: %v", pkgPath, err)
	}
	if !IsValidSemver(computerPkg.Version) {
		t.Fatalf("@linger/computer package.json version %q is not valid semver", computerPkg.Version)
	}
	if cmp, err := CompareKitVersion(computerPkg.Version, "0.79.0"); err != nil || cmp < 0 {
		t.Fatalf("@linger/computer version %q is unexpectedly below 0.79.0 (cmp=%d err=%v)", computerPkg.Version, cmp, err)
	}
	parsedPkg, parseErr := parseSemver(computerPkg.Version)
	if parseErr != nil {
		t.Fatalf("parseSemver(%q): %v", computerPkg.Version, parseErr)
	}
	higherDaemon := fmt.Sprintf("%d.%d.0", parsedPkg.core[0], parsedPkg.core[1]+1)
	var firstDoc map[string]any
	if err := json.Unmarshal([]byte(first.ManifestRaw), &firstDoc); err != nil {
		t.Fatalf("unmarshal first vector: %v", err)
	}
	compatDoc := firstDoc["compatibility"].(map[string]any)
	compatDoc["minDaemonVersion"] = higherDaemon
	updatedRaw, err := json.Marshal(firstDoc)
	if err != nil {
		t.Fatalf("marshal updated manifest: %v", err)
	}
	var parsedManifest KitManifestV2
	if err := json.Unmarshal(updatedRaw, &parsedManifest); err != nil {
		t.Fatalf("unmarshal updated manifest: %v", err)
	}
	_, compatErr := ValidateKitManifestCompatibility(parsedManifest, VerifyKitManifestOptions{
		Target:        "linux-x64",
		LingerVersion: "0.2.5",
		DaemonVersion: computerPkg.Version,
	})
	var daemonErr *KitManifestError
	if !errors.As(compatErr, &daemonErr) || daemonErr.Code != ErrCodeIncompatibleDaemonVersion {
		t.Fatalf("expected incompatible_daemon_version for daemon=%s min=%s, got %v", computerPkg.Version, higherDaemon, compatErr)
	}
	if npmVer, ok := ToNpmSemver("0.1.0.dev71.1"); !ok || npmVer != "0.1.0-dev.71.1" {
		t.Fatalf("ToNpmSemver(0.1.0.dev71.1) = (%q, %v), want (0.1.0-dev.71.1, true)", npmVer, ok)
	}
	if cmp, err := CompareKitVersion("0.1.0.dev71.1", "0.1.0.dev71"); err != nil || cmp != 1 {
		t.Fatalf("CompareKitVersion(0.1.0.dev71.1, 0.1.0.dev71) = (%d, %v), want (1, nil)", cmp, err)
	}
	if cmp, err := CompareKitVersion("0.1.0.dev71.1", "0.1.0.dev72"); err != nil || cmp != -1 {
		t.Fatalf("CompareKitVersion(0.1.0.dev71.1, 0.1.0.dev72) = (%d, %v), want (-1, nil)", cmp, err)
	}
	if cmp, err := CompareKitVersion("0.1.0a1", "0.1.0-alpha.1"); err != nil || cmp != 0 {
		t.Fatalf("CompareKitVersion(0.1.0a1, 0.1.0-alpha.1) = (%d, %v), want (0, nil)", cmp, err)
	}
	if pep440 := npmSemverToPEP440("0.1.0-dev.71.1"); pep440 != "0.1.0.dev71.1" {
		t.Fatalf("npmSemverToPEP440(0.1.0-dev.71.1) = %q, want 0.1.0.dev71.1", pep440)
	}
	if pep440 := npmSemverToPEP440("0.1.0-alpha.1"); pep440 != "0.1.0a1" {
		t.Fatalf("npmSemverToPEP440(0.1.0-alpha.1) = %q, want 0.1.0a1", pep440)
	}
	if pep440 := npmSemverToPEP440("0.1.0-beta.2"); pep440 != "0.1.0b2" {
		t.Fatalf("npmSemverToPEP440(0.1.0-beta.2) = %q, want 0.1.0b2", pep440)
	}

	// Signed manifests pairing PEP 440 a/b with npm alpha/beta prerelease tags verify cleanly.
	preSigner := newTestKitSigner(t, "test-alpha-beta", 0x91)
	for _, tc := range []struct {
		name       string
		version    string
		npmVersion string
		wantErr    bool
	}{
		{name: "alpha_alias", version: "0.1.0a1", npmVersion: "0.1.0-alpha.1", wantErr: false},
		{name: "beta_hotfix_alias", version: "0.1.0b2.1", npmVersion: "0.1.0-beta.2.1", wantErr: false},
		{name: "mismatched_tag", version: "0.1.0a1", npmVersion: "0.1.0-beta.1", wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var doc map[string]any
			if err := json.Unmarshal([]byte(first.ManifestRaw), &doc); err != nil {
				t.Fatalf("unmarshal base vector: %v", err)
			}
			doc["keyId"] = preSigner.keyID
			doc["version"] = tc.version
			doc["npmVersion"] = tc.npmVersion
			raw, err := json.Marshal(doc)
			if err != nil {
				t.Fatalf("marshal manifest: %v", err)
			}
			sig := preSigner.sign(raw)
			_, _, verifyErr := VerifyAndValidateKitManifest(raw, sig, VerifyKitManifestOptions{
				PublicKeys:    preSigner.publicKeys(),
				Target:        "linux-x64",
				LingerVersion: "0.2.5",
				DaemonVersion: "0.79.0",
			})
			if tc.wantErr {
				var mErr *KitManifestError
				if !errors.As(verifyErr, &mErr) || mErr.Code != ErrCodeInvalidManifest {
					t.Fatalf("expected invalid_manifest for %s vs %s, got %v", tc.version, tc.npmVersion, verifyErr)
				}
			} else if verifyErr != nil {
				t.Fatalf("expected %s vs %s to verify cleanly, got %v", tc.version, tc.npmVersion, verifyErr)
			}
		})
	}
}

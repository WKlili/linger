package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadedPiModelInstance(t *testing.T) {
	fake := newFakeTool(t)
	library := newEnsureLibrary(t, fake, 0)
	direct := NormalizeLocalPiModel(testPiModel)
	reload := func(state, url string) *PiModelInstance {
		t.Helper()
		row := model(testModel, state)
		if url != "" {
			row["endpoint"] = map[string]any{"base_url": url}
		}
		fake.write("status.json", status(row))
		library.Refresh(t.Context())
		return library.LoadedPiModel(direct)
	}
	if got := library.LoadedPiModel(direct); got != nil {
		t.Fatal("unknown selector matched")
	}
	original := reload("loaded", "")
	if original == nil || library.LoadedPiModel(testPiModel) != original || reload("loaded", "") != original {
		t.Fatal("a status refresh or legacy selector changed load identity")
	}
	for _, name := range []string{"localmodels-lib-unowned/model", "localmodels-byok/model", "cloud/model", ""} {
		if library.LoadedPiModel(name) != nil {
			t.Fatalf("unowned selector %q matched", name)
		}
	}
	if reload("idle", "") != nil {
		t.Fatal("idle model matched")
	}
	reloaded := reload("loaded", "")
	if reloaded == nil || reloaded == original {
		t.Fatal("reload at the same endpoint reused load identity")
	}
	moved := reload("loaded", "http://127.0.0.1:18101/v1")
	if moved == nil || moved == reloaded {
		t.Fatal("changed endpoint reused load identity")
	}
	library.markModelsUnloaded(map[string]struct{}{testModel: {}})
	if library.LoadedPiModel(direct) != nil {
		t.Fatal("unload retained instance")
	}
}

func TestLoadedPiModelInstanceFromRuntimeIndex(t *testing.T) {
	fake := newFakeTool(t)
	library := newEnsureLibrary(t, fake, 0)
	library.backgroundRefresh = func() {}
	deploy := filepath.Join(t.TempDir(), "deployments", "model-18100")
	key := filepath.Join(deploy, "api-key")
	writeCacheFile(t, key, "test-key")
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{map[string]any{
			"id": testModel, "state": "loaded", "pi_model": NormalizeLocalPiModel(testPiModel),
			"base_url": "http://127.0.0.1:18100/v1", "api_key_file": key,
		}},
	})
	if err := library.EnsureLoaded(t.Context(), testPiModel); err != nil {
		t.Fatal(err)
	}
	instance := library.LoadedPiModel(testPiModel)
	if instance == nil || len(recordedCalls(fake)) != 0 {
		t.Fatal("disk fast path did not establish load identity")
	}
	writeCacheFile(t, filepath.Join(deploy, "slots", "sessions", "slot.bin"), "x")
	if !library.HasConversationCache(t.Context(), instance) {
		t.Fatal("missing cache in the deployment named by the runtime index")
	}
	fake.write("status.json", status(model(testModel, "loaded")))
	library.Refresh(t.Context())
	if library.LoadedPiModel(testPiModel) != instance {
		t.Fatal("refresh after disk fast path changed load identity")
	}
}

func writeCacheFile(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestConversationCacheFiles(t *testing.T) {
	for _, tc := range []struct {
		path string
		want bool
	}{
		{"conversation-cache/prompt.bcs", true},
		{"conversation-cache/prefix-key.bcs", true},
		{"conversation-cache/conv-123.bin", true},
		{"conversation-cache/conv-123.bin.part", false},
		{"conversation-cache/conv-a.tmp.bin", false},
		{"conversation-cache/conv-a.part.bin", false},
		{"conversation-cache/.tmp42.bcs", false},
		{"conversation-cache/x.bcs.tmp", false},
		{"conversation-cache/static.bin", false},
		{"conversation-cache/empty.bcs", false},
		{"conversation-cache/.pins/conv-a.bin", false},
		{"slots/turn.bin", true},
		{"slots/sessions/s-123.bin", true},
		{"slots/v2/slot1.bin", true},
		{"slots/v2/deeper/slot.bin", false},
		{"slots/prefixes/p-123.bin", false},
		{"slots/prefix.bin", false},
		{"slots/sessions/prefix-abc.bin", false},
		{"slots/sessions/s-123.tmp.bin", false},
		{"slots/.tmp7.bin", false},
		{"slots/slot.json", false},
		{"slots/.pins/pin.bin", false},
		{"slots/pin-dir/xyz.bin", false},
		{"slots/shared-prefix/pinned.bin", false},
		{"splash-cache/saved", true},
		{"splash-cache/state.dat", true},
		{"splash-cache/prefixed-state", true},
		{"splash-cache/prefix.bin", false},
		{"splash-cache/.tmp.state", false},
		{"splash-cache/session.tmp", false},
		{"splash-cache/turn.part", false},
		{"splash-cache/nested/data", false},
		{".pins/pin.bin", false},
		{"pin-dir/saved.bin", false},
		{"shared-prefix/shared.bin", false},
	} {
		t.Run(tc.path, func(t *testing.T) {
			root := t.TempDir()
			tool := &Tool{BaseDirectory: root, StateDirectory: filepath.Join(root, "state")}
			deploy := filepath.Join(root, "deployments", "qwen3-4b-18100")
			record := makeDiskModelRecord(testModel, "loaded", testPiModel, "http://127.0.0.1:18100/v1", "Qwen3-4B-Q4_K_M", deploy)
			record["plan"].(map[string]any)["model"].(map[string]any)["id"] = "Qwen3-4B"
			writeDiskModelRecord(t, tool.StateDirectory, sanitizeModelFilename(testModel)+".json", record)
			lib := New(Options{Tool: tool})
			defer lib.Close()
			instance := &PiModelInstance{id: testModel, piModel: NormalizeLocalPiModel(testPiModel)}
			data := "x"
			if tc.path == "conversation-cache/empty.bcs" {
				data = ""
			}
			writeCacheFile(t, filepath.Join(root, "caches", "another-model", "slots", "session.bin"), "unrelated")
			for _, dir := range []string{deploy, filepath.Join(root, "caches", "qwen3-4b"), filepath.Join(root, "caches", "qwen3-4b-q4-k-m")} {
				path := filepath.Join(dir, tc.path)
				writeCacheFile(t, path, data)
				if got := lib.HasConversationCache(t.Context(), instance); got != tc.want {
					t.Fatalf("HasConversationCache(%s) = %v, want %v", path, got, tc.want)
				}
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

func TestConversationCacheInstalledModelName(t *testing.T) {
	base := t.TempDir()
	tool := &Tool{StateDirectory: filepath.Join(base, "state")}
	deploy := filepath.Join(base, "deployments", "active-18100")
	record := makeDiskModelRecord(testModel, "loaded", testPiModel, "http://127.0.0.1:18100/v1", "served", deploy)
	writeDiskModelRecord(t, tool.StateDirectory, sanitizeModelFilename(testModel)+".json", record)
	writeCacheFile(t, filepath.Join(deploy, "plan.json"), `{"model":{"id":"Example3.5-4B_Q4_K_M"}}`)
	lib := New(Options{Tool: tool})
	defer lib.Close()
	instance := &PiModelInstance{id: testModel}
	writeCacheFile(t, filepath.Join(base, "caches", "example3.5-4b-q4-k-m", "slots", "sessions", "turn.bin"), "x")
	if !lib.HasConversationCache(t.Context(), instance) {
		t.Fatal("missed the port-independent model cache from the installed plan")
	}
}

func TestConversationCacheInstalledModelQuant(t *testing.T) {
	const id = "example-local"
	base := t.TempDir()
	tool := &Tool{StateDirectory: filepath.Join(base, "state")}
	deploy := filepath.Join(base, "deployments", "active-18100")
	record := makeDiskModelRecord(id, "loaded", testPiModel, "http://127.0.0.1:18100/v1", "served", deploy)
	writeDiskModelRecord(t, tool.StateDirectory, sanitizeModelFilename(id)+".json", record)
	lib := New(Options{Tool: tool})
	defer lib.Close()
	instance := &PiModelInstance{id: id}
	writeCacheFile(t, filepath.Join(base, "caches", "example3.5-4b-q5-k-m", "slots", "turn.bin"), "x")
	for _, tc := range []struct {
		plan string
		want bool
	}{
		{`{"model":{"id":"Example3.5-4B","quant":"Q4_K_M"}}`, false},
		{`{"model":{"id":"Example3.5-4B","quant":"Q5_K_M"}}`, true},
		{`{"model":{"model_id":"Example3.5-4B","quant":"Q5_K_M"}}`, true},
	} {
		writeCacheFile(t, filepath.Join(deploy, "plan.json"), tc.plan)
		if got := lib.HasConversationCache(t.Context(), instance); got != tc.want {
			t.Errorf("HasConversationCache with %s = %v, want %v", tc.plan, got, tc.want)
		}
	}
}

func TestConversationCacheExplicitLocations(t *testing.T) {
	for _, tc := range []struct {
		source, setting, path string
	}{
		{"strata-profile.resolved.json", "conversation_cache_disk_dir", "entry.bcs"},
		{"strata-profile.json", "conversation_cache_dir", "conv-id.bin"},
		{"plan.json", "--slot-save-path", "sessions/s-a.bin"},
		{"plan.json", "--cache-dir", "state"},
		{"record", "--slot-save-path", "slot.bin"},
		{"record", "--cache-dir", "conversation"},
		{"deployment.json", "--slot-save-path", "slot.bin"},
		{"embedded", "conversation_cache_dir", "entry.bcs"},
		{"strata-profile.resolved.json", "--conversation-cache-disk-dir", "entry.bcs"},
	} {
		t.Run(tc.source+"/"+tc.setting, func(t *testing.T) {
			base := t.TempDir()
			tool := &Tool{BaseDirectory: base, StateDirectory: filepath.Join(base, "state")}
			deploy := filepath.Join(base, "deployments", "active")
			record := makeDiskModelRecord(testModel, "loaded", testPiModel, "http://127.0.0.1:18100/v1", "Qwen3-4B-Q4_K_M", deploy)
			custom := filepath.Join(deploy, "custom")
			encode := func(doc any) string {
				t.Helper()
				raw, err := json.Marshal(doc)
				if err != nil {
					t.Fatal(err)
				}
				return string(raw)
			}
			service := record["plan"].(map[string]any)["service"].(map[string]any)
			switch tc.source {
			case "plan.json":
				writeCacheFile(t, filepath.Join(deploy, tc.source), encode(map[string]any{"service": map[string]any{"argv": []string{"engine", tc.setting + "=" + custom}}}))
			case "record":
				service["argv"] = []string{"engine", tc.setting, custom}
			case "embedded":
				service["config_files"] = map[string]string{"strata-profile.json": encode(map[string]string{tc.setting: "{deploy_dir}/custom"})}
			case "deployment.json":
				writeCacheFile(t, filepath.Join(deploy, tc.source), encode(map[string]any{"argv": []string{"engine", tc.setting, custom}}))
			default:
				if tc.setting == "--conversation-cache-disk-dir" {
					writeCacheFile(t, filepath.Join(deploy, tc.source), encode(map[string]any{"args": []string{tc.setting, "custom"}}))
				} else {
					writeCacheFile(t, filepath.Join(deploy, tc.source), encode(map[string]string{tc.setting: "custom"}))
				}
			}
			writeDiskModelRecord(t, tool.StateDirectory, sanitizeModelFilename(testModel)+".json", record)
			lib := New(Options{Tool: tool})
			defer lib.Close()
			instance := &PiModelInstance{id: testModel}
			if lib.HasConversationCache(t.Context(), instance) {
				t.Fatal("empty cache was accepted")
			}
			writeCacheFile(t, filepath.Join(custom, tc.path), "x")
			if !lib.HasConversationCache(t.Context(), instance) {
				t.Fatal("explicit cache path was missed")
			}
		})
	}
}

func TestConversationCacheSymlinkedAncestor(t *testing.T) {
	home := filepath.Join(t.TempDir(), "home")
	if err := os.Symlink(t.TempDir(), home); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	base := filepath.Join(home, "localmodels")
	tool := &Tool{BaseDirectory: base, StateDirectory: filepath.Join(base, "state")}
	deploy := filepath.Join(base, "deployments", "active")
	external := filepath.Join(home, "custom")
	record := makeDiskModelRecord(testModel, "loaded", testPiModel, "http://127.0.0.1:18100/v1", "served", deploy)
	record["plan"].(map[string]any)["service"].(map[string]any)["conversation_cache_dir"] = external + string(filepath.Separator)
	writeDiskModelRecord(t, tool.StateDirectory, sanitizeModelFilename(testModel)+".json", record)
	lib := New(Options{Tool: tool})
	defer lib.Close()
	instance := &PiModelInstance{id: testModel}
	for _, path := range []string{
		filepath.Join(deploy, "slots", "sessions", "turn.bin"),
		filepath.Join(base, "caches", "qwen3-4b", "conversation-cache", "turn.bcs"),
		filepath.Join(external, "turn.bcs"),
	} {
		writeCacheFile(t, path, "x")
		if !lib.HasConversationCache(t.Context(), instance) {
			t.Errorf("missed cache beneath symlinked home: %s", path)
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
	indexed := filepath.Join(home, "other", "deployments", "active")
	writeRuntimeIndex(t, tool.StateDirectory, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{map[string]any{"id": "indexed", "api_key_file": filepath.Join(indexed, "api-key")}},
	})
	writeCacheFile(t, filepath.Join(indexed, "slots", "turn.bin"), "x")
	if !lib.HasConversationCache(t.Context(), &PiModelInstance{id: "indexed"}) {
		t.Fatal("missed runtime-index deployment beneath symlinked home")
	}
}

func TestConversationCacheRejectsExplicitPinDirectories(t *testing.T) {
	base := t.TempDir()
	tool := &Tool{BaseDirectory: base, StateDirectory: filepath.Join(base, "state")}
	deploy := filepath.Join(base, "deploy")
	record := makeDiskModelRecord(testModel, "loaded", testPiModel, "http://127.0.0.1:18100/v1", "served", deploy)
	service := record["plan"].(map[string]any)["service"].(map[string]any)
	lib := New(Options{Tool: tool})
	defer lib.Close()
	instance := &PiModelInstance{id: testModel}
	for _, pin := range []string{".pins", "pin-dir", "shared-prefix", "prefixes"} {
		for _, dir := range []string{filepath.Join(deploy, pin, "custom"), filepath.Join(t.TempDir(), pin)} {
			service["conversation_cache_dir"] = dir
			writeDiskModelRecord(t, tool.StateDirectory, sanitizeModelFilename(testModel)+".json", record)
			writeCacheFile(t, filepath.Join(dir, "turn.bcs"), "x")
			if lib.HasConversationCache(t.Context(), instance) {
				t.Errorf("counted a static pin at %s", dir)
			}
		}
	}
}

func TestConversationCacheRejectsSymlinksAndTraversal(t *testing.T) {
	root := t.TempDir()
	deploy := filepath.Join(root, "deploy")
	tool := &Tool{BaseDirectory: root, StateDirectory: filepath.Join(root, "state")}
	lib := New(Options{Tool: tool})
	defer lib.Close()
	instance := &PiModelInstance{id: testModel}
	record := makeDiskModelRecord(testModel, "loaded", testPiModel, "http://127.0.0.1:18100/v1", "Qwen3-4B-Q4_K_M", deploy)
	external := filepath.Join(t.TempDir(), "custom")
	record["plan"].(map[string]any)["service"].(map[string]any)["conversation_cache_dir"] = external
	writeDiskModelRecord(t, tool.StateDirectory, sanitizeModelFilename(testModel)+".json", record)
	target := filepath.Join(root, "outside", "turn.bin")
	writeCacheFile(t, target, "x")
	writeCacheFile(t, filepath.Join(deploy, "strata-profile.json"), `{"conversation_cache_dir":"../outside"}`)
	writeCacheFile(t, filepath.Join(root, "outside", "conv-a.bin"), "x")
	writeCacheFile(t, filepath.Join(root, "outside", "conversation-cache", "turn.bcs"), "x")
	writeCacheFile(t, filepath.Join(root, "outside", "plan.json"), `{"argv":["--cache-dir","custom"]}`)
	writeCacheFile(t, filepath.Join(deploy, "custom", "state"), "x")
	slots := filepath.Join(deploy, "slots")
	if err := os.MkdirAll(slots, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "caches", "qwen3-4b-q4-k-m"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{
		{filepath.Dir(target), external},
		{filepath.Dir(target), filepath.Join(root, "caches", "qwen3-4b")},
		{filepath.Dir(target), filepath.Join(root, "caches", "qwen3-4b-q4-k-m", "conversation-cache")},
		{target, filepath.Join(slots, "slot.bin")},
		{filepath.Dir(target), filepath.Join(slots, "sessions")},
		{filepath.Dir(target), filepath.Join(deploy, "splash-cache")},
		{filepath.Join(root, "outside", "plan.json"), filepath.Join(deploy, "plan.json")},
	} {
		if err := os.Symlink(pair[0], pair[1]); err != nil {
			t.Skipf("symlinks unavailable: %v", err)
		}
	}
	if lib.HasConversationCache(t.Context(), instance) {
		t.Fatal("symlinks or path traversal counted as a conversation cache")
	}
}

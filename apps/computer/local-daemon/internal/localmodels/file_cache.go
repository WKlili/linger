package localmodels

import (
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
)

const maxStatValidatedFileCacheEntries = 64

type statValidatedFileEntry[T any] struct {
	info  os.FileInfo
	value T
}

// statValidatedFileCache caches parsed config files keyed by cleaned path and
// validated against file metadata (size, mode, mtime, and on Unix file
// identity, uid/gid, link count, and ctime) plus an invalidation generation so
// concurrent reads cannot write back stale data after an invalidation.
type statValidatedFileCache[T any] struct {
	mu              sync.RWMutex
	entries         map[string]statValidatedFileEntry[T]
	invalidationGen uint64
	loads           atomic.Int64
}

func sameStatInfo(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	if a.Size() != b.Size() || a.Mode() != b.Mode() || !a.ModTime().Equal(b.ModTime()) {
		return false
	}
	if runtime.GOOS != "windows" && !os.SameFile(a, b) {
		return false
	}
	return samePlatformStatInfo(a, b)
}

func (c *statValidatedFileCache[T]) snapshotGen() uint64 {
	c.mu.RLock()
	gen := c.invalidationGen
	c.mu.RUnlock()
	return gen
}

func (c *statValidatedFileCache[T]) get(path string, info os.FileInfo) (T, bool) {
	c.mu.RLock()
	entry, ok := c.entries[path]
	c.mu.RUnlock()
	if !ok || !sameStatInfo(entry.info, info) {
		var zero T
		return zero, false
	}
	return entry.value, true
}

func (c *statValidatedFileCache[T]) setIfGen(path string, info os.FileInfo, value T, expectedGen uint64) {
	c.mu.Lock()
	if c.invalidationGen != expectedGen {
		c.mu.Unlock()
		return
	}
	if c.entries == nil {
		c.entries = make(map[string]statValidatedFileEntry[T])
	} else if len(c.entries) >= maxStatValidatedFileCacheEntries {
		if _, exists := c.entries[path]; !exists {
			clear(c.entries)
		}
	}
	c.entries[path] = statValidatedFileEntry[T]{
		info:  info,
		value: value,
	}
	c.mu.Unlock()
}

func (c *statValidatedFileCache[T]) invalidate(path string) {
	c.mu.Lock()
	c.invalidationGen++
	delete(c.entries, path)
	c.mu.Unlock()
}

var (
	byokCredentialsCache statValidatedFileCache[ByokCredentials]
	overlayFileCache     statValidatedFileCache[*OverlayState]
	managedPiModelsCache statValidatedFileCache[map[string]piProviderEntry]
)

func invalidateModelSourceFileCaches(stateDir string) {
	if stateDir == "" {
		return
	}
	byokCredentialsCache.invalidate(filepath.Join(stateDir, byokCredentialsFileName))
	overlayFileCache.invalidate(filepath.Join(stateDir, "model-source.json"))
	if piDir := ManagedPiDir(stateDir); piDir != "" {
		managedPiModelsCache.invalidate(filepath.Join(piDir, "models.json"))
	}
}

func cloneOverlayState(in *OverlayState) *OverlayState {
	if in == nil {
		return nil
	}
	copied := *in
	if in.Environment != nil {
		copied.Environment = maps.Clone(in.Environment)
	}
	if in.RuntimePaths != nil {
		copied.RuntimePaths = maps.Clone(in.RuntimePaths)
	}
	return &copied
}

func clonePiModelCompat(in *piModelCompat) *piModelCompat {
	if in == nil {
		return nil
	}
	copied := *in
	if in.SupportsDeveloperRole != nil {
		v := *in.SupportsDeveloperRole
		copied.SupportsDeveloperRole = &v
	}
	if in.SupportsReasoningEffort != nil {
		v := *in.SupportsReasoningEffort
		copied.SupportsReasoningEffort = &v
	}
	if in.SupportsStore != nil {
		v := *in.SupportsStore
		copied.SupportsStore = &v
	}
	if in.SendSessionAffinityHeaders != nil {
		v := *in.SendSessionAffinityHeaders
		copied.SendSessionAffinityHeaders = &v
	}
	return &copied
}

func clonePiProviders(in map[string]piProviderEntry) map[string]piProviderEntry {
	if in == nil {
		return nil
	}
	out := make(map[string]piProviderEntry, len(in))
	for id, entry := range in {
		copied := entry
		if entry.Headers != nil {
			copied.Headers = maps.Clone(entry.Headers)
		}
		if entry.Models != nil {
			models := make([]piModelEntry, len(entry.Models))
			for i, m := range entry.Models {
				mc := m
				if m.Input != nil {
					mc.Input = slices.Clone(m.Input)
				}
				if m.ThinkingLevelMap != nil {
					lm := make(map[string]*string, len(m.ThinkingLevelMap))
					for k, v := range m.ThinkingLevelMap {
						if v != nil {
							sv := *v
							lm[k] = &sv
						} else {
							lm[k] = nil
						}
					}
					mc.ThinkingLevelMap = lm
				}
				mc.Compat = clonePiModelCompat(m.Compat)
				models[i] = mc
			}
			copied.Models = models
		}
		out[id] = copied
	}
	return out
}

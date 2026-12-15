package daemon

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	coldCacheRotatePromptTokens = 6144
	coldCacheRotationTTL        = 10 * time.Minute
	maxColdCacheRotations       = 256
)

type localModelSessionCache interface {
	LoadedPiModel(piModel string) *localmodels.PiModelInstance
	HasConversationCache(context.Context, *localmodels.PiModelInstance) bool
}

type piSessionCache struct {
	mu      sync.Mutex
	warm    map[string]*warmPiSessions
	rotated map[provider.PreviousSession]time.Time
}

type warmPiSessions struct {
	instance *localmodels.PiModelInstance
	sessions map[string]bool
}

// inspectPiSessionCache runs outside admissionMu. The callback captures this
// load's session set so a late completion cannot warm a replacement engine.
func (d *Daemon) inspectPiSessionCache(ctx context.Context, spec provider.OperationSpec) (func(string), int) {
	if spec.OperationKind != "run.start" || spec.Provider != "pi" {
		return nil, 0
	}
	model := localmodels.NormalizeLocalPiModel(spec.Model)
	library, ok := d.localModels.(localModelSessionCache)
	if !ok || !strings.HasPrefix(model, "localmodels-lib-") {
		return nil, 0
	}
	instance := library.LoadedPiModel(model)
	if instance == nil {
		return nil, 0
	}
	cache := &d.piSessionCache
	cache.mu.Lock()
	if cache.warm == nil {
		cache.warm = make(map[string]*warmPiSessions)
	}
	warm := cache.warm[model]
	if warm == nil || warm.instance != instance {
		warm = &warmPiSessions{instance: instance, sessions: make(map[string]bool)}
		cache.warm[model] = warm
	}
	resume, create := spec.ResumeSessionID, spec.CreateProviderSessionID
	cached := warm.sessions[resume]
	cache.mu.Unlock()
	markWarm := func(sessionID string) {
		cache.mu.Lock()
		defer cache.mu.Unlock()
		for _, id := range []string{resume, create, sessionID} {
			if id != "" {
				warm.sessions[id] = true
			}
		}
	}
	if resume == "" || spec.ResumeAfterYield || cached || library.HasConversationCache(ctx, instance) {
		return markWarm, 0
	}
	home, err := localworkspace.RuntimeHomePath(d.executor.RuntimeHomeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID, ScopeID: spec.ScopeID, ProviderType: spec.Provider,
	})
	if err != nil {
		return markWarm, 0
	}
	tokens, valid := native.EstimatePiResumeTokens(ctx, spec.Prompt, native.RunSpec{
		RuntimeHome: home, Dir: spec.WorkingDirectory, ResumeID: resume,
		SystemPrompt: spec.SystemPrompt, ContextWindow: spec.ContextWindow, DisableMicroPrefix: d.executor.DisableMicroPrefix,
	})
	if !valid {
		return markWarm, 0
	}
	return markWarm, tokens
}

func (d *Daemon) recordColdCacheRotatedSession(sessionID string) {
	cache := &d.piSessionCache
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.rotated == nil {
		cache.rotated = make(map[provider.PreviousSession]time.Time)
	}
	now := time.Now()
	var oldest provider.PreviousSession
	for key, expires := range cache.rotated {
		if !expires.After(now) {
			delete(cache.rotated, key)
		} else if oldest.SessionID == "" || expires.Before(cache.rotated[oldest]) {
			oldest = key
		}
	}
	key := provider.PreviousSession{ProviderType: "pi", SessionID: sessionID}
	if _, exists := cache.rotated[key]; !exists && len(cache.rotated) >= maxColdCacheRotations {
		delete(cache.rotated, oldest)
	}
	cache.rotated[key] = now.Add(coldCacheRotationTTL)
}

func (d *Daemon) consumeColdCacheRotatedSession(providerType, sessionID string) bool {
	cache := &d.piSessionCache
	cache.mu.Lock()
	defer cache.mu.Unlock()
	key := provider.PreviousSession{ProviderType: providerType, SessionID: sessionID}
	expires := cache.rotated[key]
	delete(cache.rotated, key)
	return expires.After(time.Now())
}

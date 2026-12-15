package app

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	localModelTelemetryKeepaliveInterval = 15 * time.Second
	maxLocalModelTelemetrySSELineBytes   = 2 << 20
	localModelTelemetryNameCacheTTL      = 30 * time.Second
	localModelTelemetryNameMissTTL       = 10 * time.Second
	localModelTelemetryNameCacheMaxSize  = 512
	localModelTelemetryNameLookupTimeout = 500 * time.Millisecond
	maxLocalModelTelemetryEnrichLookups  = 32
)

var localModelTelemetryErrorMessages = map[httpapi.LocalModelTelemetryErrorCode]string{
	httpapi.LocalModelTelemetryErrorCodeLocalComputerOffline: "Local Computer is offline",
	httpapi.LocalModelTelemetryErrorCodeUnsupported:          "This Local Computer does not support live local model telemetry",
	httpapi.LocalModelTelemetryErrorCodeUnavailable:          "Local model telemetry is temporarily unavailable",
	httpapi.LocalModelTelemetryErrorCodeTimeout:              "Local Computer did not emit a local model telemetry snapshot in time",
	httpapi.LocalModelTelemetryErrorCodeForbidden:            "Only the Computer's owner can read live local model telemetry",
}

var localModelTelemetryErrorStatuses = map[httpapi.LocalModelTelemetryErrorCode]int{
	httpapi.LocalModelTelemetryErrorCodeLocalComputerOffline: http.StatusServiceUnavailable,
	httpapi.LocalModelTelemetryErrorCodeUnsupported:          http.StatusConflict,
	httpapi.LocalModelTelemetryErrorCodeUnavailable:          http.StatusServiceUnavailable,
	httpapi.LocalModelTelemetryErrorCodeTimeout:              http.StatusGatewayTimeout,
	httpapi.LocalModelTelemetryErrorCodeForbidden:            http.StatusForbidden,
}

type localModelTelemetryNameLookup interface {
	LookupAgentName(ctx context.Context, tenantID, agentID string) (string, error)
	LookupRoomName(ctx context.Context, tenantID, viewerID, roomID string) (string, error)
}

type cachedTelemetryName struct {
	name      string
	expiresAt time.Time
}

type localModelTelemetryNameCache struct {
	mu     sync.Mutex
	agents map[string]cachedTelemetryName
	rooms  map[string]cachedTelemetryName
}

func (c *localModelTelemetryNameCache) getAgent(key string, now time.Time) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.agents == nil {
		return "", false
	}
	entry, ok := c.agents[key]
	if !ok || now.After(entry.expiresAt) {
		return "", false
	}
	return entry.name, true
}

func (c *localModelTelemetryNameCache) putAgent(key, name string, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.agents == nil || len(c.agents) >= localModelTelemetryNameCacheMaxSize {
		c.agents = make(map[string]cachedTelemetryName)
	}
	ttl := localModelTelemetryNameCacheTTL
	if name == "" {
		ttl = localModelTelemetryNameMissTTL
	}
	c.agents[key] = cachedTelemetryName{name: name, expiresAt: now.Add(ttl)}
}

func (c *localModelTelemetryNameCache) getRoom(key string, now time.Time) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.rooms == nil {
		return "", false
	}
	entry, ok := c.rooms[key]
	if !ok || now.After(entry.expiresAt) {
		return "", false
	}
	return entry.name, true
}

func (c *localModelTelemetryNameCache) putRoom(key, name string, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.rooms == nil || len(c.rooms) >= localModelTelemetryNameCacheMaxSize {
		c.rooms = make(map[string]cachedTelemetryName)
	}
	ttl := localModelTelemetryNameCacheTTL
	if name == "" {
		ttl = localModelTelemetryNameMissTTL
	}
	c.rooms[key] = cachedTelemetryName{name: name, expiresAt: now.Add(ttl)}
}

type upstreamTelemetrySSEFrame struct {
	event string
	data  string
}

func (a *App) localModelTelemetryManagement() roomagent.SystemTelemetryManagement {
	if a.localModelTelemetry != nil {
		return a.localModelTelemetry
	}
	if management, ok := a.localComputers.(roomagent.SystemTelemetryManagement); ok {
		return management
	}
	return nil
}

func (a *App) writeLocalModelTelemetryCode(c *gin.Context, code httpapi.LocalModelTelemetryErrorCode) {
	status, found := localModelTelemetryErrorStatuses[code]
	if !found {
		status = http.StatusServiceUnavailable
	}
	a.writeError(c, status, string(code), localModelTelemetryErrorMessages[code])
}

func (a *App) writeLocalModelTelemetryGatewayError(c *gin.Context, computerID string, err error) {
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeLocalComputerOffline)
	case errors.Is(err, roomagent.ErrLocalModelTelemetryUnsupported):
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeUnsupported)
	case errors.Is(err, roomagent.ErrLocalModelTelemetryTimeout):
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeTimeout)
	case errors.Is(err, roomagent.ErrLocalModelTelemetryUnavailable):
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeUnavailable)
	default:
		if a.logger != nil {
			a.logger.Error("local_model_telemetry.proxy_failed", "computer_id", computerID, "error", err)
		}
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeUnavailable)
	}
}

func (a *App) authorizeLocalModelTelemetry(c *gin.Context) (agentruntimestate.LocalComputer, roomagent.SystemTelemetryManagement, bool) {
	reader := a.localModelsReader()
	if reader == nil {
		if _, ok := a.spaceHuman(c, c.Param("tenantId")); !ok {
			return agentruntimestate.LocalComputer{}, nil, false
		}
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeUnavailable)
		return agentruntimestate.LocalComputer{}, nil, false
	}
	return a.authorizeLocalModelTelemetryWithLookup(c, reader.GetLocalComputer)
}

func (a *App) authorizeLocalModelTelemetryWithLookup(
	c *gin.Context,
	lookup func(ctx context.Context, computerID string) (agentruntimestate.LocalComputer, error),
) (agentruntimestate.LocalComputer, roomagent.SystemTelemetryManagement, bool) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return agentruntimestate.LocalComputer{}, nil, false
	}
	computer, err := lookup(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && computer.Owner.TenantID != tenantID:
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, nil, false
	case err != nil:
		a.internalError(c, "read Local Computer for local model telemetry", err)
		return agentruntimestate.LocalComputer{}, nil, false
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeForbidden)
		return agentruntimestate.LocalComputer{}, nil, false
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeLocalComputerOffline)
		return agentruntimestate.LocalComputer{}, nil, false
	}
	management := a.localModelTelemetryManagement()
	if management == nil {
		a.writeLocalModelTelemetryCode(c, httpapi.LocalModelTelemetryErrorCodeUnavailable)
		return agentruntimestate.LocalComputer{}, nil, false
	}
	return computer, management, true
}

// getLocalComputerLocalModelTelemetry returns one live local model telemetry
// snapshot for an owned online Local Computer.
func (a *App) getLocalComputerLocalModelTelemetry(c *gin.Context) {
	computer, management, ok := a.authorizeLocalModelTelemetry(c)
	if !ok {
		return
	}
	envelope, err := management.GetLocalComputerLocalModelTelemetry(c.Request.Context(), roomagent.SystemTelemetryTarget{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
	})
	if err != nil {
		a.writeLocalModelTelemetryGatewayError(c, computer.ComputerID, err)
		return
	}
	view, err := a.projectLocalModelTelemetryView(c.Request.Context(), computer, *envelope, time.Now())
	if err != nil {
		a.internalError(c, "project local model telemetry", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

// streamLocalComputerLocalModelTelemetry relays live local model telemetry
// frames over Server-Sent Events for an owned online Local Computer.
func (a *App) streamLocalComputerLocalModelTelemetry(c *gin.Context) {
	computer, management, ok := a.authorizeLocalModelTelemetry(c)
	if !ok {
		return
	}
	a.serveLocalModelTelemetryStream(c, computer, management)
}

func (a *App) serveLocalModelTelemetryStream(
	c *gin.Context,
	computer agentruntimestate.LocalComputer,
	management roomagent.SystemTelemetryManagement,
) {
	principal := currentPrincipal(c)
	streamCtx, cancelStream := context.WithCancel(c.Request.Context())
	defer cancelStream()
	if a.streamsDone != nil {
		go func() {
			select {
			case <-a.streamsDone.Done():
				cancelStream()
			case <-streamCtx.Done():
			}
		}()
	}

	upstream, err := management.StreamLocalComputerLocalModelTelemetry(streamCtx, roomagent.SystemTelemetryTarget{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
	})
	if err != nil {
		a.writeLocalModelTelemetryGatewayError(c, computer.ComputerID, err)
		return
	}
	stopClose := context.AfterFunc(streamCtx, func() { _ = upstream.Body.Close() })
	defer func() {
		stopClose()
		_ = upstream.Body.Close()
	}()

	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache, no-transform")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)
	c.Writer.Flush()

	response := http.NewResponseController(c.Writer)
	defer func() { _ = response.SetWriteDeadline(time.Time{}) }()

	frames := make(chan upstreamTelemetrySSEFrame, 4)
	go readUpstreamTelemetrySSEFrames(streamCtx, upstream.Body, frames)

	keepaliveInterval := localModelTelemetryKeepaliveInterval
	if a.cfg.SSEHeartbeatInterval > 0 && a.cfg.SSEHeartbeatInterval < keepaliveInterval {
		keepaliveInterval = a.cfg.SSEHeartbeatInterval
	}
	keepalive := time.NewTicker(keepaliveInterval)
	defer keepalive.Stop()

	var expiryC <-chan time.Time
	var expiry *time.Timer
	if !principal.Session.ExpiresAt.Time.IsZero() {
		expiry = time.NewTimer(max(time.Millisecond, time.Until(principal.Session.ExpiresAt.Time)))
		defer expiry.Stop()
		expiryC = expiry.C
	}

	writeSSE := func(eventName string, payload []byte) bool {
		_ = response.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if _, writeErr := fmt.Fprintf(c.Writer, "event: %s\ndata: %s\n\n", eventName, payload); writeErr != nil {
			return false
		}
		c.Writer.Flush()
		return streamCtx.Err() == nil
	}

	for {
		select {
		case <-streamCtx.Done():
			return
		case frame, open := <-frames:
			if !open {
				return
			}
			switch frame.event {
			case "telemetry.snapshot":
				var envelope nodeservicesinternal.LocalModelTelemetryEnvelope
				if unmarshalErr := json.Unmarshal([]byte(frame.data), &envelope); unmarshalErr != nil {
					if a.logger != nil {
						a.logger.Warn("local_model_telemetry.stream_decode_failed", "computer_id", computer.ComputerID, "error", unmarshalErr)
					}
					continue
				}
				view, projErr := a.projectLocalModelTelemetryView(streamCtx, computer, envelope, time.Now())
				if projErr != nil {
					continue
				}
				encoded, marshalErr := json.Marshal(view)
				if marshalErr != nil {
					continue
				}
				if !writeSSE("telemetry.snapshot", encoded) {
					return
				}
			case "telemetry.status":
				if !writeSSE("telemetry.status", []byte(frame.data)) {
					return
				}
			}
		case <-keepalive.C:
			if len(principal.Token) > 0 && !a.ensureStreamSession(c, c.Writer, principal.Token) {
				return
			}
			_ = response.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if _, writeErr := io.WriteString(c.Writer, ": keepalive\n\n"); writeErr != nil {
				return
			}
			c.Writer.Flush()
		case <-expiryC:
			if expiry != nil && len(principal.Token) > 0 && !a.resetStreamSessionExpiry(c, c.Writer, principal.Token, expiry) {
				return
			}
		}
	}
}

func (a *App) projectLocalModelTelemetryView(
	ctx context.Context,
	computer agentruntimestate.LocalComputer,
	envelope nodeservicesinternal.LocalModelTelemetryEnvelope,
	now time.Time,
) (httpapi.LocalModelTelemetryView, error) {
	rawSnapshot, err := json.Marshal(envelope.Snapshot)
	if err != nil {
		return httpapi.LocalModelTelemetryView{}, fmt.Errorf("marshal internal telemetry snapshot: %w", err)
	}
	var snapshot httpapi.LocalModelTelemetrySnapshot
	if err := json.Unmarshal(rawSnapshot, &snapshot); err != nil {
		return httpapi.LocalModelTelemetryView{}, fmt.Errorf("unmarshal public telemetry snapshot: %w", err)
	}
	if snapshot.LoadedModels == nil {
		snapshot.LoadedModels = []httpapi.LocalModelTelemetryLoadedModel{}
	}
	if snapshot.RecentRequests == nil {
		snapshot.RecentRequests = []httpapi.LocalModelTelemetryRecentRequest{}
	}

	var effectiveLastSeen *time.Time
	pickNewer := func(candidate *time.Time, clampToNow bool) {
		if candidate == nil || candidate.IsZero() {
			return
		}
		ts := candidate.UTC()
		if clampToNow && ts.After(now) {
			ts = now.UTC()
		}
		if effectiveLastSeen == nil || ts.After(*effectiveLastSeen) {
			effectiveLastSeen = &ts
		}
	}
	pickNewer(computer.LastSeenAt, false)
	if !envelope.ObservedAt.IsZero() {
		obs := envelope.ObservedAt.UTC()
		pickNewer(&obs, true)
	}
	pickNewer(snapshot.Computer.LastSeenAt, true)

	status := httpapi.LocalModelTelemetryComputerOffline
	if localComputerOnline(computer.Status, effectiveLastSeen, now) {
		status = httpapi.LocalModelTelemetryComputerOnline
	}
	name := strings.TrimSpace(computer.DisplayName)
	if name == "" {
		name = strings.TrimSpace(snapshot.Computer.Name)
	}
	osName := strings.TrimSpace(snapshot.Computer.Os)
	if osName == "" {
		osName = strings.TrimSpace(computer.Platform)
	}

	authoritativeComputer := httpapi.LocalModelTelemetryComputer{
		Id:         computer.ComputerID,
		Name:       name,
		Os:         osName,
		Arch:       snapshot.Computer.Arch,
		Status:     status,
		LastSeenAt: effectiveLastSeen,
	}
	snapshot.Computer = authoritativeComputer

	a.enrichLocalModelTelemetryRequestNames(
		ctx,
		computer.Owner.TenantID,
		computer.Owner.OwnerActorID,
		snapshot.RecentRequests,
		now,
	)

	return httpapi.LocalModelTelemetryView{
		Computer:      authoritativeComputer,
		ViewerIsOwner: true,
		Revision:      envelope.Revision,
		ObservedAt:    envelope.ObservedAt.UTC(),
		Snapshot:      snapshot,
	}, nil
}

func (a *App) localModelTelemetryNames() localModelTelemetryNameLookup {
	if a.telemetryNameLookup != nil {
		return a.telemetryNameLookup
	}
	if a.agentRuntimeState != nil {
		return a.agentRuntimeState
	}
	return nil
}

func (a *App) enrichLocalModelTelemetryRequestNames(
	ctx context.Context,
	tenantID string,
	viewerID string,
	rows []httpapi.LocalModelTelemetryRecentRequest,
	now time.Time,
) {
	if len(rows) == 0 {
		return
	}
	lookup := a.localModelTelemetryNames()
	if lookup == nil {
		// Fail closed on room attribution when membership cannot be verified.
		for i := range rows {
			rows[i].RoomId = nil
			rows[i].RoomName = nil
		}
		return
	}

	agentNames := make(map[string]string)
	roomNames := make(map[string]string)
	lookups := 0

	for i := range rows {
		row := &rows[i]
		if row.AgentId != nil && (row.AgentName == nil || *row.AgentName == "") {
			agentID := strings.TrimSpace(*row.AgentId)
			if agentID != "" {
				name, resolved := agentNames[agentID]
				if !resolved {
					name = a.resolveTelemetryAgentName(ctx, lookup, tenantID, agentID, now, &lookups)
					agentNames[agentID] = name
				}
				if name != "" {
					copied := name
					row.AgentName = &copied
				}
			}
		}
		if row.RoomId != nil {
			roomID := strings.TrimSpace(*row.RoomId)
			if roomID == "" || strings.TrimSpace(viewerID) == "" {
				row.RoomId = nil
				row.RoomName = nil
				continue
			}
			name, resolved := roomNames[roomID]
			if !resolved {
				name = a.resolveTelemetryRoomName(ctx, lookup, tenantID, viewerID, roomID, now, &lookups)
				roomNames[roomID] = name
			}
			if name != "" {
				copied := name
				row.RoomName = &copied
			} else {
				// Viewer is not an active member (or lookup failed); redact both ID and name.
				row.RoomId = nil
				row.RoomName = nil
			}
		}
	}
}

func (a *App) resolveTelemetryAgentName(
	ctx context.Context,
	lookup localModelTelemetryNameLookup,
	tenantID, agentID string,
	now time.Time,
	lookups *int,
) string {
	cacheKey := tenantID + "\x00" + agentID
	if cached, hit := a.telemetryNames.getAgent(cacheKey, now); hit {
		return cached
	}
	if *lookups >= maxLocalModelTelemetryEnrichLookups {
		return ""
	}
	*lookups++

	lookupCtx, cancel := context.WithTimeout(ctx, localModelTelemetryNameLookupTimeout)
	defer cancel()

	name, err := lookup.LookupAgentName(lookupCtx, tenantID, agentID)
	if err != nil {
		// Fail-open on transient lookup errors without caching a false negative forever.
		return ""
	}
	name = strings.TrimSpace(name)
	a.telemetryNames.putAgent(cacheKey, name, now)
	return name
}

func (a *App) resolveTelemetryRoomName(
	ctx context.Context,
	lookup localModelTelemetryNameLookup,
	tenantID, viewerID, roomID string,
	now time.Time,
	lookups *int,
) string {
	cacheKey := tenantID + "\x00" + viewerID + "\x00" + roomID
	if cached, hit := a.telemetryNames.getRoom(cacheKey, now); hit {
		return cached
	}
	if *lookups >= maxLocalModelTelemetryEnrichLookups {
		return ""
	}
	*lookups++

	lookupCtx, cancel := context.WithTimeout(ctx, localModelTelemetryNameLookupTimeout)
	defer cancel()

	name, err := lookup.LookupRoomName(lookupCtx, tenantID, viewerID, roomID)
	if err != nil {
		return ""
	}
	name = strings.TrimSpace(name)
	a.telemetryNames.putRoom(cacheKey, name, now)
	return name
}

func readUpstreamTelemetrySSEFrames(ctx context.Context, body io.Reader, out chan<- upstreamTelemetrySSEFrame) {
	defer close(out)
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64*1024), maxLocalModelTelemetrySSELineBytes)
	var eventName string
	var dataLines []string
	flush := func() bool {
		if len(dataLines) == 0 {
			eventName = ""
			return true
		}
		name := eventName
		if name == "" {
			name = "message"
		}
		frame := upstreamTelemetrySSEFrame{
			event: name,
			data:  strings.Join(dataLines, "\n"),
		}
		eventName = ""
		dataLines = dataLines[:0]
		select {
		case out <- frame:
			return true
		case <-ctx.Done():
			return false
		}
	}
	for scanner.Scan() {
		line := strings.TrimSuffix(scanner.Text(), "\r")
		if line == "" {
			if !flush() {
				return
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if value, ok := strings.CutPrefix(line, "event:"); ok {
			eventName = strings.TrimSpace(value)
		} else if value, ok := strings.CutPrefix(line, "data:"); ok {
			dataLines = append(dataLines, strings.TrimPrefix(value, " "))
		}
	}
	flush()
}

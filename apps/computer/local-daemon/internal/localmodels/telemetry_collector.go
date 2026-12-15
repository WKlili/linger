package localmodels

import (
	"context"
	"encoding/json"
	"math"
	"runtime"
	"strconv"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Runner telemetry status and reason codes matching contracts/runner-gateway.
const (
	TelemetryStatusOk            = "ok"
	TelemetryStatusUnsupported   = "unsupported"
	TelemetryStatusUnavailable   = "unavailable"
	CodeTelemetryUnsupported     = "TELEMETRY_UNSUPPORTED"
	CodeTelemetryCollectorFailed = "COLLECTOR_FAILED"
	CodeTelemetryEngineUnreach   = "ENGINE_UNREACHABLE"
)

const (
	minTelemetryLeaseTTL     = 1 * time.Second
	maxTelemetryLeaseTTL     = 120 * time.Second
	defaultTelemetryLeaseTTL = 30 * time.Second
	minTelemetryInterval     = 500 * time.Millisecond
	maxTelemetryInterval     = 10 * time.Second
	defaultTelemetryInterval = 1 * time.Second
	telemetryHistoryCapacity = 60
)

// TelemetryUpdate is one status or snapshot frame produced by TelemetryCollector.
type TelemetryUpdate struct {
	Status   string
	Snapshot *wire.LocalModelTelemetrySnapshot
	Reason   *wire.SystemTelemetryUnavailableReason
}

// TelemetryOptions configures a zero-Python on-demand TelemetryCollector.
type TelemetryOptions struct {
	ComputerID   string
	ComputerName string
	Library      *Library
	Speech       *SpeechLibrary
	Tts          *TtsLibrary
	Publish      func(TelemetryUpdate)
	Scrape       func(context.Context) (EngineTelemetrySnapshot, error)
	Hardware     HardwareSampler
	Now          func() time.Time
}

type telemetryHistoryRing struct {
	decodeTokS    []*float64
	prefillTokS   []*float64
	gpuUtilPct    []*float64
	vramUsedBytes []*float64
	gpuTempC      []*float64
	gpuPowerW     []*float64
	pcieRxMbS     []*float64
	cpuUtilPct    []*float64
	diskReadMbS   []*float64
	ramUsedBytes  []*float64
}

func (r *telemetryHistoryRing) push(
	decodeTokS, prefillTokS, gpuUtilPct, vramUsedBytes, gpuTempC, gpuPowerW, pcieRxMbS, cpuUtilPct, diskReadMbS, ramUsedBytes *float64,
) {
	r.decodeTokS = appendRingSample(r.decodeTokS, decodeTokS)
	r.prefillTokS = appendRingSample(r.prefillTokS, prefillTokS)
	r.gpuUtilPct = appendRingSample(r.gpuUtilPct, gpuUtilPct)
	r.vramUsedBytes = appendRingSample(r.vramUsedBytes, vramUsedBytes)
	r.gpuTempC = appendRingSample(r.gpuTempC, gpuTempC)
	r.gpuPowerW = appendRingSample(r.gpuPowerW, gpuPowerW)
	r.pcieRxMbS = appendRingSample(r.pcieRxMbS, pcieRxMbS)
	r.cpuUtilPct = appendRingSample(r.cpuUtilPct, cpuUtilPct)
	r.diskReadMbS = appendRingSample(r.diskReadMbS, diskReadMbS)
	r.ramUsedBytes = appendRingSample(r.ramUsedBytes, ramUsedBytes)
}

func appendRingSample(series []*float64, value *float64) []*float64 {
	var copied *float64
	if value != nil && !math.IsNaN(*value) && !math.IsInf(*value, 0) {
		v := *value
		copied = &v
	}
	series = append(series, copied)
	if len(series) > telemetryHistoryCapacity {
		series = series[len(series)-telemetryHistoryCapacity:]
	}
	return series
}

func encodeNullableFloatSeries(series []*float64) []json.RawMessage {
	if len(series) == 0 {
		return []json.RawMessage{}
	}
	start := 0
	if len(series) > telemetryHistoryCapacity {
		start = len(series) - telemetryHistoryCapacity
	}
	sliced := series[start:]
	out := make([]json.RawMessage, len(sliced))
	for i, val := range sliced {
		if val == nil || math.IsNaN(*val) || math.IsInf(*val, 0) {
			out[i] = json.RawMessage("null")
			continue
		}
		out[i] = json.RawMessage(strconv.FormatFloat(*val, 'f', -1, 64))
	}
	return out
}

func ringToWireHistory(r *telemetryHistoryRing) wire.LocalModelTelemetryHistory {
	return wire.LocalModelTelemetryHistory{
		DecodeTokS:    encodeNullableFloatSeries(r.decodeTokS),
		PrefillTokS:   encodeNullableFloatSeries(r.prefillTokS),
		GpuUtilPct:    encodeNullableFloatSeries(r.gpuUtilPct),
		VramUsedBytes: encodeNullableFloatSeries(r.vramUsedBytes),
		GpuTempC:      encodeNullableFloatSeries(r.gpuTempC),
		GpuPowerW:     encodeNullableFloatSeries(r.gpuPowerW),
		PcieRxMbS:     encodeNullableFloatSeries(r.pcieRxMbS),
		CpuUtilPct:    encodeNullableFloatSeries(r.cpuUtilPct),
		DiskReadMbS:   encodeNullableFloatSeries(r.diskReadMbS),
		RamUsedBytes:  encodeNullableFloatSeries(r.ramUsedBytes),
	}
}

// TelemetryCollector runs a zero-Python 1 Hz telemetry loop strictly while a
// viewer lease is active (0 Hz when idle).
type TelemetryCollector struct {
	computerID   string
	computerName string
	library      *Library
	speech       *SpeechLibrary
	tts          *TtsLibrary
	publish      func(TelemetryUpdate)
	scrape       func(context.Context) (EngineTelemetrySnapshot, error)
	hardware     HardwareSampler
	now          func() time.Time

	mu       sync.Mutex
	closed   bool
	active   bool
	gen      uint64
	deadline time.Time
	interval time.Duration
	cancel   context.CancelFunc
	wakeCh   chan struct{}
	doneCh   chan struct{}
	wg       sync.WaitGroup

	// State preserved across ticks (guarded by stateMu).
	stateMu            sync.Mutex
	activeModelID      string
	history            telemetryHistoryRing
	llamaDelta         llamaDeltaBaseline
	decodeMin          *float64
	decodeMax          *float64
	prefillMin         *float64
	prefillMax         *float64
	workingTempSum     float64
	workingTempCount   int64
	workingPowerSum    float64
	workingPowerCount  int64
	sessionSinceUnixMs uint64
	lastDecodeNow      *float64
	lastPrefillNow     *float64
}

// NewTelemetryCollector creates an idle TelemetryCollector. No goroutines run
// until Subscribe is called.
func NewTelemetryCollector(options TelemetryOptions) *TelemetryCollector {
	nowFn := options.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	hw := options.Hardware
	if hw == nil {
		hw = newHardwareProbe()
	}
	scrape := options.Scrape
	if scrape == nil && options.Library != nil {
		scrape = options.Library.ScrapeEngineTelemetry
	}
	name := sanitizeShortTelemetryString(options.ComputerName, 120)
	if name == "" {
		name = sanitizeShortTelemetryString(options.ComputerID, 120)
	}
	if name == "" {
		name = "Local Computer"
	}
	id := sanitizeShortTelemetryString(options.ComputerID, 128)
	if id == "" {
		id = "local-computer"
	}
	return &TelemetryCollector{
		computerID:         id,
		computerName:       name,
		library:            options.Library,
		speech:             options.Speech,
		tts:                options.Tts,
		publish:            options.Publish,
		scrape:             scrape,
		hardware:           hw,
		now:                nowFn,
		sessionSinceUnixMs: uint64(max(nowFn().UnixMilli(), 0)),
	}
}

// Subscribe starts or renews the on-demand telemetry lease.
func (c *TelemetryCollector) Subscribe(leaseTTL time.Duration, interval time.Duration) {
	leaseTTL = clampDuration(leaseTTL, minTelemetryLeaseTTL, maxTelemetryLeaseTTL, defaultTelemetryLeaseTTL)
	interval = clampDuration(interval, minTelemetryInterval, maxTelemetryInterval, defaultTelemetryInterval)

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.deadline = c.now().Add(leaseTTL)
	intervalChanged := c.interval != interval
	c.interval = interval
	if c.active {
		if intervalChanged && c.wakeCh != nil {
			select {
			case c.wakeCh <- struct{}{}:
			default:
			}
		}
		c.mu.Unlock()
		return
	}
	c.gen++
	gen := c.gen
	ctx, cancel := context.WithCancel(context.Background())
	wakeCh := make(chan struct{}, 1)
	doneCh := make(chan struct{})
	c.cancel = cancel
	c.wakeCh = wakeCh
	c.doneCh = doneCh
	c.active = true
	c.wg.Add(1)
	c.mu.Unlock()

	go c.runLoop(ctx, gen, interval, wakeCh, doneCh)
}

// Unsubscribe stops telemetry collection immediately.
func (c *TelemetryCollector) Unsubscribe() {
	c.mu.Lock()
	cancel := c.cancel
	c.cancel = nil
	c.wakeCh = nil
	c.active = false
	c.deadline = time.Time{}
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// Close stops any active telemetry loop and waits for it to exit.
func (c *TelemetryCollector) Close() {
	c.mu.Lock()
	c.closed = true
	cancel := c.cancel
	c.cancel = nil
	c.wakeCh = nil
	c.active = false
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	c.wg.Wait()
}

// Active reports whether a telemetry collection lease is currently running.
func (c *TelemetryCollector) Active() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.active
}

func (c *TelemetryCollector) loopDone() <-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.doneCh
}

func (c *TelemetryCollector) runLoop(
	ctx context.Context,
	gen uint64,
	initialInterval time.Duration,
	wakeCh <-chan struct{},
	doneCh chan struct{},
) {
	defer func() {
		c.mu.Lock()
		if c.gen == gen {
			c.active = false
			c.cancel = nil
			c.wakeCh = nil
		}
		c.mu.Unlock()
		close(doneCh)
		c.wg.Done()
	}()

	// Emit the initial snapshot immediately on subscribe.
	if c.isLeaseValid(gen) {
		c.emitTick(ctx)
	}

	currentInterval := initialInterval
	ticker := time.NewTicker(currentInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-wakeCh:
			c.mu.Lock()
			nextInterval := c.interval
			active := c.active && c.gen == gen
			c.mu.Unlock()
			if !active {
				return
			}
			if nextInterval > 0 && nextInterval != currentInterval {
				currentInterval = nextInterval
				ticker.Reset(currentInterval)
			}
		case <-ticker.C:
			if !c.isLeaseValid(gen) {
				return
			}
			c.emitTick(ctx)
		}
	}
}

func (c *TelemetryCollector) isLeaseValid(gen uint64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || !c.active || c.gen != gen {
		return false
	}
	return c.now().Before(c.deadline)
}

func (c *TelemetryCollector) emitTick(ctx context.Context) {
	if c.publish == nil {
		return
	}
	snapshot := c.CollectSnapshot(ctx)
	if ctx.Err() != nil {
		return
	}
	c.publish(TelemetryUpdate{
		Status:   TelemetryStatusOk,
		Snapshot: &snapshot,
	})
}

// CollectSnapshot performs a single zero-Python scrape + native hardware sample
// and returns a schema 2.0 LocalModelTelemetrySnapshot.
func (c *TelemetryCollector) CollectSnapshot(ctx context.Context) wire.LocalModelTelemetrySnapshot {
	if ctx.Err() != nil {
		return wire.LocalModelTelemetrySnapshot{}
	}
	now := c.now().UTC()
	var engineSnap EngineTelemetrySnapshot
	if c.scrape != nil {
		engineSnap, _ = c.scrape(ctx)
	}
	if ctx.Err() != nil {
		return wire.LocalModelTelemetrySnapshot{}
	}

	var libSnap *wire.LocalModelsSnapshot
	if c.library != nil {
		libSnap = c.library.Snapshot()
	}
	var speechSnap *wire.LocalSpeechSnapshot
	if c.speech != nil {
		speechSnap = c.speech.Snapshot()
	}
	var ttsSnap *wire.LocalTtsSnapshot
	if c.tts != nil {
		ttsSnap = c.tts.Snapshot()
	}

	primary := selectPrimaryEngineModel(engineSnap.Models)
	polyHasGPU := primary != nil && primary.PolyStrata != nil && primary.PolyStrata.Hardware != nil &&
		(primary.PolyStrata.Hardware.GpuUtil != nil || primary.PolyStrata.Hardware.GpuMemUsed != nil)

	var hwSample HardwareSample
	if c.hardware != nil {
		hwSample = c.hardware.Sample(ctx, !polyHasGPU)
	}
	if ctx.Err() != nil {
		return wire.LocalModelTelemetrySnapshot{}
	}

	c.stateMu.Lock()
	defer c.stateMu.Unlock()

	if primary != nil && primary.PolyStrata != nil {
		return c.assemblePolyStrataSnapshotLocked(now, primary, primary.PolyStrata, hwSample, libSnap, speechSnap, ttsSnap, engineSnap.Models)
	}
	return c.assembleGenericSnapshotLocked(now, primary, hwSample, libSnap, speechSnap, ttsSnap, engineSnap.Models)
}

func (c *TelemetryCollector) computerMeta(now time.Time) wire.LocalModelTelemetryComputer {
	return wire.LocalModelTelemetryComputer{
		ID:         c.computerID,
		Name:       c.computerName,
		Os:         runtime.GOOS,
		Arch:       runtime.GOARCH,
		Status:     "online",
		LastSeenAt: now.Format(time.RFC3339Nano),
	}
}

func clampDuration(v, minVal, maxVal, defVal time.Duration) time.Duration {
	if v <= 0 {
		return defVal
	}
	if v < minVal {
		return minVal
	}
	if v > maxVal {
		return maxVal
	}
	return v
}

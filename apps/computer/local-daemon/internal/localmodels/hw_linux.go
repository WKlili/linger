//go:build linux

package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	nvidiaSMITimeout            = 2500 * time.Millisecond
	nvidiaSMICacheMinAge        = 900 * time.Millisecond
	nvidiaSMICacheMaxAge        = 10 * time.Second
	nvidiaSMIFailureCooldown    = 30 * time.Second
	nvidiaSMIFailureMaxCooldown = 5 * time.Minute
)

type linuxHardwareProbe struct {
	mu               sync.Mutex
	staticOnce       sync.Once
	cpuName          string
	physicalCores    uint64
	logicalThreads   uint64
	prevCPUTotal     uint64
	prevCPUIdle      uint64
	hasPrevCPU       bool
	prevDiskRead     uint64
	prevDiskWrite    uint64
	prevDiskAt       time.Time
	hasPrevDisk      bool
	nvidiaSmiPath    string
	nvidiaSmiLooked  bool
	gpuQueryFn       func(context.Context, string) (HardwareGpuSample, *HardwarePcieSample)
	nowFn            func() time.Time
	cachedGPU        HardwareGpuSample
	cachedPCIe       *HardwarePcieSample
	cachedGPUAt      time.Time
	lastGPUAttemptAt time.Time
	gpuFailureStreak int
	gpuAttempted     bool
	hasCachedGPU     bool
	gpuInFlight      bool
	gpuDoneCh        chan struct{}
}

func newHardwareProbe() HardwareSampler {
	return &linuxHardwareProbe{}
}

func (p *linuxHardwareProbe) now() time.Time {
	if p.nowFn != nil {
		return p.nowFn()
	}
	return time.Now()
}

func (p *linuxHardwareProbe) loadStatic() {
	p.staticOnce.Do(func() {
		p.logicalThreads = uint64(max(runtime.NumCPU(), 1))
		p.cpuName, p.physicalCores = readLinuxCPUInfo()
		if p.physicalCores == 0 {
			p.physicalCores = p.logicalThreads
		}
	})
}

func (p *linuxHardwareProbe) Sample(ctx context.Context, includeGPU bool) HardwareSample {
	p.loadStatic()
	now := p.now()
	sample := HardwareSample{
		UnifiedMemory: false,
		CPU: HardwareCpuSample{
			Name:           p.cpuName,
			PhysicalCores:  telemetryUint64Ptr(p.physicalCores),
			LogicalThreads: telemetryUint64Ptr(p.logicalThreads),
		},
		Memory: readLinuxMemory(),
	}

	p.mu.Lock()
	if cpuPct, ok := p.sampleCPULocked(); ok {
		sample.CPU.UtilPct = &cpuPct
	}
	readMB, writeMB := p.sampleDiskLocked(now)
	sample.Disk = HardwareDiskSample{
		ReadMbS:  readMB,
		WriteMbS: writeMB,
	}
	smiPath := p.resolveNvidiaSmiLocked()
	p.mu.Unlock()

	if includeGPU && smiPath != "" {
		gpu, pcie := p.sampleLinuxGPU(ctx, smiPath)
		sample.GPU = gpu
		sample.PCIe = pcie
	} else if includeGPU {
		if pcie := readLinuxSysfsNvidiaPCIe(); pcie != nil {
			sample.PCIe = pcie
		}
	}
	return sample
}

// sampleLinuxGPU runs nvidia-smi synchronously only on the first attempt so the
// opening frame includes GPU state when available. Every subsequent refresh or
// failure retry runs asynchronously with cooldown backoff so a broken or hanging
// nvidia-smi never blocks 1 Hz CPU/RAM/disk/engine sampling.
func (p *linuxHardwareProbe) sampleLinuxGPU(ctx context.Context, smiPath string) (HardwareGpuSample, *HardwarePcieSample) {
	queryFn := p.gpuQueryFn
	if queryFn == nil {
		queryFn = sampleLinuxNvidiaSMI
	}

	p.mu.Lock()
	if !p.gpuAttempted && !p.gpuInFlight && ctx.Err() == nil {
		p.gpuInFlight = true
		p.mu.Unlock()

		gpu, pcie := queryFn(ctx, smiPath)
		finishedAt := p.now()

		p.mu.Lock()
		p.gpuInFlight = false
		if gpu.Count > 0 {
			p.gpuAttempted = true
			p.lastGPUAttemptAt = finishedAt
			p.cachedGPU = cloneHardwareGPUSample(gpu)
			p.cachedPCIe = cloneHardwarePCIeSample(pcie)
			p.cachedGPUAt = finishedAt
			p.hasCachedGPU = true
			p.gpuFailureStreak = 0
		} else if ctx.Err() == nil {
			p.gpuAttempted = true
			p.lastGPUAttemptAt = finishedAt
			p.gpuFailureStreak = 1
		}
		p.mu.Unlock()
		return gpu, pcie
	}

	now := p.now()
	cacheValid := p.hasCachedGPU && now.Sub(p.cachedGPUAt) <= nvidiaSMICacheMaxAge
	if !p.gpuInFlight && ctx.Err() == nil && p.shouldScheduleAsyncGPURefreshLocked(now, cacheValid) {
		p.gpuInFlight = true
		done := make(chan struct{})
		p.gpuDoneCh = done
		go func() {
			defer close(done)
			gpu, pcie := queryFn(ctx, smiPath)
			finishedAt := p.now()
			p.mu.Lock()
			p.gpuInFlight = false
			if gpu.Count > 0 {
				p.gpuAttempted = true
				p.lastGPUAttemptAt = finishedAt
				p.cachedGPU = cloneHardwareGPUSample(gpu)
				p.cachedPCIe = cloneHardwarePCIeSample(pcie)
				p.cachedGPUAt = finishedAt
				p.hasCachedGPU = true
				p.gpuFailureStreak = 0
			} else if ctx.Err() == nil {
				p.gpuAttempted = true
				p.lastGPUAttemptAt = finishedAt
				p.gpuFailureStreak++
			}
			p.mu.Unlock()
		}()
	}

	var gpu HardwareGpuSample
	var pcie *HardwarePcieSample
	if cacheValid {
		gpu = cloneHardwareGPUSample(p.cachedGPU)
		pcie = cloneHardwarePCIeSample(p.cachedPCIe)
	}
	p.mu.Unlock()
	return gpu, pcie
}

func (p *linuxHardwareProbe) shouldScheduleAsyncGPURefreshLocked(now time.Time, cacheValid bool) bool {
	if p.gpuFailureStreak == 0 {
		return !p.hasCachedGPU || now.Sub(p.cachedGPUAt) >= nvidiaSMICacheMinAge
	}
	if cacheValid {
		// Brief backoff while a recent valid sample is still within max age.
		return now.Sub(p.lastGPUAttemptAt) >= nvidiaSMICacheMinAge
	}
	return now.Sub(p.lastGPUAttemptAt) >= linuxGPUFailureCooldown(p.gpuFailureStreak)
}

func linuxGPUFailureCooldown(streak int) time.Duration {
	if streak <= 1 {
		return nvidiaSMIFailureCooldown
	}
	shift := min(streak-1, 4)
	cooldown := nvidiaSMIFailureCooldown << shift
	if cooldown > nvidiaSMIFailureMaxCooldown {
		return nvidiaSMIFailureMaxCooldown
	}
	return cooldown
}

func (p *linuxHardwareProbe) gpuRefreshDone() <-chan struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.gpuDoneCh
}

func cloneHardwareGPUSample(src HardwareGpuSample) HardwareGpuSample {
	out := src
	if len(src.Devices) > 0 {
		out.Devices = make([]HardwareGpuDeviceSample, len(src.Devices))
		copy(out.Devices, src.Devices)
	}
	return out
}

func cloneHardwarePCIeSample(src *HardwarePcieSample) *HardwarePcieSample {
	if src == nil {
		return nil
	}
	copied := *src
	return &copied
}

func (p *linuxHardwareProbe) resolveNvidiaSmiLocked() string {
	if !p.nvidiaSmiLooked {
		p.nvidiaSmiLooked = true
		if path, err := exec.LookPath("nvidia-smi"); err == nil {
			p.nvidiaSmiPath = path
		}
	}
	return p.nvidiaSmiPath
}

func (p *linuxHardwareProbe) sampleCPULocked() (float64, bool) {
	total, idle, ok := readLinuxProcStat()
	if !ok {
		return 0, false
	}
	if !p.hasPrevCPU {
		p.prevCPUTotal = total
		p.prevCPUIdle = idle
		p.hasPrevCPU = true
		return 0, false
	}
	if total <= p.prevCPUTotal || idle < p.prevCPUIdle {
		p.prevCPUTotal = total
		p.prevCPUIdle = idle
		return 0, false
	}
	deltaTotal := total - p.prevCPUTotal
	deltaIdle := idle - p.prevCPUIdle
	p.prevCPUTotal = total
	p.prevCPUIdle = idle
	if deltaTotal == 0 {
		return 0, false
	}
	busy := float64(0)
	if deltaTotal > deltaIdle {
		busy = float64(deltaTotal - deltaIdle)
	}
	pct := math.Min(100, math.Max(0, 100.0*busy/float64(deltaTotal)))
	return roundTo(pct, 1), true
}

func (p *linuxHardwareProbe) sampleDiskLocked(now time.Time) (*float64, *float64) {
	readSectors, writeSectors, ok := readLinuxDiskStats()
	if !ok {
		return nil, nil
	}
	if !p.hasPrevDisk {
		p.prevDiskRead = readSectors
		p.prevDiskWrite = writeSectors
		p.prevDiskAt = now
		p.hasPrevDisk = true
		return nil, nil
	}
	elapsed := now.Sub(p.prevDiskAt).Seconds()
	dRead := uint64(0)
	if readSectors >= p.prevDiskRead {
		dRead = readSectors - p.prevDiskRead
	}
	dWrite := uint64(0)
	if writeSectors >= p.prevDiskWrite {
		dWrite = writeSectors - p.prevDiskWrite
	}
	p.prevDiskRead = readSectors
	p.prevDiskWrite = writeSectors
	p.prevDiskAt = now
	if elapsed <= 0.05 {
		return nil, nil
	}
	readMB := roundTo((float64(dRead)*512.0)/(elapsed*1024.0*1024.0), 2)
	writeMB := roundTo((float64(dWrite)*512.0)/(elapsed*1024.0*1024.0), 2)
	return &readMB, &writeMB
}

func readLinuxProcStat() (total uint64, idle uint64, ok bool) {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0, false
	}
	return parseLinuxProcStat(raw)
}

func parseLinuxProcStat(raw []byte) (total uint64, idle uint64, ok bool) {
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "cpu ") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 5 {
			return 0, 0, false
		}
		var vals [10]uint64
		count := min(len(fields)-1, len(vals))
		for i := 0; i < count; i++ {
			v, err := strconv.ParseUint(fields[i+1], 10, 64)
			if err != nil {
				return 0, 0, false
			}
			vals[i] = v
			total += v
		}
		// idle (index 3) + iowait (index 4)
		idle = vals[3] + vals[4]
		return total, idle, total > 0
	}
	return 0, 0, false
}

func readLinuxCPUInfo() (modelName string, physicalCores uint64) {
	raw, err := os.ReadFile("/proc/cpuinfo")
	if err != nil {
		return "", 0
	}
	type corePair struct {
		phys string
		core string
	}
	pairs := make(map[corePair]struct{})
	var curPhys, curCore string
	var fallbackCores uint64
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := scanner.Text()
		if strings.TrimSpace(line) == "" {
			if curPhys != "" && curCore != "" {
				pairs[corePair{phys: curPhys, core: curCore}] = struct{}{}
			}
			curPhys, curCore = "", ""
			continue
		}
		key, val, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		key = strings.TrimSpace(key)
		val = strings.TrimSpace(val)
		switch key {
		case "model name", "Hardware", "Processor":
			if modelName == "" && val != "" {
				modelName = sanitizeShortTelemetryString(val, maxEngineTelemetryShortString)
			}
		case "physical id":
			curPhys = val
		case "core id":
			curCore = val
		case "cpu cores":
			if fallbackCores == 0 {
				if parsed, err := strconv.ParseUint(val, 10, 64); err == nil {
					fallbackCores = parsed
				}
			}
		}
	}
	if curPhys != "" && curCore != "" {
		pairs[corePair{phys: curPhys, core: curCore}] = struct{}{}
	}
	if len(pairs) > 0 {
		return modelName, uint64(len(pairs))
	}
	return modelName, fallbackCores
}

func readLinuxMemory() HardwareMemorySample {
	sample := HardwareMemorySample{Pressure: "unknown"}
	raw, err := os.ReadFile("/proc/meminfo")
	if err == nil {
		var memTotalKB, memAvailKB, memFreeKB, buffersKB, cachedKB, swapTotalKB, swapFreeKB uint64
		var hasAvail bool
		scanner := bufio.NewScanner(bytes.NewReader(raw))
		for scanner.Scan() {
			key, rest, found := strings.Cut(scanner.Text(), ":")
			if !found {
				continue
			}
			fields := strings.Fields(rest)
			if len(fields) == 0 {
				continue
			}
			val, parseErr := strconv.ParseUint(fields[0], 10, 64)
			if parseErr != nil {
				continue
			}
			switch strings.TrimSpace(key) {
			case "MemTotal":
				memTotalKB = val
			case "MemAvailable":
				memAvailKB = val
				hasAvail = true
			case "MemFree":
				memFreeKB = val
			case "Buffers":
				buffersKB = val
			case "Cached":
				cachedKB = val
			case "SwapTotal":
				swapTotalKB = val
			case "SwapFree":
				swapFreeKB = val
			}
		}
		if memTotalKB > 0 {
			totalBytes := memTotalKB * 1024
			availKB := memAvailKB
			if !hasAvail {
				availKB = memFreeKB + buffersKB + cachedKB
			}
			usedBytes := uint64(0)
			if memTotalKB > availKB {
				usedBytes = (memTotalKB - availKB) * 1024
			}
			sample.RamTotalBytes = &totalBytes
			sample.RamUsedBytes = &usedBytes
		}
		swapTotalBytes := swapTotalKB * 1024
		swapUsedBytes := uint64(0)
		if swapTotalKB > swapFreeKB {
			swapUsedBytes = (swapTotalKB - swapFreeKB) * 1024
		}
		sample.SwapTotalBytes = &swapTotalBytes
		sample.SwapUsedBytes = &swapUsedBytes
	}
	if psi := readLinuxMemoryPressurePSI(); psi != "" {
		sample.Pressure = psi
	}
	return sample
}

func readLinuxMemoryPressurePSI() string {
	raw, err := os.ReadFile("/proc/pressure/memory")
	if err != nil {
		return ""
	}
	return parseLinuxMemoryPressurePSI(raw)
}

func parseLinuxMemoryPressurePSI(raw []byte) string {
	var someAvg10, fullAvg10 float64
	var saw bool
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 2 {
			continue
		}
		kind := fields[0]
		for _, token := range fields[1:] {
			if valStr, ok := strings.CutPrefix(token, "avg10="); ok {
				if v, err := strconv.ParseFloat(valStr, 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) {
					saw = true
					if kind == "some" {
						someAvg10 = v
					} else if kind == "full" {
						fullAvg10 = v
					}
				}
			}
		}
	}
	if !saw {
		return ""
	}
	if fullAvg10 >= 5.0 || someAvg10 >= 25.0 {
		return "critical"
	}
	if fullAvg10 >= 1.0 || someAvg10 >= 10.0 {
		return "warn"
	}
	return "normal"
}

func readLinuxDiskStats() (readSectors uint64, writeSectors uint64, ok bool) {
	raw, err := os.ReadFile("/proc/diskstats")
	if err != nil {
		return 0, 0, false
	}
	return parseLinuxDiskStats(raw)
}

func parseLinuxDiskStats(raw []byte) (readSectors uint64, writeSectors uint64, ok bool) {
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 10 {
			continue
		}
		name := fields[2]
		if !isWholeBlockDevice(name) {
			continue
		}
		r, errR := strconv.ParseUint(fields[5], 10, 64)
		w, errW := strconv.ParseUint(fields[9], 10, 64)
		if errR != nil || errW != nil {
			continue
		}
		readSectors += r
		writeSectors += w
		ok = true
	}
	return readSectors, writeSectors, ok
}

func isWholeBlockDevice(name string) bool {
	if strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "ram") ||
		strings.HasPrefix(name, "dm-") || strings.HasPrefix(name, "md") ||
		strings.HasPrefix(name, "zram") || strings.HasPrefix(name, "sr") {
		return false
	}
	if strings.HasPrefix(name, "nvme") {
		// Whole NVMe namespace is nvme0n1; partitions contain 'p' after 'n' (nvme0n1p1).
		idx := strings.IndexByte(name, 'n')
		if idx < 0 {
			return false
		}
		return !strings.ContainsRune(name[idx+1:], 'p')
	}
	if strings.HasPrefix(name, "sd") || strings.HasPrefix(name, "vd") ||
		strings.HasPrefix(name, "hd") || strings.HasPrefix(name, "xvd") {
		// Whole disks end in a letter; partitions end in digits (sda1).
		last := name[len(name)-1]
		return last < '0' || last > '9'
	}
	return false
}

func sampleLinuxNvidiaSMI(ctx context.Context, smiPath string) (HardwareGpuSample, *HardwarePcieSample) {
	queryCtx, cancel := context.WithTimeout(ctx, nvidiaSMITimeout)
	defer cancel()
	cmd := exec.CommandContext(
		queryCtx,
		smiPath,
		"--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max",
		"--format=csv,noheader,nounits",
	)
	out, err := cmd.Output()
	if err != nil {
		return HardwareGpuSample{}, nil
	}
	return parseNvidiaSMICSV(out)
}

func parseNvidiaSMICSV(raw []byte) (HardwareGpuSample, *HardwarePcieSample) {
	var gpu HardwareGpuSample
	var pcie *HardwarePcieSample
	var totalMemUsed, totalMemTotal uint64
	var hasMemUsed, hasMemTotal bool
	var maxUtil, maxTemp, totalPower, totalPowerLimit float64
	var hasUtil, hasTemp, hasPower, hasPowerLimit bool

	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		cols := strings.Split(line, ",")
		if len(cols) < 8 {
			continue
		}
		idx, _ := strconv.ParseUint(strings.TrimSpace(cols[0]), 10, 64)
		name := sanitizeShortTelemetryString(cols[1], maxEngineTelemetryShortString)
		util := parseOptionalCSVFloat(cols[2])
		memUsedMiB := parseOptionalCSVFloat(cols[3])
		memTotalMiB := parseOptionalCSVFloat(cols[4])
		temp := parseOptionalCSVFloat(cols[5])
		power := parseOptionalCSVFloat(cols[6])
		powerLimit := parseOptionalCSVFloat(cols[7])

		dev := HardwareGpuDeviceSample{
			Index:       idx,
			Name:        name,
			UtilPct:     clampedPercentPtr(util),
			TempC:       finiteFloatPtr(temp),
			PowerW:      nonNegFiniteFloatPtr(power),
			PowerLimitW: nonNegFiniteFloatPtr(powerLimit),
		}
		if memUsedMiB != nil && *memUsedMiB >= 0 {
			b := uint64(math.Round(*memUsedMiB * 1024 * 1024))
			dev.MemUsedBytes = &b
			totalMemUsed += b
			hasMemUsed = true
		}
		if memTotalMiB != nil && *memTotalMiB >= 0 {
			b := uint64(math.Round(*memTotalMiB * 1024 * 1024))
			dev.MemTotalBytes = &b
			totalMemTotal += b
			hasMemTotal = true
		}
		if dev.UtilPct != nil && (!hasUtil || *dev.UtilPct > maxUtil) {
			maxUtil = *dev.UtilPct
			hasUtil = true
		}
		if dev.TempC != nil && (!hasTemp || *dev.TempC > maxTemp) {
			maxTemp = *dev.TempC
			hasTemp = true
		}
		if dev.PowerW != nil {
			totalPower += *dev.PowerW
			hasPower = true
		}
		if dev.PowerLimitW != nil {
			totalPowerLimit += *dev.PowerLimitW
			hasPowerLimit = true
		}
		if gpu.Name == "" && name != "" {
			gpu.Name = name
		}
		gpu.Devices = append(gpu.Devices, dev)
		gpu.Count++

		if pcie == nil && len(cols) >= 12 {
			gen := parseOptionalCSVUint64(cols[8])
			genMax := parseOptionalCSVUint64(cols[9])
			width := parseOptionalCSVUint64(cols[10])
			widthMax := parseOptionalCSVUint64(cols[11])
			if gen != nil || width != nil {
				pcie = &HardwarePcieSample{
					Gen:      gen,
					GenMax:   genMax,
					Width:    width,
					WidthMax: widthMax,
				}
			}
		}
	}
	if gpu.Count == 0 {
		return HardwareGpuSample{}, nil
	}
	if hasUtil {
		v := roundTo(maxUtil, 1)
		gpu.UtilPct = &v
	}
	if hasMemUsed {
		gpu.MemUsedBytes = &totalMemUsed
	}
	if hasMemTotal {
		gpu.MemTotalBytes = &totalMemTotal
	}
	if hasTemp {
		v := roundTo(maxTemp, 1)
		gpu.TempC = &v
	}
	if hasPower {
		v := roundTo(totalPower, 1)
		gpu.PowerW = &v
	}
	if hasPowerLimit {
		v := roundTo(totalPowerLimit, 1)
		gpu.PowerLimitW = &v
	}
	return gpu, pcie
}

func parseOptionalCSVFloat(raw string) *float64 {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "n/a") || strings.Contains(trimmed, "Not Supported") {
		return nil
	}
	v, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	return &v
}

func parseOptionalCSVUint64(raw string) *uint64 {
	v := parseOptionalCSVFloat(raw)
	if v == nil || *v < 0 {
		return nil
	}
	u := uint64(*v)
	return &u
}

func readLinuxSysfsNvidiaPCIe() *HardwarePcieSample {
	entries, err := os.ReadDir("/sys/bus/pci/devices")
	if err != nil {
		return nil
	}
	for _, entry := range entries {
		dir := filepath.Join("/sys/bus/pci/devices", entry.Name())
		vendor, err := os.ReadFile(filepath.Join(dir, "vendor"))
		if err != nil || !strings.EqualFold(strings.TrimSpace(string(vendor)), "0x10de") {
			continue
		}
		gen := parsePCIeSpeedGen(readTrimmedSysfs(filepath.Join(dir, "current_link_speed")))
		genMax := parsePCIeSpeedGen(readTrimmedSysfs(filepath.Join(dir, "max_link_speed")))
		width := parseOptionalCSVUint64(readTrimmedSysfs(filepath.Join(dir, "current_link_width")))
		widthMax := parseOptionalCSVUint64(readTrimmedSysfs(filepath.Join(dir, "max_link_width")))
		if gen != nil || width != nil {
			return &HardwarePcieSample{
				Gen:      gen,
				GenMax:   genMax,
				Width:    width,
				WidthMax: widthMax,
			}
		}
	}
	return nil
}

func readTrimmedSysfs(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func parsePCIeSpeedGen(raw string) *uint64 {
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return nil
	}
	speed, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return nil
	}
	var gen uint64
	switch {
	case speed >= 30:
		gen = 5
	case speed >= 15:
		gen = 4
	case speed >= 7.5:
		gen = 3
	case speed >= 4.5:
		gen = 2
	case speed >= 2.0:
		gen = 1
	default:
		return nil
	}
	return &gen
}

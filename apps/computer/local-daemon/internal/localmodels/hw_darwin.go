//go:build darwin

package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"math"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

type darwinHardwareProbe struct {
	mu             sync.Mutex
	staticOnce     sync.Once
	cpuName        string
	physicalCores  uint64
	logicalThreads uint64
	memTotalBytes  uint64
	prevDiskRead   uint64
	prevDiskWrite  uint64
	prevDiskAt     time.Time
	hasPrevDisk    bool
	lastGPUAt      time.Time
	lastGPU        HardwareGpuSample
	hasLastGPU     bool
}

func newHardwareProbe() HardwareSampler {
	return &darwinHardwareProbe{}
}

func (p *darwinHardwareProbe) loadStatic() {
	p.staticOnce.Do(func() {
		if brand, err := unix.Sysctl("machdep.cpu.brand_string"); err == nil {
			p.cpuName = sanitizeShortTelemetryString(brand, maxEngineTelemetryShortString)
		}
		if phys, err := unix.SysctlUint32("hw.physicalcpu"); err == nil && phys > 0 {
			p.physicalCores = uint64(phys)
		}
		if logical, err := unix.SysctlUint32("hw.logicalcpu"); err == nil && logical > 0 {
			p.logicalThreads = uint64(logical)
		}
		if p.logicalThreads == 0 {
			p.logicalThreads = uint64(max(runtime.NumCPU(), 1))
		}
		if p.physicalCores == 0 {
			p.physicalCores = p.logicalThreads
		}
		if mem, err := unix.SysctlUint64("hw.memsize"); err == nil {
			p.memTotalBytes = mem
		}
	})
}

func (p *darwinHardwareProbe) Sample(ctx context.Context, includeGPU bool) HardwareSample {
	p.loadStatic()
	now := time.Now()
	sample := HardwareSample{
		UnifiedMemory: runtime.GOARCH == "arm64",
		PCIe:          nil,
		CPU: HardwareCpuSample{
			Name:           p.cpuName,
			PhysicalCores:  telemetryUint64Ptr(p.physicalCores),
			LogicalThreads: telemetryUint64Ptr(p.logicalThreads),
		},
		Memory: sampleDarwinMemory(ctx, p.memTotalBytes),
	}

	if cpuPct, ok := sampleDarwinCPU(ctx, p.logicalThreads); ok {
		sample.CPU.UtilPct = &cpuPct
	}

	readBytes, writeBytes, okDisk := sampleDarwinDiskCounters(ctx)
	p.mu.Lock()
	if okDisk {
		if p.hasPrevDisk {
			elapsed := now.Sub(p.prevDiskAt).Seconds()
			if elapsed > 0.05 {
				var dRead, dWrite uint64
				if readBytes >= p.prevDiskRead {
					dRead = readBytes - p.prevDiskRead
				}
				if writeBytes >= p.prevDiskWrite {
					dWrite = writeBytes - p.prevDiskWrite
				}
				rMB := roundTo(float64(dRead)/(elapsed*1024.0*1024.0), 2)
				wMB := roundTo(float64(dWrite)/(elapsed*1024.0*1024.0), 2)
				sample.Disk.ReadMbS = &rMB
				sample.Disk.WriteMbS = &wMB
			}
		}
		p.prevDiskRead = readBytes
		p.prevDiskWrite = writeBytes
		p.prevDiskAt = now
		p.hasPrevDisk = true
	}
	cachedGPU := p.lastGPU
	useCachedGPU := p.hasLastGPU && now.Sub(p.lastGPUAt) < 900*time.Millisecond
	p.mu.Unlock()

	if includeGPU {
		if useCachedGPU {
			sample.GPU = cachedGPU
		} else {
			gpu := sampleDarwinIOAccelerator(ctx, p.cpuName, p.memTotalBytes)
			p.mu.Lock()
			p.lastGPU = gpu
			p.lastGPUAt = now
			p.hasLastGPU = true
			p.mu.Unlock()
			sample.GPU = gpu
		}
	}
	return sample
}

func sampleDarwinMemory(ctx context.Context, memTotalBytes uint64) HardwareMemorySample {
	sample := HardwareMemorySample{Pressure: "unknown"}
	if memTotalBytes > 0 {
		total := memTotalBytes
		sample.RamTotalBytes = &total
	}
	if level, err := unix.SysctlUint32("kern.memorystatus_vm_pressure_level"); err == nil {
		switch level {
		case 1:
			sample.Pressure = "normal"
		case 2:
			sample.Pressure = "warn"
		case 4:
			sample.Pressure = "critical"
		}
	}
	if rawSwap, err := unix.SysctlRaw("vm.swapusage"); err == nil && len(rawSwap) >= 24 {
		// struct xsw_usage { u_int64_t xsu_total; u_int64_t xsu_avail; u_int64_t xsu_used; ... }
		swapTotal := binary.LittleEndian.Uint64(rawSwap[0:8])
		swapUsed := binary.LittleEndian.Uint64(rawSwap[16:24])
		sample.SwapTotalBytes = &swapTotal
		sample.SwapUsedBytes = &swapUsed
	}
	if usedBytes, ok := sampleDarwinVMStatUsed(ctx); ok {
		if memTotalBytes > 0 && usedBytes > memTotalBytes {
			usedBytes = memTotalBytes
		}
		sample.RamUsedBytes = &usedBytes
	}
	return sample
}

func sampleDarwinVMStatUsed(ctx context.Context) (uint64, bool) {
	runCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(runCtx, "/usr/bin/vm_stat").Output()
	if err != nil {
		return 0, false
	}
	var pageSize uint64 = 16384
	var active, wired, compressed uint64
	var saw bool
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		line := scanner.Text()
		if strings.Contains(line, "page size of") {
			if m := reDarwinPageSize.FindStringSubmatch(line); len(m) == 2 {
				if parsed, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil && parsed > 0 {
					pageSize = parsed
				}
			}
			continue
		}
		key, val, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		numStr := strings.TrimSuffix(strings.TrimSpace(val), ".")
		pages, parseErr := strconv.ParseUint(numStr, 10, 64)
		if parseErr != nil {
			continue
		}
		switch strings.TrimSpace(key) {
		case "Pages active":
			active = pages
			saw = true
		case "Pages wired down":
			wired = pages
			saw = true
		case "Pages occupied by compressor":
			compressed = pages
			saw = true
		}
	}
	if !saw {
		return 0, false
	}
	return (active + wired + compressed) * pageSize, true
}

func sampleDarwinCPU(ctx context.Context, logicalThreads uint64) (float64, bool) {
	runCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(runCtx, "/bin/ps", "-A", "-o", "%cpu").Output()
	if err != nil {
		return 0, false
	}
	var sum float64
	var saw bool
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.EqualFold(line, "%CPU") {
			continue
		}
		v, parseErr := strconv.ParseFloat(line, 64)
		if parseErr == nil && !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 {
			sum += v
			saw = true
		}
	}
	if !saw || logicalThreads == 0 {
		return 0, false
	}
	pct := math.Min(100, math.Max(0, sum/float64(logicalThreads)))
	return roundTo(pct, 1), true
}

var (
	reDarwinPageSize     = regexp.MustCompile(`page size of (\d+) bytes`)
	reDarwinDeviceUtil   = regexp.MustCompile(`"Device Utilization %"\s*=\s*(\d+)`)
	reDarwinRendererUtil = regexp.MustCompile(`"Renderer Utilization %"\s*=\s*(\d+)`)
	reDarwinInUseMem     = regexp.MustCompile(`"In use system memory"\s*=\s*(\d+)`)
	reDarwinAllocMem     = regexp.MustCompile(`"Alloc system memory"\s*=\s*(\d+)`)
	reDarwinBytesRead    = regexp.MustCompile(`"Bytes \(Read\)"\s*=\s*(\d+)`)
	reDarwinBytesWrite   = regexp.MustCompile(`"Bytes \(Write\)"\s*=\s*(\d+)`)
)

func sampleDarwinIOAccelerator(ctx context.Context, chipName string, memTotalBytes uint64) HardwareGpuSample {
	gpu := HardwareGpuSample{
		Name:  chipName,
		Count: 1,
	}
	if runtime.GOARCH == "arm64" {
		if budget := estimateDarwinMetalBudgetBytes(memTotalBytes, readDarwinIOGPUWiredLimitMB()); budget > 0 {
			gpu.MemTotalBytes = &budget
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, 700*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(runCtx, "/usr/sbin/ioreg", "-r", "-c", "IOAccelerator", "-w", "0").Output()
	if err != nil {
		return gpu
	}
	text := string(out)
	if m := reDarwinDeviceUtil.FindStringSubmatch(text); len(m) == 2 {
		if v, parseErr := strconv.ParseFloat(m[1], 64); parseErr == nil {
			clamped := roundTo(math.Min(100, math.Max(0, v)), 1)
			gpu.UtilPct = &clamped
		}
	} else if m := reDarwinRendererUtil.FindStringSubmatch(text); len(m) == 2 {
		if v, parseErr := strconv.ParseFloat(m[1], 64); parseErr == nil {
			clamped := roundTo(math.Min(100, math.Max(0, v)), 1)
			gpu.UtilPct = &clamped
		}
	}
	if m := reDarwinInUseMem.FindStringSubmatch(text); len(m) == 2 {
		if v, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil {
			gpu.MemUsedBytes = &v
		}
	} else if m := reDarwinAllocMem.FindStringSubmatch(text); len(m) == 2 {
		if v, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil {
			gpu.MemUsedBytes = &v
		}
	}
	return gpu
}

func sampleDarwinDiskCounters(ctx context.Context) (readBytes uint64, writeBytes uint64, ok bool) {
	runCtx, cancel := context.WithTimeout(ctx, 700*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(runCtx, "/usr/sbin/ioreg", "-r", "-c", "IOBlockStorageDriver", "-w", "0").Output()
	if err != nil {
		return 0, 0, false
	}
	text := string(out)
	for _, m := range reDarwinBytesRead.FindAllStringSubmatch(text, -1) {
		if len(m) == 2 {
			if v, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil {
				readBytes += v
				ok = true
			}
		}
	}
	for _, m := range reDarwinBytesWrite.FindAllStringSubmatch(text, -1) {
		if len(m) == 2 {
			if v, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil {
				writeBytes += v
				ok = true
			}
		}
	}
	return readBytes, writeBytes, ok
}

func readDarwinIOGPUWiredLimitMB() uint64 {
	raw, err := unix.SysctlRaw("iogpu.wired_limit_mb")
	if err != nil {
		return 0
	}
	switch len(raw) {
	case 8:
		return binary.LittleEndian.Uint64(raw)
	case 4:
		return uint64(binary.LittleEndian.Uint32(raw))
	default:
		return 0
	}
}

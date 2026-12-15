//go:build windows

package localmodels

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	nvmlSuccess           = 0
	nvmlTemperatureGPU    = 0
	nvmlPcieUtilTxBytes   = 0
	nvmlPcieUtilRxBytes   = 1
	pdhFmtDouble          = 0x00000200
	relationProcessorCore = 0
)

type winFiletime struct {
	LowDateTime  uint32
	HighDateTime uint32
}

func (f winFiletime) uint64() uint64 {
	return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime)
}

type winMemoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

type nvmlUtilization struct {
	GPU    uint32
	Memory uint32
}

type nvmlMemory struct {
	Total uint64
	Free  uint64
	Used  uint64
}

type pdhFmtCounterValue struct {
	CStatus     uint32
	_           uint32
	DoubleValue float64
}

type windowsHardwareProbe struct {
	mu             sync.Mutex
	staticOnce     sync.Once
	cpuName        string
	physicalCores  uint64
	logicalThreads uint64

	kernel32               *windows.LazyDLL
	procGetSystemTimes     *windows.LazyProc
	procGlobalMemoryStatus *windows.LazyProc
	procGetLogicalProcInfo *windows.LazyProc

	prevIdle   uint64
	prevKernel uint64
	prevUser   uint64
	hasPrevCPU bool

	nvmlOnce                    sync.Once
	nvmlReady                   bool
	nvmlDeviceGetCount          *windows.LazyProc
	nvmlDeviceGetHandleByIndex  *windows.LazyProc
	nvmlDeviceGetName           *windows.LazyProc
	nvmlDeviceGetUtilization    *windows.LazyProc
	nvmlDeviceGetMemoryInfo     *windows.LazyProc
	nvmlDeviceGetTemperature    *windows.LazyProc
	nvmlDeviceGetPowerUsage     *windows.LazyProc
	nvmlDeviceGetEnforcedLimit  *windows.LazyProc
	nvmlDeviceGetCurrPcieGen    *windows.LazyProc
	nvmlDeviceGetMaxPcieGen     *windows.LazyProc
	nvmlDeviceGetCurrPcieWidth  *windows.LazyProc
	nvmlDeviceGetMaxPcieWidth   *windows.LazyProc
	nvmlDeviceGetPcieThroughput *windows.LazyProc

	pdhOnce         sync.Once
	pdhReady        bool
	pdhPrimed       bool
	pdhQuery        uintptr
	pdhReadCounter  uintptr
	pdhWriteCounter uintptr
	procPdhCollect  *windows.LazyProc
	procPdhGetValue *windows.LazyProc
}

func newHardwareProbe() HardwareSampler {
	k32 := windows.NewLazySystemDLL("kernel32.dll")
	return &windowsHardwareProbe{
		kernel32:               k32,
		procGetSystemTimes:     k32.NewProc("GetSystemTimes"),
		procGlobalMemoryStatus: k32.NewProc("GlobalMemoryStatusEx"),
		procGetLogicalProcInfo: k32.NewProc("GetLogicalProcessorInformationEx"),
	}
}

func (p *windowsHardwareProbe) loadStatic() {
	p.staticOnce.Do(func() {
		p.logicalThreads = uint64(max(runtime.NumCPU(), 1))
		p.cpuName = readWindowsCPUName()
		p.physicalCores = p.readWindowsPhysicalCores()
		if p.physicalCores == 0 {
			p.physicalCores = p.logicalThreads
		}
	})
}

func (p *windowsHardwareProbe) Sample(_ context.Context, includeGPU bool) HardwareSample {
	p.loadStatic()
	sample := HardwareSample{
		UnifiedMemory: false,
		CPU: HardwareCpuSample{
			Name:           p.cpuName,
			PhysicalCores:  telemetryUint64Ptr(p.physicalCores),
			LogicalThreads: telemetryUint64Ptr(p.logicalThreads),
		},
		Memory: p.sampleMemory(),
	}

	p.mu.Lock()
	if cpuPct, ok := p.sampleCPULocked(); ok {
		sample.CPU.UtilPct = &cpuPct
	}
	readMB, writeMB := p.sampleDiskLocked()
	sample.Disk = HardwareDiskSample{
		ReadMbS:  readMB,
		WriteMbS: writeMB,
	}
	p.mu.Unlock()

	if includeGPU {
		gpu, pcie := p.sampleNVML()
		sample.GPU = gpu
		sample.PCIe = pcie
	}
	return sample
}

func readWindowsCPUName() string {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor\0`, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer key.Close()
	val, _, err := key.GetStringValue("ProcessorNameString")
	if err != nil {
		return ""
	}
	return sanitizeShortTelemetryString(val, maxEngineTelemetryShortString)
}

func (p *windowsHardwareProbe) readWindowsPhysicalCores() uint64 {
	if p.procGetLogicalProcInfo.Find() != nil {
		return 0
	}
	var bufLen uint32
	r1, _, err := p.procGetLogicalProcInfo.Call(
		uintptr(relationProcessorCore),
		0,
		uintptr(unsafe.Pointer(&bufLen)),
	)
	if r1 != 0 || err != windows.ERROR_INSUFFICIENT_BUFFER || bufLen == 0 {
		return 0
	}
	buf := make([]byte, bufLen)
	r1, _, _ = p.procGetLogicalProcInfo.Call(
		uintptr(relationProcessorCore),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&bufLen)),
	)
	if r1 == 0 {
		return 0
	}
	var count uint64
	var offset uint32
	for offset+8 <= bufLen {
		// SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX begins with Relationship (uint32) and Size (uint32).
		size := *(*uint32)(unsafe.Pointer(&buf[offset+4]))
		if size < 8 || offset+size > bufLen {
			break
		}
		count++
		offset += size
	}
	return count
}

func (p *windowsHardwareProbe) sampleCPULocked() (float64, bool) {
	if p.procGetSystemTimes.Find() != nil {
		return 0, false
	}
	var idle, kernel, user winFiletime
	r1, _, _ := p.procGetSystemTimes.Call(
		uintptr(unsafe.Pointer(&idle)),
		uintptr(unsafe.Pointer(&kernel)),
		uintptr(unsafe.Pointer(&user)),
	)
	if r1 == 0 {
		return 0, false
	}
	i, k, u := idle.uint64(), kernel.uint64(), user.uint64()
	if !p.hasPrevCPU {
		p.prevIdle, p.prevKernel, p.prevUser = i, k, u
		p.hasPrevCPU = true
		return 0, false
	}
	dIdle := i - p.prevIdle
	dKernel := k - p.prevKernel
	dUser := u - p.prevUser
	p.prevIdle, p.prevKernel, p.prevUser = i, k, u
	total := dKernel + dUser
	if total == 0 {
		return 0, false
	}
	busy := uint64(0)
	if total > dIdle {
		busy = total - dIdle
	}
	pct := math.Min(100, math.Max(0, 100.0*float64(busy)/float64(total)))
	return roundTo(pct, 1), true
}

func (p *windowsHardwareProbe) sampleMemory() HardwareMemorySample {
	sample := HardwareMemorySample{Pressure: "unknown"}
	if p.procGlobalMemoryStatus.Find() != nil {
		return sample
	}
	var status winMemoryStatusEx
	status.Length = uint32(unsafe.Sizeof(status))
	r1, _, _ := p.procGlobalMemoryStatus.Call(uintptr(unsafe.Pointer(&status)))
	if r1 == 0 {
		return sample
	}
	if status.TotalPhys > 0 {
		total := status.TotalPhys
		used := uint64(0)
		if status.TotalPhys > status.AvailPhys {
			used = status.TotalPhys - status.AvailPhys
		}
		sample.RamTotalBytes = &total
		sample.RamUsedBytes = &used
	}
	if status.TotalPageFile > status.TotalPhys {
		swapTotal := status.TotalPageFile - status.TotalPhys
		commitUsed := uint64(0)
		if status.TotalPageFile > status.AvailPageFile {
			commitUsed = status.TotalPageFile - status.AvailPageFile
		}
		physUsed := uint64(0)
		if status.TotalPhys > status.AvailPhys {
			physUsed = status.TotalPhys - status.AvailPhys
		}
		swapUsed := uint64(0)
		if commitUsed > physUsed {
			swapUsed = commitUsed - physUsed
		}
		if swapUsed > swapTotal {
			swapUsed = swapTotal
		}
		sample.SwapTotalBytes = &swapTotal
		sample.SwapUsedBytes = &swapUsed
	}
	switch {
	case status.MemoryLoad >= 92:
		sample.Pressure = "critical"
	case status.MemoryLoad >= 85:
		sample.Pressure = "warn"
	default:
		sample.Pressure = "normal"
	}
	return sample
}

func (p *windowsHardwareProbe) initPDHLocked() {
	p.pdhOnce.Do(func() {
		pdh := windows.NewLazySystemDLL("pdh.dll")
		openQuery := pdh.NewProc("PdhOpenQueryW")
		closeQuery := pdh.NewProc("PdhCloseQuery")
		addCounter := pdh.NewProc("PdhAddEnglishCounterW")
		collect := pdh.NewProc("PdhCollectQueryData")
		getValue := pdh.NewProc("PdhGetFormattedCounterValue")
		if openQuery.Find() != nil || addCounter.Find() != nil || collect.Find() != nil || getValue.Find() != nil {
			return
		}
		var query uintptr
		r1, _, _ := openQuery.Call(0, 0, uintptr(unsafe.Pointer(&query)))
		if r1 != 0 || query == 0 {
			return
		}
		closePDH := func() {
			if closeQuery.Find() == nil {
				_, _, _ = closeQuery.Call(query)
			}
		}
		readPath, errR := windows.UTF16PtrFromString(`\PhysicalDisk(_Total)\Disk Read Bytes/sec`)
		writePath, errW := windows.UTF16PtrFromString(`\PhysicalDisk(_Total)\Disk Write Bytes/sec`)
		if errR != nil || errW != nil {
			closePDH()
			return
		}
		var readHandle, writeHandle uintptr
		rRead, _, _ := addCounter.Call(query, uintptr(unsafe.Pointer(readPath)), 0, uintptr(unsafe.Pointer(&readHandle)))
		rWrite, _, _ := addCounter.Call(query, uintptr(unsafe.Pointer(writePath)), 0, uintptr(unsafe.Pointer(&writeHandle)))
		if rRead != 0 && rWrite != 0 {
			closePDH()
			return
		}
		p.pdhQuery = query
		if rRead == 0 {
			p.pdhReadCounter = readHandle
		}
		if rWrite == 0 {
			p.pdhWriteCounter = writeHandle
		}
		p.procPdhCollect = collect
		p.procPdhGetValue = getValue
		p.pdhReady = true
	})
}

func (p *windowsHardwareProbe) sampleDiskLocked() (*float64, *float64) {
	p.initPDHLocked()
	if !p.pdhReady {
		return nil, nil
	}
	r1, _, _ := p.procPdhCollect.Call(p.pdhQuery)
	if r1 != 0 {
		return nil, nil
	}
	if !p.pdhPrimed {
		p.pdhPrimed = true
		return nil, nil
	}
	readMB := p.readPDHCounterMB(p.pdhReadCounter)
	writeMB := p.readPDHCounterMB(p.pdhWriteCounter)
	return readMB, writeMB
}

func (p *windowsHardwareProbe) readPDHCounterMB(counter uintptr) *float64 {
	if counter == 0 {
		return nil
	}
	var val pdhFmtCounterValue
	r1, _, _ := p.procPdhGetValue.Call(counter, pdhFmtDouble, 0, uintptr(unsafe.Pointer(&val)))
	if r1 != 0 || val.CStatus != 0 || math.IsNaN(val.DoubleValue) || math.IsInf(val.DoubleValue, 0) || val.DoubleValue < 0 {
		return nil
	}
	mb := roundTo(val.DoubleValue/(1024.0*1024.0), 2)
	return &mb
}

func validatedProgramFilesNVMLPath(programFiles string) (string, bool) {
	trimmed := strings.TrimSpace(programFiles)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return "", false
	}
	root := filepath.Clean(trimmed)
	candidate := filepath.Join(root, "NVIDIA Corporation", "NVSMI", "nvml.dll")
	if !filepath.IsAbs(candidate) {
		return "", false
	}
	rel, err := filepath.Rel(root, candidate)
	if err != nil || rel == "" || rel == "." || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", false
	}
	info, err := os.Stat(candidate)
	if err != nil || info.IsDir() {
		return "", false
	}
	return candidate, true
}

func (p *windowsHardwareProbe) initNVML() {
	p.nvmlOnce.Do(func() {
		// Probe System32 exclusively first to prevent DLL search-order hijacking;
		// only fall back to a validated absolute ProgramFiles\NVIDIA Corporation\NVSMI path.
		candidates := []*windows.LazyDLL{windows.NewLazySystemDLL("nvml.dll")}
		if fallbackPath, ok := validatedProgramFilesNVMLPath(os.Getenv("ProgramFiles")); ok {
			candidates = append(candidates, windows.NewLazyDLL(fallbackPath))
		}
		for _, dll := range candidates {
			initProc := dll.NewProc("nvmlInit_v2")
			if initProc.Find() != nil {
				continue
			}
			r1, _, _ := initProc.Call()
			if r1 != nvmlSuccess {
				continue
			}
			p.nvmlDeviceGetCount = dll.NewProc("nvmlDeviceGetCount_v2")
			p.nvmlDeviceGetHandleByIndex = dll.NewProc("nvmlDeviceGetHandleByIndex_v2")
			p.nvmlDeviceGetName = dll.NewProc("nvmlDeviceGetName")
			p.nvmlDeviceGetUtilization = dll.NewProc("nvmlDeviceGetUtilizationRates")
			p.nvmlDeviceGetMemoryInfo = dll.NewProc("nvmlDeviceGetMemoryInfo")
			p.nvmlDeviceGetTemperature = dll.NewProc("nvmlDeviceGetTemperature")
			p.nvmlDeviceGetPowerUsage = dll.NewProc("nvmlDeviceGetPowerUsage")
			p.nvmlDeviceGetEnforcedLimit = dll.NewProc("nvmlDeviceGetEnforcedPowerLimit")
			p.nvmlDeviceGetCurrPcieGen = dll.NewProc("nvmlDeviceGetCurrPcieLinkGeneration")
			p.nvmlDeviceGetMaxPcieGen = dll.NewProc("nvmlDeviceGetMaxPcieLinkGeneration")
			p.nvmlDeviceGetCurrPcieWidth = dll.NewProc("nvmlDeviceGetCurrPcieLinkWidth")
			p.nvmlDeviceGetMaxPcieWidth = dll.NewProc("nvmlDeviceGetMaxPcieLinkWidth")
			p.nvmlDeviceGetPcieThroughput = dll.NewProc("nvmlDeviceGetPcieThroughput")
			p.nvmlReady = true
			return
		}
	})
}

func (p *windowsHardwareProbe) sampleNVML() (HardwareGpuSample, *HardwarePcieSample) {
	p.initNVML()
	if !p.nvmlReady || p.nvmlDeviceGetCount.Find() != nil || p.nvmlDeviceGetHandleByIndex.Find() != nil {
		return HardwareGpuSample{}, nil
	}
	var count uint32
	r1, _, _ := p.nvmlDeviceGetCount.Call(uintptr(unsafe.Pointer(&count)))
	if r1 != nvmlSuccess || count == 0 {
		return HardwareGpuSample{}, nil
	}
	if count > maxEngineTelemetryGpus {
		count = maxEngineTelemetryGpus
	}

	var gpu HardwareGpuSample
	var pcie *HardwarePcieSample
	var totalMemUsed, totalMemTotal uint64
	var hasMemUsed, hasMemTotal bool
	var maxUtil, maxTemp, totalPower, totalPowerLimit float64
	var hasUtil, hasTemp, hasPower, hasPowerLimit bool

	for i := uint32(0); i < count; i++ {
		var handle uintptr
		if r, _, _ := p.nvmlDeviceGetHandleByIndex.Call(uintptr(i), uintptr(unsafe.Pointer(&handle))); r != nvmlSuccess {
			continue
		}
		dev := HardwareGpuDeviceSample{Index: uint64(i)}
		if p.nvmlDeviceGetName.Find() == nil {
			var nameBuf [96]byte
			if r, _, _ := p.nvmlDeviceGetName.Call(handle, uintptr(unsafe.Pointer(&nameBuf[0])), uintptr(len(nameBuf))); r == nvmlSuccess {
				raw := string(nameBuf[:])
				if nul := strings.IndexByte(raw, 0); nul >= 0 {
					raw = raw[:nul]
				}
				dev.Name = sanitizeShortTelemetryString(raw, maxEngineTelemetryShortString)
			}
		}
		if p.nvmlDeviceGetUtilization.Find() == nil {
			var util nvmlUtilization
			if r, _, _ := p.nvmlDeviceGetUtilization.Call(handle, uintptr(unsafe.Pointer(&util))); r == nvmlSuccess {
				v := math.Min(100, float64(util.GPU))
				dev.UtilPct = &v
				if !hasUtil || v > maxUtil {
					maxUtil = v
					hasUtil = true
				}
			}
		}
		if p.nvmlDeviceGetMemoryInfo.Find() == nil {
			var mem nvmlMemory
			if r, _, _ := p.nvmlDeviceGetMemoryInfo.Call(handle, uintptr(unsafe.Pointer(&mem))); r == nvmlSuccess {
				used, total := mem.Used, mem.Total
				dev.MemUsedBytes = &used
				dev.MemTotalBytes = &total
				totalMemUsed += used
				totalMemTotal += total
				hasMemUsed = true
				hasMemTotal = true
			}
		}
		if p.nvmlDeviceGetTemperature.Find() == nil {
			var temp uint32
			if r, _, _ := p.nvmlDeviceGetTemperature.Call(handle, nvmlTemperatureGPU, uintptr(unsafe.Pointer(&temp))); r == nvmlSuccess {
				v := float64(temp)
				dev.TempC = &v
				if !hasTemp || v > maxTemp {
					maxTemp = v
					hasTemp = true
				}
			}
		}
		if p.nvmlDeviceGetPowerUsage.Find() == nil {
			var mw uint32
			if r, _, _ := p.nvmlDeviceGetPowerUsage.Call(handle, uintptr(unsafe.Pointer(&mw))); r == nvmlSuccess {
				w := roundTo(float64(mw)/1000.0, 1)
				dev.PowerW = &w
				totalPower += w
				hasPower = true
			}
		}
		if p.nvmlDeviceGetEnforcedLimit.Find() == nil {
			var mw uint32
			if r, _, _ := p.nvmlDeviceGetEnforcedLimit.Call(handle, uintptr(unsafe.Pointer(&mw))); r == nvmlSuccess {
				w := roundTo(float64(mw)/1000.0, 1)
				dev.PowerLimitW = &w
				totalPowerLimit += w
				hasPowerLimit = true
			}
		}
		if gpu.Name == "" && dev.Name != "" {
			gpu.Name = dev.Name
		}
		gpu.Devices = append(gpu.Devices, dev)
		gpu.Count++

		if pcie == nil {
			var samplePcie HardwarePcieSample
			var sawPcie bool
			if p.nvmlDeviceGetCurrPcieGen.Find() == nil {
				var v uint32
				if r, _, _ := p.nvmlDeviceGetCurrPcieGen.Call(handle, uintptr(unsafe.Pointer(&v))); r == nvmlSuccess && v > 0 {
					u := uint64(v)
					samplePcie.Gen = &u
					sawPcie = true
				}
			}
			if p.nvmlDeviceGetMaxPcieGen.Find() == nil {
				var v uint32
				if r, _, _ := p.nvmlDeviceGetMaxPcieGen.Call(handle, uintptr(unsafe.Pointer(&v))); r == nvmlSuccess && v > 0 {
					u := uint64(v)
					samplePcie.GenMax = &u
					sawPcie = true
				}
			}
			if p.nvmlDeviceGetCurrPcieWidth.Find() == nil {
				var v uint32
				if r, _, _ := p.nvmlDeviceGetCurrPcieWidth.Call(handle, uintptr(unsafe.Pointer(&v))); r == nvmlSuccess && v > 0 {
					u := uint64(v)
					samplePcie.Width = &u
					sawPcie = true
				}
			}
			if p.nvmlDeviceGetMaxPcieWidth.Find() == nil {
				var v uint32
				if r, _, _ := p.nvmlDeviceGetMaxPcieWidth.Call(handle, uintptr(unsafe.Pointer(&v))); r == nvmlSuccess && v > 0 {
					u := uint64(v)
					samplePcie.WidthMax = &u
					sawPcie = true
				}
			}
			if p.nvmlDeviceGetPcieThroughput.Find() == nil {
				var kb uint32
				if r, _, _ := p.nvmlDeviceGetPcieThroughput.Call(handle, nvmlPcieUtilRxBytes, uintptr(unsafe.Pointer(&kb))); r == nvmlSuccess {
					mb := roundTo(float64(kb)/1024.0, 2)
					samplePcie.RxMbS = &mb
					sawPcie = true
				}
				if r, _, _ := p.nvmlDeviceGetPcieThroughput.Call(handle, nvmlPcieUtilTxBytes, uintptr(unsafe.Pointer(&kb))); r == nvmlSuccess {
					mb := roundTo(float64(kb)/1024.0, 2)
					samplePcie.TxMbS = &mb
					sawPcie = true
				}
			}
			if sawPcie {
				pcie = &samplePcie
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

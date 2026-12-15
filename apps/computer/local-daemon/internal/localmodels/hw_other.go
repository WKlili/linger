//go:build !linux && !darwin && !windows

package localmodels

import (
	"context"
	"runtime"
)

type otherHardwareProbe struct{}

func newHardwareProbe() HardwareSampler {
	return &otherHardwareProbe{}
}

func (p *otherHardwareProbe) Sample(_ context.Context, _ bool) HardwareSample {
	threads := uint64(max(runtime.NumCPU(), 1))
	return HardwareSample{
		CPU: HardwareCpuSample{
			PhysicalCores:  &threads,
			LogicalThreads: &threads,
		},
		Memory: HardwareMemorySample{
			Pressure: "unknown",
		},
	}
}

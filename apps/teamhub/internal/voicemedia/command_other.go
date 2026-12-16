//go:build !windows

package voicemedia

import "os/exec"

func hideCommandWindow(*exec.Cmd) {}

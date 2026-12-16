//go:build windows

package voicemedia

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

func hideCommandWindow(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = new(syscall.SysProcAttr)
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags &^= windows.CREATE_NEW_CONSOLE | windows.DETACHED_PROCESS
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
}

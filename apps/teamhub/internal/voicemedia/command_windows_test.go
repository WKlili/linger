//go:build windows

package voicemedia

import (
	"context"
	"os/exec"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"
)

func TestNewCommandContextUsesCreateNoWindow(t *testing.T) {
	cmd := newCommandContext(context.Background(), "ffmpeg", "-version")
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.HideWindow {
		t.Fatalf("newCommandContext missing HideWindow: %+v", cmd.SysProcAttr)
	}
	flags := cmd.SysProcAttr.CreationFlags
	if flags&windows.CREATE_NO_WINDOW == 0 || flags&(windows.CREATE_NEW_CONSOLE|windows.DETACHED_PROCESS) != 0 {
		t.Fatalf("unexpected CreationFlags=%#x", flags)
	}
}

func TestHideCommandWindowReplacesLegacyConsoleFlags(t *testing.T) {
	cmd := exec.Command("ffmpeg")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_NEW_CONSOLE | windows.DETACHED_PROCESS | windows.CREATE_UNICODE_ENVIRONMENT,
	}
	hideCommandWindow(cmd)
	if !cmd.SysProcAttr.HideWindow {
		t.Fatal("hideCommandWindow did not set HideWindow")
	}
	flags := cmd.SysProcAttr.CreationFlags
	if flags&windows.CREATE_NO_WINDOW == 0 ||
		flags&(windows.CREATE_NEW_CONSOLE|windows.DETACHED_PROCESS) != 0 ||
		flags&windows.CREATE_UNICODE_ENVIRONMENT == 0 {
		t.Fatalf("unexpected CreationFlags=%#x", flags)
	}
}

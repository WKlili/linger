//go:build windows

package process

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestHiddenConsoleAndJobAreEstablishedBeforeExecution(t *testing.T) {
	cmd := fixture(t, "wait")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_UNICODE_ENVIRONMENT}
	Prepare(cmd)
	if !cmd.SysProcAttr.HideWindow ||
		cmd.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 ||
		cmd.SysProcAttr.CreationFlags&windows.CREATE_NEW_CONSOLE != 0 ||
		cmd.SysProcAttr.CreationFlags&windows.DETACHED_PROCESS != 0 ||
		cmd.SysProcAttr.CreationFlags&windows.CREATE_UNICODE_ENVIRONMENT == 0 {
		t.Fatalf("unexpected console configuration: %+v", cmd.SysProcAttr)
	}
	if err := Start(cmd); err != nil {
		t.Fatal(err)
	}
	defer Release(cmd)
	if WaitEmpty(cmd, 0) {
		t.Fatal("running child missing from job")
	}
	if err := Signal(cmd, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil {
		t.Fatal("killed child succeeded")
	}
	if !WaitEmpty(cmd, 3*time.Second) {
		t.Fatal("job termination unconfirmed")
	}
}

func TestDirectChildBreakawaySurvivesJobRelease(t *testing.T) {
	cmd := fixture(t, "orphan")
	marker := filepath.Join(t.TempDir(), "ready")
	cmd.Env = append(cmd.Env, "LINGER_OWNERSHIP_READY="+marker)
	if err := StartDirectChild(cmd); err != nil {
		t.Fatal(err)
	}
	var pid int
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if data, err := os.ReadFile(marker); err == nil && len(data) > 0 {
			pid, err = strconv.Atoi(string(data))
			if err != nil {
				t.Fatal(err)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("fixture failed to signal readiness")
		}
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	Release(cmd)
	grandchild, err := windows.OpenProcess(windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(grandchild)
	defer func() { _ = windows.TerminateProcess(grandchild, 1) }()
	event, err := windows.WaitForSingleObject(grandchild, 0)
	if err != nil {
		t.Fatal(err)
	}
	if event == windows.WAIT_OBJECT_0 {
		t.Fatalf("grandchild %d died when the direct-child job closed", pid)
	}
}

func TestUnstartedWindowsCommandIsNotOwned(t *testing.T) {
	cmd := exec.Command("not-started")
	if WaitEmpty(cmd, 0) {
		t.Fatal("unstarted command reported empty job")
	}
}

// Job accounting drops a process as soon as it starts to exit; a confirmed
// empty job must also mean every descendant's process object is signalled.
func TestEmptyJobWaitsForDescendantTeardown(t *testing.T) {
	cmd := fixture(t, "tree")
	marker := filepath.Join(t.TempDir(), "ready")
	cmd.Env = append(cmd.Env, "LINGER_OWNERSHIP_READY="+marker)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	if err := Start(cmd); err != nil {
		t.Fatal(err)
	}
	defer Release(cmd)
	var pid int
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		// os.WriteFile creates the marker before it writes the PID.
		if data, err := os.ReadFile(marker); err == nil && len(data) > 0 {
			pid, err = strconv.Atoi(string(data))
			if err != nil {
				t.Fatal(err)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("fixture failed to signal readiness")
		}
	}
	grandchild, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(grandchild)
	if err := Signal(cmd, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Wait() }()
	if !WaitEmpty(cmd, 3*time.Second) {
		t.Fatal("job termination unconfirmed")
	}
	if event, err := windows.WaitForSingleObject(grandchild, 0); err != nil || event != windows.WAIT_OBJECT_0 {
		t.Fatalf("grandchild %d still running after confirmed cleanup", pid)
	}
}

func TestHideWindowReplacesLegacyConsoleFlags(t *testing.T) {
	cmd := exec.Command("cmd.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_NEW_CONSOLE | windows.DETACHED_PROCESS | windows.CREATE_UNICODE_ENVIRONMENT,
	}
	HideWindow(cmd)
	if !cmd.SysProcAttr.HideWindow {
		t.Fatal("HideWindow did not set SysProcAttr.HideWindow")
	}
	if cmd.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 {
		t.Fatalf("HideWindow did not set CREATE_NO_WINDOW: %#x", cmd.SysProcAttr.CreationFlags)
	}
	if cmd.SysProcAttr.CreationFlags&(windows.CREATE_NEW_CONSOLE|windows.DETACHED_PROCESS) != 0 {
		t.Fatalf("HideWindow kept conflicting console flags: %#x", cmd.SysProcAttr.CreationFlags)
	}
	if cmd.SysProcAttr.CreationFlags&windows.CREATE_UNICODE_ENVIRONMENT == 0 {
		t.Fatalf("HideWindow dropped existing creation flags: %#x", cmd.SysProcAttr.CreationFlags)
	}
}

func TestWindowedCreateClearsHiddenConsoleFlags(t *testing.T) {
	cmd := exec.Command("cmd.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_UNICODE_ENVIRONMENT}
	Prepare(cmd)
	var windowed platformResource
	if err := windowed.create(cmd, runOptions{windowed: true}); err != nil {
		t.Fatal(err)
	}
	defer windowed.close()
	if cmd.SysProcAttr.HideWindow {
		t.Fatal("windowed launch kept HideWindow=true")
	}
	if cmd.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW != 0 {
		t.Fatalf("windowed launch kept CREATE_NO_WINDOW: %#x", cmd.SysProcAttr.CreationFlags)
	}
	if cmd.SysProcAttr.CreationFlags&windows.CREATE_SUSPENDED == 0 || cmd.SysProcAttr.CreationFlags&windows.CREATE_UNICODE_ENVIRONMENT == 0 {
		t.Fatalf("windowed launch lost required flags: %#x", cmd.SysProcAttr.CreationFlags)
	}

	hiddenCmd := exec.Command("cmd.exe")
	Prepare(hiddenCmd)
	var hidden platformResource
	if err := hidden.create(hiddenCmd, runOptions{}); err != nil {
		t.Fatal(err)
	}
	defer hidden.close()
	if !hiddenCmd.SysProcAttr.HideWindow ||
		hiddenCmd.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 ||
		hiddenCmd.SysProcAttr.CreationFlags&windows.CREATE_SUSPENDED == 0 {
		t.Fatalf("default launch missing hidden job flags: %+v", hiddenCmd.SysProcAttr)
	}
}

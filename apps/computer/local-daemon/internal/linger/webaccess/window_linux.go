//go:build linux

package webaccess

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

//go:embed read_window_linux.py
var readWindowLinuxScript string

func linuxPyAtspiAvailable(pythonBin string, env []string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, pythonBin, "-c",
		`import gi; gi.require_version("Atspi", "2.0"); from gi.repository import Atspi; import pyatspi`)
	cmd.Env = stripProxyEnv(env)
	return cmd.Run() == nil
}

func checkDesktopAvailable(env []string) error {
	if strings.TrimSpace(envLookup(env, "DISPLAY")) == "" && strings.TrimSpace(envLookup(env, "WAYLAND_DISPLAY")) == "" {
		return fmt.Errorf("%w: DISPLAY and WAYLAND_DISPLAY are unset", ErrDesktopUnavailable)
	}
	pythonBin := linuxPythonExecutable()
	if pythonBin == "" {
		return fmt.Errorf("%w: python3 is required to read Linux browser accessibility tree", ErrDesktopUnavailable)
	}
	if !linuxPyAtspiAvailable(pythonBin, env) {
		return fmt.Errorf("%w: python3 pyatspi/Atspi is required to read Linux browser accessibility tree", ErrDesktopUnavailable)
	}
	return nil
}

func linuxPythonExecutable() string {
	if _, err := os.Stat("/usr/bin/python3"); err == nil {
		return "/usr/bin/python3"
	}
	if p, err := exec.LookPath("python3"); err == nil {
		return p
	}
	return ""
}

func withEnvValue(env []string, key, value string) []string {
	out := withoutEnvKey(env, key)
	return append(out, key+"="+value)
}

func snapshotLinuxFrames(ctx context.Context, pythonBin, profileDir string, env []string) (bool, string, error) {
	snapCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(snapCtx, pythonBin, "-u", "-c", readWindowLinuxScript, "0", profileDir, "list")
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		return false, "", fmt.Errorf("snapshot existing Linux browser frames: %w", err)
	}
	var decoded struct {
		OK      bool     `json:"ok"`
		Code    string   `json:"code"`
		Error   string   `json:"error"`
		Running bool     `json:"running"`
		Frames  []string `json:"frames"`
	}
	if err := json.Unmarshal(out, &decoded); err != nil {
		return false, "", fmt.Errorf("decode Linux browser frame snapshot: %w", err)
	}
	if !decoded.OK {
		if decoded.Code == "desktop_unavailable" {
			return decoded.Running, "", fmt.Errorf("%w: %s", ErrDesktopUnavailable, decoded.Error)
		}
		return decoded.Running, "", fmt.Errorf("snapshot existing Linux browser frames failed: %s", decoded.Error)
	}
	if len(decoded.Frames) == 0 {
		return decoded.Running, "", nil
	}
	encoded, err := json.Marshal(decoded.Frames)
	if err != nil {
		return decoded.Running, "", fmt.Errorf("encode Linux browser frame exclusions: %w", err)
	}
	return decoded.Running, string(encoded), nil
}

// waitLinuxEverydayBrowserSettle starts the everyday browser without a target
// URL and waits until its restored AT-SPI frames settle so every user window is
// excluded before CH4 opens its own --new-window.
func waitLinuxEverydayBrowserSettle(ctx context.Context, executable, pythonBin, profileDir string, baseArgs, env []string) (string, error) {
	coldCmd := exec.Command(executable, baseArgs...)
	coldCmd.Env = env
	if err := coldCmd.Start(); err != nil {
		return "", fmt.Errorf("launch linux zero-CDP browser: %w", err)
	}
	go func() { _ = coldCmd.Wait() }()

	deadline := time.Now().Add(everydayBrowserColdStartWait)
	lastFrames := ""
	stableSince := time.Time{}
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		running, frames, snapErr := snapshotLinuxFrames(ctx, pythonBin, profileDir, env)
		if snapErr == nil && running {
			if stableSince.IsZero() || frames != lastFrames {
				lastFrames = frames
				stableSince = time.Now()
			} else if (frames != "" && time.Since(stableSince) >= everydayBrowserSettle) ||
				(frames == "" && time.Since(stableSince) >= everydayBrowserEmptySettle) {
				return frames, nil
			}
		}
		if err := sleepWithContext(ctx, 200*time.Millisecond); err != nil {
			return "", err
		}
	}
	return "", fmt.Errorf("linux everyday browser did not finish restoring windows before timeout")
}

func openAndReadAnonymousWindow(ctx context.Context, executable, profileDir, targetURL, proxyURL string, env []string, isSERP bool) (windowSnapshot, error) {
	return openAndReadZeroCDPWindow(ctx, executable, profileDir, anonymousWindowBrowserArgs(profileDir, targetURL, proxyURL), nil, env, isSERP, false)
}

func openAndReadLoggedInWindow(ctx context.Context, executable, targetURL string, env []string) (windowSnapshot, error) {
	profileDirName := everydayBrowserProfileDir(executable, env)
	return openAndReadZeroCDPWindow(ctx, executable, "everyday:"+strings.ToLower(filepath.Base(executable)), loggedInWindowBrowserArgs(targetURL, profileDirName), loggedInWindowBaseArgs(profileDirName), env, false, true)
}

func openAndReadZeroCDPWindow(ctx context.Context, executable, profileDir string, args, coldStartArgs, env []string, isSERP, keepExisting bool) (windowSnapshot, error) {
	pythonBin := linuxPythonExecutable()
	if pythonBin == "" {
		return windowSnapshot{}, fmt.Errorf("%w: python3 is required to read Linux browser accessibility tree", ErrDesktopUnavailable)
	}
	browserEnv := stripProxyEnv(env)
	browserEnv = withEnvValue(browserEnv, "ACCESSIBILITY_ENABLED", "1")
	browserEnv = withEnvValue(browserEnv, "GTK_MODULES", "gail:atk-bridge")
	browserEnv = withEnvValue(browserEnv, "NO_AT_BRIDGE", "0")

	excludeFrames := ""
	if keepExisting {
		existingRunning, frames, snapErr := snapshotLinuxFrames(ctx, pythonBin, profileDir, browserEnv)
		if snapErr != nil {
			return windowSnapshot{}, snapErr
		}
		if existingRunning {
			excludeFrames = frames
		} else {
			var settleErr error
			excludeFrames, settleErr = waitLinuxEverydayBrowserSettle(ctx, executable, pythonBin, profileDir, coldStartArgs, browserEnv)
			if settleErr != nil {
				return windowSnapshot{}, settleErr
			}
		}
	}

	browserCmd := exec.Command(executable, args...)
	browserCmd.Env = browserEnv

	if keepExisting {
		// Launch detached in the user's everyday browser so we never kill
		// their browser process; the reader closes only the newly opened window.
		if err := browserCmd.Start(); err != nil {
			return windowSnapshot{}, fmt.Errorf("launch linux zero-CDP browser: %w", err)
		}
		go func() { _ = browserCmd.Wait() }()
	} else {
		procCtx, stopBrowser := context.WithCancel(context.Background())
		var browserErr error
		browserDone := make(chan struct{})
		go func() {
			browserErr = process.RunWindowed(procCtx, browserCmd, time.Second)
			close(browserDone)
		}()
		defer func() {
			stopBrowser()
			select {
			case <-browserDone:
			case <-time.After(5 * time.Second):
			}
		}()

		select {
		case <-browserDone:
			return windowSnapshot{}, formatEarlyBrowserExitError("linux", browserErr)
		case <-time.After(250 * time.Millisecond):
		case <-ctx.Done():
			return windowSnapshot{}, ctx.Err()
		}
	}

	budgetStr, serpFlag := windowReaderBudget(ctx, isSERP)
	closeFlag := "0"
	if keepExisting {
		closeFlag = "1"
	}
	// Pass pid=0 so read_window_linux.py matches by profileDir (either
	// --user-data-dir=<profileDir> for CH3 or everyday:<binary> for CH4)
	// without racing on browserCmd.Process or missing launcher wrapper children.
	readerCmd := exec.CommandContext(ctx, pythonBin, "-u", "-c", readWindowLinuxScript,
		"0", profileDir, budgetStr, serpFlag, excludeFrames, closeFlag)
	readerCmd.Env = browserEnv
	output, err := readerCmd.Output()
	if err != nil {
		return windowSnapshot{}, formatWindowReaderExecError("linux", err)
	}
	return decodeWindowReaderOutput("linux", output)
}

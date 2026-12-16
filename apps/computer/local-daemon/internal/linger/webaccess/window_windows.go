//go:build windows

package webaccess

import (
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

//go:embed read_window_windows.ps1
var readWindowWindowsScript string

func checkDesktopAvailable(_ []string) error {
	if err := localtools.DesktopSessionReady(); err != nil {
		return fmt.Errorf("%w: %w", ErrDesktopUnavailable, err)
	}
	return nil
}

func snapshotWindowsHandles(ctx context.Context, profileB64 string, env []string) (bool, int, []int, error) {
	snapCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	script := fmt.Sprintf(
		"$ProfileDir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('%s')); $BudgetSecs = 4; $IsSerp = 0; $ListOnly = 1; $PreferredPid = 0; $ExcludeHandles = @(); $CloseWindow = 0;\n%s",
		profileB64, readWindowWindowsScript,
	)
	cmd := exec.CommandContext(snapCtx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-")
	process.Prepare(cmd)
	cmd.Stdin = strings.NewReader(script)
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		return false, 0, nil, fmt.Errorf("snapshot existing Windows browser handles: %w", err)
	}
	var decoded struct {
		OK      bool   `json:"ok"`
		Error   string `json:"error"`
		Running bool   `json:"running"`
		PIDs    []int  `json:"pids"`
		Handles []int  `json:"handles"`
	}
	if err := json.Unmarshal(out, &decoded); err != nil {
		return false, 0, nil, fmt.Errorf("decode Windows browser handle snapshot: %w", err)
	}
	if !decoded.OK {
		return decoded.Running, 0, nil, fmt.Errorf("snapshot existing Windows browser handles failed: %s", decoded.Error)
	}
	preferredPID := 0
	if len(decoded.PIDs) > 0 {
		preferredPID = decoded.PIDs[0]
	}
	return decoded.Running, preferredPID, decoded.Handles, nil
}

func handlesKey(handles []int) string {
	if len(handles) == 0 {
		return ""
	}
	parts := make([]string, len(handles))
	for i, h := range handles {
		parts[i] = strconv.Itoa(h)
	}
	return strings.Join(parts, ",")
}

// waitWindowsEverydayBrowserSettle starts the everyday browser without a target
// URL and waits until its restored window handles settle so every user window
// is excluded before CH4 opens its own --new-window.
func waitWindowsEverydayBrowserSettle(ctx context.Context, executable, profileB64 string, baseArgs, env []string) (int, []int, error) {
	coldCmd := exec.Command(executable, baseArgs...)
	coldCmd.Env = env
	if err := coldCmd.Start(); err != nil {
		return 0, nil, fmt.Errorf("launch Windows zero-CDP browser: %w", err)
	}
	go func() { _ = coldCmd.Wait() }()

	deadline := time.Now().Add(everydayBrowserColdStartWait)
	lastKey := ""
	stableSince := time.Time{}
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return 0, nil, ctx.Err()
		}
		running, preferredPID, handles, snapErr := snapshotWindowsHandles(ctx, profileB64, env)
		if snapErr == nil && running {
			key := handlesKey(handles)
			if stableSince.IsZero() || key != lastKey {
				lastKey = key
				stableSince = time.Now()
			} else if (len(handles) > 0 && time.Since(stableSince) >= everydayBrowserSettle) ||
				(len(handles) == 0 && time.Since(stableSince) >= everydayBrowserEmptySettle) {
				return preferredPID, handles, nil
			}
		}
		if err := sleepWithContext(ctx, 250*time.Millisecond); err != nil {
			return 0, nil, err
		}
	}
	return 0, nil, fmt.Errorf("Windows everyday browser did not finish restoring windows before timeout")
}

func openAndReadAnonymousWindow(ctx context.Context, executable, profileDir, targetURL, proxyURL string, env []string, isSERP bool) (windowSnapshot, error) {
	return openAndReadZeroCDPWindow(ctx, executable, profileDir, anonymousWindowBrowserArgs(profileDir, targetURL, proxyURL), nil, env, isSERP, false)
}

func openAndReadLoggedInWindow(ctx context.Context, executable, targetURL string, env []string) (windowSnapshot, error) {
	profileDirName := everydayBrowserProfileDir(executable, env)
	return openAndReadZeroCDPWindow(ctx, executable, "everyday:"+strings.ToLower(filepath.Base(executable)), loggedInWindowBrowserArgs(targetURL, profileDirName), loggedInWindowBaseArgs(profileDirName), env, false, true)
}

func openAndReadZeroCDPWindow(ctx context.Context, executable, profileDir string, args, coldStartArgs, env []string, isSERP, keepExisting bool) (windowSnapshot, error) {
	cleanEnv := stripProxyEnv(env)
	// Encode profileDir as ASCII base64 so PowerShell 5.1 stdin decoding
	// (which uses the active OEM code page) never corrupts non-ASCII %TEMP%
	// paths or smart quotes.
	profileB64 := base64.StdEncoding.EncodeToString([]byte(profileDir))

	preferredPID := 0
	var excludeHandles []int
	if keepExisting {
		existingRunning, pid, handles, snapErr := snapshotWindowsHandles(ctx, profileB64, cleanEnv)
		if snapErr != nil {
			return windowSnapshot{}, snapErr
		}
		if existingRunning {
			preferredPID = pid
			excludeHandles = handles
		} else {
			var settleErr error
			preferredPID, excludeHandles, settleErr = waitWindowsEverydayBrowserSettle(ctx, executable, profileB64, coldStartArgs, cleanEnv)
			if settleErr != nil {
				return windowSnapshot{}, settleErr
			}
		}
	}

	browserCmd := exec.Command(executable, args...)
	browserCmd.Env = cleanEnv

	if keepExisting {
		// Launch detached in the user's everyday browser so we never kill
		// their browser process; the reader closes only the newly opened window.
		if err := browserCmd.Start(); err != nil {
			return windowSnapshot{}, fmt.Errorf("launch Windows zero-CDP browser: %w", err)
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
			return windowSnapshot{}, formatEarlyBrowserExitError("Windows", browserErr)
		case <-time.After(300 * time.Millisecond):
		case <-ctx.Done():
			return windowSnapshot{}, ctx.Err()
		}
	}

	budgetStr, serpFlag := windowReaderBudget(ctx, isSERP)
	excludeExpr := "@()"
	if len(excludeHandles) > 0 {
		parts := make([]string, 0, len(excludeHandles))
		for _, h := range excludeHandles {
			parts = append(parts, strconv.Itoa(h))
		}
		excludeExpr = "@(" + strings.Join(parts, ",") + ")"
	}
	closeFlag := "0"
	if keepExisting {
		closeFlag = "1"
	}
	script := fmt.Sprintf(
		"$ProfileDir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('%s')); $BudgetSecs = %s; $IsSerp = %s; $ListOnly = 0; $PreferredPid = %d; $ExcludeHandles = %s; $CloseWindow = %s;\n%s",
		profileB64, budgetStr, serpFlag, preferredPID, excludeExpr, closeFlag, readWindowWindowsScript,
	)
	readerCmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-")
	process.Prepare(readerCmd)
	readerCmd.Stdin = strings.NewReader(script)
	readerCmd.Env = cleanEnv
	output, err := readerCmd.Output()
	if err != nil {
		return windowSnapshot{}, formatWindowReaderExecError("Windows", err)
	}
	return decodeWindowReaderOutput("Windows", output)
}

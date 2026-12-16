//go:build darwin

package webaccess

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

//go:embed read_window_darwin.jxa
var readWindowDarwinScript string

func darwinAccessibilityTrusted(env []string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e",
		`ObjC.import("ApplicationServices"); $.AXIsProcessTrusted() ? "1" : "0";`)
	cmd.Env = stripProxyEnv(env)
	out, err := cmd.Output()
	return err == nil && strings.TrimSpace(string(out)) == "1"
}

func checkDesktopAvailable(env []string) error {
	if err := localtools.DesktopSessionReady(); err != nil {
		return fmt.Errorf("%w: %w", ErrDesktopUnavailable, err)
	}
	if !darwinAccessibilityTrusted(env) {
		return fmt.Errorf("%w: macOS Accessibility permission is not granted", ErrDesktopUnavailable)
	}
	return nil
}

func macAppBundlePath(executable string) string {
	idx := strings.Index(executable, ".app/")
	if idx < 0 {
		return ""
	}
	return executable[:idx+4]
}

func findBrowserPID(ctx context.Context, executable, profileDir string) (int, error) {
	out, err := exec.CommandContext(ctx, "/bin/ps", "-axww", "-o", "pid=,args=").Output()
	if err != nil {
		return 0, fmt.Errorf("inspect running macOS browser processes: %w", err)
	}
	bundle := macAppBundlePath(executable)
	for _, line := range strings.Split(string(out), "\n") {
		pidText, args, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok {
			continue
		}
		if strings.Contains(args, "--type=") {
			continue
		}
		if profileDir != "" {
			if !strings.Contains(args, "--user-data-dir="+profileDir) {
				continue
			}
		} else {
			if strings.Contains(args, "--user-data-dir=") {
				continue
			}
			matched := strings.HasPrefix(args, executable)
			if !matched && bundle != "" {
				matched = strings.Contains(args, bundle+"/Contents/MacOS/")
			}
			if !matched {
				continue
			}
		}
		if pid, parseErr := strconv.Atoi(strings.TrimSpace(pidText)); parseErr == nil && pid > 0 {
			return pid, nil
		}
	}
	return 0, nil
}

func terminateDarwinPID(pid int) {
	if pid <= 0 {
		return
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return
	}
	_ = proc.Signal(syscall.SIGTERM)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if syscall.Kill(pid, 0) != nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = proc.Signal(syscall.SIGKILL)
	killDeadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(killDeadline) {
		if syscall.Kill(pid, 0) != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func snapshotDarwinWindowIDs(ctx context.Context, pid int, env []string) (string, error) {
	if pid <= 0 {
		return "", nil
	}
	snapCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(snapCtx, "/usr/bin/osascript", "-l", "JavaScript", "-", strconv.Itoa(pid), "list")
	cmd.Env = env
	cmd.Stdin = strings.NewReader(readWindowDarwinScript)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("snapshot existing macOS browser windows: %w", err)
	}
	var decoded struct {
		OK        bool     `json:"ok"`
		Code      string   `json:"code"`
		Error     string   `json:"error"`
		WindowIDs []string `json:"window_ids"`
	}
	if err := json.Unmarshal(out, &decoded); err != nil {
		return "", fmt.Errorf("decode macOS browser window snapshot: %w", err)
	}
	if !decoded.OK {
		if decoded.Code == "desktop_unavailable" {
			return "", fmt.Errorf("%w: %s", ErrDesktopUnavailable, decoded.Error)
		}
		return "", fmt.Errorf("snapshot existing macOS browser windows failed: %s", decoded.Error)
	}
	return strings.Join(decoded.WindowIDs, ","), nil
}

func launchDarwinEverydayBrowser(ctx context.Context, executable, bundle string, args, env []string) error {
	if bundle != "" {
		openArgs := append([]string{"-g", "-n", "-a", bundle, "--args"}, args...)
		openCmd := exec.CommandContext(ctx, "/usr/bin/open", openArgs...)
		openCmd.Env = env
		if out, err := openCmd.CombinedOutput(); err != nil {
			return fmt.Errorf("launch macOS zero-CDP browser: %s: %w", strings.TrimSpace(string(out)), err)
		}
		return nil
	}
	directCmd := exec.Command(executable, args...)
	directCmd.Env = env
	if err := directCmd.Start(); err != nil {
		return fmt.Errorf("launch macOS zero-CDP browser: %w", err)
	}
	go func() { _ = directCmd.Wait() }()
	return nil
}

// waitDarwinEverydayBrowserSettle starts the everyday browser without a target
// URL and waits until its restored windows settle so every user window is
// captured in the exclusion set before CH4 opens its own --new-window.
func waitDarwinEverydayBrowserSettle(ctx context.Context, executable, bundle string, baseArgs, env []string) (int, string, error) {
	if err := launchDarwinEverydayBrowser(ctx, executable, bundle, baseArgs, env); err != nil {
		return 0, "", err
	}
	deadline := time.Now().Add(everydayBrowserColdStartWait)
	lastIDs := ""
	stableSince := time.Time{}
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return 0, "", ctx.Err()
		}
		pid, err := findBrowserPID(ctx, executable, "")
		if err != nil {
			return 0, "", err
		}
		if pid > 0 {
			ids, snapErr := snapshotDarwinWindowIDs(ctx, pid, env)
			if snapErr == nil {
				if stableSince.IsZero() || ids != lastIDs {
					lastIDs = ids
					stableSince = time.Now()
				} else if (ids != "" && time.Since(stableSince) >= everydayBrowserSettle) ||
					(ids == "" && time.Since(stableSince) >= everydayBrowserEmptySettle) {
					return pid, ids, nil
				}
			}
		}
		if err := sleepWithContext(ctx, 200*time.Millisecond); err != nil {
			return 0, "", err
		}
	}
	return 0, "", errors.New("macOS everyday browser did not finish restoring windows before timeout")
}

func openAndReadAnonymousWindow(ctx context.Context, executable, profileDir, targetURL, proxyURL string, env []string, isSERP bool) (windowSnapshot, error) {
	return openAndReadZeroCDPWindow(ctx, executable, profileDir, anonymousWindowBrowserArgs(profileDir, targetURL, proxyURL), nil, env, isSERP, false)
}

func openAndReadLoggedInWindow(ctx context.Context, executable, targetURL string, env []string) (windowSnapshot, error) {
	profileDirName := everydayBrowserProfileDir(executable, env)
	return openAndReadZeroCDPWindow(ctx, executable, "", loggedInWindowBrowserArgs(targetURL, profileDirName), loggedInWindowBaseArgs(profileDirName), env, false, true)
}

func openAndReadZeroCDPWindow(ctx context.Context, executable, profileDir string, browserArgs, coldStartArgs, env []string, isSERP, keepExisting bool) (windowSnapshot, error) {
	cleanEnv := stripProxyEnv(env)
	bundle := macAppBundlePath(executable)

	existingPID := 0
	excludeWindowIDs := ""
	if keepExisting {
		var findErr error
		existingPID, findErr = findBrowserPID(ctx, executable, profileDir)
		if findErr != nil {
			return windowSnapshot{}, findErr
		}
		if existingPID > 0 {
			var snapErr error
			excludeWindowIDs, snapErr = snapshotDarwinWindowIDs(ctx, existingPID, cleanEnv)
			if snapErr != nil {
				return windowSnapshot{}, snapErr
			}
		} else {
			var settleErr error
			existingPID, excludeWindowIDs, settleErr = waitDarwinEverydayBrowserSettle(ctx, executable, bundle, coldStartArgs, cleanEnv)
			if settleErr != nil {
				return windowSnapshot{}, settleErr
			}
		}
	}

	pid := existingPID
	if keepExisting {
		if err := launchDarwinEverydayBrowser(ctx, executable, bundle, browserArgs, cleanEnv); err != nil {
			return windowSnapshot{}, err
		}
	} else if bundle != "" {
		// Register cleanup BEFORE launching `open` so cancelling during cold
		// start still discovers and terminates the throwaway Chrome process.
		defer func() {
			if pid == 0 {
				deadline := time.Now().Add(2 * time.Second)
				for pid == 0 && time.Now().Before(deadline) {
					pid, _ = findBrowserPID(context.Background(), executable, profileDir)
					if pid == 0 {
						time.Sleep(100 * time.Millisecond)
					}
				}
			}
			terminateDarwinPID(pid)
		}()

		openArgs := append([]string{"-g", "-n", "-a", bundle, "--args"}, browserArgs...)
		openCmd := exec.CommandContext(ctx, "/usr/bin/open", openArgs...)
		openCmd.Env = cleanEnv
		if out, err := openCmd.CombinedOutput(); err != nil {
			return windowSnapshot{}, fmt.Errorf("launch macOS zero-CDP browser: %s: %w", strings.TrimSpace(string(out)), err)
		}
	} else {
		directCmd := exec.Command(executable, browserArgs...)
		directCmd.Env = cleanEnv
		procCtx, stopBrowser := context.WithCancel(context.Background())
		var browserErr error
		browserDone := make(chan struct{})
		go func() {
			browserErr = process.RunWindowed(procCtx, directCmd, time.Second)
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
			return windowSnapshot{}, formatEarlyBrowserExitError("macOS", browserErr)
		case <-time.After(250 * time.Millisecond):
		case <-ctx.Done():
			return windowSnapshot{}, ctx.Err()
		}
	}

	waitDeadline := time.Now().Add(8 * time.Second)
	for pid == 0 && time.Now().Before(waitDeadline) {
		if ctx.Err() != nil {
			return windowSnapshot{}, ctx.Err()
		}
		pid, _ = findBrowserPID(ctx, executable, profileDir)
		if pid == 0 {
			time.Sleep(150 * time.Millisecond)
		}
	}
	if pid == 0 {
		return windowSnapshot{}, errors.New("macOS zero-CDP browser process did not appear")
	}

	budgetStr, serpFlag := windowReaderBudget(ctx, isSERP)
	closeFlag := "0"
	if keepExisting {
		closeFlag = "1"
	}
	readerCmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-",
		strconv.Itoa(pid), budgetStr, serpFlag, excludeWindowIDs, closeFlag)
	readerCmd.Env = cleanEnv
	readerCmd.Stdin = strings.NewReader(readWindowDarwinScript)
	output, err := readerCmd.Output()
	if err != nil {
		return windowSnapshot{}, formatWindowReaderExecError("macOS", err)
	}
	return decodeWindowReaderOutput("macOS", output)
}

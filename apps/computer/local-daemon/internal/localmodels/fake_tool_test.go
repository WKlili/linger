package localmodels

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The test binary doubles as a fake localmodels tool: a Library under test
// runs os.Args[0] as its "python" with LOCALMODELS_FAKE_TOOL=1. The fake
// reads its behavior from files in LOCALMODELS_STATE:
//
//   - status.json is what `library status` prints; status-exit makes it
//     fail with that exit code.
//   - <verb>.json is a fakeScript for every other verb.
//   - calls.log records each call's arguments and tool environment.
//   - jobs/<pid> exists while a download or load runs.
//   - speech-<verb>-start-delay-ms delays that speech verb's first output.
func TestMain(m *testing.M) {
	if os.Getenv("LOCALMODELS_FAKE_TOOL") == "1" {
		os.Exit(runFakeTool(os.Args[1:]))
	}
	os.Exit(m.Run())
}

type fakeScript struct {
	Lines []fakeLine `json:"lines"`
	Exit  int        `json:"exit"`
	// StatusAfter replaces status.json before the tool exits.
	StatusAfter json.RawMessage `json:"status_after,omitempty"`
	// MarkCancelled makes this call (a cancel) mark the download cancelled.
	MarkCancelled bool `json:"mark_cancelled,omitempty"`
}

type fakeLine struct {
	Line     json.RawMessage `json:"line"`
	DelayMS  int             `json:"delay_ms,omitempty"`
	WaitFile string          `json:"wait_file,omitempty"`
	// CancelAware lines stop the call with CANCELLED once a cancel ran.
	CancelAware bool `json:"cancel_aware,omitempty"`
}

func runFakeTool(args []string) int {
	if os.Getenv("LOCALMODELS_CUSTOM_FAKE_TOOL") == "1" {
		return runCustomFakeTool(args)
	}
	state := os.Getenv("LOCALMODELS_STATE")
	if len(args) >= 6 && strings.Join(args[:5], " ") == "-P -s -m localmodels speech" {
		return runFakeSpeechTool(state, args[5:])
	}
	if len(args) >= 6 && strings.Join(args[:5], " ") == "-P -s -m localmodels tts" {
		return runFakeTtsTool(state, args[5:])
	}
	if len(args) >= 6 && strings.Join(args[:5], " ") == "-P -s -m localmodels stack" {
		return runFakeStackTool(state, args[5:])
	}
	if len(args) >= 6 && strings.Join(args[:5], " ") == "-P -s -m localmodels setup" {
		return runFakeSetupTool(state, args[5:])
	}
	if len(args) < 6 || strings.Join(args[:5], " ") != "-P -s -m localmodels library" {
		fmt.Fprintln(os.Stderr, "unexpected invocation", args)
		return 3
	}
	verb := args[5]
	if verb == "download" || verb == "load" || verb == "upgrade" {
		defer trackFakeJob(state)()
	}
	log, _ := os.OpenFile(filepath.Join(state, "calls.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	_, _ = fmt.Fprintf(log, "%s|PYTHONPATH=%s|cwd=%s|PI_CODING_AGENT_DIR=%s\n", strings.Join(args[5:], " "), os.Getenv("PYTHONPATH"), workingDirectory(), os.Getenv("PI_CODING_AGENT_DIR"))
	_ = log.Close()
	if verb == "status" {
		waitGate := filepath.Join(state, "status-wait")
		if _, err := os.Stat(waitGate); err == nil {
			_ = os.WriteFile(filepath.Join(state, "status-entered"), []byte("1"), 0o600)
			waitForGateRemoval(waitGate, 30*time.Second)
		}
		if code, err := os.ReadFile(filepath.Join(state, "status-exit")); err == nil {
			var exit int
			_, _ = fmt.Sscan(string(code), &exit)
			fmt.Fprintln(os.Stderr, "error: library status failed: /private/path")
			return exit
		}
		status, err := readFileRetrying(filepath.Join(state, "status.json"))
		if err != nil {
			return 1
		}
		_, _ = os.Stdout.Write(status)
		return 0
	}
	if verb == "unload" && len(args) >= 7 && args[6] == "--all" {
		if rawErr, err := os.ReadFile(filepath.Join(state, "unload-all-stderr")); err == nil {
			_, _ = os.Stderr.Write(rawErr)
		}
		if rawCode, err := os.ReadFile(filepath.Join(state, "unload-all-exit")); err == nil {
			var exit int
			_, _ = fmt.Sscan(string(rawCode), &exit)
			if data, err := readFileRetrying(filepath.Join(state, "unload-all.json")); err == nil {
				_, _ = os.Stdout.Write(data)
			}
			return exit
		}
		if data, err := readFileRetrying(filepath.Join(state, "unload-all.json")); err == nil {
			_, _ = os.Stdout.Write(data)
			return 0
		}
		fmt.Fprintln(os.Stderr, "localmodels library unload: error: unrecognized arguments: --all")
		return 2
	}
	scriptFile := filepath.Join(state, verb+".json")
	if verb == "upgrade" && slices.Contains(args, "--stage-only") {
		stageScript := filepath.Join(state, "upgrade-stage.json")
		if _, statErr := os.Stat(stageScript); statErr == nil {
			scriptFile = stageScript
		}
	}
	if len(args) >= 7 && !strings.HasPrefix(args[6], "-") {
		perModel := filepath.Join(state, verb+"-"+sanitizeModelFilename(args[6])+".json")
		if _, statErr := os.Stat(perModel); statErr == nil {
			scriptFile = perModel
		}
	}
	encoded, err := os.ReadFile(scriptFile)
	if err != nil {
		return 1
	}
	var script fakeScript
	if err := json.Unmarshal(encoded, &script); err != nil {
		return 1
	}
	if script.MarkCancelled {
		_ = os.WriteFile(filepath.Join(state, "cancelled"), nil, 0o600)
	}
	for _, line := range script.Lines {
		if line.WaitFile != "" {
			waitForGateRemoval(filepath.Join(state, line.WaitFile), 30*time.Second)
		}
		time.Sleep(time.Duration(line.DelayMS) * time.Millisecond)
		if _, err := os.Stat(filepath.Join(state, "cancelled")); line.CancelAware && err == nil {
			fmt.Printf(`{"schema":"localmodels.library-event/v1","event":"error","ok":false,"code":"CANCELLED","detail":"the download was cancelled","model":%q}`+"\n", args[6])
			return 130
		}
		fmt.Println(string(line.Line))
	}
	if script.StatusAfter != nil {
		if err := writeFileAtomic(state, "status.json", script.StatusAfter); err != nil {
			fmt.Fprintf(os.Stderr, "write status.json: %v\n", err)
			return 1
		}
	}
	return script.Exit
}

func runCustomFakeTool(args []string) int {
	argvPath := os.Getenv("LOCALMODELS_CUSTOM_ARGV_CAPTURE")
	stdinPath := os.Getenv("LOCALMODELS_CUSTOM_STDIN_CAPTURE")
	// Only custom calls are captured: the status refreshes around a job would
	// otherwise overwrite what the custom call received.
	if len(args) < 7 || args[5] != "custom" {
		return 1
	}
	_ = os.WriteFile(argvPath, []byte(strings.Join(args, " ")), 0o600)
	stdin, _ := io.ReadAll(os.Stdin)
	_ = os.WriteFile(stdinPath, stdin, 0o600)
	switch args[6] {
	case "search":
		fmt.Println(`{"schema":"localmodels.library-custom-search/v1","ok":true,"query":"qwen","hub":"huggingface","format":"compatible","platform":"linux","arch":"x86_64","supported_formats":["gguf"],"results":[{"hub":"huggingface","repo_id":"bartowski/Qwen2.5-7B-Instruct-GGUF","url":"https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF","title":"Qwen2.5-7B-Instruct-GGUF","owner":"bartowski","format":"gguf","downloads":100,"likes":10,"gated":false,"compatible":true}],"warnings":[{"hub":"modelscope","code":"HUB_UNREACHABLE","detail":"ModelScope HTTP 400 with hf_SuperSecretReadOnlyToken987654321"},{"hub":"elsewhere","code":"HUB_UNREACHABLE","detail":"unknown hub"}]}`)
	case "probe":
		fmt.Println(`{"schema":"localmodels.library-custom-probe/v1","ok":true,"outcome":"gated","hub_http_status":401,"token_provided":true,"access_reason":"not_found_or_private","repo":{"hub":"huggingface","repo_id":"meta-llama/Llama-3.1-8B-GGUF","url":"https://huggingface.co/meta-llama/Llama-3.1-8B-GGUF"}}`)
	case "download":
		var input struct {
			RepoID string `json:"repo_id"`
		}
		if json.Unmarshal(stdin, &input) != nil || input.RepoID == "" {
			fmt.Println(`{"schema":"localmodels.library-event/v1","event":"error","ok":false,"code":"INVALID_REPO_SPEC","detail":"invalid JSON on standard input"}`)
			return 2
		}
		fmt.Println(`{"schema":"localmodels.library-event/v1","event":"progress","model":"custom.hf.bartowski--qwen:Q4_K_M","phase":"download","done":10,"total":100,"shard_index":1,"shard_count":2}`)
		fmt.Println(`{"schema":"localmodels.library-event/v1","event":"result","model":"custom.hf.bartowski--qwen:Q4_K_M","ok":true}`)
	default:
		return 1
	}
	return 0
}

func readFileRetrying(path string) ([]byte, error) {
	// On Windows, a concurrent atomic rename can transiently reject opens
	// with a sharing violation; retry briefly unless the file is absent.
	deadline := time.Now().Add(2 * time.Second)
	for {
		data, err := os.ReadFile(path)
		if err == nil || os.IsNotExist(err) || !time.Now().Before(deadline) {
			return data, err
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func writeFileAtomic(dir, name string, data []byte) error {
	temp, err := os.CreateTemp(dir, "."+name+".*.tmp")
	if err != nil {
		return err
	}
	tmpPath := temp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := temp.Write(data); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		return err
	}
	target := filepath.Join(dir, name)
	// On Windows, replacing a file opened by a concurrent status subprocess
	// can fail transiently with a sharing or access error.
	deadline := time.Now().Add(2 * time.Second)
	for {
		err = os.Rename(tmpPath, target)
		if err == nil {
			cleanup = false
			return nil
		}
		if !time.Now().Before(deadline) {
			return err
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func waitForGateRemoval(gatePath string, timeout time.Duration) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(gatePath); err != nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func workingDirectory() string {
	directory, _ := os.Getwd()
	return directory
}

func runFakeSpeechTool(state string, args []string) int {
	if len(args) < 1 {
		return 3
	}
	verb := args[0]
	if verb == "download" || verb == "load" {
		defer trackFakeJob(state)()
	}
	log, _ := os.OpenFile(filepath.Join(state, "calls.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	_, _ = fmt.Fprintf(log, "speech %s\n", strings.Join(args, " "))
	_ = log.Close()

	if rawCode, err := os.ReadFile(filepath.Join(state, "speech-exit")); err == nil {
		var exit int
		_, _ = fmt.Sscan(string(rawCode), &exit)
		if rawErr, err := os.ReadFile(filepath.Join(state, "speech-stderr")); err == nil {
			_, _ = os.Stderr.Write(rawErr)
		}
		return exit
	}
	if rawDelay, err := os.ReadFile(filepath.Join(state, "speech-"+verb+"-start-delay-ms")); err == nil {
		var delay int
		_, _ = fmt.Sscan(string(rawDelay), &delay)
		time.Sleep(time.Duration(delay) * time.Millisecond)
	}
	if rawExit, err := os.ReadFile(filepath.Join(state, "speech-"+verb+"-exit")); err == nil {
		var exit int
		_, _ = fmt.Sscan(string(rawExit), &exit)
		if exit != 0 {
			fmt.Fprintf(os.Stderr, "simulated %s failure\n", verb)
			return exit
		}
	}
	if verb == "download" && len(args) >= 2 && args[1] == "bad-model" {
		fmt.Println(`{"schema":"localmodels.speech-event/v1","event":"error","ok":false,"code":"MODEL_UNKNOWN","message":"unknown","model":"bad-model"}`)
		return 2
	}
	if verb == "remove" && len(args) >= 2 && args[1] == "bad-model" {
		// JSON verbs pretty-print their terminal document across lines.
		fmt.Print("{\n \"schema\": \"localmodels.speech-event/v1\",\n \"event\": \"error\",\n \"ok\": false,\n \"code\": \"MODEL_UNKNOWN\",\n \"message\": \"unknown speech model\",\n \"model\": \"bad-model\"\n}\n")
		return 2
	}
	if verb == "status" {
		waitGate := filepath.Join(state, "speech-status-wait")
		if _, err := os.Stat(waitGate); err == nil {
			// Read the pre-mutation status snapshot before signaling entry so
			// concurrent mutations cannot change what this in-flight read returns.
			data, readErr := readFileRetrying(filepath.Join(state, "speech-status.json"))
			_ = os.WriteFile(filepath.Join(state, "speech-status-entered"), []byte("1"), 0o600)
			waitForGateRemoval(waitGate, 30*time.Second)
			if readErr != nil {
				return 1
			}
			_, _ = os.Stdout.Write(data)
			return 0
		}
	}
	if encoded, err := readFileRetrying(filepath.Join(state, "speech-"+verb+"-script.json")); err == nil {
		return runFakeSidecarScript(state, "speech-status.json", encoded)
	}
	if data, err := readFileRetrying(filepath.Join(state, "speech-"+verb+".json")); err == nil {
		_, _ = os.Stdout.Write(data)
		return 0
	}
	switch verb {
	case "download", "load":
		fmt.Println(`{"schema":"localmodels.speech-event/v1","event":"progress","done_bytes":10,"total_bytes":100}`)
		if verb == "load" {
			if hold, err := os.ReadFile(filepath.Join(state, "speech-load-hold-model")); err == nil && len(args) >= 2 && strings.TrimSpace(string(hold)) == args[1] {
				time.Sleep(10 * time.Second)
			}
		}
		return 0
	case "configure":
		fmt.Println(`{"schema":"localmodels.speech-config/v1","config":{"language":"zh"}}`)
		return 0
	default:
		fmt.Println(`{"schema":"localmodels.speech-event/v1","event":"done"}`)
		return 0
	}
}

func runFakeTtsTool(state string, args []string) int {
	if len(args) < 1 {
		return 3
	}
	verb := args[0]
	if verb == "download" || verb == "load" {
		defer trackFakeJob(state)()
	}
	log, _ := os.OpenFile(filepath.Join(state, "calls.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	_, _ = fmt.Fprintf(log, "tts %s\n", strings.Join(args, " "))
	_ = log.Close()

	if verb == "--help" {
		if rawCode, err := os.ReadFile(filepath.Join(state, "tts-help-exit")); err == nil {
			var exit int
			_, _ = fmt.Sscan(string(rawCode), &exit)
			return exit
		}
		fmt.Println("usage: localmodels tts ...")
		return 0
	}
	if rawCode, err := os.ReadFile(filepath.Join(state, "tts-exit")); err == nil {
		var exit int
		_, _ = fmt.Sscan(string(rawCode), &exit)
		if rawErr, err := os.ReadFile(filepath.Join(state, "tts-stderr")); err == nil {
			_, _ = os.Stderr.Write(rawErr)
		}
		return exit
	}
	if verb == "download" && len(args) >= 2 && args[1] == "bad-model" {
		fmt.Println(`{"schema":"localmodels.tts-event/v1","event":"error","ok":false,"code":"MODEL_UNKNOWN","message":"unknown","model":"bad-model"}`)
		return 2
	}
	if verb == "remove" && len(args) >= 2 && args[1] == "bad-model" {
		fmt.Print("{\n \"schema\": \"localmodels.tts-event/v1\",\n \"event\": \"error\",\n \"ok\": false,\n \"code\": \"MODEL_UNKNOWN\",\n \"message\": \"unknown tts model\",\n \"model\": \"bad-model\"\n}\n")
		return 2
	}
	if verb == "voices" {
		for i := 1; i+1 < len(args); i++ {
			if args[i] == "--model" {
				if data, err := os.ReadFile(filepath.Join(state, "tts-voices-"+args[i+1]+".json")); err == nil {
					_, _ = os.Stdout.Write(data)
					return 0
				}
			}
		}
	}
	if rawExit, err := os.ReadFile(filepath.Join(state, "tts-"+verb+"-exit")); err == nil {
		var exit int
		_, _ = fmt.Sscan(string(rawExit), &exit)
		if exit != 0 {
			fmt.Fprintf(os.Stderr, "simulated tts %s failure\n", verb)
			return exit
		}
	}
	if encoded, err := readFileRetrying(filepath.Join(state, "tts-"+verb+"-script.json")); err == nil {
		return runFakeSidecarScript(state, "tts-status.json", encoded)
	}
	if data, err := readFileRetrying(filepath.Join(state, "tts-"+verb+".json")); err == nil {
		_, _ = os.Stdout.Write(data)
		return 0
	}
	switch verb {
	case "download", "load":
		fmt.Println(`{"schema":"localmodels.tts-event/v1","event":"progress","done_bytes":10,"total_bytes":100}`)
		if verb == "load" {
			if hold, err := os.ReadFile(filepath.Join(state, "tts-load-hold-model")); err == nil && len(args) >= 2 {
				var heldModel string
				if json.Unmarshal(hold, &heldModel) != nil {
					heldModel = strings.TrimSpace(string(hold))
				}
				if heldModel == args[1] {
					time.Sleep(10 * time.Second)
				}
			}
		}
		return 0
	case "configure":
		fmt.Println(`{"schema":"localmodels.tts-config/v1","config":{"voice":"zf_001"}}`)
		return 0
	default:
		fmt.Println(`{"schema":"localmodels.tts-event/v1","event":"done"}`)
		return 0
	}
}

func runFakeSetupTool(state string, args []string) int {
	log, _ := os.OpenFile(filepath.Join(state, "calls.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	_, _ = fmt.Fprintf(log, "setup %s\n", strings.Join(args, " "))
	_ = log.Close()
	include := false
	for _, arg := range args {
		if arg == "--include-models" {
			include = true
			break
		}
	}
	if include {
		if _, err := os.Stat(filepath.Join(state, "setup-inspect-reject-include")); err == nil {
			fmt.Fprintln(os.Stderr, "localmodels setup inspect: error: unrecognized arguments: --include-models")
			return 2
		}
	}
	name := "setup-inspect.json"
	if include {
		if _, err := os.Stat(filepath.Join(state, "setup-inspect-include.json")); err == nil {
			name = "setup-inspect-include.json"
		}
	}
	data, err := readFileRetrying(filepath.Join(state, name))
	if err != nil {
		fmt.Fprintln(os.Stderr, "missing setup inspect fixture")
		return 1
	}
	_, _ = os.Stdout.Write(data)
	return 0
}

func runFakeStackTool(state string, args []string) int {
	log, _ := os.OpenFile(filepath.Join(state, "calls.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	_, _ = fmt.Fprintf(
		log,
		"stack %s|LOCALMODELS_BIFROST_DIR=%s|LOCALMODELS_BIFROST_ADDR=%s\n",
		strings.Join(args, " "),
		os.Getenv("LOCALMODELS_BIFROST_DIR"),
		os.Getenv("LOCALMODELS_BIFROST_ADDR"),
	)
	_ = log.Close()
	if len(args) > 0 && (args[0] == "hardware" || args[0] == "plan") {
		return runFakeStackRead(state, args)
	}

	hasAll := false
	for _, arg := range args {
		if arg == "--all" {
			hasAll = true
			break
		}
	}
	prefix := "stack-down"
	if hasAll {
		prefix = "stack-down-all"
	}
	if rawDelay, err := os.ReadFile(filepath.Join(state, prefix+"-delay-ms")); err == nil {
		var delay int
		_, _ = fmt.Sscan(string(rawDelay), &delay)
		time.Sleep(time.Duration(delay) * time.Millisecond)
	}
	if rawErr, err := os.ReadFile(filepath.Join(state, prefix+"-stderr")); err == nil {
		_, _ = os.Stderr.Write(rawErr)
	}
	if rawCode, err := os.ReadFile(filepath.Join(state, prefix+"-exit")); err == nil {
		var exit int
		_, _ = fmt.Sscan(string(rawCode), &exit)
		if data, err := readFileRetrying(filepath.Join(state, prefix+".json")); err == nil {
			_, _ = os.Stdout.Write(data)
		}
		return exit
	}
	if data, err := readFileRetrying(filepath.Join(state, prefix+".json")); err == nil {
		_, _ = os.Stdout.Write(data)
		return 0
	}
	if hasAll {
		fmt.Fprintln(os.Stderr, "localmodels stack down: error: unrecognized arguments: --all")
		return 2
	}
	fmt.Println(`{"schema":"localmodels.stack-down/v1","ok":true,"parts":[],"notes":[]}`)
	return 0
}

func runFakeStackRead(state string, args []string) int {
	verb := args[0]
	if verb == "hardware" {
		data, err := readFileRetrying(filepath.Join(state, "stack-hardware.json"))
		if err != nil {
			fmt.Fprintln(os.Stderr, "missing stack hardware fixture")
			return 1
		}
		_, _ = os.Stdout.Write(data)
		return 0
	}
	exitCode := 0
	if raw, err := os.ReadFile(filepath.Join(state, "stack-plan-exit")); err == nil {
		_, _ = fmt.Sscan(string(raw), &exitCode)
	}
	if data, err := readFileRetrying(filepath.Join(state, "stack-plan-stdout.json")); err == nil {
		_, _ = os.Stdout.Write(data)
	}
	out := ""
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "--out" {
			out = args[i+1]
		}
	}
	if out != "" {
		if data, err := readFileRetrying(filepath.Join(state, "stack-plan.json")); err == nil && exitCode == 0 {
			_ = os.WriteFile(out, data, 0o600)
		}
	}
	return exitCode
}

func runFakeSidecarScript(state, statusFile string, encoded []byte) int {
	var script fakeScript
	if err := json.Unmarshal(encoded, &script); err != nil {
		return 1
	}
	for _, line := range script.Lines {
		if line.WaitFile != "" {
			waitForGateRemoval(filepath.Join(state, line.WaitFile), 30*time.Second)
		}
		if line.DelayMS > 0 {
			time.Sleep(time.Duration(line.DelayMS) * time.Millisecond)
		}
		fmt.Println(string(line.Line))
	}
	if script.StatusAfter != nil {
		if err := writeFileAtomic(state, statusFile, script.StatusAfter); err != nil {
			fmt.Fprintf(os.Stderr, "write %s: %v\n", statusFile, err)
			return 1
		}
	}
	return script.Exit
}

func trackFakeJob(state string) func() {
	pid := os.Getpid()
	pidStr := strconv.Itoa(pid)
	// Record the process identity before creating the active marker so test
	// cleanup waits until the OS finishes tearing down the child process
	// (releasing kit/ CWD and job output handles on Windows), while still
	// recognizing children terminated via Process.Kill whose defer never ran.
	if ident, inspected := inspectOSProcessIdentity(pid); inspected && ident != nil {
		if encoded, err := json.Marshal(ident); err == nil {
			pidDir := filepath.Join(state, "job-pids")
			if os.MkdirAll(pidDir, 0o700) == nil {
				_ = writeFileAtomic(pidDir, pidStr+".json", encoded)
			}
		}
	}
	marker := filepath.Join(state, "jobs", pidStr)
	_ = os.MkdirAll(filepath.Dir(marker), 0o700)
	_ = os.WriteFile(marker, nil, 0o600)
	return func() { _ = os.Remove(marker) }
}

func hasRunningFakeJobs(root string) bool {
	jobEntries, jobErr := os.ReadDir(filepath.Join(root, "state", "jobs"))
	pidDir := filepath.Join(root, "state", "job-pids")
	pidEntries, pidErr := os.ReadDir(pidDir)

	verified := make(map[int]bool)
	if pidErr == nil {
		for _, entry := range pidEntries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(pidDir, entry.Name()))
			if err != nil {
				continue
			}
			var ident diskProcessIdentity
			if err := json.Unmarshal(raw, &ident); err != nil || ident.PID <= 1 {
				continue
			}
			current, inspected := inspectOSProcessIdentity(ident.PID)
			if inspected {
				if current != nil && current.PID == ident.PID && current.UID == ident.UID && current.Started == ident.Started {
					return true
				}
				verified[ident.PID] = true
				continue
			}
			if alive, known := fakePIDAliveFallback(ident.PID); known {
				if alive {
					return true
				}
				verified[ident.PID] = true
			}
		}
	}
	if jobErr != nil {
		return false
	}
	for _, entry := range jobEntries {
		if entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err == nil {
			if verified[pid] {
				continue
			}
			current, inspected := inspectOSProcessIdentity(pid)
			if inspected {
				if current != nil && current.UID == currentProcessUID() {
					return true
				}
				continue
			}
			if alive, known := fakePIDAliveFallback(pid); known {
				if alive {
					return true
				}
				continue
			}
		}
		return true
	}
	return false
}

// fakeTool lays out a Tool that runs the fake.
type fakeTool struct {
	t     *testing.T
	tool  Tool
	state string
}

func newFakeTool(t *testing.T) *fakeTool {
	t.Helper()
	// The tool reports its working directory as the OS resolves it, and on
	// macOS the temporary directory sits behind the /var symlink.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Jobs outlive Library/SpeechLibrary/TtsLibrary.Close and touch this
	// directory until they exit; wait for them before the TempDir cleanup
	// removes it. Cleanups run last-registered first, so this runs after
	// every Close.
	t.Cleanup(func() {
		waitFor(t, "the fake tool's jobs to exit", func() bool {
			return !hasRunningFakeJobs(root)
		})
		// On Windows, an exiting child holds an open working-directory handle on
		// kit until kernel process teardown finishes after marker removal.
		waitFor(t, "the fake tool's kit directory to be removable", func() bool {
			err := os.RemoveAll(filepath.Join(root, "kit"))
			return err == nil || os.IsNotExist(err)
		})
	})
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	tool := Tool{
		Python: executable, ModuleDirectory: filepath.Join(root, "kit"),
		StateDirectory: filepath.Join(root, "state"), BaseDirectory: filepath.Join(root, "models"),
	}
	for _, directory := range []string{tool.ModuleDirectory, tool.StateDirectory, tool.BaseDirectory} {
		if err := os.MkdirAll(directory, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return &fakeTool{t: t, tool: tool, state: tool.StateDirectory}
}

func (f *fakeTool) write(name string, value any) {
	f.t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		f.t.Fatal(err)
	}
	if err := writeFileAtomic(f.state, name, encoded); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fakeTool) script(verb string, script fakeScript) { f.write(verb+".json", script) }

func (f *fakeTool) calls() []string {
	encoded, _ := os.ReadFile(filepath.Join(f.state, "calls.log"))
	return strings.Split(strings.TrimSpace(string(encoded)), "\n")
}

// status is a library-status/v1 document with the given model states.
func status(models ...map[string]any) map[string]any {
	if models == nil {
		models = []map[string]any{}
	}
	return map[string]any{
		"schema": "localmodels.library-status/v1", "tool_version": "0.9.0", "observed_at": "2026-11-13T08:00:00+00:00",
		"host": map[string]any{
			"platform": "linux", "arch": "x86_64", "os_label": "Ubuntu 24.04", "engine_label": "llama.cpp b11370 · CUDA",
			"ram_total_bytes": 64 << 30, "disk_free_bytes": 500 << 30,
			"gpus":  []any{map[string]any{"index": 0, "uuid": "GPU-1", "name": "RTX 4090", "total_bytes": 24 << 30, "free_bytes": 20 << 30}},
			"extra": "ignored",
		},
		"pools": []any{
			map[string]any{"id": "gpu:0", "total_bytes": 24 << 30, "used_bytes": 0, "holders": []any{}},
			map[string]any{"id": "system", "total_bytes": 51 << 30, "used_bytes": 1 << 30, "holders": []any{
				map[string]any{"kind": "component", "id": "embedding", "name": "Embedding", "bytes": 1 << 30},
			}},
		},
		"models": models,
	}
}

// testPiModel is the Pi key localmodels reports for testModel while it is on
// the Computer.
const testPiModel = "localmodels-library/localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"

func model(id, state string) map[string]any {
	entry := map[string]any{
		"id": id, "name": "Qwen3 4B", "description": "A small model.", "quant": "Q4_K_M",
		"context_tokens": 32768, "vision": false, "download_bytes": 3 << 30, "memory_bytes": 4 << 30,
		"fit": "gpu", "recommended": false, "availability": map[string]any{"downloadable": true},
		"pool": "gpu:0", "state": state,
	}
	if state != "absent" && state != "downloading" {
		entry["pi_model"] = testPiModel
	}
	switch state {
	case "loaded":
		entry["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18100/v1", "gateway_model": "localmodels-library/" + id}
		entry["tokens_per_second"] = 41.5
	case "downloading":
		entry["download"] = map[string]any{"step": "download", "done_bytes": 1 << 30, "total_bytes": 3 << 30, "bytes_per_second": 1 << 20}
	}
	return entry
}

func progressLine(id, phase string, done, total int) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"schema":"localmodels.library-event/v1","event":"progress","model":%q,"phase":%q,"done":%d,"total":%d,"bytes_per_second":1048576}`, id, phase, done, total))
}

func resultLine(id string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":{"id":%q}}`, id))
}

func errorLine(id, code, extra string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"schema":"localmodels.library-event/v1","event":"error","ok":false,"code":%q,"detail":"refused by the fake","model":%q%s}`, code, id, extra))
}

package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
)

// ErrLocalModelsStateMismatch reports that POST /localmodels/stop targeted a
// localmodels state directory owned by a different home than this Daemon.
var ErrLocalModelsStateMismatch = errors.New("localmodels state directory mismatch")

// ErrLocalModelsKitUpdateBusy reports that a localmodels kit update operation
// is already in progress.
var ErrLocalModelsKitUpdateBusy = errors.New("localmodels kit update already in progress")

// ErrLocalModelsKitUpdateDisabled reports that the localmodels kit updater is
// disabled on this Daemon (for example under a developer checkout override).
var ErrLocalModelsKitUpdateDisabled = errors.New("localmodels kit updater is disabled")

// LocalModelsKitUpdateRequest configures one POST /localmodels/kit-update call.
type LocalModelsKitUpdateRequest struct {
	Action            string `json:"action"`
	ForceRetry        bool   `json:"force_retry,omitempty"`
	Channel           string `json:"channel,omitempty"`
	FeedURL           string `json:"feed_url,omitempty"`
	AutoUpdateEnabled *bool  `json:"auto_update_enabled,omitempty"`
}

// LocalModelsKitUpdateController is optionally implemented by a Controller
// that owns localmodels kit update status and lifecycle actions.
type LocalModelsKitUpdateController interface {
	LocalModelsKitUpdateStatus(context.Context) (any, error)
	LocalModelsKitUpdateAction(context.Context, LocalModelsKitUpdateRequest) (any, error)
}

// ShutdownOptions configures optional local-model teardown during Daemon shutdown.
type ShutdownOptions struct {
	StopLocalModels bool `json:"stop_localmodels,omitempty"`
}

// LocalModelsStopOptions configures one POST /localmodels/stop request.
type LocalModelsStopOptions struct {
	TimeoutMs       int    `json:"timeout_ms,omitempty"`
	StateDir        string `json:"state_dir,omitempty"`
	FoundationsRoot string `json:"foundations_root,omitempty"`
	KeepController  bool   `json:"keep_controller,omitempty"`
}

// LocalModelsStopController is optionally implemented by a Controller that
// owns localmodels stop orchestration.
type LocalModelsStopController interface {
	StopLocalModels(context.Context, LocalModelsStopOptions) (any, error)
}

// LocalModelsOwner is optionally implemented by a Controller that can name
// the localmodels state directory it owns. Stateless setup CLIs use it to
// fence offline prepare when a live Daemon already owns that directory.
type LocalModelsOwner interface {
	LocalModelsStateDirectory() string
}

// ShutdownOptionsController is optionally implemented by a Controller that
// honors ShutdownOptions on POST /shutdown and POST /shutdown-if-idle.
type ShutdownOptionsController interface {
	ShutdownWithOptions(ShutdownOptions)
}

type Controller interface {
	Status(context.Context) (map[string]any, error)
	Runtimes(context.Context) (any, error)
	Runners(context.Context) (any, error)
	Runner(context.Context, string) (any, bool, error)
	StopRunner(context.Context, string) (any, bool, error)
	Services(context.Context) (any, error)
	StartService(context.Context, ServiceStart) (any, bool, error)
	StopService(context.Context, string) (any, bool, error)
	Shutdown()
	ShutdownIfIdle() int
}

type ServiceStart struct {
	Name    string   `json:"name"`
	Command string   `json:"command"`
	Args    []string `json:"args"`
	Cwd     string   `json:"cwd"`
}

type Server struct {
	socketPath    string
	controller    Controller
	browserBridge http.Handler
	server        *http.Server
	listener      net.Listener
}

// SetBrowserBridge mounts the local browser-extension bridge handler under
// /browser/ on the owner-only control server.
func (s *Server) SetBrowserBridge(handler http.Handler) {
	s.browserBridge = handler
}

func New(stateDirectory string, controller Controller) (*Server, error) {
	if controller == nil {
		return nil, errors.New("control server requires a controller")
	}
	socketPath, err := SocketPath(stateDirectory)
	if err != nil {
		return nil, err
	}
	return &Server{socketPath: socketPath, controller: controller}, nil
}

func (s *Server) handle(writer http.ResponseWriter, request *http.Request) {
	if s.browserBridge != nil && strings.HasPrefix(request.URL.Path, "/browser/") {
		s.browserBridge.ServeHTTP(writer, request)
		return
	}
	if request.ContentLength > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return
	}
	ctx := request.Context()
	switch request.URL.Path {
	case "/status":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, err := s.controller.Status(ctx)
		writeResult(writer, data, err)
	case "/runtimes":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, err := s.controller.Runtimes(ctx)
		writeResult(writer, data, err)
	case "/runners":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, err := s.controller.Runners(ctx)
		writeResult(writer, data, err)
	case "/services":
		if request.Method == http.MethodGet {
			if !requireEmptyBody(writer, request) {
				return
			}
			data, err := s.controller.Services(ctx)
			writeResult(writer, data, err)
			return
		}
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		input, ok := readServiceStart(writer, request)
		if !ok {
			return
		}
		data, started, err := s.controller.StartService(ctx, input)
		if err != nil {
			writeResult(writer, nil, err)
			return
		}
		if !started {
			writeError(writer, http.StatusConflict, "service_already_running", "Managed service is already running")
			return
		}
		writeResult(writer, data, nil)
	case "/localmodels/owner":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		owner, supported := s.controller.(LocalModelsOwner)
		if !supported {
			writeError(writer, http.StatusNotFound, "not_found", "Local models owner is not available")
			return
		}
		writeResult(writer, map[string]string{"state_dir": owner.LocalModelsStateDirectory()}, nil)
	case "/localmodels/stop":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		input, ok := readLocalModelsStopOptions(writer, request)
		if !ok {
			return
		}
		stopper, supported := s.controller.(LocalModelsStopController)
		if !supported {
			writeError(writer, http.StatusNotImplemented, "not_implemented", "Local models stop is not supported")
			return
		}
		data, err := stopper.StopLocalModels(ctx, input)
		if errors.Is(err, ErrLocalModelsStateMismatch) {
			writeError(writer, http.StatusConflict, "state_dir_mismatch", "Daemon owns a different localmodels state directory")
			return
		}
		writeResult(writer, data, err)
	case "/localmodels/kit-update":
		updater, supported := s.controller.(LocalModelsKitUpdateController)
		if !supported {
			writeError(writer, http.StatusNotImplemented, "not_implemented", "Local models kit update is not supported")
			return
		}
		switch request.Method {
		case http.MethodGet:
			if !requireEmptyBody(writer, request) {
				return
			}
			data, err := updater.LocalModelsKitUpdateStatus(ctx)
			writeResult(writer, data, err)
		case http.MethodPost:
			input, ok := readLocalModelsKitUpdateRequest(writer, request)
			if !ok {
				return
			}
			data, err := updater.LocalModelsKitUpdateAction(ctx, input)
			if errors.Is(err, ErrLocalModelsKitUpdateBusy) {
				writeError(writer, http.StatusConflict, "update_in_progress", "A localmodels kit update operation is already in progress")
				return
			}
			if errors.Is(err, ErrLocalModelsKitUpdateDisabled) {
				writeError(writer, http.StatusConflict, "updater_disabled", "Local models kit updater is disabled")
				return
			}
			writeResult(writer, data, err)
		default:
			writeMethod(writer)
		}
	case "/shutdown":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		opts, ok := readShutdownOptions(writer, request)
		if !ok {
			return
		}
		writeResult(writer, map[string]any{"accepted": true}, nil)
		go s.triggerShutdown(opts)
	case "/shutdown-if-idle":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		opts, ok := readShutdownOptions(writer, request)
		if !ok {
			return
		}
		if active := s.controller.ShutdownIfIdle(); active > 0 {
			writeError(writer, http.StatusConflict, "operations_active", fmt.Sprintf("Cannot stop while %d Agent Operations are active", active))
			return
		}
		writeResult(writer, map[string]any{"accepted": true}, nil)
		go s.triggerShutdown(opts)
	default:
		s.handleDynamic(writer, request)
	}
}

func (s *Server) handleDynamic(writer http.ResponseWriter, request *http.Request) {
	ctx := request.Context()
	if name, ok := dynamicPath(request.URL.Path, "/services/", "/stop"); ok {
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, found, err := s.controller.StopService(ctx, name)
		if err != nil {
			writeResult(writer, nil, err)
		} else if !found {
			writeError(writer, http.StatusNotFound, "service_not_found", "Managed service not found")
		} else {
			writeResult(writer, data, nil)
		}
		return
	}
	if agentID, ok := dynamicPath(request.URL.Path, "/runners/", "/stop"); ok {
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, found, err := s.controller.StopRunner(ctx, agentID)
		if err != nil {
			writeResult(writer, nil, err)
		} else if !found {
			writeError(writer, http.StatusNotFound, "runner_not_found", "Runner not found")
		} else {
			writeResult(writer, data, nil)
		}
		return
	}
	if agentID, ok := dynamicPath(request.URL.Path, "/runners/", ""); ok {
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, found, err := s.controller.Runner(ctx, agentID)
		if err != nil {
			writeResult(writer, nil, err)
		} else if !found {
			writeError(writer, http.StatusNotFound, "runner_not_found", "Runner not found")
		} else {
			writeResult(writer, data, nil)
		}
		return
	}
	writeError(writer, http.StatusNotFound, "not_found", "Control route not found")
}

func dynamicPath(path, prefix, suffix string) (string, bool) {
	if !strings.HasPrefix(path, prefix) || !strings.HasSuffix(path, suffix) {
		return "", false
	}
	encoded := strings.TrimSuffix(strings.TrimPrefix(path, prefix), suffix)
	if encoded == "" || strings.Contains(encoded, "/") {
		return "", false
	}
	value, err := url.PathUnescape(encoded)
	return value, err == nil && value != "" && !strings.Contains(value, "/")
}

func requireEmptyBody(writer http.ResponseWriter, request *http.Request) bool {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return false
	}
	if len(body) != 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Control request body must be empty")
		return false
	}
	return true
}

func (s *Server) triggerShutdown(opts ShutdownOptions) {
	if controller, ok := s.controller.(ShutdownOptionsController); ok {
		controller.ShutdownWithOptions(opts)
		return
	}
	s.controller.Shutdown()
}

func readOptionalJSONBody(writer http.ResponseWriter, request *http.Request, target any) bool {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return false
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return true
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return false
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return false
	}
	return true
}

func readShutdownOptions(writer http.ResponseWriter, request *http.Request) (ShutdownOptions, bool) {
	var opts ShutdownOptions
	if !readOptionalJSONBody(writer, request, &opts) {
		return ShutdownOptions{}, false
	}
	return opts, true
}

func readLocalModelsStopOptions(writer http.ResponseWriter, request *http.Request) (LocalModelsStopOptions, bool) {
	var opts LocalModelsStopOptions
	if !readOptionalJSONBody(writer, request, &opts) {
		return LocalModelsStopOptions{}, false
	}
	if opts.TimeoutMs < 0 || opts.TimeoutMs > 5*60*1000 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels stop timeout")
		return LocalModelsStopOptions{}, false
	}
	return opts, true
}

func readLocalModelsKitUpdateRequest(writer http.ResponseWriter, request *http.Request) (LocalModelsKitUpdateRequest, bool) {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil || len(strings.TrimSpace(string(body))) == 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update request")
		return LocalModelsKitUpdateRequest{}, false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return LocalModelsKitUpdateRequest{}, false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	var req LocalModelsKitUpdateRequest
	if err := decoder.Decode(&req); err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update request")
		return LocalModelsKitUpdateRequest{}, false
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update request")
		return LocalModelsKitUpdateRequest{}, false
	}
	switch req.Action {
	case "check", "apply", "rollback", "dismiss":
	case "set_auto_update":
		if req.AutoUpdateEnabled == nil {
			writeError(writer, http.StatusBadRequest, "bad_request", "set_auto_update requires auto_update_enabled")
			return LocalModelsKitUpdateRequest{}, false
		}
	default:
		writeError(writer, http.StatusBadRequest, "bad_request", "Unsupported localmodels kit update action")
		return LocalModelsKitUpdateRequest{}, false
	}
	if req.Channel != "" && req.Channel != "stable" && req.Channel != "next" {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update channel")
		return LocalModelsKitUpdateRequest{}, false
	}
	if req.FeedURL != "" {
		if len(req.FeedURL) > 1024 || strings.TrimSpace(req.FeedURL) != req.FeedURL {
			writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update feed URL")
			return LocalModelsKitUpdateRequest{}, false
		}
		parsed, parseErr := url.Parse(req.FeedURL)
		if parseErr != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" || parsed.User != nil {
			writeError(writer, http.StatusBadRequest, "bad_request", "Localmodels kit update feed URL must be HTTPS")
			return LocalModelsKitUpdateRequest{}, false
		}
	}
	return req, true
}

func readServiceStart(writer http.ResponseWriter, request *http.Request) (ServiceStart, bool) {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil || len(body) == 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return ServiceStart{}, false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return ServiceStart{}, false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	var input ServiceStart
	if decoder.Decode(&input) != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return ServiceStart{}, false
	}
	return input, true
}

func writeMethod(writer http.ResponseWriter) {
	writeError(writer, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
}

func writeResult(writer http.ResponseWriter, data any, err error) {
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "internal_error", "Control request failed")
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"version": 1, "ok": true, "data": data})
}

func writeError(writer http.ResponseWriter, status int, code, message string) {
	writeJSON(writer, status, map[string]any{"version": 1, "ok": false, "error": map[string]any{"code": code, "message": message}})
}

func writeJSON(writer http.ResponseWriter, status int, value any) {
	encoded, err := json.Marshal(value)
	if err != nil {
		writer.WriteHeader(http.StatusInternalServerError)
		return
	}
	writer.Header().Set("content-type", "application/json")
	writer.WriteHeader(status)
	_, _ = writer.Write(encoded)
}

package native

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
)

// StructuredAPIError describes a structured provider API error object decoded
// from a JSON body or an embedded JSON payload inside an error string.
type StructuredAPIError struct {
	Code       string
	Type       string
	Message    string
	StatusCode *int
}

type apiErrorPayload struct {
	Code           json.RawMessage `json:"code"`
	ErrorCode      json.RawMessage `json:"errorCode"`
	ErrorCodeSnake json.RawMessage `json:"error_code"`
	Reason         string          `json:"reason"`
	Type           string          `json:"type"`
	Status         json.RawMessage `json:"status"`
	StatusCode     json.RawMessage `json:"statusCode"`
	HTTPStatusCode json.RawMessage `json:"httpStatusCode"`
	HTTPStatus     json.RawMessage `json:"http_status_code"`
	Message        string          `json:"message"`
}

func isHTTPErrorStatus(value int64) bool { return value >= 400 && value <= 599 }

var structuredHTTPStatusKeys = []string{"status", "statusCode", "httpStatusCode", "http_status_code"}

func structuredHTTPErrorStatus(fields map[string]json.RawMessage) *int {
	for _, key := range structuredHTTPStatusKeys {
		raw, ok := fields[key]
		if !ok {
			continue
		}
		if status, ok := integralNumber(raw); ok && isHTTPErrorStatus(status) {
			return intPointer(int(status))
		}
	}
	return nil
}

func structuredFieldsHasHTTPStatus(fields map[string]json.RawMessage, target int64) bool {
	for _, key := range structuredHTTPStatusKeys {
		raw, ok := fields[key]
		if !ok {
			continue
		}
		if status, ok := integralNumber(raw); ok && status == target {
			return true
		}
	}
	return false
}

func structuredDiagnosticCode(raw json.RawMessage) string {
	var code string
	if json.Unmarshal(raw, &code) == nil && diagnosticCodePattern.MatchString(code) {
		return code
	}
	return ""
}

func apiErrorPayloadHTTPStatus(payload apiErrorPayload) *int {
	for _, raw := range []json.RawMessage{
		payload.Status,
		payload.StatusCode,
		payload.HTTPStatusCode,
		payload.HTTPStatus,
		payload.Code,
	} {
		if status, ok := integralNumber(raw); ok && isHTTPErrorStatus(status) {
			return intPointer(int(status))
		}
	}
	return nil
}

var structuredHTTPStatusPatterns = []*regexp.Regexp{
	regexp.MustCompile(`^([45][0-9]{2}):\s`),
	regexp.MustCompile(`^[A-Za-z][A-Za-z0-9._ -]{0,63}\(([45][0-9]{2})\):\s`),
	regexp.MustCompile(`^([45][0-9]{2})\s+status code \(no body\)$`),
	regexp.MustCompile(`^([45][0-9]{2})\s+\{`),
}

func parseStructuredHTTPStatus(text string) *int {
	trimmed := strings.TrimSpace(text)
	for _, pattern := range structuredHTTPStatusPatterns {
		if match := pattern.FindStringSubmatch(trimmed); len(match) == 2 {
			if status, err := strconv.Atoi(match[1]); err == nil && status >= 400 && status <= 599 {
				return intPointer(status)
			}
		}
	}
	return nil
}

func apiErrorPayloadHasHTTPStatus(payload apiErrorPayload, target int64) bool {
	for _, raw := range []json.RawMessage{
		payload.Status,
		payload.StatusCode,
		payload.HTTPStatusCode,
		payload.HTTPStatus,
		payload.Code,
	} {
		if status, ok := integralNumber(raw); ok && status == target {
			return true
		}
	}
	return false
}

// structuredErrorMessageIndicatesHTTP413 reports whether a provider error
// string carries a structured HTTP 413 status in its anchored prefix or in any
// embedded outer or nested JSON error object, even alongside other error codes
// or competing HTTP statuses (matching JS lengthIndicatesContextOverflow parity).
func structuredErrorMessageIndicatesHTTP413(text string) bool {
	rest := strings.TrimSpace(text)
	if status := parseStructuredHTTPStatus(rest); status != nil && *status == 413 {
		return true
	}
	for len(rest) > 0 {
		idx := strings.IndexByte(rest, '{')
		if idx < 0 {
			break
		}
		rest = rest[idx:]
		var body struct {
			apiErrorPayload
			Error json.RawMessage `json:"error"`
		}
		dec := json.NewDecoder(strings.NewReader(rest))
		if err := dec.Decode(&body); err == nil {
			if apiErrorPayloadHasHTTPStatus(body.apiErrorPayload, 413) {
				return true
			}
			if nestedRaw := bytes.TrimSpace(body.Error); len(nestedRaw) > 0 && nestedRaw[0] == '{' {
				var nestedPayload apiErrorPayload
				if json.Unmarshal(nestedRaw, &nestedPayload) == nil && apiErrorPayloadHasHTTPStatus(nestedPayload, 413) {
					return true
				}
			}
		}
		rest = rest[1:]
	}
	return false
}

// ParseStructuredAPIError extracts a structured provider API error object
// (`{"error":{"code":...,"type":...}}` or top-level `{"code":...,"type":...}`)
// or an anchored HTTP error status prefix from a provider error string.
func ParseStructuredAPIError(text string) (StructuredAPIError, bool) {
	rest := strings.TrimSpace(text)
	statusCode := parseStructuredHTTPStatus(rest)
	for len(rest) > 0 {
		idx := strings.IndexByte(rest, '{')
		if idx < 0 {
			break
		}
		rest = rest[idx:]
		var body struct {
			apiErrorPayload
			Error json.RawMessage `json:"error"`
		}
		dec := json.NewDecoder(strings.NewReader(rest))
		if err := dec.Decode(&body); err == nil {
			if nested, ok := decodeAPIErrorObject(body.Error); ok {
				if nested.StatusCode == nil {
					nested.StatusCode = statusCode
				}
				return nested, true
			}
			if top, ok := structuredAPIErrorFromPayload(body.apiErrorPayload); ok {
				top.StatusCode = statusCode
				if top.StatusCode == nil {
					if bodyStatus := apiErrorPayloadHTTPStatus(body.apiErrorPayload); bodyStatus != nil && *bodyStatus == 413 {
						top.StatusCode = bodyStatus
					}
				}
				return top, true
			}
			if bodyStatus := apiErrorPayloadHTTPStatus(body.apiErrorPayload); bodyStatus != nil {
				if statusCode != nil {
					return StructuredAPIError{StatusCode: statusCode}, true
				}
				return StructuredAPIError{StatusCode: bodyStatus}, true
			}
		}
		rest = rest[1:]
	}
	if statusCode != nil {
		return StructuredAPIError{StatusCode: statusCode}, true
	}
	return StructuredAPIError{}, false
}

func decodeAPIErrorData(raw json.RawMessage) (StructuredAPIError, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return StructuredAPIError{}, false
	}
	var body struct {
		apiErrorPayload
		Error json.RawMessage `json:"error"`
	}
	if json.Unmarshal(trimmed, &body) != nil {
		return StructuredAPIError{}, false
	}
	top, _ := structuredAPIErrorFromPayload(body.apiErrorPayload)
	top.StatusCode = apiErrorPayloadHTTPStatus(body.apiErrorPayload)

	var out StructuredAPIError
	if nestedRaw := bytes.TrimSpace(body.Error); len(nestedRaw) > 0 && nestedRaw[0] == '{' {
		var nestedPayload apiErrorPayload
		if json.Unmarshal(nestedRaw, &nestedPayload) == nil {
			out, _ = structuredAPIErrorFromPayload(nestedPayload)
			out.StatusCode = apiErrorPayloadHTTPStatus(nestedPayload)
		}
	}
	if out.Code == "" {
		out.Code = top.Code
	}
	if out.Type == "" {
		out.Type = top.Type
	}
	if out.Message == "" {
		out.Message = top.Message
	}
	if out.StatusCode == nil {
		out.StatusCode = top.StatusCode
	}
	if out.Code == "" && out.Type == "" && out.StatusCode == nil {
		return StructuredAPIError{}, false
	}
	return out, true
}

func decodeAPIErrorObject(raw json.RawMessage) (StructuredAPIError, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return StructuredAPIError{}, false
	}
	var payload apiErrorPayload
	if json.Unmarshal(trimmed, &payload) != nil {
		return StructuredAPIError{}, false
	}
	out, ok := structuredAPIErrorFromPayload(payload)
	if status := apiErrorPayloadHTTPStatus(payload); status != nil && (!ok || *status == 413) {
		out.StatusCode = status
		ok = true
	}
	return out, ok
}

func structuredAPIErrorFromPayload(payload apiErrorPayload) (StructuredAPIError, bool) {
	code := decodeStructuredErrorCode(payload.Code)
	if code == "" {
		code = decodeStructuredErrorCode(payload.ErrorCode)
	}
	if code == "" {
		code = decodeStructuredErrorCode(payload.ErrorCodeSnake)
	}
	if code == "" {
		code = strings.TrimSpace(payload.Reason)
	}
	errType := strings.TrimSpace(payload.Type)
	if errType == "" {
		var status string
		if trimmed := bytes.TrimSpace(payload.Status); len(trimmed) > 0 && json.Unmarshal(trimmed, &status) == nil {
			errType = strings.TrimSpace(status)
		}
	}
	if code == "" && errType == "" {
		return StructuredAPIError{}, false
	}
	return StructuredAPIError{
		Code:    code,
		Type:    errType,
		Message: strings.TrimSpace(payload.Message),
	}, true
}

func decodeStructuredErrorCode(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var text string
	if json.Unmarshal(trimmed, &text) == nil {
		return strings.TrimSpace(text)
	}
	if trimmed[0] == '-' || (trimmed[0] >= '0' && trimmed[0] <= '9') {
		var number json.Number
		if json.Unmarshal(trimmed, &number) == nil {
			return strings.TrimSpace(number.String())
		}
	}
	return ""
}

// ClassifyStructuredAPIError maps a structured provider API error's code or
// type to a public failure code and runtime failure diagnostics, preserving any
// valid HTTP error status code (400..599) on diagnostics.
func ClassifyStructuredAPIError(apiErr StructuredAPIError) (string, RuntimeFailureDiagnostics) {
	var statusCode *int
	if apiErr.StatusCode != nil && isHTTPErrorStatus(int64(*apiErr.StatusCode)) {
		statusCode = intPointer(*apiErr.StatusCode)
	}
	if code, diag := classifyStructuredErrorToken(apiErr.Code); code != "" {
		diag.StatusCode = statusCode
		return code, diag
	}
	if code, diag := classifyStructuredErrorToken(apiErr.Type); code != "" {
		diag.StatusCode = statusCode
		return code, diag
	}
	if statusCode == nil {
		if code, diag := classifyStructuredTransportToken(apiErr.Code); code != "" {
			return code, diag
		}
		if code, diag := classifyStructuredTransportToken(apiErr.Type); code != "" {
			return code, diag
		}
	}
	if statusCode != nil && *statusCode == 413 {
		return "context_too_long", RuntimeFailureDiagnostics{Code: "contextWindowExceeded", StatusCode: statusCode}
	}
	return "", RuntimeFailureDiagnostics{StatusCode: statusCode}
}

// retryDiagnostics keeps only classified provider codes and HTTP error status.
func retryDiagnostics(apiErr StructuredAPIError) *RuntimeFailureDiagnostics {
	code, diag := ClassifyStructuredAPIError(apiErr)
	if code == "" && (RuntimeFailureDiagnostics{Code: apiErr.Code}).FailureCode() != "" {
		diag.Code = apiErr.Code
	}
	switch code {
	case "rate_limited":
		diag.Code = "rateLimitExceeded"
	case "model_service_error":
		diag.Code = "internalServerError"
	case "network_error":
		diag.Code = "httpConnectionFailed"
	}
	return diag.Sanitized()
}

func classifyStructuredErrorToken(token string) (string, RuntimeFailureDiagnostics) {
	switch token {
	case "exceed_context_size_error", "context_length_exceeded", "context_window_exceeded", "contextWindowExceeded", "prompt_too_long", "request_too_large":
		return "context_too_long", RuntimeFailureDiagnostics{Code: "contextWindowExceeded"}
	case "invalid_api_key", "authentication_error", "authentication_failed", "unauthorized", "UNAUTHENTICATED", "PERMISSION_DENIED":
		return "authentication_required", RuntimeFailureDiagnostics{}
	case "rate_limit_exceeded", "rate_limit", "rate_limit_error", "too_many_requests", "RESOURCE_EXHAUSTED":
		return "rate_limited", RuntimeFailureDiagnostics{}
	case "model_not_found":
		return "model_unavailable", RuntimeFailureDiagnostics{}
	case "server_error", "overloaded_error", "service_unavailable", "unavailable_error", "model_not_loaded", "UNAVAILABLE", "INTERNAL":
		return "model_service_error", RuntimeFailureDiagnostics{}
	}
	return "", RuntimeFailureDiagnostics{}
}

func classifyStructuredTransportToken(token string) (string, RuntimeFailureDiagnostics) {
	switch token {
	case "provider_transport_failure",
		"ECONNRESET",
		"ECONNREFUSED",
		"ETIMEDOUT",
		"ENOTFOUND",
		"EAI_AGAIN",
		"EPIPE",
		"EHOSTUNREACH",
		"ENETUNREACH",
		"UND_ERR_CONNECT_TIMEOUT",
		"UND_ERR_SOCKET",
		"UND_ERR_HEADERS_TIMEOUT",
		"UND_ERR_BODY_TIMEOUT":
		return "network_error", RuntimeFailureDiagnostics{Code: token}
	}
	return "", RuntimeFailureDiagnostics{}
}

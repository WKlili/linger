package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestRoomPresenceThrottle(t *testing.T) {
	var throttle roomPresenceThrottle
	start := time.Unix(1_700_000_000, 0)
	if !throttle.allow("account\x00room", start) {
		t.Fatal("first hint was throttled")
	}
	if throttle.allow("account\x00room", start.Add(roomPresenceInterval-time.Millisecond)) {
		t.Fatal("repeat inside the interval was allowed")
	}
	if !throttle.allow("account\x00other-room", start) {
		t.Fatal("another Room shared the throttle key")
	}
	if !throttle.allow("account\x00room", start.Add(roomPresenceInterval)) {
		t.Fatal("hint after the interval was throttled")
	}
	throttle.forget("account\x00room")
	if !throttle.allow("account\x00room", start.Add(roomPresenceInterval)) {
		t.Fatal("an undelivered hint kept its throttle window")
	}
}

func TestRoomPresenceThrottleStaysBounded(t *testing.T) {
	var throttle roomPresenceThrottle
	now := time.Unix(1_700_000_000, 0)
	for i := 0; i < roomPresenceCapacity*2; i++ {
		throttle.allow(strconv.Itoa(i), now)
	}
	if len(throttle.seen) > roomPresenceCapacity {
		t.Fatalf("throttle kept %d keys", len(throttle.seen))
	}
}

func TestRoomPresenceRecentlyPresent(t *testing.T) {
	var throttle roomPresenceThrottle
	start := time.Unix(1_700_000_000, 0)
	if throttle.recentlyPresent("room", start) {
		t.Fatal("unknown Room was present")
	}
	throttle.allow("account\x00room", start)
	if !throttle.recentlyPresent("room", start.Add(roomPresenceRecentWindow-time.Millisecond)) {
		t.Fatal("Room was not present inside the window")
	}
	if throttle.recentlyPresent("room", start.Add(roomPresenceRecentWindow)) {
		t.Fatal("Room stayed present after the window")
	}
	if throttle.recentlyPresent("other-room", start) || throttle.recentlyPresent("oom", start) {
		t.Fatal("another Room shared presence")
	}
}

func TestRoomPresenceIsPerAccount(t *testing.T) {
	var throttle roomPresenceThrottle
	start := time.Unix(1_700_000_000, 0)
	throttle.allow("alice\x00room", start)
	if !throttle.presentFor("alice", "room", start.Add(time.Second)) {
		t.Fatal("Alice looking at the Room was not present")
	}
	if throttle.presentFor("bob", "room", start.Add(time.Second)) {
		t.Fatal("Alice's presence held back Bob's alerts")
	}
	if throttle.presentFor("alice", "room", start.Add(roomPresenceRecentWindow)) {
		t.Fatal("presence outlived the window")
	}
}

func TestDecodeRoomPresenceIntent(t *testing.T) {
	gin.SetMode(gin.TestMode)
	validCases := []struct {
		name string
		body string
		want collaboration.RoomPresenceIntent
	}{
		{name: "empty body", body: "", want: collaboration.RoomPresenceIntentBrowse},
		{name: "whitespace body", body: "   \n\t ", want: collaboration.RoomPresenceIntentBrowse},
		{name: "empty object", body: `{}`, want: collaboration.RoomPresenceIntentBrowse},
		{name: "empty intent string", body: `{"intent":""}`, want: collaboration.RoomPresenceIntentBrowse},
		{name: "browse intent", body: `{"intent":"browse"}`, want: collaboration.RoomPresenceIntentBrowse},
		{name: "compose intent", body: `{"intent":"compose"}`, want: collaboration.RoomPresenceIntentCompose},
	}
	for _, tc := range validCases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			if tc.body == "" {
				c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/presence", nil)
			} else {
				c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/presence", strings.NewReader(tc.body))
				c.Request.Header.Set("Content-Type", "application/json")
			}
			got, err := decodeRoomPresenceIntent(c)
			if err != nil {
				t.Fatalf("decodeRoomPresenceIntent(%q) err=%v", tc.body, err)
			}
			if got != tc.want {
				t.Fatalf("decodeRoomPresenceIntent(%q)=%q, want %q", tc.body, got, tc.want)
			}
		})
	}

	invalidCases := map[string]string{
		"unknown intent":   `{"intent":"warmup"}`,
		"null intent":      `{"intent":null}`,
		"numeric intent":   `{"intent":123}`,
		"unknown field":    `{"intent":"compose","extra":true}`,
		"malformed json":   `{"intent":`,
		"json null":        `null`,
		"json array":       `[]`,
		"multiple objects": `{"intent":"compose"}{}`,
		"oversized body":   `{"intent":"` + strings.Repeat("a", roomPresenceMaxBodyBytes+16) + `"}`,
	}
	app := &App{}
	for name, body := range invalidCases {
		t.Run(name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Set("request_id", "req-test-1")
			c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/presence", strings.NewReader(body))
			c.Request.Header.Set("Content-Type", "application/json")
			app.notifyRoomPresence(c)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status=%d, want 400 body=%s", recorder.Code, recorder.Body.String())
			}
			var errResp httpapi.ErrorResponse
			if err := json.Unmarshal(recorder.Body.Bytes(), &errResp); err != nil {
				t.Fatalf("decode error envelope: %v", err)
			}
			if errResp.Error.Code != "INVALID_REQUEST" || errResp.Error.RequestId != "req-test-1" || errResp.Error.Message == "" {
				t.Fatalf("error envelope=%+v", errResp)
			}
		})
	}
}

func TestRoomComposePresenceThrottleIsIndependentFromBrowse(t *testing.T) {
	var app App
	start := time.Unix(1_700_000_000, 0)
	key := "account\x00room"
	// Browse dwell admits on roomPresence and blocks a browse repeat within 15s.
	if !app.roomPresence.allow(key, start) {
		t.Fatal("initial browse hint was throttled")
	}
	if app.roomPresence.allow(key, start.Add(2*time.Second)) {
		t.Fatal("repeated browse hint inside interval was allowed")
	}
	// Compose intent shortly after browse penetrates the browse throttle.
	if !app.roomComposePresence.allow(key, start.Add(2*time.Second)) {
		t.Fatal("compose hint was blocked by browse throttle")
	}
	// Repeated compose within 15s is bounded by roomComposePresence.
	if app.roomComposePresence.allow(key, start.Add(5*time.Second)) {
		t.Fatal("repeated compose hint inside interval was allowed")
	}
	// Compose throttle does not fabricate browse presence on another room.
	if !app.roomComposePresence.allow("account\x00other-room", start.Add(2*time.Second)) {
		t.Fatal("compose hint on other-room was throttled")
	}
	if app.roomPresence.recentlyPresent("other-room", start.Add(3*time.Second)) {
		t.Fatal("compose throttle polluted roomPresence.recentlyPresent")
	}
	if app.roomPresence.presentFor("account", "other-room", start.Add(3*time.Second)) {
		t.Fatal("compose throttle polluted roomPresence.presentFor")
	}
}

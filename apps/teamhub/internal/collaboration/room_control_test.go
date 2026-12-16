package collaboration

import (
	"context"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

func TestSubtractRoomIDs(t *testing.T) {
	if got := subtractRoomIDs(nil, []string{"a"}); got == nil || len(got) != 0 {
		t.Fatalf("nil ids = %v", got)
	}
	if got := subtractRoomIDs([]string{"a", "b"}, nil); !slices.Equal(got, []string{"a", "b"}) {
		t.Fatalf("no exclude = %v", got)
	}
	if got := subtractRoomIDs([]string{"a", "b", "c"}, []string{"b"}); !slices.Equal(got, []string{"a", "c"}) {
		t.Fatalf("subtract = %v", got)
	}
}

type recordedRoomPresenceExec struct {
	notifications []realtime.Notification
}

func (r *recordedRoomPresenceExec) Exec(_ context.Context, _ string, args ...any) (pgconn.CommandTag, error) {
	if len(args) >= 2 {
		if payload, ok := args[1].(string); ok {
			notification, err := realtime.DecodeNotification([]byte(payload))
			if err != nil {
				return pgconn.CommandTag{}, err
			}
			r.notifications = append(r.notifications, notification)
		}
	}
	return pgconn.CommandTag{}, nil
}

func TestNotifyRoomPresenceContextsIntentAndMultiAgentDowngrade(t *testing.T) {
	t.Run("single-Agent compose emits context.prepare.compose", func(t *testing.T) {
		exec := &recordedRoomPresenceExec{}
		sent := notifyRoomPresenceContexts(context.Background(), exec, "room-1", []string{"ctx-1"}, RoomPresenceIntentCompose, nil)
		if sent != 1 || len(exec.notifications) != 1 {
			t.Fatalf("sent=%d notifications=%+v", sent, exec.notifications)
		}
		if exec.notifications[0].Kind != realtime.ContextPrepareComposeKind || exec.notifications[0].ResourceID != "ctx-1" {
			t.Fatalf("got %+v, want compose for ctx-1", exec.notifications[0])
		}
	})

	t.Run("multi-Agent compose downgrades to browse context.prepare", func(t *testing.T) {
		exec := &recordedRoomPresenceExec{}
		sent := notifyRoomPresenceContexts(context.Background(), exec, "room-2", []string{"ctx-1", "ctx-2"}, RoomPresenceIntentCompose, nil)
		if sent != 2 || len(exec.notifications) != 2 {
			t.Fatalf("sent=%d notifications=%+v", sent, exec.notifications)
		}
		for i, n := range exec.notifications {
			if n.Kind != realtime.ContextPrepareKind {
				t.Fatalf("notification[%d]=%+v, want browse %q", i, n, realtime.ContextPrepareKind)
			}
		}
	})

	t.Run("browse always emits context.prepare", func(t *testing.T) {
		exec := &recordedRoomPresenceExec{}
		sent := notifyRoomPresenceContexts(context.Background(), exec, "room-3", []string{"ctx-1"}, RoomPresenceIntentBrowse, nil)
		if sent != 1 || len(exec.notifications) != 1 || exec.notifications[0].Kind != realtime.ContextPrepareKind {
			t.Fatalf("sent=%d notifications=%+v", sent, exec.notifications)
		}
	})
}

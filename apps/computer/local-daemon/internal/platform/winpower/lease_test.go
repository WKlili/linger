package winpower

import (
	"bytes"
	"errors"
	"io"
	"os"
	"testing"
	"time"
)

const (
	balanced = "{381B4222-F694-41F0-9685-FF5BB260DF2E}"
	battery  = "{A1841308-3541-4FAB-BC81-F71556F20B4A}"
)

type fakePolicy struct {
	plan
	missingRead, deleted bool
	appliedEvent         chan string
	onRead               func(setting, uint32)
	failWrite            func(setting, uint32) bool
	applyError           error
	switchOnApply        bool
	applied              []string
	other                [settings]uint32
}

func (p *fakePolicy) active() (string, error)        { return p.ID, nil }
func (p *fakePolicy) exists(id string) (bool, error) { return !p.deleted, nil }
func (p *fakePolicy) read(id string, key setting) (uint32, error) {
	if id == battery {
		return p.other[key], nil
	}
	if p.missingRead {
		return 0, os.ErrNotExist
	}
	value := p.Values[key]
	if p.onRead != nil {
		p.onRead(key, value)
	}
	return value, nil
}
func (p *fakePolicy) write(id string, key setting, value uint32) error {
	if id == battery {
		p.other[key] = value
		return nil
	}
	if p.failWrite != nil && p.failWrite(key, value) {
		return errors.New("write denied")
	}
	p.Values[key] = value
	return nil
}
func (p *fakePolicy) apply(id string) error {
	if p.switchOnApply {
		p.switchOnApply = false
		p.ID = battery
		return errPlanChanged
	}
	p.applied = append(p.applied, id)
	if p.appliedEvent != nil {
		p.appliedEvent <- id
	}
	return p.applyError
}

func setup(t *testing.T) (lease, *fakePolicy) {
	t.Helper()
	p := &fakePolicy{plan: plan{ID: balanced, Values: [settings]uint32{1, 2, 600, 150}}}
	return lease{dir: t.TempDir(), policy: p}, p
}

func hold(t *testing.T, l lease) func() error {
	t.Helper()
	input, parent := io.Pipe()
	ready, output := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := l.hold(input, output)
		_ = output.CloseWithError(err)
		done <- err
	}()
	var ack [1]byte
	if _, err := io.ReadFull(ready, ack[:]); err != nil || ack[0] != 1 {
		t.Fatalf("missing acknowledgement: %v", err)
	}
	return func() error {
		_ = parent.Close()
		return <-done
	}
}

func TestSharedPowerSettings(t *testing.T) {
	l, p := setup(t)
	original := p.Values
	first := hold(t, l)
	second := hold(t, l)
	if err := first(); err != nil {
		t.Fatal(err)
	}
	if err := l.recover(); err != nil {
		t.Fatal(err)
	}
	if p.Values != [settings]uint32{} || len(p.applied) != 1 {
		t.Fatalf("active: %+v", p)
	}
	if err := second(); err != nil {
		t.Fatal(err)
	}
	if p.Values != original || len(p.applied) != 2 {
		t.Fatalf("released: %+v", p)
	}
	if _, err := os.Stat(l.journal()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("journal retained")
	}
}

func TestBackupFailureDoesNotPublishAnActiveLease(t *testing.T) {
	l, p := setup(t)
	original := p.Values
	backup := l.journal() + ".bak"
	if err := os.WriteFile(backup, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := l.enable(p.ID); err == nil || p.Values != original || len(p.applied) != 0 {
		t.Fatalf("backup collision: %v %+v", err, p)
	}
	if _, err := os.Stat(l.journal()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unapplied plan left a journal")
	}
	if data, err := os.ReadFile(backup); err != nil || string(data) != "existing" {
		t.Fatalf("unrelated backup changed: %q %v", data, err)
	}
	if err := os.Remove(backup); err != nil {
		t.Fatal(err)
	}
	if _, err := l.syncPlan(false); err != nil || p.Values != [settings]uint32{} {
		t.Fatalf("peer could not enable the plan: %v %+v", err, p)
	}
}

func TestPartialFailureRollsBackBeforeAcknowledgement(t *testing.T) {
	l, p := setup(t)
	original := p.Values
	p.failWrite = func(key setting, value uint32) bool {
		if _, err := os.Stat(l.journal()); err != nil {
			t.Fatal("missing recovery data before write")
		}
		return key == idleAC && value == 0
	}
	var output bytes.Buffer
	err := l.hold(bytes.NewReader(nil), &output)
	if err == nil || output.Len() != 0 || original != p.Values {
		t.Fatalf("partial write: %v %+v", err, p)
	}
}

func TestRestorePreservesChangedSettingsAndDoesNotReactivateOldPlan(t *testing.T) {
	l, p := setup(t)
	original := p.Values
	done := hold(t, l)
	p.Values[lidDC] = 3
	p.ID = "different"
	if err := done(); err != nil {
		t.Fatal(err)
	}
	original[lidDC] = 3
	if p.Values != original || len(p.applied) != 1 {
		t.Fatalf("overrode later changes: %+v", p)
	}
}

func TestRecoveryAfterInterruptedWriteAndFailedRestore(t *testing.T) {
	l, p := setup(t)
	original := p.Values
	if err := l.enable(p.ID); err != nil {
		t.Fatal(err)
	}
	p.failWrite = func(key setting, value uint32) bool { return key == lidDC && value != 0 }
	if err := l.recover(); err == nil {
		t.Fatal("restore failure hidden")
	}
	if p.Values != [settings]uint32{1, 0, 600, 150} {
		t.Fatal("did not restore independent values")
	}
	p.failWrite = nil
	p.applyError = errors.New("activation failed")
	if err := l.recover(); err == nil {
		t.Fatal("activation failure hidden")
	}
	p.applyError = nil
	if err := l.recover(); err != nil || p.Values != original {
		t.Fatalf("cold recovery: %v %+v", err, p)
	}
	if err := l.recover(); err != nil || len(p.applied) != 4 {
		t.Fatal("duplicate recovery")
	}
}

func TestRestartWithPreferenceOnRetainsOriginalSettings(t *testing.T) {
	l, p := setup(t)
	p.Values[lidAC] = 0
	original := p.Values
	if err := l.enable(p.ID); err != nil {
		t.Fatal(err)
	}
	done := hold(t, l)
	if p.Values != [settings]uint32{} {
		t.Fatal("lost protection")
	}
	if err := done(); err != nil || p.Values != original {
		t.Fatalf("original lost: %v %+v", err, p)
	}
}

func TestSwitchDuringActivation(t *testing.T) {
	l, p := setup(t)
	p.other = [settings]uint32{2, 1, 600, 300}
	first, second := p.Values, p.other
	p.switchOnApply = true
	done := hold(t, l)
	if p.Values != first || p.other != [settings]uint32{} {
		t.Fatalf("wrong active plan: %+v", p)
	}
	if err := done(); err != nil || p.Values != first || p.other != second {
		t.Fatalf("restore: %v %+v", err, p)
	}
}

func TestFollowPowerPlanSwitch(t *testing.T) {
	l, p := setup(t)
	p.other = [settings]uint32{2, 1, 300, 30}
	first, second := p.Values, p.other
	if _, err := l.syncPlan(true); err != nil {
		t.Fatal(err)
	}
	p.ID = battery
	for range 2 {
		if _, err := l.syncPlan(false); err != nil {
			t.Fatal(err)
		}
	}
	if p.Values != first || p.other != [settings]uint32{} || len(p.applied) != 2 {
		t.Fatalf("plan change: %+v", p)
	}
	if err := l.recover(); err != nil || p.other != second || p.Values != first {
		t.Fatalf("restore: %v %+v", err, p)
	}
}

func TestPeerRechecksPartialPlanBeforeExiting(t *testing.T) {
	l, p := setup(t)
	original := p.Values
	first := hold(t, l)
	events := make(chan struct{}, 1)
	l.events = events
	second := hold(t, l)
	observed, written := make(chan struct{}), make(chan struct{})
	p.onRead = func(key setting, value uint32) {
		if key == lidDC && value != 0 {
			close(observed)
			<-written
		}
	}
	// A peer switching back to this plan has written lidAC but not lidDC.
	err := l.transition(func(bool) error {
		p.Values[lidDC] = original[lidDC]
		events <- struct{}{}
		select {
		case <-observed:
		case <-time.After(2 * time.Second):
			return errors.New("peer did not check the plan")
		}
		p.Values[lidDC] = 0
		p.onRead = nil
		close(written)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := second(); err != nil {
		t.Errorf("peer abandoned the completed plan: %v", err)
	}
	if err := first(); err != nil || p.Values != original {
		t.Fatalf("last release: %v %+v", err, p.Values)
	}
}

func TestMissingPowerPlanRequiresProofOfDeletion(t *testing.T) {
	l, p := setup(t)
	if err := l.enable(p.ID); err != nil {
		t.Fatal(err)
	}
	p.ID = battery
	p.other = [settings]uint32{2, 1, 300, 30}
	other := p.other
	p.missingRead = true
	if _, err := l.syncPlan(false); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing setting: %v", err)
	}
	if _, err := os.Stat(l.journal()); err != nil {
		t.Fatal(err)
	}
	p.deleted = true
	if _, err := l.syncPlan(false); err != nil || p.other != [settings]uint32{} {
		t.Fatalf("replacement: %v %+v", err, p.other)
	}
	if err := l.recover(); err != nil || p.other != other {
		t.Fatalf("restore: %v %+v", err, p.other)
	}
}

func TestRecoverDamagedRecord(t *testing.T) {
	for _, data := range []string{
		`{"ID":`,
		`{"ID":"broken","Values":[1,1,1,1]}`,
		`{"ID":"` + balanced + `"}`,
		`{"ID":"` + balanced + `","Values":[1]}`,
		`{"ID":"` + balanced + `","Values":[1,null,600,150]}`,
		`{"ID":"` + balanced + `","Values":[1,2,3,4,5]}`,
	} {
		l, p := setup(t)
		original := p.Values
		if err := l.enable(p.ID); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(l.journal(), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if err := l.recover(); err != nil || p.Values != original {
			t.Fatalf("%s: %v, values %v", data, err, p.Values)
		}
		if err := l.recover(); err != nil || len(p.applied) != 2 {
			t.Fatalf("stale recovery: %v", err)
		}
	}
}

func TestCorruptCopiesKeepReportingUntilRepaired(t *testing.T) {
	l, p := setup(t)
	original := p.Values
	if err := l.enable(p.ID); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(l.journal())
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{l.journal(), l.journal() + ".bak"} {
		if err := os.WriteFile(file, []byte("{"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := l.recover(); err == nil {
			t.Fatal("restart hid an unresolved restore")
		}
	}
	var ack bytes.Buffer
	if err := l.hold(bytes.NewReader(nil), &ack); err == nil || ack.Len() != 0 {
		t.Fatal("new hold adopted the temporary settings as the original plan")
	}
	if err := os.WriteFile(l.journal()+".bak", data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := l.recover(); err != nil || p.Values != original {
		t.Fatalf("repaired backup: %v %+v", err, p.Values)
	}
}

func TestInvalidLegacyRecordIsPreservedAndReported(t *testing.T) {
	l, p := setup(t)
	original := p.Values
	if err := os.WriteFile(l.journal(), []byte(`{"ID":"`+balanced+`","Values":[1]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := l.recover(); err == nil || p.Values != original {
		t.Fatalf("unsafe recovery: %v %+v", err, p)
	}
	if err := os.Rename(l.journal(), l.journal()+".invalid"); err != nil {
		t.Fatalf("could not set aside the damaged record after manual repair: %v", err)
	}
	if err := hold(t, l)(); err != nil || p.Values != original {
		t.Fatalf("retry: %v", err)
	}
}

// No pipe EOF and no five-second poll: the session-end event must wait for
// the last holder to restore both AC and battery settings.
func TestPowerNotifications(t *testing.T) {
	l, p := setup(t)
	p.other = [settings]uint32{2, 1, 300, 30}
	first, second := p.Values, p.other
	events := make(chan struct{}, 1)
	l.events = events
	p.appliedEvent = make(chan string, 4)
	input, parent := io.Pipe()
	defer parent.Close()
	done := make(chan error, 1)
	ready, writer := io.Pipe()
	go func() { err := l.hold(input, writer); _ = writer.CloseWithError(err); done <- err }()
	if _, err := io.ReadFull(ready, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	waitFor := func(id string) {
		t.Helper()
		select {
		case got := <-p.appliedEvent:
			if got != id {
				t.Fatalf("applied %q, want %q", got, id)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("no immediate power change")
		}
	}
	waitFor(balanced)
	p.ID = battery
	events <- struct{}{}
	waitFor(battery)
	close(events)
	select {
	case err := <-done:
		if err != nil || p.Values != first || p.other != second {
			t.Fatalf("on session end: %v %+v", err, p)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no restore on session end")
	}
}

// Package winpower temporarily manages lid and idle policies for Linger Desktop.
package winpower

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// Both settings use zero for the awake state. Keep AC and DC independent.
type setting int

const (
	lidAC setting = iota
	lidDC
	idleAC
	idleDC
	settings
)

type plan struct {
	ID     string
	Values [settings]uint32
}

type policy interface {
	active() (string, error)
	exists(id string) (bool, error)
	read(id string, key setting) (uint32, error)
	write(id string, key setting, value uint32) error
	apply(id string) error
}

var errPlanChanged = errors.New("power plan changed")

type lease struct {
	dir    string
	policy policy
	events <-chan struct{}
}

func (l lease) journal() string { return filepath.Join(l.dir, "original.json") }

// Serialize short transitions separately from the shared lifetime lock.
// The OS drops both locks if a helper is killed, even across release channels.
func (l lease) transition(change func(alone bool) error) error {
	deadline := time.Now().Add(3 * time.Second)
	for {
		gate, ok, err := privatefs.AcquireLock(filepath.Join(l.dir, "change.lock"))
		if err != nil {
			return err
		}
		if ok {
			defer privatefs.ReleaseLock(gate)
			break
		}
		if time.Now().After(deadline) {
			return errors.New("power policy lock timeout")
		}
		time.Sleep(25 * time.Millisecond)
	}
	holders, alone, err := privatefs.AcquireLock(filepath.Join(l.dir, "holders.lock"))
	if err != nil {
		return err
	}
	privatefs.ReleaseLock(holders)
	return change(alone)
}

// A fixed Go array silently zero-fills missing fields and ignores extra ones.
// Zero means "never sleep", so require all four original values explicitly.
func decodePlan(data []byte) *plan {
	var record struct {
		ID     string
		Values []*uint32
	}
	if json.Unmarshal(data, &record) != nil || len(record.ID) != 38 || uuid.Validate(record.ID) != nil || len(record.Values) != int(settings) {
		return nil
	}
	original := &plan{ID: record.ID}
	for i, v := range record.Values {
		if v == nil || (i <= int(lidDC) && *v > 3) {
			return nil
		}
		original.Values[i] = *v
	}
	return original
}

func (l lease) saved() (*plan, error) {
	var damaged []string
	for _, file := range []string{l.journal(), l.journal() + ".bak"} {
		data, err := privatefs.ReadFile(file, 4096)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if original := decodePlan(data); original != nil {
			return original, nil
		}
		damaged = append(damaged, file)
	}
	if len(damaged) == 0 {
		return nil, nil
	}
	// An older installation may have only one copy. Preserve the evidence,
	// report the failed restore, and allow an explicit retry after repair.
	for _, file := range damaged {
		if err := os.Rename(file, fmt.Sprintf("%s.invalid-%d", file, time.Now().UnixNano())); err != nil {
			return nil, err
		}
	}
	return nil, errors.New("invalid saved power settings, check the power plan")
}

func (l lease) clearSaved() error {
	for _, file := range []string{l.journal() + ".bak", l.journal()} {
		if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func (l lease) restore(original *plan) error {
	var failures []error
	for key, value := range original.Values {
		if value == 0 {
			continue
		}
		// Leave subsequent user edits alone. Retry any incomplete recovery on
		// the next start, including activation after all writes succeeded.
		current, err := l.policy.read(original.ID, setting(key))
		if err == nil && current == 0 {
			err = l.policy.write(original.ID, setting(key), value)
			if err == nil {
				current, err = l.policy.read(original.ID, setting(key))
				if err == nil && current == 0 {
					err = fmt.Errorf("power setting %d not restored", key)
				}
			}
		}
		if err != nil {
			failures = append(failures, err)
		}
	}
	id, err := l.policy.active()
	if err == nil && id == original.ID {
		err = l.policy.apply(id)
	}
	if err = errors.Join(append(failures, err)...); err != nil {
		// A missing setting is not proof that the scheme itself disappeared.
		if id != original.ID && errors.Is(err, os.ErrNotExist) {
			if exists, checkErr := l.policy.exists(original.ID); checkErr == nil && !exists {
				return l.clearSaved()
			}
		}
		return err
	}
	return l.clearSaved()
}

func (l lease) recover() error {
	return l.transition(func(alone bool) error {
		if !alone {
			return nil
		}
		original, err := l.saved()
		if err != nil || original == nil {
			return err
		}
		return l.restore(original)
	})
}

func (l lease) check(id string) error {
	active, err := l.policy.active()
	if err != nil {
		return err
	}
	if active != id {
		return errPlanChanged
	}
	for key := range settings {
		value, err := l.policy.read(id, key)
		if err != nil {
			return err
		}
		if value != 0 {
			return fmt.Errorf("power setting %d unavailable", key)
		}
	}
	return nil
}

// When a vendor utility switches plans on unplug, restore the old plan in
// place. Another profile may already be holding the new one.
func (l lease) syncPlan(alone bool) (string, error) {
	// An OEM can switch plans between reading the active GUID and activation.
	// Re-read once after rollback, without retrying denied writes.
	id, err := l.syncCurrent(alone)
	if errors.Is(err, errPlanChanged) {
		return l.syncCurrent(alone)
	}
	return id, err
}

func (l lease) syncCurrent(alone bool) (string, error) {
	id, err := l.policy.active()
	if err != nil {
		return "", err
	}
	saved, err := l.saved()
	if err != nil {
		return "", err
	}
	if saved != nil {
		if !alone && saved.ID == id {
			return id, l.check(id)
		}
		if err := l.restore(saved); err != nil {
			return "", err
		}
	}
	return id, l.enable(id)
}

func (l lease) enable(id string) (err error) {
	original := plan{ID: id}
	for key := range settings {
		value, err := l.policy.read(id, key)
		if err != nil {
			return err
		}
		original.Values[key] = value
	}
	data, err := json.Marshal(original)
	if err != nil {
		return err
	}
	// Sync and publish before the first persistent change.
	if err := privatefs.WriteFile(l.journal(), data, true); err != nil {
		return err
	}
	// Keep an independent copy until restoration succeeds. Legacy records
	// without a backup remain readable.
	if err := privatefs.WriteFile(l.journal()+".bak", data, true); err != nil {
		// No setting changed yet. Only the primary was created by this attempt.
		return errors.Join(err, os.Remove(l.journal()))
	}
	// Complete rollback under the transition lock, before a second profile
	// can mistake partially applied settings for an active lease.
	defer func() {
		if err != nil {
			err = errors.Join(err, l.restore(&original))
		}
	}()
	for key, value := range original.Values {
		if value != 0 {
			if err := l.policy.write(id, setting(key), 0); err != nil {
				return err
			}
		}
	}
	if err := l.policy.apply(id); err != nil {
		return err
	}
	return l.check(id)
}

func (l lease) hold(input io.Reader, output io.Writer) (err error) {
	holder, err := privatefs.OpenLock(filepath.Join(l.dir, "holders.lock"), false)
	if err != nil {
		return err
	}
	defer func() {
		privatefs.ReleaseLock(holder)
		err = errors.Join(err, l.recover())
	}()
	var id string
	err = l.transition(func(alone bool) error {
		if err := privatefs.LockShared(holder); err != nil {
			return err
		}
		id, err = l.syncPlan(alone)
		return err
	})
	if err != nil {
		return err
	}

	if _, err := output.Write([]byte{1}); err != nil {
		return err
	}
	done := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, input)
		close(done)
	}()
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-done:
			return nil
		case _, ok := <-l.events:
			if !ok {
				return nil
			}
		case <-tick.C: // Reconcile missed notifications and user edits.
		}
		if err := l.check(id); !errors.Is(err, errPlanChanged) {
			if err != nil {
				return err
			}
			continue
		}
		if err := l.transition(func(alone bool) error {
			id, err = l.syncPlan(alone)
			return err
		}); err != nil {
			return err
		}
	}
}

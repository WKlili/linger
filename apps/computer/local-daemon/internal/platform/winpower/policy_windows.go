package winpower

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

var (
	power      = windows.NewLazySystemDLL("powrprof.dll")
	enumerate  = power.NewProc("PowerEnumerate")
	getActive  = power.NewProc("PowerGetActiveScheme")
	setActive  = power.NewProc("PowerSetActiveScheme")
	access     = power.NewProc("PowerSettingAccessCheck")
	readIndex  = [...]*windows.LazyProc{power.NewProc("PowerReadACValueIndex"), power.NewProc("PowerReadDCValueIndex")}
	writeIndex = [...]*windows.LazyProc{power.NewProc("PowerWriteACValueIndex"), power.NewProc("PowerWriteDCValueIndex")}
)

type nativePolicy struct{}

func (nativePolicy) active() (string, error) {
	var id *windows.GUID
	// #nosec G103 -- PowerGetActiveScheme fills one GUID pointer synchronously.
	code, _, _ := getActive.Call(0, uintptr(unsafe.Pointer(&id)))
	if code != 0 {
		return "", windows.Errno(code)
	}
	if id == nil {
		return "", errors.New("missing active power plan")
	}
	// #nosec G103 -- The GUID returned by PowerGetActiveScheme belongs to LocalFree.
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(id)))
	return id.String(), nil
}

func (nativePolicy) exists(id string) (bool, error) {
	const accessScheme = 16 // POWER_DATA_ACCESSOR.ACCESS_SCHEME
	target, err := windows.GUIDFromString(id)
	if err != nil {
		return false, err
	}
	for index := uintptr(0); ; index++ {
		var item windows.GUID
		size := uint32(unsafe.Sizeof(item))
		// #nosec G103 -- PowerEnumerate fills a single GUID and its size synchronously.
		code, _, _ := enumerate.Call(0, 0, 0, accessScheme, index, uintptr(unsafe.Pointer(&item)), uintptr(unsafe.Pointer(&size)))
		if windows.Errno(code) == windows.ERROR_NO_MORE_ITEMS {
			return false, nil
		}
		if code != 0 {
			return false, windows.Errno(code)
		}
		if item == target {
			return true, nil
		}
	}
}

func (p nativePolicy) apply(id string) error {
	current, err := p.active()
	if err != nil {
		return err
	}
	if current != id {
		return errPlanChanged
	}
	guid, err := windows.GUIDFromString(id)
	if err != nil {
		return err
	}
	// #nosec G103 -- The system reads a single GUID during this call.
	code, _, _ := setActive.Call(0, uintptr(unsafe.Pointer(&guid)))
	if code != 0 {
		return windows.Errno(code)
	}
	return nil
}

func indices(id string, key setting) (scheme, group, option windows.GUID, err error) {
	scheme, err = windows.GUIDFromString(id)
	if err != nil {
		return
	}
	// SUB_BUTTONS / LIDACTION and SUB_SLEEP / STANDBYIDLE.
	if key == lidAC || key == lidDC {
		group, _ = windows.GUIDFromString("{4f971e89-eebd-4455-a8de-9e59040e7347}")
		option, _ = windows.GUIDFromString("{5ca83367-6e45-459f-a27b-476b1d01c936}")
	} else {
		group, _ = windows.GUIDFromString("{238c9fa8-0aad-41ed-83f4-97be242c8f20}")
		option, _ = windows.GUIDFromString("{29f6c1db-86da-48c5-9fdb-f2b67b1f44da}")
	}
	// A policy override can hide the effective setting even when the saved
	// plan already contains zero. Check on reads as well as writes.
	// #nosec G103 -- PowerSettingAccessCheck borrows the option GUID only for this call.
	code, _, _ := access.Call(uintptr(key%2), uintptr(unsafe.Pointer(&option)))
	if code != 0 {
		err = windows.Errno(code)
	}
	return
}

func (nativePolicy) read(id string, key setting) (uint32, error) {
	scheme, group, option, err := indices(id, key)
	if err != nil {
		return 0, err
	}
	var value uint32
	// #nosec G103 -- PowerRead* borrows the three GUIDs and fills one DWORD before returning.
	code, _, _ := readIndex[key%2].Call(0,
		uintptr(unsafe.Pointer(&scheme)), uintptr(unsafe.Pointer(&group)),
		uintptr(unsafe.Pointer(&option)), uintptr(unsafe.Pointer(&value)))
	if code != 0 {
		return 0, windows.Errno(code)
	}
	return value, nil
}

func (nativePolicy) write(id string, key setting, value uint32) error {
	scheme, group, option, err := indices(id, key)
	if err != nil {
		return err
	}
	// #nosec G103 -- PowerWrite* borrows the GUIDs synchronously and takes the DWORD by value.
	code, _, _ := writeIndex[key%2].Call(0,
		uintptr(unsafe.Pointer(&scheme)), uintptr(unsafe.Pointer(&group)),
		uintptr(unsafe.Pointer(&option)), uintptr(value))
	if code != 0 {
		return windows.Errno(code)
	}
	return nil
}

// Run holds the user's AC and DC policies until Desktop closes stdin. A
// restore-only start also recovers a hard-killed helper with the switch off.
func Run(restoreOnly bool, input io.Reader, output io.Writer) error {
	root, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	l := lease{dir: filepath.Join(root, "LingerKeepOnline"), policy: nativePolicy{}}
	if restoreOnly {
		if _, err := os.Stat(l.dir); errors.Is(err, os.ErrNotExist) {
			return nil
		}
	}
	if err := privatefs.EnsureDir(l.dir); err != nil {
		return err
	}
	if restoreOnly {
		return l.recover()
	}
	return l.holdUntilSessionEnd(input, output)
}

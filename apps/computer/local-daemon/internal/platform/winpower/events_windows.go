package winpower

import (
	"errors"
	"io"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// A hidden top-level window gets session-end broadcasts even when no Electron
// window exists. A console control handler would miss interactive logoff.
func (l lease) holdUntilSessionEnd(input io.Reader, output io.Writer) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	user := windows.NewLazySystemDLL("user32.dll")
	class, _ := windows.UTF16PtrFromString("STATIC")
	// #nosec G103 -- CreateWindowExW reads the class name synchronously.
	hwnd, _, err := user.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(class)), 0, 0x80000000, 0, 0, 0, 0, 0, 0, 0, 0)
	if hwnd == 0 {
		return err
	}
	defer user.NewProc("DestroyWindow").Call(hwnd)

	events := make(chan struct{}, 1)
	l.events = events
	restored := make(chan struct{})
	ending := false
	finish := func() {
		if !ending {
			ending = true
			close(events)
		}
	}
	var previous uintptr
	callPrevious := user.NewProc("CallWindowProcW")
	callback := windows.NewCallback(func(window, msg, w, param uintptr) uintptr {
		switch msg {
		case 0x0016: // WM_ENDSESSION. A cancelled shutdown leaves the lease intact.
			if w != 0 {
				finish()
				select {
				case <-restored:
				case <-time.After(4 * time.Second):
				}
			}
			return 0
		case 0x0218: // WM_POWERBROADCAST: scheme, AC/DC, or resume.
			if !ending {
				select {
				case events <- struct{}{}:
				default:
				}
			}
			return 1
		case 0x0010: // WM_CLOSE
			finish()
			return 0
		}
		result, _, _ := callPrevious.Call(previous, window, msg, w, param)
		return result
	})
	setProc := user.NewProc("SetWindowLongPtrW")
	const windowProc = ^uintptr(3) // GWLP_WNDPROC
	previous, _, err = setProc.Call(hwnd, windowProc, callback)
	if previous == 0 {
		return err
	}
	defer setProc.Call(hwnd, windowProc, previous)
	// GUID_ACTIVE_POWERSCHEME also changes between plans of the same personality.
	scheme, _ := windows.GUIDFromString("{31f9f286-5084-42fe-b720-2b0264993763}")
	// #nosec G103 -- RegisterPowerSettingNotification copies the GUID.
	registration, _, err := user.NewProc("RegisterPowerSettingNotification").Call(hwnd, uintptr(unsafe.Pointer(&scheme)), 0)
	if registration == 0 {
		return err
	}
	defer user.NewProc("UnregisterPowerSettingNotification").Call(registration)

	var holdErr error
	go func() {
		holdErr = l.hold(input, output)
		close(restored)
		// WM_NULL wakes GetMessage. If the queue is full, the next message
		// already wakes it. Only the completed lease authorizes exit.
		_, _, _ = user.NewProc("PostMessageW").Call(hwnd, 0, 0, 0)
	}()
	get := user.NewProc("GetMessageW")
	dispatch := user.NewProc("DispatchMessageW")
	var msg struct {
		window         uintptr
		message        uint32
		wParam, lParam uintptr
		time           uint32
		x, y           int32
		private        uint32
	}
	for {
		// #nosec G103 -- Both message calls borrow a Win32 MSG for the duration of the call.
		n, _, readErr := get.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(n) <= 0 {
			finish()
			<-restored
			if int32(n) < 0 {
				return errors.Join(readErr, holdErr)
			}
			return holdErr
		}
		select {
		case <-restored:
			return holdErr
		default:
		}
		// #nosec G103 -- DispatchMessageW borrows the MSG returned by GetMessageW.
		_, _, _ = dispatch.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

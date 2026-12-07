package control

import (
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unicode"
	"unsafe"
)

var (
	statusRegisterClass  = user32.NewProc("RegisterClassW")
	statusCreateWindow   = user32.NewProc("CreateWindowExW")
	statusDefWindowProc  = user32.NewProc("DefWindowProcW")
	statusDestroyWindow  = user32.NewProc("DestroyWindow")
	statusSetWindowPos   = user32.NewProc("SetWindowPos")
	statusIsVisible      = user32.NewProc("IsWindowVisible")
	statusRedrawWindow   = user32.NewProc("RedrawWindow")
	statusLoadCursor     = user32.NewProc("LoadCursorW")
	statusSetTimer       = user32.NewProc("SetTimer")
	statusGetMessage     = user32.NewProc("GetMessageW")
	statusDispatch       = user32.NewProc("DispatchMessageW")
	statusPostQuit       = user32.NewProc("PostQuitMessage")
	statusModuleHandle   = kernel32.NewProc("GetModuleHandleW")
	statusClass          = sync.OnceValues(registerStatusClass)
	statusWindows        sync.Map // HWND -> *statusWindow
)

type statusWindow struct {
	stop     func()
	stopOnce sync.Once // user stop and programmatic teardown compete for this
	endOnce  sync.Once
	ending   chan struct{}
	done     chan struct{}
}

// OpenStatus displays the attended-control indicator before reporting success.
// The returned function removes it without requesting a stop.
func OpenStatus(text string, stop func()) (close func(), err error) {
	if stop == nil {
		return nil, errors.New("remote control indicator needs a stop callback")
	}
	s := &statusWindow{stop: stop, ending: make(chan struct{}), done: make(chan struct{})}
	ready := make(chan error, 1)
	go s.run(statusLabel(text), ready)
	if err := <-ready; err != nil {
		<-s.done
		return nil, err
	}
	return s.close, nil
}

func (s *statusWindow) close() {
	s.stopOnce.Do(func() {})
	s.endOnce.Do(func() { close(s.ending) })
	<-s.done
}

func (s *statusWindow) requestStop() {
	s.stopOnce.Do(func() {
		// Keep the window up until revocation. Do not block the message pump:
		// the callback may itself call the returned close function.
		go func() {
			defer s.close()
			s.stop()
		}()
	})
}

func statusLabel(text string) string {
	text = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) {
			return -1
		}
		return r
	}, text))
	label := []rune(text)
	if len(label) == 0 {
		return "控制者：未命名观众"
	}
	return "控制者：" + string(label[:min(len(label), 32)])
}

func (s *statusWindow) run(text string, ready chan<- error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(s.done)
	if !desktopAvailable() {
		ready <- errNativeUnavailable
		return
	}
	atom, err := statusClass()
	if err != nil {
		ready <- err
		return
	}
	module, _, _ := statusModuleHandle.Call(0)
	const topmostToolNoActivate = 0x08000088 // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST
	const captionWithClose = 0x00C80000       // WS_CAPTION | WS_SYSMENU
	const useDefault = 0x80000000            // CW_USEDEFAULT
	title, _ := syscall.UTF16PtrFromString("远程协助进行中")
	hwnd, _, callErr := statusCreateWindow.Call(topmostToolNoActivate, atom, uintptr(unsafe.Pointer(title)),
		captionWithClose, useDefault, 0, 400, 120, 0, 0, module, 0)
	if hwnd == 0 {
		ready <- fmt.Errorf("create remote control indicator: %w", callErr)
		return
	}
	statusWindows.Store(hwnd, s)
	defer func() {
		statusWindows.Delete(hwnd)
		statusDestroyWindow.Call(hwnd)
	}()

	const childVisible = 0x50000000
	const literalLabel = 0x408C // SS_ENDELLIPSIS | SS_NOPREFIX | SS_LEFTNOWORDWRAP
	const stopButton = 1
	if statusChild(hwnd, module, "STATIC", text, childVisible|literalLabel, 12, 8, 370, 22, 0) == 0 ||
		statusChild(hwnd, module, "BUTTON", "停止控制", childVisible, 12, 40, 104, 28, stopButton) == 0 {
		ready <- errors.New("create remote control indicator controls")
		return
	}
	// The timer only wakes GetMessage when the host closes an otherwise idle
	// window. All native handles remain owned by this locked OS thread.
	if timer, _, callErr := statusSetTimer.Call(hwnd, 1, 100, 0); timer == 0 {
		ready <- fmt.Errorf("start remote control indicator timer: %w", callErr)
		return
	}
	if !desktopAvailable() {
		ready <- errNativeUnavailable
		return
	}
	const showWithoutActivation = 0x0053 // SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE
	shown, _, callErr := statusSetWindowPos.Call(hwnd, ^uintptr(0), 0, 0, 0, 0, showWithoutActivation)
	if shown == 0 {
		ready <- fmt.Errorf("show remote control indicator: %w", callErr)
		return
	}
	const paintWindowAndChildrenNow = 0x0581 // RDW_FRAME | RDW_UPDATENOW | RDW_ALLCHILDREN | RDW_INVALIDATE
	painted, _, _ := statusRedrawWindow.Call(hwnd, 0, 0, paintWindowAndChildrenNow)
	visible, _, _ := statusIsVisible.Call(hwnd)
	if painted == 0 || visible == 0 || !desktopAvailable() {
		ready <- errors.New("remote control indicator is not visible on the input desktop")
		return
	}
	ready <- nil

	var msg struct { // Win32 MSG
		window         uintptr
		message        uint32
		wParam, lParam uintptr
		time           uint32
		x, y           int32
		private        uint32
	}
	for {
		select {
		case <-s.ending:
			return
		default:
		}
		result, _, _ := statusGetMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(result) <= 0 {
			s.requestStop() // Unexpected loss of the indicator must not leave control granted.
			return
		}
		statusDispatch.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

func statusChild(parent, module uintptr, class, text string, style, x, y, width, height, id uintptr) uintptr {
	name, _ := syscall.UTF16PtrFromString(class)
	label, _ := syscall.UTF16PtrFromString(text)
	hwnd, _, _ := statusCreateWindow.Call(0, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(label)),
		style, x, y, width, height, parent, id, module, 0)
	return hwnd
}

func registerStatusClass() (uintptr, error) {
	name, _ := syscall.UTF16PtrFromString("MultiLiveAttendedControlStatus")
	module, _, moduleErr := statusModuleHandle.Call(0)
	if module == 0 {
		return 0, fmt.Errorf("get remote control indicator module: %w", moduleErr)
	}
	cursor, _, _ := statusLoadCursor.Call(0, 32512) // IDC_ARROW
	class := struct { // Win32 WNDCLASSW
		style                              uint32
		wndProc                            uintptr
		classExtra, windowExtra            int32
		instance, icon, cursor, background uintptr
		menu, name                         *uint16
	}{wndProc: syscall.NewCallback(statusWndProc), instance: module, cursor: cursor, background: 6, name: name}
	atom, _, err := statusRegisterClass.Call(uintptr(unsafe.Pointer(&class)))
	if atom == 0 {
		return 0, fmt.Errorf("register remote control indicator: %w", err)
	}
	return atom, nil
}

func statusWndProc(hwnd uintptr, message uint32, wParam, lParam uintptr) uintptr {
	const (
		wmDestroy       = 0x0002
		wmClose         = 0x0010
		wmMouseActivate = 0x0021
		wmCommand       = 0x0111
		maNoActivate    = 3
	)
	if v, ok := statusWindows.Load(hwnd); ok {
		s := v.(*statusWindow)
		switch message {
		case wmClose:
			s.requestStop()
			return 0
		case wmCommand:
			if wParam == 1 && lParam != 0 { // BN_CLICKED from the stop button.
				s.requestStop()
				return 0
			}
		case wmMouseActivate:
			return maNoActivate
		case wmDestroy:
			statusPostQuit.Call(0)
			return 0
		}
	}
	result, _, _ := statusDefWindowProc.Call(hwnd, uintptr(message), wParam, lParam)
	return result
}

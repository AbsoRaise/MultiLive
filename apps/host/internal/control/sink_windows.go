package control

import (
	"errors"
	"maps"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	errNativeUnavailable = errors.New("Windows input desktop or monitor unavailable")
	errNativeInput       = errors.New("Windows did not safely accept input")
	shcore               = windows.NewLazySystemDLL("shcore.dll")
	setThreadDPI         = user32.NewProc("SetThreadDpiAwarenessContext")
	enumDisplayMonitors  = user32.NewProc("EnumDisplayMonitors")
	getMonitorInfo       = user32.NewProc("GetMonitorInfoW")
	enumDisplaySettings  = user32.NewProc("EnumDisplaySettingsW")
	getMonitorScale      = shcore.NewProc("GetScaleFactorForMonitor")
	getSystemMetrics     = user32.NewProc("GetSystemMetrics")
	getClipCursor        = user32.NewProc("GetClipCursor")
	getForegroundWindow  = user32.NewProc("GetForegroundWindow")
	monitorFromWindow    = user32.NewProc("MonitorFromWindow")
	getWindowThread      = user32.NewProc("GetWindowThreadProcessId")
	getKeyboardLayout    = user32.NewProc("GetKeyboardLayout")
	mapVirtualKey        = user32.NewProc("MapVirtualKeyExW")
	sendInput            = user32.NewProc("SendInput")
	monitorCallback      = syscall.NewCallback(collectMonitor)
)

const (
	mouseMove       = 0x0001
	mouseLeftDown   = 0x0002
	mouseLeftUp     = 0x0004
	mouseRightDown  = 0x0008
	mouseRightUp    = 0x0010
	mouseMiddleDown = 0x0020
	mouseMiddleUp   = 0x0040
	mouseWheel      = 0x0800
	mouseVirtual    = 0x4000
	mouseAbsolute   = 0x8000
	keyExtended     = 0x0001
	keyUp           = 0x0002
	keyScan         = 0x0008
)

type mouseInput struct {
	x, y              int32
	data, flags, time uint32
	extra             uintptr
}

type keyboardInput struct {
	vk, scan    uint16
	flags, time uint32
	extra       uintptr
}

// MOUSEINPUT is the largest member of the native INPUT union; its natural
// alignment also provides the required padding after the type on 64-bit Windows.
type winInput struct {
	kind uint32
	data mouseInput
}

func mouseEvent(x, y int32, data, flags uint32) winInput {
	return winInput{data: mouseInput{x: x, y: y, data: data, flags: flags}}
}

func keyboardEvent(scan uint16, down bool) winInput {
	input := winInput{kind: 1}
	flags := uint32(keyScan)
	if scan>>8 == 0xE0 {
		flags |= keyExtended
	}
	if !down {
		flags |= keyUp
	}
	*(*keyboardInput)(unsafe.Pointer(&input.data)) = keyboardInput{scan: scan & 0xff, flags: flags}
	return input
}

// Native state additionally records which Win32 key/button was successfully
// pressed. Never try to release an input inferred solely from OS key state.
type windowsSink struct {
	mu            sync.Mutex
	source        pixelBounds
	monitor       uintptr
	initial       displaySnapshot
	keys          map[string]uintptr
	buttons       [3]bool // physical left, middle and right
	administrator bool
}

// NewWindowsSink binds injection to one full physical monitor at its current
// layout, orientation and scale. It does not switch desktops or elevate.
func NewWindowsSink(x, y, w, h int, administrator bool) (Sink, error) {
	source, ok := boundsFromGeometry(x, y, w, h)
	if !ok {
		return nil, errNativeUnavailable
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if checkDesktopMode(administrator) != nil || setThreadDPI.Find() != nil || getMonitorScale.Find() != nil {
		return nil, errNativeUnavailable
	}
	previous := enterPhysicalDPI()
	if previous == 0 {
		return nil, errNativeUnavailable
	}
	defer setThreadDPI.Call(previous)
	initial, ok := readDisplays()
	if !ok || !initial.oneMonitor(source) {
		return nil, errNativeUnavailable
	}
	for _, monitor := range initial.monitors {
		if monitor.bounds == source {
			return &windowsSink{source: source, monitor: monitor.handle, initial: initial, keys: make(map[string]uintptr), administrator: administrator}, nil
		}
	}
	return nil, errNativeUnavailable
}

// This must be called on an OS thread kept locked until its original DPI
// context has been restored. -4 is PER_MONITOR_AWARE_V2.
func enterPhysicalDPI() uintptr {
	previous, _, _ := setThreadDPI.Call(^uintptr(3))
	return previous
}

func (s *windowsSink) Apply(input Input) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !validInput(input) {
		return errNativeInput
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if checkDesktopMode(s.administrator) != nil {
		return errNativeUnavailable
	}
	previous := enterPhysicalDPI()
	if previous == 0 {
		return errNativeUnavailable
	}
	defer setThreadDPI.Call(previous)
	current, ok := readDisplays()
	if !ok || current.swapped != s.initial.swapped || !maps.Equal(current.monitors, s.initial.monitors) {
		return errNativeUnavailable
	}
	// Do not combine remote events with local Windows/Alt shortcuts or drag
	// a mouse button that was already held by the local user.
	if asyncDown(vkAlt) || asyncDown(vkLWin) || asyncDown(vkRWin) || s.unownedButtonDown() {
		return errNativeInput
	}
	switch input.Type {
	case "key":
		return s.applyKey(input)
	case "move", "button", "wheel":
		return s.applyPointer(input, current.virtual)
	default:
		return errNativeInput
	}
}

func (s *windowsSink) applyKey(input Input) error {
	scan := keyScans[input.Code]
	vk := mappedKey(scan, s.monitor)
	previous, held := s.keys[input.Code]
	if vk == 0 || (held && previous != vk) {
		return errNativeInput
	}
	if input.Down {
		if !allowedVirtualKey(vk) || s.forbiddenChord(vk) || (!held && (asyncDown(vk) || s.ownsVirtualKey(vk))) {
			return errNativeInput
		}
		if !inject(keyboardEvent(scan, true)) {
			return errNativeInput
		}
		s.keys[input.Code] = vk
		return nil
	}
	if held && !inject(keyboardEvent(scan, false)) {
		return errNativeInput
	}
	delete(s.keys, input.Code)
	return nil
}

func mappedKey(scan uint16, expectedMonitor uintptr) uintptr {
	window, _, _ := getForegroundWindow.Call()
	if window == 0 {
		return 0
	}
	if expectedMonitor != 0 && !windowOnMonitor(window, expectedMonitor) {
		// Avoid sending new keystrokes to a foreground window off-screen.
		return 0
	}
	thread, _, _ := getWindowThread.Call(window, 0)
	if thread == 0 {
		return 0
	}
	layout, _, _ := getKeyboardLayout.Call(thread)
	if layout == 0 {
		return 0
	}
	const scanToVirtualKeyEx = 3
	vk, _, _ := mapVirtualKey.Call(uintptr(scan), scanToVirtualKeyEx, layout)
	return vk
}

func windowOnMonitor(window, expectedMonitor uintptr) bool {
	monitor, _, _ := monitorFromWindow.Call(window, 0)
	return window != 0 && monitor == expectedMonitor
}

func allowedVirtualKey(vk uintptr) bool {
	// Most alphanumeric and OEM layout keys. The DOM scan allowlist also
	// applies; this extra check rejects remappings to system and lock keys.
	if (vk >= 0x30 && vk <= 0x39) || (vk >= 0x41 && vk <= 0x5A) ||
		(vk >= 0xBA && vk <= 0xC0) || (vk >= 0xDB && vk <= 0xDF) || vk == 0xE2 {
		return true
	}
	switch vk {
	case 0x08, 0x09, 0x0D, vkShift, vkControl, 0x1B,
		0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28,
		0x2D, 0x2E, 0xA0, 0xA1, 0xA2, 0xA3:
		return true
	default:
		return false
	}
}

func (s *windowsSink) ownsVirtualKey(vk uintptr) bool {
	for _, held := range s.keys {
		if held == vk {
			return true
		}
	}
	return false
}

func (s *windowsSink) forbiddenChord(next uintptr) bool {
	down := func(vk uintptr) bool { return next == vk || s.ownsVirtualKey(vk) || asyncDown(vk) }
	ctrl := down(vkControl) || down(0xA2) || down(0xA3)
	shift := down(vkShift) || down(0xA0) || down(0xA1)
	return ((ctrl || shift) && down(0x1B)) || (shift && down(0x2E)) || (ctrl && shift && down(0x0D))
}

var physicalButtons = [...]struct {
	vk       uintptr
	down, up uint32
}{
	{0x01, mouseLeftDown, mouseLeftUp},
	{0x04, mouseMiddleDown, mouseMiddleUp},
	{0x02, mouseRightDown, mouseRightUp},
}

func (s *windowsSink) unownedButtonDown() bool {
	for i, button := range physicalButtons {
		if !s.buttons[i] && asyncDown(button.vk) {
			return true
		}
	}
	return asyncDown(0x05) || asyncDown(0x06) // X buttons are not accepted remotely.
}

func (s *windowsSink) physicalButton(dom int) int {
	if s.initial.swapped && dom != 1 {
		return 2 - dom
	}
	return dom
}

func (s *windowsSink) applyPointer(input Input, virtual pixelBounds) error {
	x, y, ok := s.source.point(input.X, input.Y)
	var clip pixelBounds
	clipped, _, _ := getClipCursor.Call(uintptr(unsafe.Pointer(&clip)))
	if !ok || clipped == 0 || !clip.contains(x, y) {
		return errNativeInput
	}
	ax, ay, ok := virtual.absolute(x, y)
	if !ok {
		return errNativeInput
	}
	move := mouseEvent(ax, ay, 0, mouseMove|mouseAbsolute|mouseVirtual)
	switch input.Type {
	case "move":
		if !inject(move) {
			return errNativeInput
		}
	case "wheel":
		// Windows may route wheel input to the focused window instead of
		// the window at the pointer, depending on system settings.
		foreground, _, _ := getForegroundWindow.Call()
		if !windowOnMonitor(foreground, s.monitor) || !inject(move, mouseEvent(0, 0, uint32(int32(input.Delta)), mouseWheel)) {
			return errNativeInput
		}
	case "button":
		index := s.physicalButton(input.Button)
		button := physicalButtons[index]
		if input.Down {
			if s.buttons[index] || asyncDown(button.vk) || !inject(move, mouseEvent(0, 0, 0, button.down)) {
				return errNativeInput
			}
			s.buttons[index] = true
		} else if s.buttons[index] {
			if !inject(move, mouseEvent(0, 0, 0, button.up)) {
				return errNativeInput
			}
			s.buttons[index] = false
		}
	}
	return nil
}

func (s *windowsSink) Release(input Input) {
	s.mu.Lock()
	defer s.mu.Unlock()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// Never defer/replay a release on a future desktop. Geometry may have
	// changed, but release never contains coordinates or a move event.
	switch input.Type {
	case "key":
		vk, held := s.keys[input.Code]
		delete(s.keys, input.Code)
		scan := keyScans[input.Code]
		if held && checkDesktopMode(s.administrator) == nil && mappedKey(scan, 0) == vk {
			inject(keyboardEvent(scan, false))
		}
	case "button":
		if input.Button < 0 || input.Button > 2 {
			return
		}
		index := s.physicalButton(input.Button)
		if s.buttons[index] {
			s.buttons[index] = false
			button := physicalButtons[index]
			if checkDesktopMode(s.administrator) == nil {
				inject(mouseEvent(0, 0, 0, button.up))
			}
		}
	}
}

func inject(events ...winInput) bool {
	// SendInput preserves batch ordering, so a partial pointer batch can move
	// within the screen but cannot press a button without reporting success.
	if !defaultInputDesktop() {
		return false
	}
	count, _, _ := sendInput.Call(uintptr(len(events)), uintptr(unsafe.Pointer(&events[0])), unsafe.Sizeof(winInput{}))
	return count == uintptr(len(events))
}

type nativeMonitorInfo struct {
	size          uint32
	monitor, work pixelBounds
	flags         uint32
	device        [32]uint16
}

type nativeDisplayMode struct {
	device                          [32]uint16
	spec, driver, size, driverExtra uint16
	fields                          uint32
	x, y                            int32
	orientation, fixedOutput        uint32
	printer                         [5]uint16
	form                            [32]uint16
	logPixels                       uint16
	bpp, width, height              uint32
	unused                          [10]uint32
}

type displayMonitor struct {
	bounds             pixelBounds
	handle             uintptr
	orientation, scale uint32
}

type displaySnapshot struct {
	monitors map[[32]uint16]displayMonitor
	virtual  pixelBounds
	swapped  bool
	failed   bool
}

func readDisplays() (displaySnapshot, bool) {
	layout := displaySnapshot{monitors: make(map[[32]uint16]displayMonitor)}
	ok, _, _ := enumDisplayMonitors.Call(0, 0, monitorCallback, uintptr(unsafe.Pointer(&layout)))
	if ok == 0 || layout.failed || len(layout.monitors) == 0 {
		return displaySnapshot{}, false
	}
	w, h := layout.virtual.size()
	if w <= 0 || w > 65536 || h <= 0 || h > 65536 {
		return displaySnapshot{}, false
	}
	const swapButtonMetric = 23
	swap, _, _ := getSystemMetrics.Call(swapButtonMetric)
	layout.swapped = swap != 0
	return layout, true
}

func collectMonitor(monitor, _ uintptr, _ *pixelBounds, layout *displaySnapshot) uintptr {
	if layout.failed {
		return 0
	}
	layout.failed = true
	info := nativeMonitorInfo{size: uint32(unsafe.Sizeof(nativeMonitorInfo{}))}
	if ok, _, _ := getMonitorInfo.Call(monitor, uintptr(unsafe.Pointer(&info))); ok == 0 || info.device[0] == 0 {
		return 0
	}
	if _, duplicate := layout.monitors[info.device]; duplicate {
		return 0
	}
	mode := nativeDisplayMode{size: uint16(unsafe.Sizeof(nativeDisplayMode{}))}
	const currentSettings = 0xffffffff
	if ok, _, _ := enumDisplaySettings.Call(uintptr(unsafe.Pointer(&info.device[0])), currentSettings, uintptr(unsafe.Pointer(&mode))); ok == 0 {
		return 0
	}
	const positionAndRotation = 0x20 | 0x80
	w, h := info.monitor.size()
	if mode.fields&positionAndRotation != positionAndRotation || mode.orientation > 3 ||
		w != int64(mode.width) || h != int64(mode.height) || w <= 0 || h <= 0 ||
		mode.x != info.monitor.left || mode.y != info.monitor.top {
		return 0
	}
	var scale uint32
	hr, _, _ := getMonitorScale.Call(monitor, uintptr(unsafe.Pointer(&scale)))
	if int32(hr) != 0 || scale == 0 {
		return 0
	}
	b := info.monitor
	if len(layout.monitors) == 0 {
		layout.virtual = b
	} else {
		v := layout.virtual
		layout.virtual = pixelBounds{min(v.left, b.left), min(v.top, b.top), max(v.right, b.right), max(v.bottom, b.bottom)}
	}
	layout.monitors[info.device] = displayMonitor{bounds: b, handle: monitor, orientation: mode.orientation, scale: scale}
	layout.failed = false
	return 1
}

func (snapshot displaySnapshot) oneMonitor(source pixelBounds) bool {
	matches := 0
	for _, monitor := range snapshot.monitors {
		b := monitor.bounds
		if b == source {
			matches++
		} else if min(b.right, source.right) > max(b.left, source.left) && min(b.bottom, source.bottom) > max(b.top, source.top) {
			return false
		}
	}
	return matches == 1
}

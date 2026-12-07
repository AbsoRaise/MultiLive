//go:build windows && amd64

package capture

import (
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

var (
	kernel32 = syscall.NewLazyDLL("kernel32.dll")
	user32   = syscall.NewLazyDLL("user32.dll")

	getCurrentThreadID       = kernel32.NewProc("GetCurrentThreadId")
	getSystemDirectory       = kernel32.NewProc("GetSystemDirectoryW")
	getProcessWindowStation  = user32.NewProc("GetProcessWindowStation")
	getThreadDesktop         = user32.NewProc("GetThreadDesktop")
	openInputDesktop         = user32.NewProc("OpenInputDesktop")
	closeDesktop             = user32.NewProc("CloseDesktop")
	getUserObjectInformation = user32.NewProc("GetUserObjectInformationW")
	getSystemMetrics         = user32.NewProc("GetSystemMetrics")
	monitorFromPoint         = user32.NewProc("MonitorFromPoint")
	getMonitorInfo           = user32.NewProc("GetMonitorInfoW")
	enumDisplaySettings      = user32.NewProc("EnumDisplaySettingsW")
)

var scaleFactorProc = sync.OnceValues(func() (*syscall.LazyProc, error) {
	var directory [syscall.MAX_PATH]uint16
	length, _, err := getSystemDirectory.Call(uintptr(unsafe.Pointer(&directory[0])), uintptr(len(directory)))
	if length == 0 {
		return nil, fmt.Errorf("find Windows system directory: %w", err)
	}
	if length >= uintptr(len(directory)) {
		return nil, errors.New("Windows system directory path exceeds MAX_PATH")
	}
	path := filepath.Join(syscall.UTF16ToString(directory[:]), "shcore.dll")
	proc := syscall.NewLazyDLL(path).NewProc("GetScaleFactorForMonitor")
	return proc, proc.Find()
})

// monitorInfo matches MONITORINFOEXW.
type monitorInfo struct {
	size    uint32
	monitor [4]int32
	work    [4]int32
	flags   uint32
	device  [32]uint16
}

// displayMode matches the DEVMODEW display variant. Unused fields are padding.
type displayMode struct {
	_           [68]byte
	size        uint16
	_           [6]byte
	x, y        int32
	orientation uint32
	_           [84]byte
	width       uint32
	height      uint32
	_           [40]byte
}

type primaryState struct {
	display     Display
	device      string
	orientation uint32
	scale       uint32
	virtual     [5]int32
}

// Primary returns the physical-pixel bounds of the Windows primary display.
// Capture is available only on the active, interactive user desktop.
func Primary() (Display, error) {
	state, err := currentPrimary()
	return state.display, err
}

func currentPrimary() (primaryState, error) {
	if err := checkInteractiveDesktop(); err != nil {
		return primaryState{}, err
	}

	const monitorDefaultToPrimary, monitorInfoPrimary = 1, 1
	// On x64, the POINT {0, 0} is passed by value as one zero argument.
	monitor, _, _ := monitorFromPoint.Call(0, monitorDefaultToPrimary)
	if monitor == 0 {
		return primaryState{}, errors.New("Windows has no primary monitor")
	}
	var info monitorInfo
	info.size = uint32(unsafe.Sizeof(info))
	ok, _, err := getMonitorInfo.Call(monitor, uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return primaryState{}, fmt.Errorf("read primary monitor: %w", err)
	}
	if info.flags&monitorInfoPrimary == 0 {
		return primaryState{}, errors.New("Windows primary monitor changed during detection")
	}

	// EnumDisplaySettingsW returns physical pixels regardless of DPI awareness.
	var mode displayMode
	mode.size = uint16(unsafe.Sizeof(mode))
	const enumCurrentSettings = 0xffffffff
	ok, _, _ = enumDisplaySettings.Call(uintptr(unsafe.Pointer(&info.device[0])), enumCurrentSettings, uintptr(unsafe.Pointer(&mode)))
	if ok == 0 || mode.x != 0 || mode.y != 0 || mode.width < 2 || mode.height < 2 {
		return primaryState{}, errors.New("Windows primary monitor has no supported display mode")
	}
	state := primaryState{
		display:     Display{X: int(mode.x), Y: int(mode.y), Width: int(mode.width), Height: int(mode.height)},
		device:      syscall.UTF16ToString(info.device[:]),
		orientation: mode.orientation,
	}
	getScaleFactor, err := scaleFactorProc()
	if err != nil {
		return primaryState{}, fmt.Errorf("find Windows monitor scaling API: %w", err)
	}
	hresult, _, _ := getScaleFactor.Call(monitor, uintptr(unsafe.Pointer(&state.scale)))
	if uint32(hresult) != 0 || state.scale == 0 {
		return primaryState{}, fmt.Errorf("read primary monitor scaling: HRESULT %#x", uint32(hresult))
	}
	const smXVirtualScreen = 76
	for index := range state.virtual {
		// 76–80 give the origin, extent and monitor count of the virtual desktop.
		value, _, _ := getSystemMetrics.Call(smXVirtualScreen + uintptr(index))
		state.virtual[index] = int32(value)
	}
	return state, nil
}

func checkInteractiveDesktop() error {
	station, _, err := getProcessWindowStation.Call()
	if station == 0 {
		return fmt.Errorf("read Windows process window station: %w", err)
	}
	if err := checkUserObjectName(station, "WinSta0"); err != nil {
		return err
	}

	// Keep the thread identity stable through the GetThreadDesktop call.
	runtime.LockOSThread()
	threadID, _, _ := getCurrentThreadID.Call()
	threadDesktop, _, err := getThreadDesktop.Call(threadID)
	runtime.UnlockOSThread()
	if threadDesktop == 0 {
		return fmt.Errorf("read Windows thread desktop: %w", err)
	}
	if err := checkUserObjectName(threadDesktop, "Default"); err != nil {
		return err
	}

	const desktopReadObjects = 1
	inputDesktop, _, err := openInputDesktop.Call(0, 0, desktopReadObjects)
	if inputDesktop == 0 {
		return fmt.Errorf("open active Windows desktop: %w", err)
	}
	defer closeDesktop.Call(inputDesktop)
	if err := checkUserObjectName(inputDesktop, "Default"); err != nil {
		return err
	}

	// OpenInputDesktop can also return the desktop that a disconnected
	// session would switch to on reconnect. Check that it receives input now.
	const uoiIO = 6
	var receivesInput int32
	var bytesNeeded uint32
	ok, _, err := getUserObjectInformation.Call(inputDesktop, uoiIO, uintptr(unsafe.Pointer(&receivesInput)), unsafe.Sizeof(receivesInput), uintptr(unsafe.Pointer(&bytesNeeded)))
	if ok == 0 {
		return fmt.Errorf("check whether the Windows desktop receives input: %w", err)
	}
	if receivesInput == 0 {
		return errors.New("capture requires the Windows desktop currently receiving input")
	}
	return nil
}

func checkUserObjectName(handle uintptr, expected string) error {
	const uoiName = 2
	var name [256]uint16
	var bytesNeeded uint32
	ok, _, err := getUserObjectInformation.Call(handle, uoiName, uintptr(unsafe.Pointer(&name[0])), unsafe.Sizeof(name), uintptr(unsafe.Pointer(&bytesNeeded)))
	if ok == 0 {
		return fmt.Errorf("read Windows desktop or window station name: %w", err)
	}
	if !strings.EqualFold(syscall.UTF16ToString(name[:]), expected) {
		return errors.New("capture requires the active Windows user desktop")
	}
	return nil
}

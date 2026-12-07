package control

import (
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32                       = windows.NewLazySystemDLL("user32.dll")
	kernel32                     = windows.NewLazySystemDLL("kernel32.dll")
	wtsapi32                     = windows.NewLazySystemDLL("wtsapi32.dll")
	getCurrentThreadID           = kernel32.NewProc("GetCurrentThreadId")
	getProcessWindowStation      = user32.NewProc("GetProcessWindowStation")
	getThreadDesktop             = user32.NewProc("GetThreadDesktop")
	openInputDesktop             = user32.NewProc("OpenInputDesktop")
	closeDesktop                 = user32.NewProc("CloseDesktop")
	getUserObjectInformation     = user32.NewProc("GetUserObjectInformationW")
	messageBox                   = user32.NewProc("MessageBoxW")
	getAsyncKeyState              = user32.NewProc("GetAsyncKeyState")
	wtsQuerySessionInformation   = wtsapi32.NewProc("WTSQuerySessionInformationW")
	wtsFreeMemory                = wtsapi32.NewProc("WTSFreeMemory")
)

const (
	vkShift   = 0x10
	vkControl = 0x11
	vkAlt     = 0x12
	vkF10     = 0x79
	vkLWin    = 0x5B
	vkRWin    = 0x5C
)

// DesktopAvailable never attaches to another desktop. It permits only the
// process's usual interactive desktop in an active, non-elevated user session.
func DesktopAvailable() bool {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	return desktopAvailable()
}

func desktopAvailable() bool {
	return defaultInputDesktop() && standardToken() && interactiveSession()
}

func defaultInputDesktop() bool {
	station, _, _ := getProcessWindowStation.Call()
	if station == 0 || !strings.EqualFold(userObjectName(station), "WinSta0") {
		return false
	}
	tid, _, _ := getCurrentThreadID.Call()
	threadDesktop, _, _ := getThreadDesktop.Call(tid)
	if threadDesktop == 0 || !strings.EqualFold(userObjectName(threadDesktop), "Default") {
		return false
	}
	const desktopReadObjects = 1
	inputDesktop, _, _ := openInputDesktop.Call(0, 0, desktopReadObjects)
	if inputDesktop == 0 {
		return false
	}
	defer closeDesktop.Call(inputDesktop)
	return strings.EqualFold(userObjectName(inputDesktop), "Default")
}

func userObjectName(handle uintptr) string {
	const nameIndex = 2
	var name [64]uint16
	var size uint32
	ok, _, _ := getUserObjectInformation.Call(handle, nameIndex, uintptr(unsafe.Pointer(&name[0])), unsafe.Sizeof(name), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return ""
	}
	return syscall.UTF16ToString(name[:])
}

func standardToken() bool {
	token := windows.GetCurrentProcessToken()
	for _, kind := range []uint32{windows.TokenElevation, windows.TokenUIAccess} {
		var value, size uint32
		if err := windows.GetTokenInformation(token, kind, (*byte)(unsafe.Pointer(&value)), 4, &size); err != nil || size != 4 || value != 0 {
			return false
		}
	}
	var integrity struct {
		windows.Tokenmandatorylabel
		sidStorage [68]byte
	}
	var size uint32
	if err := windows.GetTokenInformation(token, windows.TokenIntegrityLevel, (*byte)(unsafe.Pointer(&integrity)), uint32(unsafe.Sizeof(integrity)), &size); err != nil {
		return false
	}
	const mediumIntegrity = 0x2000
	sid := integrity.Label.Sid
	return sid != nil && sid.SubAuthorityCount() == 1 && sid.SubAuthority(0) == mediumIntegrity
}

func interactiveSession() bool {
	const currentSession, connectState, active = 0xffffffff, 8, 0
	if wtsQuerySessionInformation.Find() != nil || wtsFreeMemory.Find() != nil {
		return false
	}
	var ptr *uint32
	var size uint32
	ok, _, _ := wtsQuerySessionInformation.Call(0, currentSession, connectState, uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&size)))
	if ok == 0 || ptr == nil {
		return false
	}
	defer wtsFreeMemory.Call(uintptr(unsafe.Pointer(ptr)))
	return size >= 4 && *ptr == active
}

// Confirm shows a local modal prompt, with No selected by default. It refuses
// to display on (or return consent from) a locked or inaccessible desktop.
func Confirm(title, text string) bool {
	heading, err := syscall.UTF16PtrFromString(title)
	if err != nil {
		return false
	}
	message, err := syscall.UTF16PtrFromString(text)
	if err != nil {
		return false
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if !desktopAvailable() {
		return false
	}
	const yesNo, questionIcon, defaultNo, setForeground, idYes = 0x4, 0x20, 0x100, 0x10000, 6
	choice, _, _ := messageBox.Call(0, uintptr(unsafe.Pointer(message)), uintptr(unsafe.Pointer(heading)), yesNo|questionIcon|defaultNo|setForeground)
	return choice == idYes && desktopAvailable()
}

// EmergencyPressed polls the local Ctrl+Alt+F10 chord. Alt and F10 are not
// available to remote input. The host must poll and revoke on detection.
func EmergencyPressed() bool {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	return desktopAvailable() && asyncDown(vkControl) && asyncDown(vkAlt) && asyncDown(vkF10)
}

func asyncDown(vk uintptr) bool {
	state, _, _ := getAsyncKeyState.Call(vk)
	return state&0x8000 != 0
}

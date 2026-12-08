package control

import (
	"errors"
	"fmt"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32                     = windows.NewLazySystemDLL("user32.dll")
	kernel32                   = windows.NewLazySystemDLL("kernel32.dll")
	wtsapi32                   = windows.NewLazySystemDLL("wtsapi32.dll")
	getCurrentThreadID         = kernel32.NewProc("GetCurrentThreadId")
	getProcessWindowStation    = user32.NewProc("GetProcessWindowStation")
	getThreadDesktop           = user32.NewProc("GetThreadDesktop")
	openInputDesktop           = user32.NewProc("OpenInputDesktop")
	closeDesktop               = user32.NewProc("CloseDesktop")
	getUserObjectInformation   = user32.NewProc("GetUserObjectInformationW")
	messageBox                 = user32.NewProc("MessageBoxW")
	getAsyncKeyState           = user32.NewProc("GetAsyncKeyState")
	wtsQuerySessionInformation = wtsapi32.NewProc("WTSQuerySessionInformationW")
	wtsFreeMemory              = wtsapi32.NewProc("WTSFreeMemory")
)

const (
	vkShift   = 0x10
	vkControl = 0x11
	vkAlt     = 0x12
	vkF10     = 0x79
	vkLWin    = 0x5B
	vkRWin    = 0x5C
)

// CheckDesktop reports why the current Windows desktop is unavailable. It
// never switches or attaches to a different desktop.
func CheckDesktop() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	return checkDesktop()
}

func DesktopAvailable() bool { return CheckDesktop() == nil }

func desktopAvailable() bool { return checkDesktop() == nil }

func checkDesktop() error { return checkDesktopMode(false) }

func checkDesktopMode(administrator bool) error {
	if err := checkDesktopToken(windows.GetCurrentProcessToken(), administrator); err != nil {
		return err
	}
	return checkInteractiveDesktop()
}

func CheckAdministratorDesktop() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	return checkDesktopMode(true)
}

// CheckInteractiveDesktop verifies that the current session and input desktop are active.
func CheckInteractiveDesktop() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	return checkInteractiveDesktop()
}

func checkInteractiveDesktop() error {
	if err := checkInteractiveSession(); err != nil {
		return err
	}
	return checkInputDesktop()
}

func defaultInputDesktop() bool { return checkInputDesktop() == nil }

func checkInputDesktop() error {
	station, _, _ := getProcessWindowStation.Call()
	if station == 0 || !strings.EqualFold(userObjectName(station), "WinSta0") {
		return errors.New("进程不在交互式窗口站 WinSta0；请从已经登录的 Windows 桌面启动，不要通过后台服务启动")
	}
	tid, _, _ := getCurrentThreadID.Call()
	threadDesktop, _, _ := getThreadDesktop.Call(tid)
	if threadDesktop == 0 || !strings.EqualFold(userObjectName(threadDesktop), "Default") {
		return errors.New("进程不在默认用户桌面；请从正常显示桌面的终端启动")
	}
	const desktopReadObjects = 1
	inputDesktop, _, callErr := openInputDesktop.Call(0, 0, desktopReadObjects)
	if inputDesktop == 0 {
		return fmt.Errorf("无法读取当前输入桌面（%v）；请解锁，并关闭 UAC 等系统安全提示后重试", callErr)
	}
	defer closeDesktop.Call(inputDesktop)
	if !strings.EqualFold(userObjectName(inputDesktop), "Default") {
		return errors.New("当前输入桌面不是已登录用户的默认桌面；请回到解锁后的普通桌面")
	}
	return nil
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

// CheckStandardToken requires a medium-integrity token without elevation or UIAccess.
func CheckStandardToken(token windows.Token) error { return checkDesktopToken(token, false) }

func checkDesktopToken(token windows.Token, administrator bool) error {
	for _, item := range [...]struct {
		kind    uint32
		name    string
		message string
	}{
		{windows.TokenElevation, "TokenElevation", "当前进程以管理员权限运行；请关闭该终端，用普通方式打开 PowerShell 或 CMD 后重试"},
		{windows.TokenUIAccess, "TokenUIAccess", "当前进程具有 Windows UIAccess 权限；请改用从开始菜单直接打开的普通终端"},
	} {
		var value, size uint32
		if err := windows.GetTokenInformation(token, item.kind, (*byte)(unsafe.Pointer(&value)), 4, &size); err != nil {
			return fmt.Errorf("无法读取 Windows 进程权限 %s：%w", item.name, err)
		}
		if size != 4 {
			return fmt.Errorf("无法确认 Windows 进程权限 %s：返回数据长度异常", item.name)
		}
		if item.kind == windows.TokenElevation && administrator {
			if value == 0 {
				return errors.New("本次共享的管理员进程未以管理员权限运行")
			}
			continue
		}
		if value != 0 {
			return errors.New(item.message)
		}
	}
	var integrity struct {
		windows.Tokenmandatorylabel
		sidStorage [68]byte
	}
	var size uint32
	if err := windows.GetTokenInformation(token, windows.TokenIntegrityLevel, (*byte)(unsafe.Pointer(&integrity)), uint32(unsafe.Sizeof(integrity)), &size); err != nil {
		return fmt.Errorf("无法读取 Windows 进程完整性级别：%w", err)
	}
	const mediumIntegrity, highIntegrity = 0x2000, 0x3000
	sid := integrity.Label.Sid
	if sid == nil || sid.SubAuthorityCount() != 1 {
		return errors.New("无法确认 Windows 进程的完整性级别")
	}
	want := uint32(mediumIntegrity)
	if administrator {
		want = highIntegrity
	}
	if level := sid.SubAuthority(0); level != want {
		return fmt.Errorf("进程完整性级别为 0x%X，当前 Host 模式需要 0x%X；请勿通过系统服务启动", level, want)
	}
	return nil
}

func checkInteractiveSession() error {
	const currentSession, connectState, active = 0xffffffff, 8, 0
	if wtsQuerySessionInformation.Find() != nil || wtsFreeMemory.Find() != nil {
		return errors.New("Windows 会话查询接口不可用，无法确认当前桌面是否处于活动状态")
	}
	var ptr *uint32
	var size uint32
	ok, _, callErr := wtsQuerySessionInformation.Call(0, currentSession, connectState, uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return fmt.Errorf("无法查询 Windows 登录会话：%v", callErr)
	}
	if ptr == nil {
		return errors.New("Windows 未返回登录会话状态")
	}
	defer wtsFreeMemory.Call(uintptr(unsafe.Pointer(ptr)))
	if size < 4 {
		return errors.New("Windows 登录会话状态数据不完整")
	}
	if state := *ptr; state != active {
		return fmt.Errorf("Windows 登录会话未处于活动状态（状态码 %d）；请登录并切换到该用户的桌面", state)
	}
	return nil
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
func EmergencyPressed(administrator bool) bool {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	return checkDesktopMode(administrator) == nil && asyncDown(vkControl) && asyncDown(vkAlt) && asyncDown(vkF10)
}

func asyncDown(vk uintptr) bool {
	state, _, _ := getAsyncKeyState.Call(vk)
	return state&0x8000 != 0
}

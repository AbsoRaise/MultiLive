//go:build !windows

package control

import "errors"

func NewWindowsSink(x, y, w, h int, administrator bool) (Sink, error) {
	return nil, errors.New("native input requires Windows")
}

func Confirm(title, text string) bool { return false }

func DesktopAvailable() bool { return false }

func CheckDesktop() error { return errors.New("需要 Windows 交互式桌面") }

func CheckAdministratorDesktop() error { return CheckDesktop() }

func EmergencyPressed(administrator bool) bool { return false }

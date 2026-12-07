//go:build !windows

package control

import "errors"

func NewWindowsSink(x, y, w, h int) (Sink, error) {
	return nil, errors.New("native input requires Windows")
}

func Confirm(title, text string) bool { return false }

func DesktopAvailable() bool { return false }

func EmergencyPressed() bool { return false }

//go:build !windows

package control

import "errors"

// OpenStatus is unavailable outside an interactive Windows desktop.
func OpenStatus(text string, stop func()) (close func(), err error) {
	return nil, errors.New("remote control indicator requires Windows")
}

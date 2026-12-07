//go:build !windows || !amd64

package capture

import (
	"context"
	"errors"
	"time"
)

var errUnsupported = errors.New("desktop capture requires Windows x64")

// Primary reports that capture is unavailable on this platform.
func Primary() (Display, error) {
	return Display{}, errUnsupported
}

// Stream reports that capture is unavailable on this platform.
func Stream(context.Context, string, Display, func([]byte, time.Duration) error) error {
	return errUnsupported
}

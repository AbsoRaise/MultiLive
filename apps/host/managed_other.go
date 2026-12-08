//go:build !windows

package main

import (
	"context"
	"errors"
	"io"
	"os/exec"
)

var errMissingLinkedToken = errors.New("Windows UAC is unavailable")

func launchManagedIfElevated(context.Context, string, io.Reader, bool) (bool, bool, error) {
	return false, false, nil
}

func configureManagedPanel(*exec.Cmd) {}

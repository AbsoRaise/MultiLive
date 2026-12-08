//go:build !windows

package main

import (
	"context"
	"os/exec"
)

func launchManagedIfElevated(context.Context, string) (bool, error) { return false, nil }

func configureManagedPanel(*exec.Cmd) {}

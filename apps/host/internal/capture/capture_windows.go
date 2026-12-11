//go:build windows && amd64

package capture

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Stream captures the approved primary display using the absolute path to a
// trusted FFmpeg executable. It calls onFrame serially with owned VP8 payloads
// until cancelled or until capture or the callback fails. The callback must
// return promptly to let capture shut down.
func Stream(ctx context.Context, encoderPath string, display Display, onFrame func([]byte, time.Duration) error) error {
	if !filepath.IsAbs(encoderPath) || !strings.EqualFold(filepath.Ext(encoderPath), ".exe") {
		return errors.New("FFmpeg path must be an absolute path to the trusted bundled executable (.exe)")
	}
	if onFrame == nil {
		return errors.New("capture requires a frame callback")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	initial, err := currentPrimary()
	if err != nil {
		return err
	}
	if display != initial.display {
		return errors.New("approved display no longer matches the Windows primary monitor")
	}

	cmd := exec.CommandContext(ctx, encoderPath, ffmpegArgs(display)...)
	// FFREPORT can independently enable writing a report file.
	cmd.Env = slices.DeleteFunc(cmd.Environ(), func(entry string) bool {
		name, _, _ := strings.Cut(entry, "=")
		return strings.EqualFold(name, "FFREPORT")
	})
	stderr := new(encoderStderr)
	cmd.Stderr = stderr
	cmd.WaitDelay = 2 * time.Second
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("open FFmpeg video pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		stdout.Close()
		return fmt.Errorf("start FFmpeg: %w", err)
	}
	readErr := readIVF(stdout, func(frame []byte, duration time.Duration) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		current, err := currentPrimary()
		if err != nil {
			return err
		}
		if current != initial {
			return errors.New("Windows display configuration changed during capture")
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		return onFrame(frame, duration)
	})
	if readErr != nil {
		cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	if err := ctx.Err(); err != nil {
		return err
	}
	err = readErr
	if err == nil {
		err = waitErr
	}
	if err == nil {
		err = io.EOF
	}
	if detail := strings.TrimSpace(string(stderr.data)); detail != "" {
		return fmt.Errorf("FFmpeg capture ended: %w (%s)", err, detail)
	}
	return fmt.Errorf("FFmpeg capture ended: %w", err)
}

func ffmpegArgs(display Display) []string {
	const rate = "30"
	width, height := encodedSize(display)
	return []string{
		"-hide_banner", "-loglevel", "error", "-nostdin",
		"-f", "gdigrab", "-framerate", rate, "-draw_mouse", "1",
		"-offset_x", strconv.Itoa(display.X), "-offset_y", strconv.Itoa(display.Y),
		"-video_size", fmt.Sprintf("%dx%d", display.Width, display.Height), "-i", "desktop",
		"-map", "0:v:0", "-an", "-vf", fmt.Sprintf("scale=%d:%d,setsar=1", width, height),
		"-r", rate, "-c:v", "libvpx", "-pix_fmt", "yuv420p",
		"-deadline", "realtime", "-cpu-used", "6", "-lag-in-frames", "0", "-g", "60", "-b:v", "6000k",
		"-flush_packets", "1", "-f", "ivf", "pipe:1",
	}
}

type encoderStderr struct{ data []byte }

func (s *encoderStderr) Write(data []byte) (int, error) {
	const limit = 4096
	s.data = append(s.data, data[:min(len(data), limit-len(s.data))]...)
	return len(data), nil
}

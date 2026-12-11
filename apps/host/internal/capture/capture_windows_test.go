//go:build windows && amd64

package capture

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestStreamRequiresAbsoluteEncoderPath(t *testing.T) {
	for _, path := range []string{"", "ffmpeg.exe", `.\bin\ffmpeg.exe`, `C:\bin\ffmpeg.cmd`} {
		err := Stream(context.Background(), path, Display{}, func([]byte, time.Duration) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "absolute") {
			t.Errorf("Stream(%q) error = %v, want absolute executable path error", path, err)
		}
	}
}

func TestFFmpegArgsCaptureOnlyPrimaryRegion(t *testing.T) {
	args := ffmpegArgs(Display{Width: 3440, Height: 1440})
	source := slices.Index(args, "-i")
	if source == -1 || args[source+1] != "desktop" || slices.Contains(args[source+1:], "-i") {
		t.Fatalf("expected one desktop input, got %v", args)
	}
	for _, pair := range [][2]string{
		{"-f", "gdigrab"}, {"-framerate", "30"}, {"-video_size", "3440x1440"},
		{"-offset_x", "0"}, {"-offset_y", "0"},
	} {
		index := slices.Index(args[:source], pair[0])
		if index == -1 || args[index+1] != pair[1] {
			t.Errorf("missing input option %v in %v", pair, args)
		}
	}
	output := args[source+2:]
	for _, pair := range [][2]string{
		{"-vf", "scale=1920:802,setsar=1"}, {"-c:v", "libvpx"}, {"-b:v", "6000k"}, {"-f", "ivf"},
	} {
		index := slices.Index(output, pair[0])
		if index == -1 || output[index+1] != pair[1] {
			t.Errorf("missing output option %v in %v", pair, args)
		}
	}
	if !slices.Contains(output, "-an") || output[len(output)-1] != "pipe:1" {
		t.Errorf("expected video-only stdout output, got %v", output)
	}
}

//go:build windows && amd64

package main

import (
	"reflect"
	"testing"
)

func TestRuntimeEnvironmentUsesBundleAndPreservesProcessSettings(t *testing.T) {
	root := `D:\应用 程序\MultiLive`
	got := runtimeEnv([]string{"Path=system", "node_options=--require injected", "Node_Path=outside", "MULTILIVE_HOST=outside", "MultiLive_FFmpeg=outside", "MULTILIVE_OPENSSH_DIR=outside", "TURN_URLS=turn:example.test"}, root)
	want := []string{"Path=system", "TURN_URLS=turn:example.test",
		"MULTILIVE_HOST=" + root + `\bin\multilive-host.exe`,
		"MULTILIVE_FFMPEG=" + root + `\bin\ffmpeg.exe`,
		"MULTILIVE_OPENSSH_DIR=" + root + `\bin\openssh`}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("environment = %q, want %q", got, want)
	}
}

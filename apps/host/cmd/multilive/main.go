//go:build windows && amd64

package main

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
)

const entry = `app\apps\server\src\share-cli.js`

func runtimeEnv(env []string, root string) []string {
	// Do not use Node preloads or codec/tool overrides from the user environment.
	blocked := []string{"NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "MULTILIVE_HOST", "MULTILIVE_FFMPEG", "MULTILIVE_OPENSSH_DIR"}
	result := make([]string, 0, len(env)+3)
	for _, value := range env {
		name, _, _ := strings.Cut(value, "=")
		if !slices.Contains(blocked, strings.ToUpper(name)) {
			result = append(result, value)
		}
	}
	return append(result,
		"MULTILIVE_HOST="+filepath.Join(root, "bin", "multilive-host.exe"),
		"MULTILIVE_FFMPEG="+filepath.Join(root, "bin", "ffmpeg.exe"),
		"MULTILIVE_OPENSSH_DIR="+filepath.Join(root, "bin", "openssh"))
}

func run() error {
	launcher, err := os.Executable()
	if err != nil {
		return err
	}
	root := filepath.Dir(launcher)
	cmd := exec.Command(filepath.Join(root, "runtime", "node.exe"), append([]string{filepath.Join(root, entry)}, os.Args[1:]...)...)
	cmd.Dir = root
	cmd.Env = runtimeEnv(os.Environ(), root)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	// Both processes share the console. Node handles Ctrl+C; stay alive until it finishes cleanup.
	interrupt := make(chan os.Signal, 1)
	signal.Notify(interrupt, os.Interrupt)
	defer signal.Stop(interrupt)
	return cmd.Run()
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "MultiLive 启动未完成：%v\n", err)
		if info, statErr := os.Stdin.Stat(); statErr == nil && info.Mode()&os.ModeCharDevice != 0 {
			fmt.Fprintln(os.Stderr, "按 Enter 关闭窗口。")
			_, _ = fmt.Fscanln(os.Stdin)
		}
		os.Exit(1)
	}
}

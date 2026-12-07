package main

import (
	"bufio"
	"errors"
	"strings"
	"testing"
)

func TestHostDesktopCheckPreservesSpecificFailure(t *testing.T) {
	problem := errors.New("进程以管理员权限运行")
	err := checkHostDesktop("windows", "amd64", func() error { return problem })
	if !errors.Is(err, problem) || !strings.Contains(err.Error(), problem.Error()) {
		t.Fatalf("desktop reason lost: %v", err)
	}
	if err := checkHostDesktop("windows", "amd64", func() error { return nil }); err != nil {
		t.Fatalf("valid desktop rejected: %v", err)
	}
	if err := checkHostDesktop("linux", "amd64", func() error {
		t.Fatal("desktop check must not run on unsupported platforms")
		return nil
	}); err == nil {
		t.Fatal("unsupported platform accepted")
	}
}

func TestManagedPublicOrigin(t *testing.T) {
	for _, tc := range []struct {
		input, want string
		valid       bool
	}{
		{"https://room.example", "https://room.example", true},
		{"", "", true},
		{"http://127.0.0.1:3001", "", false},
		{"https://room.example/path", "", false},
		{"https://room.example/#invite=secret", "", false},
	} {
		got, err := managedPublicOrigin(tc.input)
		if got != tc.want || (err == nil) != tc.valid {
			t.Fatalf("public origin %q: got %q, %v", tc.input, got, err)
		}
	}
}

func TestTerminalLineBoundsAndTrimming(t *testing.T) {
	reader := bufio.NewReader(strings.NewReader("  hello  \r\nnext\n"))
	if got, err := readLine(reader); got != "hello" || err != nil {
		t.Fatalf("invalid line: %q %v", got, err)
	}
	if got, err := readLine(reader); got != "next" || err != nil {
		t.Fatalf("invalid second line: %q %v", got, err)
	}
	reader = bufio.NewReaderSize(strings.NewReader(strings.Repeat("A", 4096)+"\n"), 4096)
	if _, err := readLine(reader); err == nil {
		t.Fatal("oversize line accepted")
	}
}

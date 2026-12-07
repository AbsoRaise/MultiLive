package main

import (
	"bufio"
	"strings"
	"testing"
)

func TestManagedPublicOrigin(t *testing.T) {
	for _, tc := range []struct { input, want string; valid bool }{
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
	if _, err := readLine(reader); err == nil { t.Fatal("oversize line accepted") }
}

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
	"multilive/host/internal/control"
)

func TestManagedTokenIdentity(t *testing.T) {
	user, err := windows.StringToSid("S-1-5-21-1-2-3-1001")
	if err != nil {
		t.Fatal(err)
	}
	otherUser, err := windows.StringToSid("S-1-5-21-1-2-3-1002")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		user    *windows.SID
		session uint32
		accept  bool
	}{
		{"same user and session", user, 2, true},
		{"different user", otherUser, 2, false},
		{"different session", user, 3, false},
		{"session zero", user, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := checkManagedTokenIdentity(user, tc.user, 2, tc.session)
			if (err == nil) != tc.accept {
				t.Fatalf("accepted = %v, want %v (%v)", err == nil, tc.accept, err)
			}
		})
	}
	if err := checkManagedTokenIdentity(user, user, 0, 0); err == nil {
		t.Fatal("accepted session zero")
	}
}

func TestMissingLinkedTokenClassification(t *testing.T) {
	for _, tc := range []struct {
		err     error
		missing bool
	}{
		{windows.ERROR_NO_SUCH_LOGON_SESSION, true},
		{windows.ERROR_ACCESS_DENIED, false},
		{windows.ERROR_INVALID_PARAMETER, false},
	} {
		classified := linkedTokenError(tc.err)
		if !errors.Is(classified, tc.err) || errors.Is(classified, errMissingLinkedToken) != tc.missing {
			t.Fatalf("unexpected classification of %v: %v", tc.err, classified)
		}
	}
	if errors.Is(fmt.Errorf("worker start: %w", windows.ERROR_NO_SUCH_LOGON_SESSION), errMissingLinkedToken) {
		t.Fatal("classified an unrelated Windows call as missing a linked token")
	}
}

func TestOrdinaryTerminalDoesNotRelaunch(t *testing.T) {
	elevated, err := tokenDWORD(windows.GetCurrentProcessToken(), windows.TokenElevation)
	if err != nil {
		t.Fatal(err)
	}
	if elevated != 0 {
		t.Skip("requires an ordinary terminal")
	}
	if handled, elevated, err := launchManagedIfElevated(context.Background(), "", strings.NewReader(""), true); handled || elevated || err != nil {
		t.Fatalf("ordinary terminal was rerouted: %v, %v, %v", handled, elevated, err)
	}
	if token, err := ordinaryDesktopToken(); err == nil {
		token.Close()
		t.Fatal("accepted a token from a caller without a linked ordinary logon")
	}
}

func TestManagedWorkerRelay(t *testing.T) {
	for _, mode := range []string{"echo", "blocked", "bind failure"} {
		t.Run(mode, func(t *testing.T) {
			testWorkerRelay(t, mode, func(args []string, files [3]*os.File) windows.Handle {
				cmd := exec.Command(args[0], args[1:]...)
				cmd.Stdin, cmd.Stdout, cmd.Stderr = files[0], files[1], files[2]
				if err := cmd.Start(); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					_ = cmd.Process.Kill()
					_ = cmd.Wait()
				})
				const rights = windows.PROCESS_SET_QUOTA | windows.PROCESS_TERMINATE | windows.PROCESS_QUERY_LIMITED_INFORMATION | windows.SYNCHRONIZE
				process, err := windows.OpenProcess(rights, false, uint32(cmd.Process.Pid))
				if err != nil {
					t.Fatal(err)
				}
				return process
			})
		})
	}
}

func TestManagedElevatedWorkerRelay(t *testing.T) {
	elevated, err := tokenDWORD(windows.GetCurrentProcessToken(), windows.TokenElevation)
	if err != nil {
		t.Fatal(err)
	}
	if elevated == 0 {
		t.Skip("requires an elevated terminal on the active Windows desktop")
	}
	if err := control.CheckInteractiveDesktop(); err != nil {
		t.Fatal(err)
	}
	token, err := ordinaryDesktopToken()
	if err != nil {
		t.Fatal(err)
	}
	defer token.Close()
	testWorkerRelay(t, "ordinary", func(args []string, files [3]*os.File) windows.Handle {
		process, err := startOrdinaryWorker(token, args, files)
		if err != nil {
			t.Fatal(err)
		}
		return process
	})
}

func testWorkerRelay(t *testing.T, mode string, start func([]string, [3]*os.File) windows.Handle) {
	t.Helper()
	pipe := func() (*os.File, *os.File) {
		r, w, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { r.Close(); w.Close() })
		return r, w
	}
	inR, inW := pipe()
	outR, outW := pipe()
	errR, errW := pipe()
	job, err := createManagedJob()
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(job)
	process := start([]string{os.Args[0], "-test.run=^TestManagedWorkerHelper$", "--", mode}, [3]*os.File{inR, outW, errW})
	inR.Close()
	outW.Close()
	errW.Close()
	if mode == "bind failure" {
		if err := bindManagedWorker(0, process); err == nil {
			t.Fatal("invalid job accepted")
		}
		if data, err := io.ReadAll(outR); err != nil || len(data) != 0 {
			t.Fatalf("worker ran without a bound job: %q, %v", data, err)
		}
		return
	}
	if err := bindManagedWorker(job, process); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	var output, diagnostics bytes.Buffer
	err = relayManagedWorker(ctx, job, process, strings.NewReader("test credential\n"), inW, &output, outR, &diagnostics, errR)
	if mode == "blocked" {
		if !errors.Is(err, context.Canceled) || output.String() != "waiting\n" {
			t.Fatalf("expected job to kill the blocked worker, got %v and %q", err, output.String())
		}
		return
	}
	if err != nil || output.String() != "ready\n" || diagnostics.String() != "test credential\n" {
		t.Fatalf("relay failed: %v (stdout %q; stderr %q)", err, output.String(), diagnostics.String())
	}
}

func TestManagedWorkerHelper(t *testing.T) {
	if len(os.Args) != 4 || os.Args[2] != "--" {
		return
	}
	payload, err := io.ReadAll(os.Stdin)
	if err != nil {
		t.Fatal(err)
	}
	if os.Args[3] == "blocked" {
		fmt.Fprintln(os.Stdout, "waiting")
		time.Sleep(20 * time.Second)
		os.Exit(4)
	}
	if os.Args[3] == "ordinary" {
		if err := control.CheckDesktop(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(5)
		}
	}
	fmt.Fprintln(os.Stdout, "ready")
	os.Stderr.Write(payload)
	os.Exit(0)
}

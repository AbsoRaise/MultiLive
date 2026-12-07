package control

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

type fakeSink struct {
	applied  []Input
	released []Input
	fail     bool
}

func (f *fakeSink) Apply(input Input) error {
	if f.fail {
		return errors.New("sink failed")
	}
	f.applied = append(f.applied, input)
	return nil
}

func (f *fakeSink) Release(input Input) { f.released = append(f.released, input) }

var testScope = Scope{
	RoomID: "room", HostConnectionID: "host-connection", PeerID: "peer",
	PeerConnectionID: "peer-connection", ShareID: "share", SourceID: "source-version",
}

func newTestManager() (*Manager, *fakeSink, *time.Time) {
	f := &fakeSink{}
	now := time.Unix(123, 0)
	m := New(f)
	m.now = func() time.Time { return now }
	return m, f, &now
}

func TestExactScopeGrantAndOrder(t *testing.T) {
	m, f, _ := newTestManager()
	move := Input{Type: "move", Grant: "grant", Seq: 1, X: 0.5, Y: 0.5}
	if m.Apply(testScope, move) == nil || m.Approve(Scope{}, "grant") || m.Approve(testScope, "") || New(nil).Approve(testScope, "grant") {
		t.Fatal("accepted input or incomplete authorization without an eligible approval")
	}
	if !m.Approve(testScope, "grant") || m.Approve(testScope, "another") {
		t.Fatal("expected exactly one active approval")
	}
	for i, wrong := range []Scope{
		{"other", "host-connection", "peer", "peer-connection", "share", "source-version"},
		{"room", "other", "peer", "peer-connection", "share", "source-version"},
		{"room", "host-connection", "other", "peer-connection", "share", "source-version"},
		{"room", "host-connection", "peer", "other", "share", "source-version"},
		{"room", "host-connection", "peer", "peer-connection", "other", "source-version"},
		{"room", "host-connection", "peer", "peer-connection", "share", "other"},
	} {
		if err := m.Apply(wrong, move); err == nil {
			t.Fatalf("accepted different scope #%d", i)
		}
	}
	wrongGrant := move
	wrongGrant.Grant, wrongGrant.Seq = "another", 100
	if m.Apply(testScope, wrongGrant) == nil || len(f.applied) != 0 {
		t.Fatal("wrong authorization reached the sink")
	}
	if err := m.Apply(testScope, move); err != nil {
		t.Fatal(err)
	}
	if m.Apply(testScope, move) == nil {
		t.Fatal("duplicate sequence accepted")
	}
	move.Seq = 3
	if err := m.Apply(testScope, move); err != nil {
		t.Fatal(err)
	}
	move.Seq = 2
	if m.Apply(testScope, move) == nil || len(f.applied) != 2 {
		t.Fatal("out-of-order input accepted")
	}
	if scope, grant, ok := m.Active(); !ok || scope != testScope || grant != "grant" {
		t.Fatal("wrong traffic changed the active authorization")
	}
	m.Revoke()
	if m.Apply(testScope, move) == nil || !m.Approve(testScope, "fresh") {
		t.Fatal("revocation did not reset authorization")
	}
	move.Seq, move.Grant = 1, "fresh"
	if err := m.Apply(testScope, move); err != nil {
		t.Fatal(err)
	}
}

func TestHeartbeatExpiryDoesNotFollowInputTraffic(t *testing.T) {
	m, f, now := newTestManager()
	m.Approve(testScope, "grant")
	key := Input{Type: "key", Grant: "grant", Seq: 1, Code: "KeyA", Down: true}
	*now = now.Add(2 * time.Second)
	if err := m.Apply(testScope, key); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(time.Second)
	if !m.Expire() || m.Expire() || len(f.released) != 1 || f.released[0] != (Input{Type: "key", Code: "KeyA"}) {
		t.Fatal("idle grant did not expire and release exactly once")
	}
	if m.Apply(testScope, Input{Type: "heartbeat", Grant: "grant", Seq: 2}) == nil {
		t.Fatal("late heartbeat revived grant")
	}
}

func TestHeartbeatExtendsIdleButNotMaximumDuration(t *testing.T) {
	m, f, now := newTestManager()
	start := *now
	m.Approve(testScope, "grant")
	heartbeat := Input{Type: "heartbeat", Grant: "grant"}
	for now.Add(2 * time.Second).Before(start.Add(15 * time.Minute)) {
		*now = now.Add(2 * time.Second)
		heartbeat.Seq++
		if err := m.Apply(testScope, heartbeat); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.applied) != 0 {
		t.Fatal("heartbeats reached the input sink")
	}
	*now = start.Add(15 * time.Minute)
	heartbeat.Seq++
	if m.Apply(testScope, heartbeat) == nil {
		t.Fatal("maximum authorization duration was exceeded")
	}
	if scope, grant, ok := m.Active(); ok || scope != (Scope{}) || grant != "" {
		t.Fatal("expired grants must not remain visible")
	}
}

func TestActiveExpiresAndRevokeReleasesOnlyHeldInput(t *testing.T) {
	m, f, now := newTestManager()
	m.Approve(testScope, "grant")
	inputs := []Input{
		{Type: "button", Button: 1, X: 0.9, Y: 0.1}, // unmatched release
		{Type: "button", Button: 0, X: 1, Y: 1, Down: true},
		{Type: "button", Button: 0, X: 0.3, Y: 0.8, Down: true}, // duplicate
		{Type: "key", Code: "ShiftLeft", Down: true},
		{Type: "key", Code: "KeyZ", Down: true},
		{Type: "key", Code: "KeyZ", Down: true}, // key repeat
		{Type: "key", Code: "KeyZ"},
		{Type: "wheel", X: 0.9, Y: 0.1, Delta: -120},
	}
	for i, input := range inputs {
		input.Seq, input.Grant = uint64(i+1), "grant"
		if err := m.Apply(testScope, input); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.applied) != 6 {
		t.Fatalf("expected six applicable input events, got %d", len(f.applied))
	}
	*now = now.Add(3 * time.Second)
	if _, _, ok := m.Active(); ok {
		t.Fatal("Active returned an expired grant")
	}
	m.Revoke()
	if len(f.released) != 2 || f.released[0] != (Input{Type: "key", Code: "ShiftLeft"}) || f.released[1] != (Input{Type: "button", Button: 0}) {
		t.Fatalf("wrong cleanup events: %+v", f.released)
	}
}

func TestInvalidInputAndFailedInjectionRevoke(t *testing.T) {
	for i, bad := range []Input{
		{Type: "arbitrary"}, {Type: "move", X: math.NaN()}, {Type: "move", Y: math.Inf(1)},
		{Type: "button", Button: 1, Y: 1.1}, {Type: "button", Button: 3},
		{Type: "wheel", X: -0.1, Delta: 120}, {Type: "wheel", Delta: 0}, {Type: "wheel", Delta: 10000},
		{Type: "key", Code: "MetaLeft", Down: true}, {Type: "key", Code: "AltLeft", Down: true},
		{Type: "key", Code: "F10", Down: true}, {Type: "key", Code: "not-a-key", Down: true},
	} {
		m, f, _ := newTestManager()
		m.Approve(testScope, "grant")
		if err := m.Apply(testScope, Input{Type: "key", Grant: "grant", Seq: 1, Code: "KeyA", Down: true}); err != nil {
			t.Fatal(err)
		}
		bad.Seq, bad.Grant = 2, "grant"
		if m.Apply(testScope, bad) == nil || len(f.applied) != 1 || len(f.released) != 1 {
			t.Fatalf("unsafe input #%d was not rejected and revoked", i)
		}
		if _, _, ok := m.Active(); ok {
			t.Fatal("unsafe input left the grant active")
		}
	}
	m, f, _ := newTestManager()
	m.Approve(testScope, "grant")
	if err := m.Apply(testScope, Input{Type: "button", Grant: "grant", Seq: 1, Down: true}); err != nil {
		t.Fatal(err)
	}
	f.fail = true
	if m.Apply(testScope, Input{Type: "key", Grant: "grant", Seq: 2, Code: "KeyB", Down: true}) == nil || len(f.released) != 1 || f.released[0].Type != "button" {
		t.Fatal("sink failure did not revoke only the previously held input")
	}
}

func TestChordPolicyRejectsUnsafeOrdersButPermitsTyping(t *testing.T) {
	for _, keys := range [][]string{
		{"ControlLeft", "Escape"}, {"Escape", "ControlRight"},
		{"ShiftRight", "Delete"}, {"Delete", "ShiftLeft"},
		{"ControlLeft", "ShiftLeft", "Enter"},
	} {
		m, _, _ := newTestManager()
		m.Approve(testScope, "grant")
		for i, key := range keys {
			err := m.Apply(testScope, Input{Type: "key", Grant: "grant", Seq: uint64(i + 1), Code: key, Down: true})
			if (err != nil) != (i == len(keys)-1) {
				t.Fatalf("wrong chord decision for combination %v", keys)
			}
		}
	}
	m, _, _ := newTestManager()
	m.Approve(testScope, "grant")
	for i, input := range []Input{
		{Code: "ShiftLeft", Down: true}, {Code: "KeyA", Down: true}, {Code: "KeyA"},
		{Code: "Digit1", Down: true}, {Code: "Digit1"}, {Code: "ShiftLeft"},
		{Code: "ControlLeft", Down: true}, {Code: "KeyA", Down: true}, {Code: "KeyA"}, {Code: "ControlLeft"},
		{Code: "Space", Down: true}, {Code: "Space"}, {Code: "Enter", Down: true}, {Code: "Enter"},
	} {
		input.Type, input.Grant, input.Seq = "key", "grant", uint64(i+1)
		if err := m.Apply(testScope, input); err != nil {
			t.Fatalf("basic typing failed at step %d: %v", i, err)
		}
	}
}

func TestInputRateLimitRevokesExcessBurst(t *testing.T) {
	m, f, _ := newTestManager()
	m.Approve(testScope, "grant")
	for seq := uint64(1); seq <= 1000; seq++ {
		if m.Apply(testScope, Input{Type: "move", Grant: "grant", Seq: seq, X: 0.5, Y: 0.5}) != nil {
			if _, _, ok := m.Active(); ok || len(f.applied) < 60 {
				t.Fatal("rate policy did not revoke or is too restrictive for ordinary input")
			}
			return
		}
	}
	t.Fatal("unbounded burst accepted")
}

func TestInputJSONFieldsAreLowerCase(t *testing.T) {
	data, err := json.Marshal(Input{Type: "key", Grant: "grant", Seq: 1, X: .25, Y: .5, Button: 2, Delta: 120, Code: "KeyA", Down: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range strings.Fields("type grant seq x y button delta code down") {
		if !strings.Contains(string(data), `"`+key+`":`) {
			t.Fatalf("missing lower-case field %q", key)
		}
	}
}

package session

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
	"multilive/host/internal/control"
)

const (
	testRoom          = "231bc365-aced-4e66-8d7b-942ec24fd95f"
	testOwner         = "2d8f9a0a-ecf3-4cc2-9e2f-da0441ad91e2"
	testBrowser       = "3c827e63-00ae-49a5-9aae-f7b7715050d2"
	testNative        = "419e611e-87ab-4ddb-abca-ddc42e882776"
	testViewer        = "56cc616c-05f0-413a-b1cb-9f04e7849d7d"
	testViewerBrowser = "650ab317-1f5f-42a2-9123-ae45a8b76a24"
	testViewerNative  = "765b9c91-1b76-4cc1-86b1-e8ace80b718c"
	testSource        = "822c411d-030e-4fb6-b9d5-43b0900f60b7"
	testShare         = "9eae20d1-0398-433e-8569-05d8c5536180"
	testRequest       = "a64198b6-1cf3-4515-8d76-441cb938eef9"
)

type recordingSink struct {
	applied, released chan control.Input
}

func (s recordingSink) Apply(in control.Input) error { s.applied <- in; return nil }
func (s recordingSink) Release(in control.Input)     { s.released <- in }

func testRoomSocket(t *testing.T) (Credentials, <-chan *websocket.Conn) {
	t.Helper()
	connected := make(chan *websocket.Conn, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		t.Cleanup(func() { _ = conn.Close() })
		connected <- conn
	}))
	t.Cleanup(server.Close)
	return Credentials{Origin: server.URL, RoomID: testRoom, MemberID: testOwner, SessionToken: strings.Repeat("a", 43)}, connected
}

func testWait[T any](t *testing.T, c <-chan T) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for test event")
		var zero T
		return zero
	}
}

func testWrite(t *testing.T, conn *websocket.Conn, value any) {
	t.Helper()
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := conn.WriteJSON(value); err != nil {
		t.Fatal(err)
	}
}

func testRead[T any](t *testing.T, conn *websocket.Conn) T {
	t.Helper()
	var value T
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := conn.ReadJSON(&value); err != nil {
		t.Fatal(err)
	}
	return value
}

func syntheticCapture(ctx context.Context, send func([]byte, time.Duration) error) error {
	// One decodable, 32x32 solid-red libvpx keyframe from FFmpeg's lavfi color source.
	const keyframe = "EAMAnQEqIAAgAABHCIWFiJmEiAICAnWqA/gD+gIIWS6QcP79bvP/5G/j50b/yOP//Eqe44nj//xGgA=="
	pixels, err := base64.StdEncoding.DecodeString(keyframe)
	if err != nil {
		return err
	}
	const duration = 40 * time.Millisecond
	ticker := time.NewTicker(duration)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if err := send(pixels, duration); err != nil {
				return err
			}
		}
	}
}

type processSink struct{ out *json.Encoder }

func (s processSink) record(kind string, in control.Input) error {
	return s.out.Encode(struct {
		Type  string        `json:"type"`
		Input control.Input `json:"input"`
	}{kind, in})
}

func (s processSink) Apply(in control.Input) error { return s.record("input", in) }
func (s processSink) Release(in control.Input)     { _ = s.record("release", in) }

// TestAttachedHostProcess is the cross-process browser test fixture, not a CLI mode.
// Build the session test binary with go test -c; run with MULTILIVE_TEST_ATTACHED_HOST=1
// and -test.run=^TestAttachedHostProcess$. Write one --managed JSON line (including
// attached:true) to stdin and keep the pipe open until shutdown. Stdout emits ready
// followed by records like {"type":"input","input":{"type":"key","code":"KeyA",...}};
// held-input cleanup has type release and the same shape. No real desktop is used.
func TestAttachedHostProcess(t *testing.T) {
	if os.Getenv("MULTILIVE_TEST_ATTACHED_HOST") != "1" {
		t.Skip("only run as the browser integration test child process")
	}
	reader := bufio.NewReaderSize(os.Stdin, 4096)
	line, err := reader.ReadSlice('\n')
	var launch struct {
		Credentials
		Attached bool `json:"attached"`
	}
	if err != nil || json.Unmarshal(line, &launch) != nil || !launch.Attached ||
		!strings.HasPrefix(launch.Origin, "http://") || launch.Credentials.Validate() != nil {
		t.Fatal("fixture requires attached room credentials for a loopback HTTP origin")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_, _ = io.Copy(io.Discard, reader)
		cancel()
	}()
	if err := Run(ctx, Options{
		Credentials: launch.Credentials, Attached: true, SourceID: uuid.NewString(),
		Manager: control.New(processSink{out: json.NewEncoder(os.Stdout)}), Capture: syntheticCapture,
		DesktopOK: func() bool { return true }, EmergencyStop: func() bool { return false },
		Ready: func() { fmt.Fprintln(os.Stdout, "ready") },
	}); err != nil && ctx.Err() == nil {
		t.Fatal(err)
	}
}

func TestAttachedHostApprovalOverDataChannel(t *testing.T) {
	credentials, connected := testRoomSocket(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sink := recordingSink{make(chan control.Input, 4), make(chan control.Input, 4)}
	manager := control.New(sink)
	result := make(chan error, 1)
	ready := make(chan struct{})
	go func() {
		result <- Run(ctx, Options{
			Credentials: credentials, Attached: true, SourceID: testSource, Manager: manager, Capture: syntheticCapture,
			DesktopOK: func() bool { return true }, EmergencyStop: func() bool { return false },
			Ready: func() { close(ready) },
		})
	}()
	conn := testWait(t, connected)
	hello := testRead[map[string]string](t, conn)
	if len(hello) != 3 || hello["type"] != "native_hello" || hello["roomId"] != testRoom || hello["sessionToken"] != credentials.SessionToken {
		t.Fatalf("unexpected native hello: %v", hello["type"])
	}
	owner := member{ID: testOwner, Online: true, ConnectionID: testBrowser, NativeConnectionID: testNative}
	viewer := member{ID: testViewer, Online: true, ConnectionID: testViewerBrowser, NativeConnectionID: testViewerNative, NativeHost: true}
	legacy := member{ID: testSource, Online: true, ConnectionID: testRoom, NativeHost: true}
	testWrite(t, conn, message{Type: "welcome", Version: 1, Members: []member{owner, viewer, legacy}})
	if admit := testRead[map[string]any](t, conn); admit["type"] != "sharing" || admit["sharing"] != true {
		t.Fatalf("unexpected admission message: %v", admit)
	}
	select {
	case <-ready:
		t.Fatal("attached host became ready before the server admitted the share")
	default:
	}
	owner.NativeHost, owner.ShareID = true, testShare
	testWrite(t, conn, message{Type: "members", Version: 2, Members: []member{owner, viewer, legacy}})
	if state := testRead[controlNotice](t, conn); state.Type != "control_state" || state.Status != "available" || state.ShareID != testShare || state.SourceID != testSource {
		t.Fatalf("unexpected control state: %+v", state)
	}
	testWait(t, ready)
	type mediaSignal struct {
		Type, To, ToConnectionID string
		Signal                   signal
	}
	offer := testRead[mediaSignal](t, conn)
	if offer.Type != "signal" || offer.To != testViewer || offer.ToConnectionID != testViewerBrowser || offer.Signal.Description == nil {
		t.Fatal("only the ordinary browser connection of the attached viewer should receive an offer")
	}
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	channelOpen := make(chan *webrtc.DataChannel, 1)
	grants := make(chan webrtc.DataChannelMessage, 1)
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		dc.OnMessage(func(msg webrtc.DataChannelMessage) { grants <- msg })
		dc.OnOpen(func() { channelOpen <- dc })
	})
	if err := pc.SetRemoteDescription(*offer.Signal.Description); err != nil {
		t.Fatal(err)
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	testWait(t, gathered)
	source := message{Type: "signal", From: testViewer, FromConnectionID: testViewerBrowser,
		Signal: signal{Kind: "description", Description: pc.LocalDescription()}}
	testWrite(t, conn, source)

	type wireMessage struct {
		controlNotice
		RequestID json.RawMessage `json:"requestId"`
		Signal    signal          `json:"signal"`
	}
	responses := make(chan wireMessage, 8)
	readErrors := make(chan error, 1)
	_ = conn.SetReadDeadline(time.Time{})
	go func() {
		for {
			var reply wireMessage
			if err := conn.ReadJSON(&reply); err != nil {
				readErrors <- err
				return
			}
			if reply.Type == "signal" && reply.To == testViewer && reply.ToConnectionID == testViewerBrowser && reply.Signal.Candidate != nil {
				if err := pc.AddICECandidate(*reply.Signal.Candidate); err != nil {
					readErrors <- err
					return
				}
				continue
			}
			select {
			case responses <- reply:
			case <-ctx.Done():
				return
			}
		}
	}()
	readNotice := func() controlNotice {
		t.Helper()
		select {
		case reply := <-responses:
			if reply.Type == "operator_pending" || reply.Type == "control_result" {
				if err := json.Unmarshal(reply.RequestID, &reply.controlNotice.RequestID); err != nil {
					t.Fatal(err)
				}
			}
			return reply.controlNotice
		case err := <-readErrors:
			t.Fatal(err)
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for signaling notice")
		}
		return controlNotice{}
	}
	dc := testWait(t, channelOpen)
	if !dc.Ordered() || dc.Label() != inputChannelLabel {
		t.Fatal("unexpected input channel")
	}
	source = message{Type: "subscribe", From: testViewer, FromConnectionID: testViewerBrowser,
		ShareID: testShare, RequestID: json.RawMessage(`1`), Quality: "hd"}
	// Subscription replies use numeric IDs. Read their type separately from the control notices.
	testWrite(t, conn, source)
	if got := readNotice(); got.Type != "subscription" {
		t.Fatalf("unexpected subscription reply: %+v", got)
	}
	source.Type, source.SourceID, source.RequestID = "control_request", testSource, json.RawMessage(`"`+testRequest+`"`)
	testWrite(t, conn, source)
	want := controlNotice{Type: "operator_pending", To: testViewer, ToConnectionID: testViewerBrowser,
		ShareID: testShare, SourceID: testSource, RequestID: testRequest}
	if got := readNotice(); got != want {
		t.Fatalf("unexpected pending request: %+v", got)
	}
	if _, _, active := manager.Active(); active {
		t.Fatal("request activated input prior to approval")
	}
	approved := true
	testWrite(t, conn, message{Type: "operator_decision", RequestID: source.RequestID, Approved: &approved})
	want.Type, want.Status = "control_result", "allowed"
	if got := readNotice(); got != want {
		t.Fatalf("unexpected approval result: %+v", got)
	}
	packet := testWait(t, grants)
	var grant map[string]string
	if !packet.IsString || json.Unmarshal(packet.Data, &grant) != nil || grant["type"] != "grant" || grant["requestId"] != testRequest || !uuidValue.MatchString(grant["grant"]) {
		t.Fatal("approval did not deliver a request-bound DataChannel grant")
	}
	scope, id, active := manager.Active()
	wantScope := control.Scope{RoomID: testRoom, HostConnectionID: testNative, PeerID: testViewer, PeerConnectionID: testViewerBrowser, ShareID: testShare, SourceID: testSource}
	if !active || scope != wantScope || id != grant["grant"] {
		t.Fatalf("incorrect grant scope: %+v", scope)
	}
	if got := readNotice(); got.Type != "control_state" || got.Status != "busy" {
		t.Fatalf("expected busy control state, got %+v", got)
	}
	payload, err := json.Marshal(control.Input{Type: "key", Code: "KeyA", Down: true, Seq: 1, Grant: id})
	if err != nil {
		t.Fatal(err)
	}
	if err := dc.SendText(string(payload)); err != nil {
		t.Fatal(err)
	}
	if got := testWait(t, sink.applied); got.Code != "KeyA" || !got.Down || got.Grant != "" {
		t.Fatalf("unexpected sink input: %+v", got)
	}
	if err := dc.SendText(`{"type":"move","x":0.25,"y":0.5,"grant":"` + id + `","seq":2}`); err != nil {
		t.Fatal(err)
	}
	if got := testWait(t, sink.applied); got.Type != "move" || got.X != 0.25 || got.Y != 0.5 || got.Grant != "" {
		t.Fatalf("unexpected mouse movement: %+v", got)
	}
	testWrite(t, conn, message{Type: "operator_stop"})
	want.Status = "ended"
	if got := readNotice(); got != want {
		t.Fatalf("expected ended control, got %+v", got)
	}
	if got := readNotice(); got.Type != "control_state" || got.Status != "available" {
		t.Fatalf("expected renewed request availability, got %+v", got)
	}
	if got := testWait(t, sink.released); got.Code != "KeyA" {
		t.Fatalf("stop did not release the held key: %+v", got)
	}
	if _, _, active := manager.Active(); active {
		t.Fatal("operator stop left a live grant")
	}
	cancel()
	if err := testWait(t, result); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestAttachedPendingLifecycle(t *testing.T) {
	cases := []struct {
		name    string
		finish  func(*host, *browserPeer, message) error
		results []string
		state   string
	}{
		{name: "rejected", finish: func(h *host, _ *browserPeer, m message) error {
			approved := false
			return h.handle(message{Type: "operator_decision", RequestID: m.RequestID, Approved: &approved})
		}},
		{name: "viewer canceled", finish: func(h *host, _ *browserPeer, m message) error {
			m.Type = "control_cancel"
			return h.handle(m)
		}},
		{name: "viewer disconnected", finish: func(h *host, _ *browserPeer, _ message) error {
			return h.syncMembers(message{Version: 1, Members: []member{h.self}})
		}},
		{name: "input channel closed", finish: func(h *host, p *browserPeer, _ message) error {
			return h.handlePeer(remoteEvent{peer: p, closed: true})
		}},
		{name: "subscription stopped", finish: func(h *host, _ *browserPeer, m message) error {
			m.Type, m.RequestID, m.Quality = "subscribe", json.RawMessage(`1`), "off"
			return h.handle(m)
		}, state: "subscription"},
		{name: "expired without a decision", finish: func(h *host, _ *browserPeer, _ message) error {
			return h.checkControl(h.pending.deadline)
		}},
		{name: "approved after expiry", finish: func(h *host, _ *browserPeer, m message) error {
			h.pending.deadline = time.Now().Add(-time.Second)
			approved := true
			return h.handle(message{Type: "operator_decision", RequestID: m.RequestID, Approved: &approved})
		}},
		{name: "operator stop", finish: func(h *host, _ *browserPeer, _ message) error {
			return h.handle(message{Type: "operator_stop"})
		}},
		{name: "hotkey", finish: func(h *host, _ *browserPeer, _ message) error {
			h.options.EmergencyStop = func() bool { return true }
			return h.checkControl(time.Now())
		}, state: "disabled"},
		{name: "grant delivery failed", finish: func(h *host, _ *browserPeer, m message) error {
			approved := true
			return h.handle(message{Type: "operator_decision", RequestID: m.RequestID, Approved: &approved})
		}, results: []string{"allowed", "ended"}, state: "available"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			credentials, connected := testRoomSocket(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			client, err := dialRoom(ctx, credentials)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			conn := testWait(t, connected)
			media, err := newMediaPeer(webrtc.Configuration{}, nil, nil, nil, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer media.close()
			// The event loop sees a ready channel, while sendInput will see the
			// actual non-open channel. This models a close during the handoff.
			p := &browserPeer{member: member{ID: testViewer, ConnectionID: testViewerBrowser}, media: media,
				connected: true, channelOpen: true, subscribed: true}
			sink := recordingSink{make(chan control.Input, 4), make(chan control.Input, 4)}
			h := host{
				ctx: ctx, conn: client, welcomed: true, announced: true, lastFrame: time.Now(),
				self:  member{ID: testOwner, ConnectionID: testBrowser, NativeConnectionID: testNative, ShareID: testShare, Online: true, NativeHost: true},
				peers: map[string]*browserPeer{testViewer: p},
				options: Options{Credentials: credentials, Attached: true, SourceID: testSource, Manager: control.New(sink),
					DesktopOK: func() bool { return true }, EmergencyStop: func() bool { return false }},
			}
			m := message{Type: "control_request", From: testViewer, FromConnectionID: testViewerBrowser,
				ShareID: testShare, SourceID: testSource, RequestID: json.RawMessage(`"` + testRequest + `"`)}
			if err := h.handle(m); err != nil {
				t.Fatal(err)
			}
			pending := testRead[map[string]string](t, conn)
			if len(pending) != 6 || pending["type"] != "operator_pending" || pending["requestId"] != testRequest {
				t.Fatalf("unexpected pending payload: %v", pending)
			}
			approved := true
			for _, invalid := range []message{
				{Type: "operator_decision", RequestID: m.RequestID},
				{Type: "operator_decision", RequestID: json.RawMessage(`"` + testSource + `"`), Approved: &approved},
			} {
				if err := h.handle(invalid); err != nil || h.pending == nil || h.active != nil {
					t.Fatalf("invalid decision changed authorization: %v", err)
				}
			}
			if err := tc.finish(&h, p, m); err != nil {
				t.Fatal(err)
			}
			statuses := tc.results
			if statuses == nil {
				statuses = []string{"denied"}
			}
			for _, status := range statuses {
				got := testRead[controlNotice](t, conn)
				if got.Type != "control_result" || got.Status != status || got.To != testViewer || got.ToConnectionID != testViewerBrowser ||
					got.ShareID != testShare || got.SourceID != testSource || got.RequestID != testRequest {
					t.Fatalf("expected a scoped %s result, got %+v", status, got)
				}
			}
			if tc.state != "" {
				got := testRead[struct{ Type, Status string }](t, conn)
				if tc.state == "subscription" && got.Type != "subscription" ||
					tc.state != "subscription" && (got.Type != "control_state" || got.Status != tc.state) {
					t.Fatalf("expected %s, got %+v", tc.state, got)
				}
			}
			if h.pending != nil || h.active != nil || len(sink.applied) != 0 {
				t.Fatal("terminal request left input authority")
			}
			if _, _, active := h.options.Manager.Active(); active {
				t.Fatal("terminal request left an active grant")
			}
			if err := h.handle(message{Type: "operator_decision", RequestID: m.RequestID, Approved: &approved}); err != nil || h.active != nil {
				t.Fatalf("late approval changed authorization: %v", err)
			}
			if tc.name == "viewer canceled" {
				if err := h.handle(m); err != nil || h.pending != nil {
					t.Fatalf("reused request ID opened a new approval: %v", err)
				}
				if got := testRead[controlNotice](t, conn); got.Type != "control_result" || got.Status != "denied" {
					t.Fatalf("reused request ID did not get a terminal response: %+v", got)
				}
			}
		})
	}
}

func TestLegacyHostUsesHello(t *testing.T) {
	credentials, connected := testRoomSocket(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() {
		result <- Run(ctx, Options{
			Credentials: credentials, SourceID: testSource, Manager: control.New(nil), Capture: syntheticCapture,
			DesktopOK: func() bool { return true }, EmergencyStop: func() bool { return false },
			Approve:   func(string) bool { return false },
			Indicator: func(string, func()) (func(), error) { return func() {}, nil },
		})
	}()
	conn := testWait(t, connected)
	if hello := testRead[map[string]string](t, conn); len(hello) != 3 || hello["type"] != "hello" ||
		hello["roomId"] != testRoom || hello["sessionToken"] != credentials.SessionToken {
		t.Fatalf("unexpected legacy hello: %v", hello["type"])
	}
	me := member{ID: testOwner, Online: true, NativeHost: true, ConnectionID: testBrowser}
	testWrite(t, conn, message{Type: "welcome", Version: 1, Members: []member{me}})
	if admit := testRead[map[string]any](t, conn); admit["type"] != "sharing" || admit["sharing"] != true {
		t.Fatalf("unexpected legacy admission: %v", admit)
	}
	cancel()
	if err := testWait(t, result); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestAttachedOwnMemberRequiresBothCurrentConnections(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*member)
	}{
		{"offline browser", func(m *member) { m.Online = false }},
		{"missing browser", func(m *member) { m.ConnectionID = "" }},
		{"replaced browser", func(m *member) { m.ConnectionID = testViewerBrowser }},
		{"missing native", func(m *member) { m.NativeConnectionID = "" }},
		{"replaced native", func(m *member) { m.NativeConnectionID = testViewerNative }},
		{"browser sharing", func(m *member) { m.ShareID = testShare }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			me := member{ID: testOwner, Online: true, ConnectionID: testBrowser, NativeConnectionID: testNative}
			h := host{options: Options{Attached: true, Credentials: Credentials{MemberID: testOwner}}}
			if err := h.syncMembers(message{Version: 1, Members: []member{me}}); err != nil {
				t.Fatalf("pre-share projection failed: %v", err)
			}
			tc.change(&me)
			if err := h.syncMembers(message{Version: 2, Members: []member{me}}); err == nil {
				t.Fatal("accepted a lost or replaced attachment")
			}
		})
	}
}

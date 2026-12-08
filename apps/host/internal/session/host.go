package session

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
	"multilive/host/internal/control"
)

const requestLifetime = 25 * time.Second
const frameTimeout = 3 * time.Second
const signalTimeout = 7 * time.Second

// Options are supplied by the local launcher. Attached sessions receive approval
// through authenticated room signaling. Standalone sessions use Approve and Indicator.
type Options struct {
	Credentials   Credentials
	SourceID      string
	Attached      bool
	Manager       *control.Manager
	Capture       func(context.Context, func([]byte, time.Duration) error) error
	Approve       func(string) bool
	Indicator     func(string, func()) (func(), error)
	DesktopOK     func() bool
	EmergencyStop func() bool
	Ready         func()
}

type frame struct { data []byte; duration time.Duration }
type browserPeer struct {
	member member
	media *mediaPeer
	connected, channelOpen, subscribed bool
	request int64
}
type remoteEvent struct {
	peer *browserPeer
	state *webrtc.PeerConnectionState
	candidate *signal
	open, closed bool
	input *webrtc.DataChannelMessage
	at time.Time
}
type request struct {
	peer *browserPeer
	shareID, sourceID, id string
	deadline time.Time
	cancelled bool
}
type decision struct { request *request; approved bool }

type controlNotice struct {
	Type           string `json:"type"`
	To             string `json:"to"`
	ToConnectionID string `json:"toConnectionId"`
	ShareID        string `json:"shareId"`
	SourceID       string `json:"sourceId"`
	RequestID      string `json:"requestId"`
	Status         string `json:"status,omitempty"`
}

type host struct {
	options Options
	conn *websocket.Conn
	ctx context.Context
	cancel context.CancelFunc
	config webrtc.Configuration
	events chan remoteEvent
	decisions chan decision
	localStops chan *request
	peers map[string]*browserPeer
	self member
	version int64
	welcomed, admissionSent, announced, stopped bool
	lastFrame, lastPong time.Time
	pending, active *request
	operatorRequests map[string]struct{}
	closeIndicator func()
}

func Run(ctx context.Context, options Options) error {
	if options.Manager == nil || options.Capture == nil || options.DesktopOK == nil || options.EmergencyStop == nil ||
		!uuidValue.MatchString(options.SourceID) || (!options.Attached && (options.Approve == nil || options.Indicator == nil)) {
		return errors.New("本机 Host 配置不完整")
	}
	conn, err := dialRoom(ctx, options.Credentials)
	if err != nil { return err }
	ctx, cancel := context.WithCancel(ctx)
	h := host{options:options, conn:conn, ctx:ctx, cancel:cancel, peers:make(map[string]*browserPeer),
		events:make(chan remoteEvent, 128), decisions:make(chan decision, 1), localStops:make(chan *request, 1), version:-1}
	var captureDone <-chan struct{}
	defer func(){
		options.Manager.Revoke()
		if h.closeIndicator != nil { h.closeIndicator() }
		cancel()
		conn.Close()
		for _, p := range h.peers { p.media.close() }
		if captureDone != nil {
			select { case <-captureDone: case <-time.After(2500*time.Millisecond): }
		}
	}()
	hello := "hello"
	if options.Attached {
		hello = "native_hello"
	}
	if err := h.send(map[string]string{"type": hello, "roomId": options.Credentials.RoomID, "sessionToken": options.Credentials.SessionToken}); err != nil {
		return err
	}
	connections := make(chan struct{}, 1)
	conn.SetPongHandler(func(string) error {
		select { case connections <- struct{}{}: default: }
		return nil
	})
	h.lastPong = time.Now()
	ping := time.NewTicker(2*time.Second)
	defer ping.Stop()
	incoming := make(chan message, 16)
	readFailure := make(chan error, 1)
	go h.readRoom(incoming, readFailure)
	frames := make(chan frame, 1)
	captureFailure := make(chan error, 1)
	done := make(chan struct{})
	captureDone = done
	go func(){
		defer close(done)
		captureFailure <- options.Capture(ctx, func(data []byte, duration time.Duration) error {
			select { case frames <- frame{data, duration}: return nil; case <-ctx.Done(): return ctx.Err() }
		})
	}()
	fast := time.NewTicker(100*time.Millisecond)
	defer fast.Stop()
	startup := time.NewTimer(20*time.Second)
	defer startup.Stop()
	for {
		select {
		case <-ctx.Done(): return ctx.Err()
		case <-readFailure:
			if err := ctx.Err(); err != nil {
				return err
			}
			return errors.New("房间信令已断开；远控已停止")
		case <-captureFailure:
			if err := ctx.Err(); err != nil {
				return err
			}
			return errors.New("屏幕采集已结束；请检查本机桌面和 FFmpeg")
		case <-startup.C:
			if !h.announced { return errors.New("未能及时连接房间并开始屏幕采集") }
		case f := <-frames:
			h.lastFrame = time.Now()
			if err := h.admit(); err != nil { return err }
			for _, p := range h.peers {
				if p.connected && p.subscribed {
					if err := p.media.writeFrame(f.data, f.duration); err != nil {
						if err := h.removePeer(p); err != nil {
							return err
						}
					}
				}
			}
		case m := <-incoming:
			if err := h.handle(m); err != nil { return err }
		case e := <-h.events:
			if err := h.handlePeer(e); err != nil { return err }
		case d := <-h.decisions:
			if err := h.handleDecision(d); err != nil { return err }
		case r := <-h.localStops:
			if h.active == r { if err := h.end(true); err != nil { return err } }
		case <-connections: h.lastPong = time.Now()
		case <-ping.C:
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)); err != nil {
				return errors.New("房间信令已断开；远控已停止")
			}
		case now := <-fast.C:
			if now.Sub(h.lastPong) >= signalTimeout { return errors.New("房间信令心跳超时；远控已停止") }
			if h.announced && (now.Sub(h.lastFrame) >= frameTimeout || !options.DesktopOK()) {
				return errors.New("本机桌面或画面不可用；已停止共享和控制")
			}
			if err := h.checkControl(now); err != nil {
				return err
			}
		}
	}
}

func (h *host) readRoom(incoming chan<- message, failed chan<- error) {
	for {
		kind, data, err := h.conn.ReadMessage()
		if err != nil { failed <- err; return }
		var m message
		if kind != websocket.TextMessage || json.Unmarshal(data, &m) != nil { failed <- errors.New("invalid signaling message"); return }
		select { case incoming <- m: case <-h.ctx.Done(): return }
	}
}

func (h *host) send(value any) error {
	if err := h.ctx.Err(); err != nil { return err }
	if h.conn.SetWriteDeadline(time.Now().Add(2*time.Second)) != nil || h.conn.WriteJSON(value) != nil {
		return errors.New("无法发送房间信令；远控已停止")
	}
	return nil
}

func (h *host) admit() error {
	if !h.welcomed || h.lastFrame.IsZero() || h.admissionSent { return nil }
	h.admissionSent = true
	return h.send(map[string]any{"type":"sharing", "sharing":true})
}

func (h *host) handle(m message) error {
	switch m.Type {
	case "welcome":
		if h.welcomed { return errors.New("房间发送了重复的会话初始化") }
		config, err := iceConfiguration(m.ICEServers, h.options.Credentials.RelayOnly)
		if err != nil { return err }
		h.welcomed, h.config = true, config
		if err := h.syncMembers(m); err != nil { return err }
		return h.admit()
	case "members":
		if h.welcomed { return h.syncMembers(m) }
	case "error":
		if m.Code == "share_confirmation_required" { return errors.New("房间的 4 路标准共享已满；Windows Host 暂不加入超额共享") }
		return errors.New("房间拒绝了原生会话或协商")
	case "operator_decision":
		if r := h.pending; h.options.Attached && h.welcomed && r != nil && m.Approved != nil {
			var id string
			if json.Unmarshal(m.RequestID, &id) == nil && r.id == id {
				return h.handleDecision(decision{r, *m.Approved})
			}
		}
	case "operator_stop":
		if h.options.Attached && h.welcomed && !h.stopped {
			if h.pending != nil { return h.invalidatePending() }
			if h.active != nil { return h.end(false) }
		}
	case "signal", "subscribe", "control_request", "control_cancel":
		p := h.peers[m.From]
		if p == nil || p.member.ConnectionID != m.FromConnectionID { return nil }
		switch m.Type {
		case "signal":
			if m.Signal.Description != nil && m.Signal.Description.Type == webrtc.SDPTypeOffer {
				if err := h.invalidate(p); err != nil { return err }
			}
			answer, err := p.media.receive(m.Signal)
			if err != nil { return h.removePeer(p) }
			if answer != nil { return h.sendSignal(p, *answer) }
		case "subscribe": return h.subscribe(p, m)
		case "control_request": return h.ask(p, m)
		case "control_cancel":
			if h.pending != nil && h.pending.matches(p, m) { return h.invalidatePending() }
			if h.active != nil && h.active.matches(p, m) { return h.end(false) }
		}
	}
	return nil
}

func (h *host) syncMembers(m message) error {
	if m.Version <= h.version { return nil }
	h.version = m.Version
	var me member
	others := make(map[string]member)
	for _, entry := range m.Members {
		if entry.ID == h.options.Credentials.MemberID {
			me = entry
		} else if entry.Online && (!entry.NativeHost || uuidValue.MatchString(entry.NativeConnectionID)) &&
			uuidValue.MatchString(entry.ID) && uuidValue.MatchString(entry.ConnectionID) {
			others[entry.ID] = entry
		}
	}
	validNative := me.NativeHost
	if h.options.Attached {
		validNative = uuidValue.MatchString(me.NativeConnectionID) && me.NativeConnectionID != me.ConnectionID &&
			(me.ShareID == "" || me.NativeHost)
	}
	if !me.Online || !validNative || !uuidValue.MatchString(me.ConnectionID) ||
		(h.self.ConnectionID != "" && h.self.ConnectionID != me.ConnectionID) ||
		(h.self.NativeConnectionID != "" && h.self.NativeConnectionID != me.NativeConnectionID) ||
		(h.self.ShareID != "" && h.self.ShareID != me.ShareID) {
		return errors.New("房间或共享会话已经失效")
	}
	h.self = me
	for id, p := range h.peers {
		current, found := others[id]
		if !found || current.ConnectionID != p.member.ConnectionID {
			if err := h.removePeer(p); err != nil {
				return err
			}
		}
	}
	if me.ShareID == "" { return nil }
	if !uuidValue.MatchString(me.ShareID) { return errors.New("房间共享标识无效") }
	if !h.announced {
		if err := h.publishState(); err != nil { return err }
		h.announced = true
		if h.options.Ready != nil { h.options.Ready() }
	}
	for id, entry := range others {
		if _, exists := h.peers[id]; !exists { if err := h.addPeer(entry); err != nil { return err } }
	}
	return nil
}

func (h *host) addPeer(m member) error {
	p := &browserPeer{member:m}
	emit := func(e remoteEvent) {
		e.peer = p
		select { case h.events <- e: case <-h.ctx.Done(): default: h.cancel() }
	}
	media, err := newMediaPeer(h.config, func(s signal){ emit(remoteEvent{candidate:&s}) },
		func(state webrtc.PeerConnectionState){ emit(remoteEvent{state:&state}) },
		func(){ emit(remoteEvent{open:true}) }, func(){ emit(remoteEvent{closed:true}) },
		func(msg webrtc.DataChannelMessage){
			if !msg.IsString || len(msg.Data) > 512 { msg.Data = nil } else { msg.Data = bytes.Clone(msg.Data) }
			emit(remoteEvent{input:&msg, at:time.Now()})
		})
	if err != nil { return errors.New("无法配置原生 WebRTC 连接") }
	p.media = media
	h.peers[m.ID] = p
	offer, err := media.offer()
	if err != nil { return h.removePeer(p) }
	return h.sendSignal(p, offer)
}

func (h *host) removePeer(p *browserPeer) error {
	delete(h.peers, p.member.ID)
	defer p.media.close()
	return h.invalidate(p)
}

func (h *host) sendSignal(p *browserPeer, s signal) error {
	return h.send(map[string]any{"type":"signal", "to":p.member.ID, "toConnectionId":p.member.ConnectionID, "signal":s})
}

func (h *host) handlePeer(e remoteEvent) error {
	p := e.peer
	if h.peers[p.member.ID] != p { return nil }
	if e.candidate != nil { return h.sendSignal(p, *e.candidate) }
	if e.state != nil {
		p.connected = *e.state == webrtc.PeerConnectionStateConnected
		if *e.state == webrtc.PeerConnectionStateFailed || *e.state == webrtc.PeerConnectionStateClosed { return h.removePeer(p) }
	}
	if e.open { p.channelOpen = true }
	if e.closed { p.channelOpen = false }
	if !p.connected || !p.channelOpen { return h.invalidate(p) }
	if e.input != nil && h.active != nil && h.active.peer == p {
		if err := h.ctx.Err(); err != nil { return err }
		if !h.options.DesktopOK() || time.Since(h.lastFrame) >= frameTimeout { return h.end(true) }
		if time.Since(e.at) > 250*time.Millisecond || time.Since(h.lastPong) >= signalTimeout { return h.end(false) }
		var input control.Input
		decoder := json.NewDecoder(bytes.NewReader(e.input.Data))
		decoder.DisallowUnknownFields()
		if !json.Valid(e.input.Data) || decoder.Decode(&input) != nil { return h.end(false) }
		if err := h.options.Manager.Apply(h.scope(h.active), input); err != nil { return h.end(false) }
	}
	return nil
}

func (h *host) invalidate(p *browserPeer) error {
	if h.pending != nil && h.pending.peer == p {
		return h.invalidatePending()
	}
	if h.active != nil && h.active.peer == p {
		return h.end(false)
	}
	return nil
}

func (h *host) invalidatePending() error {
	r := h.pending
	if r == nil {
		return nil
	}
	if !h.options.Attached {
		// Keep the popup slot occupied until the local dialog closes.
		r.cancelled = true
		return nil
	}
	h.pending = nil
	return h.result(r, "denied")
}

func (h *host) checkControl(now time.Time) error {
	if h.options.EmergencyStop() && !h.stopped && (h.active != nil || h.pending != nil) {
		return h.end(true)
	}
	if h.options.Attached && h.pending != nil && !now.Before(h.pending.deadline) {
		return h.invalidatePending()
	}
	if h.active != nil {
		if _, _, ok := h.options.Manager.Active(); !ok {
			return h.end(false)
		}
	}
	return nil
}

func (h *host) subscribe(p *browserPeer, m message) error {
	var id int64
	quality, reason := subscriptionProfile(m.Quality)
	if m.ShareID != h.self.ShareID || json.Unmarshal(m.RequestID, &id) != nil || id <= p.request || quality == "" { return nil }
	p.request = id
	if !p.subscribed && quality != "off" { p.media.resetVideo() }
	p.subscribed = quality != "off"
	if !p.subscribed { if err := h.invalidate(p); err != nil { return err } }
	response := map[string]any{"type":"subscription", "to":p.member.ID, "toConnectionId":p.member.ConnectionID,
		"shareId":m.ShareID, "requestId":id, "quality":quality}
	if reason != "" { response["reason"] = reason }
	return h.send(response)
}

func (r *request) matches(p *browserPeer, m message) bool {
	var id string
	return r.peer == p && r.shareID == m.ShareID && r.sourceID == m.SourceID && json.Unmarshal(m.RequestID, &id) == nil && r.id == id
}

func safeLabel(label string) string {
	label = strings.Map(func(r rune) rune { if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) { return -1 }; return r }, label)
	label = strings.TrimSpace(label)
	runes := []rune(label)
	if len(runes) == 0 { return "未命名观众" }
	return string(runes[:min(len(runes), 32)])
}

func (h *host) ask(p *browserPeer, m message) error {
	var id string
	if m.ShareID != h.self.ShareID || m.SourceID != h.options.SourceID || json.Unmarshal(m.RequestID, &id) != nil || !uuidValue.MatchString(id) { return nil }
	r := &request{peer: p, shareID: m.ShareID, sourceID: m.SourceID, id: id, deadline: time.Now().Add(requestLifetime)}
	if h.options.Attached {
		if h.pending != nil && h.pending.matches(p, m) {
			return nil
		}
		// Decisions identify requests only by ID. A retired ID must never refer
		// to a new pending request, even if a viewer intentionally reuses it.
		if _, used := h.operatorRequests[strings.ToLower(id)]; used {
			return h.result(r, "denied")
		}
	}
	if h.pending != nil || h.active != nil || h.stopped || !p.connected || !p.channelOpen || !p.subscribed ||
		!h.options.DesktopOK() || time.Since(h.lastFrame) >= frameTimeout {
		return h.result(r, "denied")
	}
	h.options.Manager.Revoke()
	h.pending = r
	if h.options.Attached {
		if h.operatorRequests == nil {
			h.operatorRequests = make(map[string]struct{})
		}
		h.operatorRequests[strings.ToLower(id)] = struct{}{}
		return h.notify(r, "operator_pending", "")
	}
	label := safeLabel(p.member.Name)
	go func(){
		approved := h.options.Approve(label)
		select { case h.decisions <- decision{r, approved}: case <-h.ctx.Done(): }
	}()
	return nil
}

func (h *host) handleDecision(d decision) error {
	r := d.request
	if h.pending != r { return nil }
	h.pending = nil
	p := r.peer
	if r.cancelled || h.peers[p.member.ID] != p { return nil }
	if !d.approved || h.stopped || h.active != nil || !time.Now().Before(r.deadline) || !p.connected || !p.channelOpen || !p.subscribed ||
		r.shareID != h.self.ShareID || r.sourceID != h.options.SourceID || !h.options.DesktopOK() || time.Since(h.lastFrame) >= frameTimeout {
		return h.result(r, "denied")
	}
	grant, err := uuid.NewRandom()
	if err != nil {
		return h.result(r, "denied")
	}
	var approval sync.Mutex
	stopped := false
	var closeIndicator func()
	if !h.options.Attached {
		stop := func() {
			approval.Lock()
			stopped = true
			h.options.Manager.Revoke()
			approval.Unlock()
			select {
			case h.localStops <- r:
			case <-h.ctx.Done():
			default:
				h.cancel()
			}
		}
		closeIndicator, err = h.options.Indicator(safeLabel(p.member.Name), stop)
		if err != nil || closeIndicator == nil {
			return h.result(r, "denied")
		}
	}
	approval.Lock()
	approved := !stopped && h.ctx.Err() == nil && time.Now().Before(r.deadline) &&
		h.options.DesktopOK() && !h.options.EmergencyStop() && h.options.Manager.Approve(h.scope(r), grant.String())
	approval.Unlock()
	if !approved {
		if closeIndicator != nil {
			closeIndicator()
		}
		return h.result(r, "denied")
	}
	h.closeIndicator, h.active = closeIndicator, r
	packet, _ := json.Marshal(map[string]string{"type":"grant", "requestId":r.id, "grant":grant.String()})
	if err := h.result(r, "allowed"); err != nil { return err }
	if err := p.media.sendInput(packet); err != nil { return h.end(false) }
	return h.publishState()
}

func (h *host) scope(r *request) control.Scope {
	connectionID := h.self.ConnectionID
	if h.options.Attached {
		connectionID = h.self.NativeConnectionID
	}
	return control.Scope{RoomID: h.options.Credentials.RoomID, HostConnectionID: connectionID, PeerID: r.peer.member.ID,
		PeerConnectionID: r.peer.member.ConnectionID, ShareID: r.shareID, SourceID: r.sourceID}
}

func (h *host) result(r *request, state string) error {
	return h.notify(r, "control_result", state)
}

func (h *host) notify(r *request, kind, status string) error {
	return h.send(controlNotice{Type: kind, To: r.peer.member.ID, ToConnectionID: r.peer.member.ConnectionID,
		ShareID: r.shareID, SourceID: r.sourceID, RequestID: r.id, Status: status})
}

func (h *host) publishState() error {
	state := "available"
	if h.stopped { state = "disabled" } else if h.active != nil { state = "busy" }
	return h.send(map[string]string{"type":"control_state", "shareId":h.self.ShareID, "sourceId":h.options.SourceID, "status":state})
}

func (h *host) end(disable bool) error {
	h.options.Manager.Revoke()
	if h.closeIndicator != nil { h.closeIndicator(); h.closeIndicator = nil }
	r := h.active
	h.active = nil
	h.stopped = h.stopped || disable
	if disable {
		if err := h.invalidatePending(); err != nil {
			return err
		}
	}
	if r != nil { if err := h.result(r, "ended"); err != nil { return err } }
	if h.announced { return h.publishState() }
	return nil
}


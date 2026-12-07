// Package panel serves the Host's private, stop-only operator page.
package panel

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

//go:embed assets/*
var assets embed.FS

const operatorTimeout = 3 * time.Second
const operatorPingInterval = time.Second

type command struct {
	Type string `json:"type"`
	Key string `json:"key,omitempty"`
}

type panelState struct {
	Sharing bool `json:"sharing"`
	Controller string `json:"controller,omitempty"`
}

type operator struct {
	conn *websocket.Conn
	updates chan struct{}
}

type indicator struct {
	label string
	stop func()
}

type Panel struct {
	origin, host, key string
	server *http.Server
	stopSharing func()

	mu sync.Mutex
	changed chan struct{}
	closed, sharing bool
	operator *operator
	active *indicator
}

func Start(stopSharing func()) (*Panel, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil { return nil, err }
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		listener.Close()
		return nil, err
	}
	p := &Panel{origin: "http://"+listener.Addr().String(), host: listener.Addr().String(),
		key: base64.RawURLEncoding.EncodeToString(secret[:]), stopSharing: stopSharing, changed: make(chan struct{})}
	p.server = &http.Server{Handler: http.HandlerFunc(p.serve), ReadHeaderTimeout: 3*time.Second,
		IdleTimeout: 5*time.Second, MaxHeaderBytes: 4096}
	go func() { _ = p.server.Serve(listener) }()
	return p, nil
}

// URL is passed only to the local browser, never to room signaling or logs.
func (p *Panel) URL() string { return p.origin + "/#key=" + p.key }

func (p *Panel) serve(w http.ResponseWriter, r *http.Request) {
	if r.Host != p.host { http.Error(w, "Invalid host", http.StatusForbidden); return }
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src ws://"+p.host+"; frame-ancestors 'none'; base-uri 'none'")
	if r.Method != http.MethodGet { w.WriteHeader(http.StatusMethodNotAllowed); return }
	switch r.URL.Path {
	case "/operator": p.serveOperator(w, r)
	case "/": serveAsset(w, "index.html", "text/html; charset=utf-8")
	case "/panel.css": serveAsset(w, "panel.css", "text/css; charset=utf-8")
	case "/panel.js": serveAsset(w, "panel.js", "application/javascript; charset=utf-8")
	default: http.NotFound(w, r)
	}
}

func serveAsset(w http.ResponseWriter, name, contentType string) {
	data, err := assets.ReadFile("assets/"+name)
	if err != nil { http.Error(w, "Unavailable", http.StatusNotFound); return }
	w.Header().Set("Content-Type", contentType)
	_, _ = w.Write(data)
}

func (p *Panel) serveOperator(w http.ResponseWriter, r *http.Request) {
	upgrade := websocket.Upgrader{HandshakeTimeout: 2*time.Second, CheckOrigin: func(r *http.Request) bool {
		return r.Header.Get("Origin") == p.origin
	}}
	conn, err := upgrade.Upgrade(w, r, nil)
	if err != nil { return }
	defer conn.Close()
	conn.SetReadLimit(256)
	_ = conn.SetReadDeadline(time.Now().Add(operatorTimeout))
	var first command
	if conn.ReadJSON(&first) != nil || first.Type != "attach" || subtle.ConstantTimeCompare([]byte(first.Key), []byte(p.key)) != 1 { return }
	_ = conn.SetReadDeadline(time.Now().Add(operatorTimeout))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(operatorTimeout)) })
	o := &operator{conn:conn, updates:make(chan struct{}, 1)}
	p.mu.Lock()
	if p.closed || p.operator != nil { p.mu.Unlock(); return }
	p.operator = o
	p.updateLocked()
	p.mu.Unlock()
	defer p.disconnect(o)

	done := make(chan struct{})
	defer close(done)
	go func() {
		ping := time.NewTicker(operatorPingInterval)
		defer ping.Stop()
		for {
			select {
			case <-done: return
			case <-ping.C:
				if conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil { conn.Close(); return }
			case <-o.updates:
				p.mu.Lock()
				state := panelState{Sharing:p.sharing}
				if p.active != nil { state.Controller = p.active.label }
				p.mu.Unlock()
				_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
				if conn.WriteJSON(state) != nil { conn.Close(); return }
			}
		}
	}()
	for {
		var next command
		if conn.ReadJSON(&next) != nil { return }
		switch next.Type {
		case "stop-control": p.stopControl(o)
		case "stop-sharing":
			p.stopControl(o)
			if p.stopSharing != nil { p.stopSharing() }
			return
		default: return
		}
	}
}

func (p *Panel) updateLocked() {
	close(p.changed)
	p.changed = make(chan struct{})
	if p.operator != nil {
		select { case p.operator.updates <- struct{}{}: default: }
	}
}

func (p *Panel) Wait(ctx context.Context) error {
	for {
		p.mu.Lock()
		closed, attached, changed := p.closed, p.operator != nil, p.changed
		p.mu.Unlock()
		if closed { return errors.New("local panel closed") }
		if attached { return nil }
		select { case <-ctx.Done(): return ctx.Err(); case <-changed: }
	}
}

func (p *Panel) Ready() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sharing = true
	p.updateLocked()
}

func (p *Panel) Indicator(label string, stop func()) (func(), error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.operator == nil || p.active != nil || stop == nil {
		return nil, errors.New("local operator page is unavailable")
	}
	i := &indicator{label:label, stop:stop}
	p.active = i
	p.updateLocked()
	return func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.active == i { p.active = nil; p.updateLocked() }
	}, nil
}

func (p *Panel) stopControl(o *operator) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.operator != o || p.active == nil { return }
	p.active.stop()
	p.active = nil
	p.updateLocked()
}

func (p *Panel) disconnect(o *operator) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.operator != o { return }
	if p.active != nil { p.active.stop(); p.active = nil }
	p.operator = nil
	p.updateLocked()
}

func (p *Panel) Close() {
	p.mu.Lock()
	if p.closed { p.mu.Unlock(); return }
	p.closed = true
	if p.active != nil { p.active.stop(); p.active = nil }
	if p.operator != nil { p.operator.conn.Close(); p.operator = nil }
	p.updateLocked()
	p.mu.Unlock()
	_ = p.server.Close()
}

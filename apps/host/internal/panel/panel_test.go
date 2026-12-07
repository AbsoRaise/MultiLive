package panel

import (
	"context"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestPanelAuthorizesOnlyLocalBrowserAndRevokesOnClose(t *testing.T) {
	p, err := Start(func() {})
	if err != nil { t.Fatal(err) }
	defer p.Close()
	if _, err := p.Indicator("观众", func() {}); err == nil { t.Fatal("accepted control without an operator page") }
	endpoint := "ws" + strings.TrimPrefix(p.origin, "http") + "/operator"
	dial := func(origin string) (*websocket.Conn, error) {
		conn, response, err := websocket.DefaultDialer.Dial(endpoint, http.Header{"Origin": {origin}})
		if err != nil && response != nil { response.Body.Close() }
		return conn, err
	}
	if conn, err := dial("https://public.example"); err == nil { conn.Close(); t.Fatal("accepted cross-origin operator") }
	conn, err := dial(p.origin)
	if err != nil { t.Fatal(err) }
	defer conn.Close()
	if err := conn.WriteJSON(command{Type:"attach", Key:p.key}); err != nil { t.Fatal(err) }
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := p.Wait(ctx); err != nil { t.Fatal(err) }
	var stopped atomic.Int32
	clear, err := p.Indicator("观众", func() { stopped.Add(1) })
	if err != nil { t.Fatal(err) }
	conn.Close()
	for stopped.Load() == 0 {
		select { case <-ctx.Done(): t.Fatal("closing page did not revoke control"); case <-time.After(time.Millisecond): }
	}
	clear()
	if stopped.Load() != 1 { t.Fatal("revoke was not idempotent") }
}

func TestOperatorActionsDoNotConfuseControlWithSharing(t *testing.T) {
	var sharing, control atomic.Int32
	p, err := Start(func() { sharing.Add(1) })
	if err != nil { t.Fatal(err) }
	defer p.Close()
	endpoint := "ws" + strings.TrimPrefix(p.origin, "http") + "/operator"
	conn, _, err := websocket.DefaultDialer.Dial(endpoint, http.Header{"Origin": {p.origin}})
	if err != nil { t.Fatal(err) }
	defer conn.Close()
	if err := conn.WriteJSON(command{Type:"attach", Key:p.key}); err != nil { t.Fatal(err) }
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := p.Wait(ctx); err != nil { t.Fatal(err) }
	p.Ready()
	clear, err := p.Indicator("观众", func() { control.Add(1) })
	if err != nil { t.Fatal(err) }
	defer clear()
	if err := conn.WriteJSON(command{Type:"stop-control"}); err != nil { t.Fatal(err) }
	for control.Load() == 0 {
		select { case <-ctx.Done(): t.Fatal("stop-control was not processed"); case <-time.After(time.Millisecond): }
	}
	if sharing.Load() != 0 { t.Fatal("stop-control also stopped sharing") }
	if err := conn.WriteJSON(command{Type:"stop-sharing"}); err != nil { t.Fatal(err) }
	for sharing.Load() == 0 {
		select { case <-ctx.Done(): t.Fatal("stop-sharing was not processed"); case <-time.After(time.Millisecond): }
	}
}

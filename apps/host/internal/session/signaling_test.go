package session

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestJoinSendsInviteAndRefusesRedirect(t *testing.T) {
	const room = "d412de6d-c683-46c8-9870-fcb9c0170741"
	const member = "19f791e5-67d0-47b1-ab21-90cc3ae9bdc2"
	token := strings.Repeat("a", 43)
	var redirected atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/unexpected" {
			redirected.Store(true)
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != "/api/rooms/"+room+"/join" {
			t.Error("wrong join endpoint")
		}
		var body struct {
			Name string `json:"name"`
			InviteToken string `json:"inviteToken"`
			NativeHost bool `json:"nativeHost"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.Name == "" || body.InviteToken != token || !body.NativeHost {
			t.Error("wrong native join payload")
		}
		if body.Name == "redirect" {
			http.Redirect(w, r, "/unexpected", http.StatusTemporaryRedirect)
			return
		}
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(Credentials{RoomID: room, MemberID: member, SessionToken: token})
	}))
	defer server.Close()
	invite := Invite{Origin: server.URL, RoomID: room, Token: token}
	if got, err := Join(context.Background(), invite, "Windows"); err != nil || got.MemberID != member || got.Origin != server.URL {
		t.Fatalf("native join failed: %v", err)
	}
	if _, err := Join(context.Background(), invite, "redirect"); err == nil || redirected.Load() {
		t.Fatal("redirect must not copy the invite to a new endpoint")
	}
}

func TestSubscriptionRepliesWithActualFixedQuality(t *testing.T) {
	for _, q := range []string{"preview-low", "preview", "hd-low", "hd"} {
		if quality, reason := subscriptionProfile(q); quality != "hd-low" || reason != "unsupported" {
			t.Errorf("bad response to %s: %s %s", q, quality, reason)
		}
	}
	if quality, reason := subscriptionProfile("off"); quality != "off" || reason != "" {
		t.Fatal("off must detach the flow without a restriction")
	}
}

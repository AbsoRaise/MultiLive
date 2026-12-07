package session

import (
	"strings"
	"testing"
)

func TestInviteScope(t *testing.T) {
	room := "cdabca98-6d9a-467c-ba84-f9761713e570"
	token := strings.Repeat("A", 43)
	for _, base := range []string{"https://room.example", "http://127.0.0.1:3001"} {
		addr, err := ParseInvite(base + "/?ice=relay#invite=" + room + "." + token)
		if err != nil || addr.Origin != base || addr.RoomID != room || addr.Token != token || !addr.RelayOnly {
			t.Fatalf("unexpected invite: origin=%q room=%q error=%v", addr.Origin, addr.RoomID, err)
		}
	}
	for _, raw := range []string{
		"http://example.com/#invite=" + room + "." + token,
		"https://name:pass@example.com/#invite=" + room + "." + token,
		"https://example.com/other#invite=" + room + "." + token,
		"https://example.com/#invite=" + room + "." + token + "&extra=1",
	} {
		if _, err := ParseInvite(raw); err == nil {
			t.Error("accepted invalid invite")
		}
	}
}

func TestJoinDoesNotAllowNonLocalPlaintext(t *testing.T) {
	for _, raw := range []string{"http://127.1:3001", "http://room.lan", "http://127.0.0.1.example", "file:///"} {
		if _, err := ParseOrigin(raw); err == nil {
			t.Error("accepted unsafe origin")
		}
	}
}

package session

import (
	"errors"
	"net/url"
	"regexp"
	"strings"
)

var inviteValue = regexp.MustCompile(`(?i)^invite=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-z_-]{43})$`)

// Invite contains local join data. Do not include it in errors or logs.
type Invite struct {
	Origin    string
	RoomID    string
	Token     string
	RelayOnly bool
}

func originOf(u *url.URL) (string, error) {
	if u.Hostname() == "" || u.User != nil || u.Opaque != "" || (u.EscapedPath() != "" && u.EscapedPath() != "/") {
		return "", errors.New("invalid MultiLive origin")
	}
	host := strings.ToLower(u.Hostname())
	local := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return "", errors.New("remote control requires HTTPS or a local loopback origin")
	}
	return u.Scheme + "://" + strings.ToLower(u.Host), nil
}

func ParseOrigin(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", errors.New("invalid MultiLive origin")
	}
	return originOf(u)
}

func ParseInvite(raw string) (Invite, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return Invite{}, errors.New("invalid MultiLive invitation")
	}
	origin, err := originOf(u)
	if err != nil {
		return Invite{}, err
	}
	match := inviteValue.FindStringSubmatch(u.Fragment)
	if len(match) != 3 {
		return Invite{}, errors.New("invalid MultiLive invitation")
	}
	return Invite{Origin: origin, RoomID: match[1], Token: match[2], RelayOnly: u.Query().Get("ice") == "relay"}, nil
}

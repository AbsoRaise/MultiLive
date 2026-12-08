package session

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
)

var (
	uuidValue = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	tokenValue = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
)

// Credentials are exchanged only with the locally selected service or launcher.
type Credentials struct {
	Origin string `json:"origin"`
	RoomID string `json:"roomId"`
	MemberID string `json:"memberId"`
	SessionToken string `json:"sessionToken"`
	RelayOnly bool `json:"-"`
}

func (c Credentials) Validate() error {
	origin, err := ParseOrigin(c.Origin)
	if err != nil || origin != c.Origin || !uuidValue.MatchString(c.RoomID) || !uuidValue.MatchString(c.MemberID) || !tokenValue.MatchString(c.SessionToken) {
		return errors.New("房间会话凭据无效")
	}
	return nil
}

func Join(ctx context.Context, invite Invite, name string) (Credentials, error) {
	origin, err := ParseOrigin(invite.Origin)
	if err != nil || !uuidValue.MatchString(invite.RoomID) || !tokenValue.MatchString(invite.Token) {
		return Credentials{}, errors.New("房间邀请无效")
	}
	payload, err := json.Marshal(map[string]any{"name": name, "inviteToken": invite.Token, "nativeHost": true})
	if err != nil { return Credentials{}, err }
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, origin+"/api/rooms/"+invite.RoomID+"/join", bytes.NewReader(payload))
	if err != nil { return Credentials{}, errors.New("无法构建入房请求") }
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", origin)
	transport := http.DefaultTransport.(*http.Transport).Clone()
	defer transport.CloseIdleConnections()
	if strings.HasPrefix(origin, "http://") { transport.Proxy = nil }
	client := http.Client{Timeout: 10*time.Second, Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil { return Credentials{}, errors.New("无法连接已选房间服务") }
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK { return Credentials{}, fmt.Errorf("入房被拒绝（HTTP %d）；请检查邀请、房间容量和远控配置", res.StatusCode) }
	var c Credentials
	if err := json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&c); err != nil || c.RoomID != invite.RoomID {
		return Credentials{}, errors.New("房间返回了无效凭据")
	}
	c.Origin, c.RelayOnly = origin, invite.RelayOnly
	return c, c.Validate()
}

type member struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	Online             bool   `json:"online"`
	NativeHost         bool   `json:"nativeHost"`
	ConnectionID       string `json:"connectionId"`
	NativeConnectionID string `json:"nativeConnectionId"`
	ShareID            string `json:"shareId"`
}

type message struct {
	Type             string          `json:"type"`
	Code             string          `json:"code"`
	Version          int64           `json:"version"`
	Members          []member        `json:"members"`
	ICEServers       []iceServer     `json:"iceServers"`
	From             string          `json:"from"`
	FromConnectionID string          `json:"fromConnectionId"`
	ShareID          string          `json:"shareId"`
	SourceID         string          `json:"sourceId"`
	RequestID        json.RawMessage `json:"requestId"`
	Approved         *bool           `json:"approved"`
	Signal           signal          `json:"signal"`
	Quality          string          `json:"quality"`
}

type iceServer struct {
	URLs json.RawMessage `json:"urls"`
	Username string `json:"username"`
	Credential string `json:"credential"`
}

func iceConfiguration(servers []iceServer, relayOnly bool) (webrtc.Configuration, error) {
	var configuration webrtc.Configuration
	turn := false
	for _, s := range servers {
		var urls []string
		if err := json.Unmarshal(s.URLs, &urls); err != nil {
			var single string
			if json.Unmarshal(s.URLs, &single) != nil { return configuration, errors.New("房间返回了无效的 ICE 配置") }
			urls = []string{single}
		}
		for _, addr := range urls {
			if strings.HasPrefix(addr, "turn:") || strings.HasPrefix(addr, "turns:") { turn = true }
		}
		entry := webrtc.ICEServer{URLs:urls, Username:s.Username}
		if s.Credential != "" { entry.Credential = s.Credential }
		configuration.ICEServers = append(configuration.ICEServers, entry)
	}
	if relayOnly {
		if !turn { return configuration, errors.New("已要求仅使用 TURN，但该房间没有配置 TURN") }
		configuration.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	}
	return configuration, nil
}

func dialRoom(ctx context.Context, c Credentials) (*websocket.Conn, error) {
	if err := c.Validate(); err != nil { return nil, err }
	dialer := *websocket.DefaultDialer
	dialer.HandshakeTimeout = 8*time.Second
	if strings.HasPrefix(c.Origin, "http://") { dialer.Proxy = nil }
	address := "ws"+strings.TrimPrefix(c.Origin, "http")+"/api/signal"
	conn, res, err := dialer.DialContext(ctx, address, http.Header{"Origin": []string{c.Origin}})
	if err != nil {
		if res != nil && res.Body != nil { res.Body.Close() }
		return nil, errors.New("无法连接房间信令")
	}
	conn.SetReadLimit(128*1024)
	return conn,nil
}

func subscriptionProfile(requested string) (quality, reason string) {
	switch requested {
	case "off": return "off", ""
	case "preview-low", "preview", "hd-low", "hd": return "hd-low", "unsupported"
	default: return "", ""
	}
}

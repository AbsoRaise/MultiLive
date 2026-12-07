// Package control limits remote input to a locally approved sharing session.
package control

import (
	"errors"
	"sync"
	"time"
)

const (
	heartbeatTimeout = 3 * time.Second
	maxGrantDuration = 15 * time.Minute
	eventsPerSecond  = 300
	eventBurst       = 120
	maxWheelDelta    = 1200
)

var (
	errUnauthorized = errors.New("no matching control grant")
	errSequence     = errors.New("invalid control input sequence")
	errUnsafeInput  = errors.New("unsupported control input")
	errRateLimit    = errors.New("control input rate exceeded")
	errSink         = errors.New("control input could not be applied")
)

// Scope is trusted local context for a data channel, not part of a peer input message.
type Scope struct {
	RoomID, HostConnectionID, PeerID, PeerConnectionID, ShareID, SourceID string
}

// Input is the wire input. Pointer coordinates are normalized to the capture;
// Button uses DOM numbering and Delta is a signed Windows wheel distance.
type Input struct {
	Type   string  `json:"type"`
	Grant  string  `json:"grant"`
	Seq    uint64  `json:"seq"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Button int     `json:"button"`
	Delta  int     `json:"delta"`
	Code   string  `json:"code"`
	Down   bool    `json:"down"`
}

// Sink receives only validated, applicable input, without the grant or sequence.
// Apply must not leave an untracked key or button down on failure. Release is
// best effort and receives only an identity (Type and Code or Button) for a
// successful down; it must not move the pointer or emit unrelated events.
type Sink interface {
	Apply(Input) error
	Release(Input)
}

// Manager serializes consent, input and release. Call Expire periodically even
// when the channel is silent; Apply and Active also check deadlines themselves.
type Manager struct {
	mu   sync.Mutex
	sink Sink
	now  func() time.Time
	live *grantState
}

type grantState struct {
	scope                     Scope
	id                        string
	approved, heartbeat, tick time.Time
	seq                       uint64
	budget                    float64
	held                      []Input
}

func New(sink Sink) *Manager { return &Manager{sink: sink, now: time.Now} }

// Approve is called only after local consent, with a fresh, unique grant ID.
// It never replaces an active grant or accepts a partially specified scope.
func (m *Manager) Approve(scope Scope, grant string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sink == nil || grant == "" || scope.RoomID == "" || scope.HostConnectionID == "" ||
		scope.PeerID == "" || scope.PeerConnectionID == "" || scope.ShareID == "" || scope.SourceID == "" {
		return false
	}
	now := m.now()
	m.expireLocked(now)
	if m.live != nil {
		return false
	}
	m.live = &grantState{scope: scope, id: grant, approved: now, heartbeat: now, tick: now, budget: eventBurst}
	return true
}

func (m *Manager) Apply(scope Scope, input Input) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	m.expireLocked(now)
	s := m.live
	if s == nil || s.scope != scope || s.id != input.Grant {
		return errUnauthorized
	}
	if input.Seq <= s.seq {
		return errSequence
	}
	s.budget = min(eventBurst, s.budget+now.Sub(s.tick).Seconds()*eventsPerSecond)
	s.tick = now
	if s.budget < 1 {
		m.revokeLocked()
		return errRateLimit
	}
	s.budget--
	if !validInput(input) || (input.Type == "key" && input.Down && unsafeChord(input.Code, s.keyDown, false, false)) {
		m.revokeLocked()
		return errUnsafeInput
	}
	s.seq = input.Seq
	if input.Type == "heartbeat" {
		s.heartbeat = now
		return nil
	}

	identity := Input{Type: input.Type, Button: input.Button, Code: input.Code}
	heldIndex := -1
	tracked := input.Type == "key" || input.Type == "button"
	if tracked {
		if input.Type == "key" {
			identity.Button = 0
		} else {
			identity.Code = ""
		}
		for i, held := range s.held {
			if held == identity {
				heldIndex = i
				break
			}
		}
		// Ignore unmatched ups and duplicate mouse downs. Keyboard downs may
		// repeat so held-key typing works, without adding duplicate releases.
		if (!input.Down && heldIndex < 0) || (input.Down && heldIndex >= 0 && input.Type == "button") {
			return nil
		}
	}
	input.Grant, input.Seq = "", 0
	if err := m.sink.Apply(input); err != nil {
		m.revokeLocked()
		return errSink
	}
	if tracked {
		if input.Down && heldIndex < 0 {
			s.held = append(s.held, identity)
		} else if !input.Down {
			copy(s.held[heldIndex:], s.held[heldIndex+1:])
			s.held = s.held[:len(s.held)-1]
		}
	}
	return nil
}

func (s *grantState) keyDown(code string) bool {
	for _, held := range s.held {
		if held.Type == "key" && held.Code == code {
			return true
		}
	}
	return false
}

// Revoke stops all new input before releasing keys and buttons pressed by this
// grant. A forcibly terminated process cannot run this cleanup.
func (m *Manager) Revoke() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.revokeLocked()
}

func (m *Manager) revokeLocked() {
	s := m.live
	m.live = nil
	if s != nil {
		for i := len(s.held) - 1; i >= 0; i-- {
			m.sink.Release(s.held[i])
		}
	}
}

func (m *Manager) Expire() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.expireLocked(m.now())
}

func (m *Manager) expireLocked(now time.Time) bool {
	if s := m.live; s != nil && (now.Sub(s.heartbeat) >= heartbeatTimeout || now.Sub(s.approved) >= maxGrantDuration) {
		m.revokeLocked()
		return true
	}
	return false
}

func (m *Manager) Active() (Scope, string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.expireLocked(m.now())
	if s := m.live; s != nil {
		return s.scope, s.id, true
	}
	return Scope{}, "", false
}

func validInput(input Input) bool {
	switch input.Type {
	case "heartbeat":
		return true
	case "move":
		return normalized(input.X) && normalized(input.Y)
	case "button":
		return normalized(input.X) && normalized(input.Y) && input.Button >= 0 && input.Button <= 2
	case "wheel":
		return normalized(input.X) && normalized(input.Y) && input.Delta != 0 && input.Delta >= -maxWheelDelta && input.Delta <= maxWheelDelta
	case "key":
		return keyScans[input.Code] != 0
	default:
		return false
	}
}

func normalized(f float64) bool { return f >= 0 && f <= 1 }

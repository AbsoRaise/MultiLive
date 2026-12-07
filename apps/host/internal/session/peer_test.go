package session

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

func TestSignalProtocolJSON(t *testing.T) {
	s := signal{Kind: "description", Description: &webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: "v=0\r\n"}}
	data, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != `{"kind":"description","description":{"type":"offer","sdp":"v=0\r\n"}}` {
		t.Fatalf("unexpected description signal: %s", data)
	}
	s = signal{}
	if err := json.Unmarshal([]byte(`{"kind":"candidate","candidate":{"candidate":"","sdpMid":null,"sdpMLineIndex":0}}`), &s); err != nil {
		t.Fatal(err)
	}
	if s.Kind != "candidate" || s.Description != nil || s.Candidate == nil || s.Candidate.SDPMLineIndex == nil || *s.Candidate.SDPMLineIndex != 0 {
		t.Fatal("candidate did not decode")
	}
}

func TestMediaPeerNegotiation(t *testing.T) {
	opened := make(chan struct{}, 1)
	p, err := newMediaPeer(webrtc.Configuration{}, nil, nil, func() { opened <- struct{}{} }, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	if !p.input.Ordered() || p.input.Label() != "multilive-input-v1" || p.input.MaxRetransmits() != nil || p.input.MaxPacketLifeTime() != nil {
		t.Fatal("input channel must be reliable, ordered and correctly labelled")
	}
	if err := p.sendInput([]byte(`{"type":"grant"}`)); err == nil {
		t.Fatal("input channel must not accept writes before it opens")
	}
	if _, err := p.receive(signal{Kind: "candidate", Candidate: &webrtc.ICECandidateInit{}}); err != nil {
		t.Fatal("early ICE end-of-candidates must be accepted", err)
	}
	if len(p.pendingICE) != 1 {
		t.Fatal("early candidate was not queued")
	}

	gathered := webrtc.GatheringCompletePromise(p.pc)
	offer, err := p.offer()
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-time.After(5 * time.Second):
		t.Fatal("host ICE gathering timed out")
	}
	offer.Description = p.pc.LocalDescription()
	if offer.Kind != "description" || offer.Description == nil || offer.Description.Type != webrtc.SDPTypeOffer {
		t.Fatal("invalid local offer")
	}
	if !strings.Contains(offer.Description.SDP, "a=sendonly") || !strings.Contains(offer.Description.SDP, "VP8/90000") || strings.Contains(offer.Description.SDP, "m=audio") {
		t.Fatal("offer must describe a sendonly VP8 video track with no audio")
	}
	if _, err := p.offer(); err == nil {
		t.Fatal("re-offer must fail during initial negotiation")
	}
	if _, err := p.receive(offer); err == nil {
		t.Fatal("colliding offer must be rejected")
	}

	viewer, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer viewer.Close()
	messages := make(chan webrtc.DataChannelMessage, 1)
	viewer.OnDataChannel(func(channel *webrtc.DataChannel) {
		channel.OnMessage(func(msg webrtc.DataChannelMessage) { messages <- msg })
	})
	if err := viewer.SetRemoteDescription(*offer.Description); err != nil {
		t.Fatal("viewer rejected initial offer")
	}
	answer, err := viewer.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	viewerGathered := webrtc.GatheringCompletePromise(viewer)
	if err := viewer.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-viewerGathered:
	case <-time.After(5 * time.Second):
		t.Fatal("viewer ICE gathering timed out")
	}
	if response, err := p.receive(signal{Kind: "description", Description: viewer.LocalDescription()}); err != nil || response != nil || len(p.pendingICE) != 0 {
		t.Fatal("initial answer must apply queued candidates without producing an answer", err)
	}
	if p.pc.SignalingState() != webrtc.SignalingStateStable {
		t.Fatal("initial negotiation did not reach stable")
	}
	select {
	case <-opened:
	case <-time.After(10 * time.Second):
		t.Fatal("input channel did not open")
	}
	payload := []byte(`{"type":"grant"}`)
	if err := p.sendInput(payload); err != nil {
		t.Fatal(err)
	}
	select {
	case msg := <-messages:
		if !msg.IsString || string(msg.Data) != string(payload) {
			t.Fatal("grant must arrive as a text message")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("input channel did not receive text message")
	}

	restart, err := viewer.CreateOffer(&webrtc.OfferOptions{ICERestart: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := viewer.SetLocalDescription(restart); err != nil {
		t.Fatal(err)
	}
	response, err := p.receive(signal{Kind: "description", Description: &restart})
	if err != nil || response == nil || response.Description == nil || response.Description.Type != webrtc.SDPTypeAnswer {
		t.Fatal("browser restart must return an answer", err)
	}
	if p.pc.SignalingState() != webrtc.SignalingStateStable || !strings.Contains(response.Description.SDP, "a=sendonly") {
		t.Fatal("restart must preserve sendonly video and return to stable")
	}
	if err := viewer.SetRemoteDescription(*response.Description); err != nil {
		t.Fatal("viewer rejected restart answer")
	}
}

func TestMediaPeerRejectsInvalidSignal(t *testing.T) {
	p, err := newMediaPeer(webrtc.Configuration{}, nil, nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	candidate := &webrtc.ICECandidateInit{}
	description := &webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: "invalid"}
	for _, s := range []signal{
		{Kind: "unknown"},
		{Kind: "description"},
		{Kind: "candidate"},
		{Kind: "candidate", Candidate: candidate, Description: description},
		{Kind: "description", Description: description},
	} {
		if _, err := p.receive(s); err == nil {
			t.Fatalf("accepted invalid signal kind %q", s.Kind)
		}
	}
	for i := 0; i < maxPendingICE; i++ {
		if _, err := p.receive(signal{Kind: "candidate", Candidate: candidate}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := p.receive(signal{Kind: "candidate", Candidate: candidate}); err == nil {
		t.Fatal("unbounded queue of pre-description ICE candidates")
	}
	p.close()
	if _, err := p.offer(); err == nil {
		t.Fatal("closed peer accepted offer")
	}
}

func TestVideoGateRequiresKeyframeAfterReset(t *testing.T) {
	p := &mediaPeer{}
	var samples []media.Sample
	writer := func(s media.Sample) error {
		samples = append(samples, s)
		return nil
	}
	keyframe := []byte{0x10, 0, 0, 0x9d, 0x01, 0x2a, 0x10, 0, 0x10, 0}
	delta := []byte{0x11, 0, 0}
	duration := 40 * time.Millisecond
	write := func(frame []byte) {
		t.Helper()
		if err := p.writeVideoSample(frame, duration, writer); err != nil {
			t.Fatal(err)
		}
	}
	write(delta)
	if len(samples) != 0 {
		t.Fatal("initial delta frame was emitted before a keyframe")
	}
	write(keyframe)
	write(delta)
	p.resetVideo()
	write(delta)
	if len(samples) != 2 || samples[0].Data[0] != keyframe[0] || samples[1].Data[0] != delta[0] || samples[0].Duration != duration {
		t.Fatal("unexpected samples or duration")
	}
	if err := p.writeVideoSample(keyframe, duration, func(media.Sample) error { return errors.New("write failed") }); err == nil {
		t.Fatal("writer failure was swallowed")
	}
	write(delta)
	if len(samples) != 2 {
		t.Fatal("failed keyframe must not open the gate")
	}
	write(keyframe)
	write(delta)
	if len(samples) != 4 {
		t.Fatal("video did not resume after the next keyframe")
	}
}

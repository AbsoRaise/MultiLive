package session

import (
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const (
	inputChannelLabel = "multilive-input-v1"
	maxPendingICE     = 128
	maxInputBuffered = 8192
)

type signal struct {
	Kind        string                     `json:"kind"`
	Description *webrtc.SessionDescription `json:"description,omitempty"`
	Candidate   *webrtc.ICECandidateInit   `json:"candidate,omitempty"`
}

// mediaPeer is owned by the session event loop. Pion invokes callbacks on its
// own goroutines; the caller must marshal them back to that loop and check the
// current peer identity before applying an event. No input authority lives here.
type mediaPeer struct {
	pc           *webrtc.PeerConnection
	video        *webrtc.TrackLocalStaticSample
	input        *webrtc.DataChannel
	pendingICE   []webrtc.ICECandidateInit
	remoteUfrags map[string]bool
	videoStarted bool
	closed       atomic.Bool
}

func newMediaPeer(config webrtc.Configuration, onICE func(signal), onState func(webrtc.PeerConnectionState), onInputOpen func(), onInputClose func(), onInput func(msg webrtc.DataChannelMessage)) (*mediaPeer, error) {
	// Pion errors and debug traces can contain signaling credentials. The session
	// receives only sanitized errors and state changes, never the raw trace.
	settings := webrtc.SettingEngine{LoggerFactory: &logging.DefaultLoggerFactory{Writer: io.Discard, DefaultLogLevel: logging.LogLevelDisabled}}
	codec := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}
	engine := &webrtc.MediaEngine{}
	if err := engine.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: codec, PayloadType: 96}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, errors.New("无法注册 VP8 编码")
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings), webrtc.WithMediaEngine(engine)).NewPeerConnection(config)
	if err != nil {
		return nil, errors.New("无法创建媒体连接")
	}
	p := &mediaPeer{pc: pc}
	video, err := webrtc.NewTrackLocalStaticSample(codec, "video", "screen")
	if err != nil {
		p.close()
		return nil, errors.New("无法创建 VP8 视频轨")
	}
	p.video = video
	transceiver, err := pc.AddTransceiverFromTrack(video, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly})
	if err != nil {
		p.close()
		return nil, errors.New("无法添加 VP8 视频轨")
	}
	ordered := true
	p.input, err = pc.CreateDataChannel(inputChannelLabel, &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		p.close()
		return nil, errors.New("无法创建输入通道")
	}
	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		if !p.closed.Load() && candidate != nil && onICE != nil {
			value := candidate.ToJSON()
			onICE(signal{Kind: "candidate", Candidate: &value})
		}
	})
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if !p.closed.Load() && onState != nil {
			onState(state)
		}
	})
	// Only the locally created channel is attached to the session state machine.
	pc.OnDataChannel(func(channel *webrtc.DataChannel) { _ = channel.Close() })
	p.input.OnOpen(func() {
		if !p.closed.Load() && p.input.ReadyState() == webrtc.DataChannelStateOpen && onInputOpen != nil {
			onInputOpen()
		}
	})
	var inputClosed sync.Once
	notifyInputClose := func() {
		inputClosed.Do(func() {
			if !p.closed.Load() && onInputClose != nil {
				onInputClose()
			}
		})
	}
	p.input.OnClose(notifyInputClose)
	p.input.OnError(func(error) { notifyInputClose() })
	p.input.OnMessage(func(msg webrtc.DataChannelMessage) {
		if !p.closed.Load() && p.input.ReadyState() == webrtc.DataChannelStateOpen && onInput != nil {
			onInput(msg)
		}
	})

	// Reading RTCP is necessary to allow Pion's sender interceptors to process
	// feedback. The capture encoder produces periodic keyframes independently.
	go func(sender *webrtc.RTPSender) {
		for {
			if _, _, err := sender.ReadRTCP(); err != nil {
				return
			}
		}
	}(transceiver.Sender())
	return p, nil
}

func (p *mediaPeer) offer() (signal, error) {
	if p.closed.Load() || p.pc.SignalingState() != webrtc.SignalingStateStable || p.pc.LocalDescription() != nil {
		return signal{}, errors.New("无法开始媒体协商")
	}
	offer, err := p.pc.CreateOffer(nil)
	if err != nil {
		return signal{}, errors.New("无法生成媒体 offer")
	}
	if err := p.pc.SetLocalDescription(offer); err != nil {
		return signal{}, errors.New("无法设置本地 offer")
	}
	return signal{Kind: "description", Description: &offer}, nil
}

func (p *mediaPeer) receive(s signal) (*signal, error) {
	if p.closed.Load() {
		return nil, errors.New("媒体连接已关闭")
	}
	switch s.Kind {
	case "candidate":
		if s.Candidate == nil || s.Description != nil {
			return nil, errors.New("无效的 ICE 信令")
		}
		candidate := *s.Candidate
		// Trickle candidates can arrive before their initial or restarted SDP.
		if p.pc.RemoteDescription() == nil || (candidate.UsernameFragment != nil && !p.remoteUfrags[*candidate.UsernameFragment]) {
			if len(p.pendingICE) >= maxPendingICE {
				return nil, errors.New("等待中的 ICE 候选过多")
			}
			p.pendingICE = append(p.pendingICE, candidate)
			return nil, nil
		}
		return nil, p.addCandidate(candidate)
	case "description":
		if s.Description == nil || s.Candidate != nil {
			return nil, errors.New("无效的 SDP 信令")
		}
	default:
		return nil, errors.New("不支持的媒体信令")
	}

	desc := *s.Description
	state := p.pc.SignalingState()
	switch desc.Type {
	case webrtc.SDPTypeAnswer:
		if state != webrtc.SignalingStateHaveLocalOffer {
			return nil, errors.New("未等待媒体 answer")
		}
	case webrtc.SDPTypeOffer:
		if state != webrtc.SignalingStateStable || p.pc.RemoteDescription() == nil {
			return nil, errors.New("媒体协商冲突")
		}
	default:
		return nil, errors.New("不支持的 SDP 类型")
	}

	parsed, err := desc.Unmarshal()
	if err != nil {
		return nil, errors.New("无法解析远端 SDP")
	}
	// Neither an initial answer nor an ICE restart may introduce inbound media
	// or change the negotiated media layout. Only recvonly video and SCTP exist.
	var video, application int
	ufrags := make(map[string]bool)
	if ufrag, ok := parsed.Attribute("ice-ufrag"); ok {
		ufrags[ufrag] = true
	}
	for _, m := range parsed.MediaDescriptions {
		switch m.MediaName.Media {
		case "video":
			video++
			if _, ok := m.Attribute("recvonly"); !ok {
				return nil, errors.New("远端视频方向无效")
			}
			for _, attr := range m.Attributes {
				if attr.Key == "sendrecv" || attr.Key == "sendonly" || attr.Key == "inactive" {
					return nil, errors.New("远端视频方向无效")
				}
			}
		case "application":
			application++
		default:
			return nil, errors.New("不支持的远端媒体类型")
		}
		if ufrag, ok := m.Attribute("ice-ufrag"); ok {
			ufrags[ufrag] = true
		}
	}
	if video != 1 || application != 1 {
		return nil, errors.New("远端媒体布局无效")
	}
	if err := p.pc.SetRemoteDescription(desc); err != nil {
		return nil, errors.New("无法设置远端 SDP")
	}
	p.remoteUfrags = ufrags
	pending := p.pendingICE
	p.pendingICE = nil
	for _, candidate := range pending {
		if candidate.UsernameFragment != nil && !ufrags[*candidate.UsernameFragment] {
			continue
		}
		if err := p.addCandidate(candidate); err != nil {
			return nil, err
		}
	}
	if desc.Type == webrtc.SDPTypeAnswer {
		return nil, nil
	}

	p.resetVideo()
	answer, err := p.pc.CreateAnswer(nil)
	if err != nil {
		return nil, errors.New("无法生成媒体 answer")
	}
	if err := p.pc.SetLocalDescription(answer); err != nil {
		return nil, errors.New("无法设置本地 answer")
	}
	return &signal{Kind: "description", Description: &answer}, nil
}

func (p *mediaPeer) addCandidate(candidate webrtc.ICECandidateInit) error {
	if err := p.pc.AddICECandidate(candidate); err != nil {
		return errors.New("无法设置远端 ICE 候选")
	}
	return nil
}

func (p *mediaPeer) resetVideo() {
	p.videoStarted = false
}

func (p *mediaPeer) writeFrame(frame []byte, duration time.Duration) error {
	if p.closed.Load() {
		return errors.New("媒体连接已关闭")
	}
	// Pion silently discards samples before a track is bound. Waiting for a
	// connected peer prevents consuming our first keyframe before it can send.
	if p.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
		p.resetVideo()
		return nil
	}
	return p.writeVideoSample(frame, duration, p.video.WriteSample)
}

func (p *mediaPeer) writeVideoSample(frame []byte, duration time.Duration, write func(media.Sample) error) error {
	if len(frame) < 3 || duration <= 0 {
		return errors.New("无效的 VP8 视频样本")
	}
	if !p.videoStarted && frame[0]&1 != 0 {
		return nil
	}
	if err := write(media.Sample{Data: frame, Duration: duration}); err != nil {
		p.resetVideo()
		return errors.New("无法发送 VP8 视频样本")
	}
	p.videoStarted = true
	return nil
}

func (p *mediaPeer) sendInput(payload []byte) error {
	if p.closed.Load() || p.input.ReadyState() != webrtc.DataChannelStateOpen {
		return errors.New("输入通道尚未就绪")
	}
	if len(payload) > maxInputBuffered || p.input.BufferedAmount()+uint64(len(payload)) > maxInputBuffered {
		return errors.New("输入通道发送队列已满")
	}
	// The browser grant handler expects a text (JSON) message, not an ArrayBuffer.
	if err := p.input.SendText(string(payload)); err != nil {
		return errors.New("无法发送输入通道消息")
	}
	return nil
}

func (p *mediaPeer) close() {
	if p.closed.Swap(true) {
		return
	}
	p.pendingICE = nil
	_ = p.pc.Close()
}

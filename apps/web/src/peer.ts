import type { Quality, Signal } from '@multi-live/protocol';
import { MediaTrace, signalErrorName } from './media-trace';
import type { MediaAttempt } from './media-trace';

type NegotiationSignal = Exclude<Signal, { kind: 'reset' }>;

const limits = {
  'preview-low': { width: 216, height: 122, fps: 30, bps: 220_000 },
  preview: { width: 320, height: 180, fps: 30, bps: 450_000 },
  'hd-low': { width: 1920, height: 1080, fps: 12, bps: 2_500_000 },
  hd: { width: 1920, height: 1080, fps: 30, bps: 4_000_000 },
  ultra: { width: 1920, height: 1080, fps: 30, bps: 6_000_000 },
};

export function encodingFor(quality: Exclude<Quality, 'off'>, { width = 1920, height = 1080 }: MediaTrackSettings) {
  const limit = limits[quality];
  return {
    scaleResolutionDownBy: Math.max(1, width / limit.width, height / limit.height),
    maxFramerate: limit.fps,
    maxBitrate: limit.bps,
  };
}

/** The first participant in the deterministic order creates the two media slots. */
export class Peer {
  readonly pc: RTCPeerConnection;
  readonly remote = new MediaStream();
  readonly trace: MediaTrace;
  private queue: Promise<unknown> = Promise.resolve();
  private pendingIce: RTCIceCandidateInit[] = [];
  private ignoreOffer = false;
  private closed = false;
  private quality: Quality = 'off';

  constructor(
    configuration: RTCConfiguration,
    private readonly initiator: boolean,
    private readonly capture: () => MediaStream | null,
    private readonly signal: (signal: NegotiationSignal) => boolean,
    notify: () => void,
    problem: () => void,
    private readonly nativeInputChannel?: (channel: RTCDataChannel) => void,
    previousAttempt?: MediaAttempt,
  ) {
    this.trace = new MediaTrace(previousAttempt);
    this.pc = new RTCPeerConnection(configuration);
    this.pc.ondatachannel = ({ channel }) => {
      if (this.nativeInputChannel && !this.closed) this.nativeInputChannel(channel);
      else channel.close();
    };
    this.trace.record('已创建媒体连接');
    this.pc.onicecandidate = ({ candidate }) => {
      if (this.closed || !candidate) return;
      if (candidate.candidate) this.trace.candidate('local', candidate.type);
      const sent = signal({ kind: 'candidate', candidate: { ...candidate.toJSON(), candidate: candidate.candidate } });
      if (sent && candidate.candidate) this.trace.candidate('sent', candidate.type);
    };
    this.pc.onicecandidateerror = ({ errorCode }) => this.trace.iceError(errorCode);
    this.pc.onicegatheringstatechange = () => this.trace.record(`ICE 收集 · ${this.pc.iceGatheringState}`);
    this.pc.onsignalingstatechange = () => this.trace.record(`SDP 协商 · ${this.pc.signalingState}`);
    this.pc.oniceconnectionstatechange = () => this.trace.record(`ICE · ${this.pc.iceConnectionState}`);
    this.pc.onconnectionstatechange = () => {
      this.trace.record(`媒体连接 · ${this.pc.connectionState}`);
      notify();
    };
    this.pc.ontrack = ({ track }) => {
      for (const previous of this.remote.getTracks().filter((entry) => entry.kind === track.kind)) {
        this.remote.removeTrack(previous);
      }
      this.remote.addTrack(track);
      if (track.kind === 'video') this.trace.record('已建立接收视频轨');
      for (const event of ['mute', 'unmute', 'ended'] as const) track.addEventListener(event, () => {
        if (track.kind === 'video' && this.remote.getVideoTracks().includes(track)) {
          this.trace.record(`接收视频轨 · ${event}`);
        }
        notify();
      });
      notify();
    };
    this.pc.onnegotiationneeded = () => {
      void this.enqueue(async () => {
        if (this.pc.signalingState !== 'stable') return;
        await this.syncSenders();
        await this.setLocalDescription('offer');
        this.sendDescription();
      }).catch(problem);
    };
    if (initiator) {
      const settings = this.capture()?.getVideoTracks()[0]?.getSettings() ?? {};
      this.pc.addTransceiver('video', { direction: 'sendrecv', sendEncodings: [encodingFor('preview', settings)] });
      this.pc.addTransceiver('audio', { direction: 'sendrecv' });
    }
  }

  get state() { return this.pc.connectionState; }
  get sendFrameRateLimit() { return this.quality === 'off' ? undefined : limits[this.quality].fps; }

  private enqueue(task: () => Promise<void>) {
    const next = this.queue.then(async () => { if (!this.closed) await task(); });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async syncSenders(quality = this.quality) {
    const current = quality === 'off' || this.nativeInputChannel ? null : this.capture();
    let configured = quality === 'off' || Boolean(this.nativeInputChannel);
    for (const transceiver of this.pc.getTransceivers()) {
      const kind = transceiver.receiver.track.kind;
      const track = current?.getTracks().find((item) => item.kind === kind && item.readyState === 'live') ?? null;
      const sender = transceiver.sender;
      if (kind === 'video' && track && quality !== 'off') {
        // Set the limit before attaching a newly authorised track.
        configured = await this.applyQuality(sender, quality, track.getSettings());
        if (!configured) return false;
      }
      if (sender.track !== track) await sender.replaceTrack(track);
    }
    return configured;
  }

  private async applyQuality(sender: RTCRtpSender, quality: Exclude<Quality, 'off'>, settings: MediaTrackSettings) {
    try {
      const params = sender.getParameters();
      const encoding = params.encodings?.[0];
      if (!encoding) return false;
      Object.assign(encoding, encodingFor(quality, settings));
      await sender.setParameters(params);
      return true;
    } catch {
      return false;
    }
  }

  syncCapture() { return this.enqueue(async () => {
    if (!await this.syncSenders() && this.capture()) throw new Error('Could not apply the selected video profile');
  }); }

  syncAudio() { return this.enqueue(async () => {
    const sender = this.pc.getTransceivers().find(({ receiver }) => receiver.track.kind === 'audio')?.sender;
    if (!sender) return;
    const track = this.quality === 'off' || this.nativeInputChannel ? null : this.capture()?.getAudioTracks().find((entry) => entry.readyState === 'live') ?? null;
    if (sender.track !== track) await sender.replaceTrack(track);
  }); }

  async setQuality(quality: Quality): Promise<Quality | null> {
    let applied: Quality | null = null;
    await this.enqueue(async () => {
      const previous = this.quality;
      try {
        if (await this.syncSenders(quality)) {
          this.quality = quality;
          applied = quality;
        }
      } finally {
        if (applied === null) await this.syncSenders(previous);
      }
    });
    return applied;
  }

  resetQuality() { void this.setQuality('off').catch(() => undefined); }

  receive(message: NegotiationSignal) {
    return this.enqueue(async () => {
      if (message.kind === 'candidate') {
        const { candidate } = message;
        const type = candidate.candidate?.match(/\btyp\s+(\w+)(?:\s|$)/)?.[1];
        if (candidate.candidate) this.trace.candidate('remote', type);
        if (this.ignoreOffer) {
          if (candidate.candidate) this.trace.candidate('ignored', type);
          return;
        }
        if (!this.pc.remoteDescription) this.pendingIce.push(candidate);
        else await this.applyCandidate(candidate);
        return;
      }
      const { description } = message;
      const type = description.type;
      this.trace.record(`已收到远端 ${type}`);
      const collision = type === 'offer' && this.pc.signalingState !== 'stable';
      this.ignoreOffer = this.initiator && collision; // The initiator is the impolite peer.
      if (this.ignoreOffer) {
        this.trace.record('协商冲突 · 已忽略远端 offer');
        return;
      }
      // A polite peer's setRemoteDescription(offer) rolls back its conflicting offer.
      try {
        await this.pc.setRemoteDescription(description);
      } catch (error) {
        this.trace.record(`应用远端 ${type} 失败 · ${signalErrorName(error)}`);
        throw error;
      }
      this.trace.record(`已应用远端 ${type}`);
      for (const candidate of this.pendingIce.splice(0)) await this.applyCandidate(candidate);
      if (type === 'offer') {
        for (const transceiver of this.pc.getTransceivers()) transceiver.direction = this.nativeInputChannel ? 'recvonly' : 'sendrecv';
        await this.syncSenders();
        await this.setLocalDescription('answer');
        this.sendDescription();
      }
    });
  }

  restart() {
    if (this.closed) return;
    this.trace.restart();
    this.pc.restartIce();
  }

  private async applyCandidate(candidate: RTCIceCandidateInit) {
    const type = candidate.candidate?.match(/\btyp\s+(\w+)(?:\s|$)/)?.[1];
    try {
      await this.pc.addIceCandidate(candidate);
      if (candidate.candidate) this.trace.candidate('applied', type);
    } catch (error) {
      if (candidate.candidate) this.trace.candidate('rejected', type);
      this.trace.record(`应用远端 ICE 候选失败 · ${signalErrorName(error)}`);
      throw error;
    }
  }

  private async setLocalDescription(type: 'offer' | 'answer') {
    try {
      await this.pc.setLocalDescription();
    } catch (error) {
      this.trace.record(`设置本端 ${type} 失败 · ${signalErrorName(error)}`);
      throw error;
    }
    this.trace.record(`已设置本端 ${type}`);
  }

  private sendDescription() {
    const description = this.pc.localDescription;
    if ((description?.type === 'offer' || description?.type === 'answer') && !this.closed) {
      const sent = this.signal({ kind: 'description', description: { type: description.type, sdp: description.sdp } });
      this.trace.record(sent ? `已发出本端 ${description.type}` : `本端 ${description.type} 未发出 · 信令未连接`);
    }
  }

  close() {
    this.closed = true;
    this.pc.onconnectionstatechange = null;
    this.pc.onnegotiationneeded = null;
    this.pc.ondatachannel = null;
    this.pc.onicecandidate = null;
    this.pc.onicecandidateerror = null;
    this.pc.onicegatheringstatechange = null;
    this.pc.oniceconnectionstatechange = null;
    this.pc.onsignalingstatechange = null;
    this.pc.ontrack = null;
    this.pc.close();
    for (const track of this.remote.getTracks()) this.remote.removeTrack(track);
  }
}

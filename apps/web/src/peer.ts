import type { Quality, Signal } from '@multi-live/protocol';

const limits = {
  'preview-low': { width: 216, height: 122, fps: 30, bps: 220_000 },
  preview: { width: 320, height: 180, fps: 30, bps: 450_000 },
  'hd-low': { width: 1920, height: 1080, fps: 12, bps: 2_500_000 },
  hd: { width: 1920, height: 1080, fps: 30, bps: 4_000_000 },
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
  private queue: Promise<unknown> = Promise.resolve();
  private pendingIce: RTCIceCandidateInit[] = [];
  private ignoreOffer = false;
  private closed = false;
  private quality: Quality = 'off';

  constructor(
    configuration: RTCConfiguration,
    private readonly initiator: boolean,
    private readonly capture: () => MediaStream | null,
    private readonly signal: (signal: Signal) => void,
    notify: () => void,
    problem: () => void,
  ) {
    this.pc = new RTCPeerConnection(configuration);
    this.pc.onicecandidate = ({ candidate }) => {
      if (!this.closed && candidate) signal({ kind: 'candidate', candidate: {
        ...candidate.toJSON(), candidate: candidate.candidate,
      } });
    };
    this.pc.onconnectionstatechange = notify;
    this.pc.ontrack = ({ track }) => {
      for (const previous of this.remote.getTracks().filter((entry) => entry.kind === track.kind)) {
        this.remote.removeTrack(previous);
      }
      this.remote.addTrack(track);
      for (const event of ['mute', 'unmute', 'ended']) track.addEventListener(event, notify);
      notify();
    };
    this.pc.onnegotiationneeded = () => {
      void this.enqueue(async () => {
        if (this.pc.signalingState !== 'stable') return;
        await this.syncSenders();
        await this.pc.setLocalDescription();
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

  private enqueue(task: () => Promise<void>) {
    const next = this.queue.then(async () => { if (!this.closed) await task(); });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async syncSenders(quality = this.quality) {
    const current = quality === 'off' ? null : this.capture();
    let configured = quality === 'off';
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

  receive(message: Signal) {
    return this.enqueue(async () => {
      if (message.kind === 'candidate') {
        if (this.ignoreOffer) return;
        if (!this.pc.remoteDescription) this.pendingIce.push(message.candidate);
        else await this.pc.addIceCandidate(message.candidate);
        return;
      }
      const { description } = message;
      const collision = description.type === 'offer' && this.pc.signalingState !== 'stable';
      this.ignoreOffer = this.initiator && collision; // The initiator is the impolite peer.
      if (this.ignoreOffer) return;
      // A polite peer's setRemoteDescription(offer) rolls back its conflicting offer.
      await this.pc.setRemoteDescription(description);
      for (const candidate of this.pendingIce.splice(0)) await this.pc.addIceCandidate(candidate);
      if (description.type === 'offer') {
        for (const transceiver of this.pc.getTransceivers()) transceiver.direction = 'sendrecv';
        await this.syncSenders();
        await this.pc.setLocalDescription();
        this.sendDescription();
      }
    });
  }

  restart() { if (!this.closed) this.pc.restartIce(); }

  private sendDescription() {
    const description = this.pc.localDescription;
    if ((description?.type === 'offer' || description?.type === 'answer') && !this.closed) {
      this.signal({ kind: 'description', description: { type: description.type, sdp: description.sdp } });
    }
  }

  close() {
    this.closed = true;
    this.pc.onconnectionstatechange = null;
    this.pc.onnegotiationneeded = null;
    this.pc.onicecandidate = null;
    this.pc.ontrack = null;
    this.pc.close();
    for (const track of this.remote.getTracks()) this.remote.removeTrack(track);
  }
}

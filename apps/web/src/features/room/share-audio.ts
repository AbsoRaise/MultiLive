export class ShareAudioMixer {
  readonly track: MediaStreamTrack;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly microphoneGain: GainNode;
  private screen?: MediaStreamAudioSourceNode;

  constructor(private readonly context: AudioContext, private readonly microphone: MediaStream, volume: number) {
    this.destination = context.createMediaStreamDestination();
    this.track = this.destination.stream.getAudioTracks()[0];
    this.microphoneGain = context.createGain();
    this.setVolume(volume);
    context.createMediaStreamSource(microphone).connect(this.microphoneGain).connect(this.destination);
  }

  setVolume(volume: number) {
    this.microphoneGain.gain.setTargetAtTime(volume / 100, this.context.currentTime, 0.02);
  }

  setScreen(track?: MediaStreamTrack) {
    const source = track?.readyState === 'live' ? this.context.createMediaStreamSource(new MediaStream([track])) : undefined;
    this.screen?.disconnect();
    this.screen = source;
    source?.connect(this.destination);
  }

  close() {
    for (const track of this.microphone.getTracks()) track.stop();
    this.track.stop();
    if (this.context.state !== 'closed') void this.context.close().catch(() => undefined);
  }
}

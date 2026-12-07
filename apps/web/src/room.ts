import { CHAT_HISTORY_LIMIT, CHAT_TEXT_LIMIT, REMOTE_INPUT_CHANNEL } from '@multi-live/protocol';
import { ControlViewer } from './remote-control';
import type { RemoteInput } from './remote-control';
import type { ChatMessage, ClientMessage, Member, Quality, ServerMessage, Session } from '@multi-live/protocol';
import { wantedQuality } from './watch-quality';
import type { WatchQuality } from './watch-quality';
import { Peer } from './peer';
import { ConnectionStats, playbackLabels, receivedVideoStatus } from './connection-diagnostics';
import type { ConnectionSample, ConnectionState, PlaybackEvent, VideoState } from './connection-diagnostics';
import { MediaHealth } from './media-health';
import { readMediaEvidence, signalErrorName } from './media-trace';
import type { MediaTraceSnapshot } from './media-trace';
import { allocateQuality, DEFAULT_BUDGET, PressureGate, qualityRank, SAMPLE_MS, summarizeHealth } from './quality-policy';
import type { Flow } from './quality-policy';

type Request = { shareId: string; requestId: number; quality: Quality };
type Incoming = Omit<VideoState, 'active'> & { shareId: string; pending: boolean; rejected: boolean };
export type PeerDiagnostic = {
  member: Member;
  connection: ConnectionState;
  stats: ConnectionSample | null;
  videoStatus: string | null;
  sending: Quality | null;
  receiving: { wanted: WatchQuality; applied: Quality; pending: boolean; rejected: boolean } | null;
  senderTrack: MediaStreamTrackState | 'missing' | null;
  receiverTrack: MediaStreamTrackState | 'muted' | 'missing' | null;
  trace: MediaTraceSnapshot | null;
};
export type RemoteShare = Incoming & {
  member: Member;
  stream: MediaStream;
  active: boolean;
  diagnostic: PeerDiagnostic;
  controlReady: boolean;
  controlPhase?: 'pending' | 'active';
};
type PeerSlot = {
  peer: Peer;
  health: MediaHealth;
  diagnostics: ConnectionStats;
  stats: ConnectionSample | null;
  negotiationFailed?: boolean;
  connectionId: string;
  incoming: Incoming | null;
  requested: Request | null;
  outgoing?: Request;
  sent: Quality;
  decisionKey?: string;
  applying: boolean;
  inputChannel?: RTCDataChannel;
};

export type RoomSnapshot = {
  online: boolean;
  members: Member[];
  shares: RemoteShare[];
  diagnostics: PeerDiagnostic[];
  relayConfigured: boolean;
  relayOnly: boolean;
  chat: ChatMessage[];
  chatError: string;
  pressure: boolean;
  error: string;
  tunnelMinutes?: number;
};
export const emptyRoom: RoomSnapshot = {
  online: false, members: [], shares: [], diagnostics: [], relayConfigured: false, relayOnly: false,
  chat: [], chatError: '', pressure: false, error: '',
};

export class SharingError extends Error {
  constructor(message: string, readonly needsConfirmation = false) { super(message); }
}

export class Room {
  private socket: WebSocket | null = null;
  private peers = new Map<string, PeerSlot>();
  private preferences = new Map<string, WatchQuality>();
  private fullscreenShare: string | null = null;
  private capture: MediaStream | null = null;
  private captureRevision = 0;
  private approvedOverflow = false;
  private snapshot = { ...emptyRoom };
  private iceServers: RTCIceServer[] = [];
  private stopped = false;
  private timer: number | undefined;
  private sampler: number | undefined;
  private sampling = false;
  private inbound = new PressureGate();
  private outbound = new PressureGate();
  private lastInboundUpgrade = -Infinity;
  private lastOutboundUpgrade = -Infinity;
  private version = -1;
  private nextRequest = 0;
  private control?: ControlViewer;
  private controlTimer?: number;
  private admission?: { resolve: () => void; reject: (error: Error) => void; timeout: number };

  constructor(
    private readonly session: Session,
    private readonly notify: (state: RoomSnapshot) => void,
    private readonly revokeCapture: () => void,
  ) {}

  private self() { return this.snapshot.members.find((member) => member.id === this.session.memberId); }
  private hasPressure() { return this.inbound.level > 0 || this.outbound.level > 0; }

  private update(update: Partial<RoomSnapshot> = {}) {
    if (this.stopped) return;
    this.snapshot = { ...this.snapshot, pressure: this.hasPressure(), ...update };
    const shares: RemoteShare[] = [];
    const diagnostics: PeerDiagnostic[] = [];
    const sharing = Boolean(this.self()?.shareId);
    for (const member of this.snapshot.members) {
      if (member.id === this.session.memberId || !member.online || (!sharing && !member.shareId)) continue;
      const slot = this.peers.get(member.id);
      const pc = slot?.peer.pc;
      const connected = pc?.connectionState === 'connected';
      const stats = connected ? slot?.stats ?? null : null;
      const incoming = member.shareId === slot?.incoming?.shareId ? slot?.incoming : null;
      const receiver = slot?.peer.remote.getVideoTracks()[0];
      const sender = pc?.getSenders().find(({ track }) => track?.kind === 'video')?.track;
      const active = Boolean(incoming && incoming.applied !== 'off' && receiver?.readyState === 'live' && !receiver.muted);
      const diagnostic: PeerDiagnostic = {
        member, stats,
        connection: {
          state: pc?.connectionState ?? 'unavailable', iceState: pc?.iceConnectionState,
          gatheringState: pc?.iceGatheringState, signalingState: pc?.signalingState,
          negotiationFailed: slot?.negotiationFailed,
        },
        videoStatus: connected && incoming ? receivedVideoStatus({ ...incoming, active }, stats) : null,
        sending: sharing && slot ? slot.sent : null,
        receiving: incoming ? { wanted: incoming.wanted, applied: incoming.applied, pending: incoming.pending, rejected: incoming.rejected } : null,
        senderTrack: sharing && slot ? sender?.readyState ?? 'missing' : null,
        receiverTrack: incoming ? receiver?.readyState === 'live' && receiver.muted ? 'muted' : receiver?.readyState ?? 'missing' : null,
        trace: slot?.peer.trace.snapshot() ?? null,
      };
      diagnostics.push(diagnostic);
      if (slot && incoming) shares.push({ ...incoming, member, stream: slot.peer.remote, active, diagnostic,
        controlReady: Boolean(connected && active && slot.inputChannel?.readyState === 'open'),
      });
    }
    if (this.control) {
      const { target, channel } = this.control;
      const share = shares.find((entry) => entry.member.id === target.to);
      if (!share?.controlReady || share.shareId !== target.shareId || share.member.connectionId !== target.toConnectionId ||
          share.member.remoteControl?.sourceId !== target.sourceId || share.member.remoteControl.status === 'disabled' ||
          this.peers.get(target.to)?.inputChannel !== channel || !this.snapshot.online) this.retireControl();
      else share.controlPhase = this.control.active ? 'active' : 'pending';
    }
    this.snapshot.shares = shares;
    this.snapshot.diagnostics = diagnostics;
    this.notify(this.snapshot);
  }

  private send(message: ClientMessage) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  connect() {
    if (this.stopped) return;
    const url = new URL('/api/signal', window.location.href);
    url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    this.socket = ws;
    this.sampler ??= window.setInterval(() => { void this.sampleHealth(); }, SAMPLE_MS);
    ws.onopen = () => this.send({ type: 'hello', roomId: this.session.roomId, sessionToken: this.session.sessionToken });
    ws.onmessage = ({ data }) => {
      if (this.stopped || this.socket !== ws) return;
      const message = JSON.parse(data as string) as ServerMessage;
      switch (message.type) {
        case 'welcome':
          this.iceServers = message.iceServers;
          this.version = -1;
          this.update({
            online: true, error: '', chat: message.chat ?? [], chatError: '', tunnelMinutes: message.tunnelMinutes,
            relayOnly: new URLSearchParams(location.search).get('ice') === 'relay',
            relayConfigured: this.iceServers.some(({ urls }) => [urls].flat().some((url) => /^turns?:/i.test(url))),
          });
          this.updateMembers(message.members, message.version);
          if (this.capture) void this.admitShare(this.approvedOverflow).then(() => {
            if (this.socket === ws) this.refreshOutgoing();
          }).catch((error: Error) => {
            if (this.stopped || this.socket !== ws) return;
            this.revokeCapture();
            this.update({ error: error.message });
          });
          break;
        case 'chat': this.update({ chat: [...this.snapshot.chat, message.message].slice(-CHAT_HISTORY_LIMIT), chatError: '' }); break;
        case 'tunnel_expiring': this.update({ tunnelMinutes: message.minutes }); break;
        case 'chat_error': this.update({ chatError: message.message }); break;
        case 'members': this.updateMembers(message.members, message.version); break;
        case 'signal': {
          const slot = this.peers.get(message.from);
          if (slot?.connectionId !== message.fromConnectionId) return;
          void slot.peer.receive(message.signal).catch((error: unknown) => {
            if (this.peers.get(message.from) !== slot) return;
            slot.peer.trace.record(`处理远端媒体信令失败 · ${signalErrorName(error)}`);
            slot.negotiationFailed = true;
            this.update({ error: '有画面协商失败，可尝试重连。' });
          });
          break;
        }
        case 'subscribe': this.receiveRequest(message); break;
        case 'subscription': this.receiveQuality(message); break;
        case 'control_result': {
          const target = this.control?.target;
          if (target && message.from === target.to && message.fromConnectionId === target.toConnectionId &&
              message.shareId === target.shareId && message.sourceId === target.sourceId && message.requestId === target.requestId &&
              message.status !== 'allowed') {
            this.retireControl(false);
            this.update(message.status === 'ended' ? {} : { error: message.status === 'denied' ? '共享者未批准远程控制。' : '该共享暂时不能接受控制请求。' });
          }
          break;
        }
        case 'error':
          if (message.code === 'share_confirmation_required' && this.admission) {
            this.finishAdmission(new SharingError('现在已有 4 路共享，请确认后再选择来源。', true));
          } else this.update({ error: message.message });
          break;
      }
    };
    ws.onclose = ({ code }) => {
      if (this.stopped || this.socket !== ws) return;
      this.finishAdmission(new SharingError('房间连接已断开，请重连后再共享。'));
      this.retireControl(false);
      this.closePeers();
      this.update({ online: false, members: [], relayConfigured: false });
      if (code === 1008 || (code >= 4000 && code < 4100)) {
        if (this.capture) this.revokeCapture();
        if (!this.snapshot.error) this.update({ error: '房间会话已失效，请退出后使用邀请链接重新加入。' });
        return;
      }
      this.timer = window.setTimeout(() => this.connect(), 900);
    };
  }

  private updateMembers(members: Member[], version: number) {
    if (version <= this.version) return;
    this.version = version;
    const previousShare = this.self()?.shareId;
    this.snapshot = { ...this.snapshot, members };
    const liveShares = new Set(members.map((member) => member.shareId));
    for (const id of this.preferences.keys()) if (!liveShares.has(id)) this.preferences.delete(id);
    if (this.fullscreenShare && !liveShares.has(this.fullscreenShare)) this.fullscreenShare = null;
    const shareId = this.self()?.shareId;
    const targets = new Map(members.filter((member) => member.id !== this.session.memberId && member.online && (shareId || member.shareId))
      .map((member) => [member.id, member]));
    for (const [id, slot] of this.peers) {
      const member = targets.get(id);
      if (!member || member.connectionId !== slot.connectionId) {
        this.peers.delete(id);
        slot.peer.close();
      } else if (previousShare && !shareId) {
        slot.outgoing = undefined;
        slot.sent = 'off';
        slot.decisionKey = undefined;
        slot.peer.resetQuality();
      }
    }

    for (const [id, member] of targets) {
      const slot = this.peers.get(id) ?? this.createPeer(member);
      if (!slot) continue;
      if ((slot.incoming?.shareId ?? null) !== member.shareId) {
        slot.incoming = member.shareId ? {
          shareId: member.shareId, wanted: 'off', applied: 'off', pending: false, rejected: false,
        } : null;
        slot.requested = null;
      }
    }
    this.reconcileQuality();
    if (shareId && !previousShare) this.finishAdmission();
    this.refreshIncoming();
    this.refreshOutgoing();
    this.update();
  }

  private createPeer(member: Member): PeerSlot | undefined {
    const { id, connectionId } = member;
    if (!connectionId || !window.RTCPeerConnection) return;
    try {
      const peer = new Peer(
        { iceServers: this.iceServers, iceTransportPolicy: this.snapshot.relayOnly ? 'relay' : 'all' },
        !member.nativeHost && this.session.memberId < id,
        () => this.self()?.shareId ? this.capture : null,
        (signal) => this.send({ type: 'signal', to: id, toConnectionId: connectionId, signal }),
        () => {
          const slot = this.peers.get(id);
          if (slot?.connectionId !== connectionId) return;
          if (slot.peer.state === 'connected') slot.negotiationFailed = false;
          else {
            slot.stats = null;
            slot.diagnostics.reset();
          }
          this.refreshIncoming();
          this.refreshOutgoing();
          this.update();
        },
        () => {
          const slot = this.peers.get(id);
          if (slot?.connectionId !== connectionId) return;
          slot.negotiationFailed = true;
          this.update({ error: '有画面暂时无法连接。' });
        },
        member.nativeHost ? (channel) => this.attachInputChannel(id, connectionId, channel) : undefined,
      );
      const slot: PeerSlot = {
        peer, health: new MediaHealth(), diagnostics: new ConnectionStats(), stats: null,
        connectionId, incoming: null, requested: null, sent: 'off', applying: false,
      };
      this.peers.set(id, slot);
      return slot;
    } catch {
      this.update({ error: '浏览器无法启动画面连接，请检查 WebRTC 配置。' });
    }
  }

  private attachInputChannel(id: string, connectionId: string, channel: RTCDataChannel) {
    const slot = this.peers.get(id);
    if (slot?.connectionId !== connectionId || channel.label !== REMOTE_INPUT_CHANNEL ||
        !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null ||
        (slot.inputChannel && slot.inputChannel.readyState !== 'closed')) {
      channel.close();
      return;
    }
    slot.inputChannel = channel;
    channel.addEventListener('message', ({ data }) => {
      if (this.control?.receive(channel, data)) {
        this.control.send({ type: 'heartbeat' });
        this.update();
      }
    });
    channel.addEventListener('open', () => this.update());
    channel.addEventListener('close', () => this.update());
    channel.addEventListener('error', () => {
      channel.close();
      this.update();
    });
    this.update();
  }

  requestControl(memberId: string, shareId: string) {
    const share = this.snapshot.shares.find((entry) => entry.member.id === memberId && entry.shareId === shareId);
    const slot = this.peers.get(memberId);
    const channel = slot?.inputChannel;
    if (this.control || !share?.controlReady || !slot || !channel || !globalThis.crypto?.randomUUID ||
        share.member.remoteControl?.status !== 'available') return false;
    const target = { to: memberId, toConnectionId: slot.connectionId, shareId,
      sourceId: share.member.remoteControl.sourceId, requestId: crypto.randomUUID() };
    if (!this.send({ type: 'control_request', ...target })) return false;
    this.control = new ControlViewer(target, channel, performance.now());
    this.controlTimer = window.setInterval(() => {
      const control = this.control;
      if (!control) return;
      if (control.expired(performance.now())) {
        this.retireControl();
        this.update({ error: '控制请求已超时，可重新申请。' });
      } else if (control.active) this.sendControlInput(memberId, shareId, { type: 'heartbeat' });
    }, 500);
    this.update();
    return true;
  }

  sendControlInput(memberId: string, shareId: string, event: RemoteInput) {
    const control = this.control;
    if (!control?.active || control.target.to !== memberId || control.target.shareId !== shareId) return false;
    if (control.send(event)) return true;
    this.retireControl();
    this.update({ error: '输入连接不稳定，已停止控制。' });
    return false;
  }

  endControl(memberId: string, shareId: string) {
    if (this.control?.target.to !== memberId || this.control.target.shareId !== shareId) return;
    this.retireControl();
    this.update();
  }

  private retireControl(notifyHost = true) {
    const control = this.control;
    if (!control) return;
    this.control = undefined;
    control.stop();
    window.clearInterval(this.controlTimer);
    this.controlTimer = undefined;
    if (notifyHost) this.send({ type: 'control_cancel', ...control.target });
  }

  private refreshIncoming(forceId?: string) {
    const flows: Flow[] = [];
    for (const member of this.snapshot.members) {
      const slot = this.peers.get(member.id);
      const incoming = slot?.incoming;
      if (!incoming || !member.shareTier || slot?.peer.state !== 'connected') continue;
      flows.push({ id: member.id, tier: member.shareTier, order: member.shareOrder ?? 0, wanted: incoming.wanted, current: incoming.applied });
    }
    const decisions = allocateQuality(flows, this.inbound.level, DEFAULT_BUDGET.inbound, { probe: this.inbound.probe });
    for (const [id, decision] of decisions) {
      const slot = this.peers.get(id)!;
      const incoming = slot.incoming!;
      incoming.restriction = decision.reason;
      const last = slot.requested?.quality ?? 'off';
      if (last === decision.quality && id !== forceId) continue;
      const upgrade = qualityRank[decision.quality] > qualityRank[last];
      if (upgrade && this.inbound.recovering && performance.now() - this.lastInboundUpgrade < SAMPLE_MS) continue;
      const request = { shareId: incoming.shareId, requestId: ++this.nextRequest, quality: decision.quality };
      if (this.send({ type: 'subscribe', to: id, toConnectionId: slot.connectionId, ...request })) {
        slot.peer.trace.record(`已发出画质申请 · ${decision.quality}`);
        slot.requested = request;
        incoming.pending = true;
        incoming.rejected = false;
        if (upgrade) this.lastInboundUpgrade = performance.now();
      }
    }
  }

  private reconcileQuality() {
    const members = this.snapshot.members;
    const shareCount = members.filter(({ online, shareId, shareTier }) => {
      const preference = shareId ? this.preferences.get(shareId) : undefined;
      return online && shareId && (shareTier === 'standard' || preference === 'hd' || preference === 'preview');
    }).length;
    for (const member of members) {
      const incoming = this.peers.get(member.id)?.incoming;
      if (!incoming || !member.shareTier) continue;
      incoming.wanted = wantedQuality(member.shareTier, shareCount, this.preferences.get(incoming.shareId), this.fullscreenShare === incoming.shareId);
    }
  }

  setQuality(id: string, quality: WatchQuality) {
    const incoming = this.peers.get(id)?.incoming;
    if (!incoming) return;
    const retrying = incoming.wanted === quality && incoming.rejected;
    this.preferences.set(incoming.shareId, quality);
    this.reconcileQuality();
    this.refreshIncoming(retrying ? id : undefined);
    this.update();
  }

  retryQuality(id: string) {
    this.refreshIncoming(id);
    this.update();
  }

  setFullscreenShare(shareId: string | null) {
    if (this.fullscreenShare === shareId) return;
    this.fullscreenShare = shareId;
    this.reconcileQuality();
    this.refreshIncoming();
    this.update();
  }

  sendChat(text: string) {
    text = text.trim();
    return this.snapshot.online && text.length > 0 && text.length <= CHAT_TEXT_LIMIT && this.send({ type: 'chat', text });
  }

  private receiveRequest(message: Extract<ServerMessage, { type: 'subscribe' }>) {
    const slot = this.peers.get(message.from);
    if (this.self()?.shareId !== message.shareId || slot?.connectionId !== message.fromConnectionId ||
        this.snapshot.members.some((member) => member.id === message.from && member.nativeHost)) return;
    if (slot.outgoing?.shareId === message.shareId && slot.outgoing.requestId >= message.requestId) return;
    slot.outgoing = { shareId: message.shareId, requestId: message.requestId, quality: message.quality };
    slot.peer.trace.record(`已收到画质申请 · ${message.quality}`);
    this.refreshOutgoing();
  }

  private refreshOutgoing() {
    const local = this.self();
    if (!this.capture || !local?.shareId || !local.shareTier || this.stopped) return;
    const flows: Flow[] = [];
    for (const [id, slot] of this.peers) {
      const request = slot.outgoing;
      if (!request || request.shareId !== local.shareId || slot.peer.state !== 'connected') continue;
      flows.push({ id, tier: local.shareTier, order: request.requestId, wanted: request.quality, current: slot.sent });
    }
    const decisions = allocateQuality(flows, this.outbound.level, DEFAULT_BUDGET.outbound,
      { probe: this.outbound.probe, pauseAllOverflow: true });
    for (const [id, { quality, reason }] of decisions) {
      const slot = this.peers.get(id)!;
      const request = slot.outgoing!;
      const decisionKey = `${request.requestId}:${quality}:${reason ?? ''}`;
      if (slot.applying || slot.decisionKey === decisionKey) continue;
      const upgrade = qualityRank[quality] > qualityRank[slot.sent];
      if (upgrade && this.outbound.recovering && performance.now() - this.lastOutboundUpgrade < SAMPLE_MS) continue;
      if (upgrade) this.lastOutboundUpgrade = performance.now();
      slot.applying = true;
      slot.decisionKey = decisionKey;
      const apply = quality === slot.sent ? Promise.resolve(quality) : slot.peer.setQuality(quality).catch(() => null);
      void apply.then((applied) => {
        slot.applying = false;
        if (this.peers.get(id) !== slot || this.self()?.shareId !== request.shareId) return;
        if (applied !== null) slot.sent = applied;
        if (slot.outgoing === request) {
          const sent = this.send({ type: 'subscription', to: id, toConnectionId: slot.connectionId, shareId: request.shareId,
            requestId: request.requestId, quality: applied, reason: applied === null ? 'unsupported' : reason });
          slot.peer.trace.record(sent ? `已回复画质申请 · ${applied ?? '应用失败'}` : '画质回复未发出 · 信令未连接');
        }
        if (slot.outgoing !== request) this.refreshOutgoing();
      });
    }
  }

  private receiveQuality(message: Extract<ServerMessage, { type: 'subscription' }>) {
    const slot = this.peers.get(message.from);
    if (slot?.connectionId !== message.fromConnectionId || slot.incoming?.shareId !== message.shareId || slot.requested?.requestId !== message.requestId) return;
    slot.peer.trace.record(`已收到共享端回复 · ${message.quality ?? '应用失败'}`);
    slot.incoming.pending = false;
    slot.incoming.rejected = message.quality === null;
    slot.incoming.senderReason = message.reason;
    if (message.quality !== null) slot.incoming.applied = message.quality;
    this.update();
  }

  private async sampleHealth() {
    if (this.sampling || this.stopped || !this.snapshot.online) return;
    this.sampling = true;
    try {
      const samples = await Promise.all([...this.peers].map(async ([id, slot]) => {
        const { peer } = slot;
        const generation = peer.trace.generation;
        try {
          const stats = await peer.pc.getStats();
          if (this.peers.get(id) !== slot || peer.trace.generation !== generation) return;
          peer.trace.sample(readMediaEvidence(stats));
          if (peer.state !== 'connected') return;
          slot.stats = slot.diagnostics.sample(stats);
          return slot.health.sample(stats);
        } catch { /* A MID or connection can disappear during collection. */ }
      }));
      if (this.stopped || !this.snapshot.online) return;
      const active = samples.filter((sample) => sample !== undefined);
      this.inbound.sample(summarizeHealth(active.map((sample) => ({ health: sample.inbound, bps: sample.inboundBps }))));
      this.outbound.sample(summarizeHealth(active.map((sample) => ({ health: sample.outbound, bps: sample.outboundBps }))));
      this.refreshIncoming();
      this.refreshOutgoing();
      this.update();
    } finally { this.sampling = false; }
  }

  private startShare(confirmed: boolean) {
    if (this.self()?.shareId) return Promise.resolve();
    if (!this.snapshot.online) return Promise.reject(new SharingError('房间未连接，请重连后再共享。'));
    return new Promise<void>((resolve, reject) => {
      this.finishAdmission(new SharingError('共享请求已被替换。'));
      this.admission = { resolve, reject, timeout: window.setTimeout(() => {
        this.send({ type: 'sharing', sharing: false });
        this.finishAdmission(new SharingError('房间没有确认共享，请重试。'));
      }, 5000) };
      if (!this.send({ type: 'sharing', sharing: true, confirmedOverflow: confirmed })) this.finishAdmission(new SharingError('房间未连接，请重连后再共享。'));
    });
  }

  private async admitShare(confirmed: boolean) {
    const limit = '当前连接或设备负载较高，暂不开始超额共享。';
    if (!this.self()?.shareId && Math.max(this.inbound.level, this.outbound.level) >= 2) {
      throw new SharingError('当前连接或设备负载较高，暂不开始新的共享。');
    }
    if (!this.self()?.shareId && confirmed && this.hasPressure() && this.snapshot.members.filter((member) => member.shareTier === 'standard').length >= 4) {
      throw new SharingError(limit);
    }
    await this.startShare(confirmed);
    if (this.self()?.shareTier === 'overflow' && this.hasPressure()) {
      this.send({ type: 'sharing', sharing: false });
      throw new SharingError(limit);
    }
  }

  private finishAdmission(error?: Error) {
    const pending = this.admission;
    if (!pending) return;
    this.admission = undefined;
    window.clearTimeout(pending.timeout);
    if (error) pending.reject(error);
    else pending.resolve();
  }

  private syncPeers() { return Promise.allSettled(Array.from(this.peers.values(), (slot) => slot.peer.syncCapture())); }

  async setCapture(stream: MediaStream | null, confirmedOverflow = false) {
    if (this.stopped) throw new Error('room closed');
    const previous = this.capture;
    const revision = ++this.captureRevision;
    if (stream && !this.self()?.shareId) await this.admitShare(confirmedOverflow);
    else if (!stream) this.finishAdmission(new SharingError('共享已取消。'));
    if (revision !== this.captureRevision || this.stopped) return;
    if (stream && !previous) this.approvedOverflow = confirmedOverflow;
    if (!stream) this.approvedOverflow = false;
    this.capture = stream;
    if (!stream) this.send({ type: 'sharing', sharing: false });
    const results = await this.syncPeers();
    if (stream && this.captureRevision === revision && !this.stopped && results.some(({ status }) => status === 'rejected')) {
      this.capture = previous?.getVideoTracks().some((track) => track.readyState === 'live') ? previous : null;
      await this.syncPeers();
      if (!this.capture) this.send({ type: 'sharing', sharing: false });
      throw new Error('failed to attach capture');
    }
    this.refreshOutgoing();
  }

  async setCaptureAudio(track?: MediaStreamTrack) {
    const capture = this.capture;
    if (!capture || this.stopped) return;
    const previous = capture.getAudioTracks()[0];
    if (track === previous) return;
    if (previous) capture.removeTrack(previous);
    if (track) capture.addTrack(track);
    const sync = () => Promise.allSettled(Array.from(this.peers.values(), ({ peer }) => peer.syncAudio()));
    const results = await sync();
    if (this.capture !== capture || capture.getAudioTracks()[0] !== track || this.stopped) return;
    if (!results.some(({ status }) => status === 'rejected')) return;
    if (track) capture.removeTrack(track);
    if (previous?.readyState === 'live') capture.addTrack(previous);
    await sync();
    throw new Error('Could not attach the capture audio track');
  }

  reportPlayback(id: string, shareId: string, event: PlaybackEvent, code?: number) {
    const slot = this.peers.get(id);
    const incoming = slot?.incoming;
    if (!incoming || incoming.shareId !== shareId) return;
    const mediaCode = code !== undefined && [1, 2, 3, 4].includes(code) ? ` · MediaError ${code}` : '';
    slot.peer.trace.record(`播放器 · ${playbackLabels[event]}${mediaCode}`);
    if (event === 'waiting' || event === 'stalled') return;
    const issue = event === 'playing' ? undefined : event;
    if (incoming.playbackIssue === issue) return;
    incoming.playbackIssue = issue;
    this.update();
  }

  restartMedia(id: string) {
    const slot = this.peers.get(id);
    if (!slot) return;
    if (this.control?.target.to === id) this.retireControl();
    slot.negotiationFailed = false;
    slot.stats = null;
    slot.diagnostics.reset();
    slot.peer.restart();
    this.update({ error: '' });
  }

  private closePeers() {
    for (const { peer } of this.peers.values()) peer.close();
    this.peers.clear();
  }

  close(leave = false) {
    this.retireControl();
    if (leave) this.send({ type: 'leave' });
    this.stopped = true;
    this.finishAdmission(new SharingError('已离开房间。'));
    window.clearTimeout(this.timer);
    window.clearInterval(this.sampler);
    this.socket?.close();
    this.closePeers();
  }
}

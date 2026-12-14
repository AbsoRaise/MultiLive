import { CHAT_HISTORY_LIMIT, CHAT_TEXT_LIMIT, REMOTE_INPUT_CHANNEL } from '@multi-live/protocol';
import { ControlViewer } from './remote-control';
import type { RemoteInput } from './remote-control';
import type { ChatMessage, ClientMessage, Member, NativeStatus, Quality, ServerMessage, Session } from '@multi-live/protocol';
import { localAccessToken } from './features/room/local-access';
import type { LocalOperatorAccess } from './features/room/local-access';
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
  iceMode: RTCIceTransportPolicy;
  canTestRoute: boolean;
};
export type RemoteShare = Incoming & {
  member: Member;
  stream: MediaStream;
  active: boolean;
  diagnostic: PeerDiagnostic;
  controlReady: boolean;
  controlPhase?: 'pending' | 'approved' | 'active';
};
type PeerSlot = {
  memberId: string;
  native: boolean;
  peer: Peer;
  health: MediaHealth;
  diagnostics: ConnectionStats;
  stats: ConnectionSample | null;
  negotiationFailed?: boolean;
  connectionId: string;
  iceMode: RTCIceTransportPolicy;
  generation?: number;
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
  focusedShare: string | null;
  diagnostics: PeerDiagnostic[];
  relayConfigured: boolean;
  relayOnly: boolean;
  chat: ChatMessage[];
  chatError: string;
  pressure: boolean;
  error: string;
  tunnelMinutes?: number;
  nativeAvailable: boolean;
  nativeStatus: NativeStatus;
  nativeStopping: boolean;
  nativeDecision?: string;
};
const NATIVE_IDLE: NativeStatus = { type: 'native_status', phase: 'idle' };
export const emptyRoom: RoomSnapshot = {
  online: false, members: [], shares: [], focusedShare: null, diagnostics: [], relayConfigured: false, relayOnly: false,
  chat: [], chatError: '', pressure: false, error: '', nativeAvailable: false, nativeStatus: NATIVE_IDLE, nativeStopping: false,
};

function shareConnection(member: Member) { return member.nativeConnectionId ?? member.connectionId; }
function browserConnection(member: Member) { return member.nativeHost && !member.nativeConnectionId ? null : member.connectionId; }

export class SharingError extends Error {
  constructor(message: string, readonly needsConfirmation = false) { super(message); }
}

export class Room {
  private socket: WebSocket | null = null;
  private peers = new Map<string, PeerSlot>();
  private preferences = new Map<string, WatchQuality>();
  private fullscreenShare: string | null = null;
  private thumbnailMode: { collapsed: boolean; selected: string | null; grid: boolean } = { collapsed: false, selected: null, grid: false };
  private collapsedFocus: string | null = null;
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
  private nativeTimer?: number;
  private admission?: { resolve: () => void; reject: (error: Error) => void; timeout: number };

  constructor(
    private readonly session: Session,
    private readonly notify: (state: RoomSnapshot) => void,
    private readonly revokeCapture: () => void,
    private readonly localAccess?: LocalOperatorAccess,
  ) {}

  private self() { return this.snapshot.members.find((member) => member.id === this.session.memberId); }
  private hasPressure() { return this.inbound.level > 0 || this.outbound.level > 0; }
  get nativeBusy() {
    const self = this.self();
    return this.snapshot.nativeStatus.phase !== 'idle' || this.snapshot.nativeStopping || Boolean(self?.nativeConnectionId || self?.nativeHost);
  }

  private incomingSlot(memberId: string) {
    const member = this.snapshot.members.find((entry) => entry.id === memberId);
    const connectionId = member?.shareId ? shareConnection(member) : null;
    return connectionId ? this.peers.get(connectionId) : undefined;
  }

  private sourceSlot(memberId: string, connectionId: string) {
    const slot = this.peers.get(connectionId);
    return slot?.memberId === memberId ? slot : undefined;
  }

  private update(update: Partial<RoomSnapshot> = {}) {
    if (this.stopped) return;
    this.snapshot = { ...this.snapshot, pressure: this.hasPressure(), ...update };
    const shares: RemoteShare[] = [];
    const diagnostics: PeerDiagnostic[] = [];
    const self = this.self();
    const sharing = Boolean(self?.shareId && !self.nativeHost);
    for (const member of this.snapshot.members) {
      if (member.id === this.session.memberId || !member.online || (!sharing && !member.shareId)) continue;
      const browserId = browserConnection(member);
      const outgoing = sharing && browserId ? this.peers.get(browserId) : undefined;
      const viewing = this.incomingSlot(member.id);
      const slot = viewing ?? outgoing;
      const pc = slot?.peer.pc;
      const connected = pc?.connectionState === 'connected';
      const stats = connected ? slot?.stats ?? null : null;
      const incoming = viewing?.incoming ?? null;
      const receiver = viewing?.peer.remote.getVideoTracks()[0];
      const sender = outgoing?.peer.pc.getSenders().find(({ track }) => track?.kind === 'video')?.track;
      const active = Boolean(incoming && incoming.applied !== 'off' && receiver?.readyState === 'live' && !receiver.muted);
      const diagnostic: PeerDiagnostic = {
        member, stats,
        connection: {
          state: pc?.connectionState ?? 'unavailable', iceState: pc?.iceConnectionState,
          gatheringState: pc?.iceGatheringState, signalingState: pc?.signalingState,
          negotiationFailed: slot?.negotiationFailed,
        },
        videoStatus: connected && incoming ? receivedVideoStatus({ ...incoming, active }, stats) : null,
        sending: outgoing?.sent ?? null,
        receiving: incoming ? { wanted: incoming.wanted, applied: incoming.applied, pending: incoming.pending, rejected: incoming.rejected } : null,
        senderTrack: outgoing ? sender?.readyState ?? 'missing' : null,
        receiverTrack: incoming ? receiver?.readyState === 'live' && receiver.muted ? 'muted' : receiver?.readyState ?? 'missing' : null,
        trace: slot?.peer.trace.snapshot() ?? null,
        iceMode: slot?.iceMode ?? (this.snapshot.relayOnly ? 'relay' : 'all'),
        canTestRoute: Boolean(slot && !slot.native && !self?.nativeHost && !member.nativeHost),
      };
      diagnostics.push(diagnostic);
      if (viewing && incoming) shares.push({ ...incoming, member, stream: viewing.peer.remote, active, diagnostic,
        controlReady: Boolean(connected && active && incoming.wanted !== 'off' && viewing.inputChannel?.readyState === 'open'),
      });
    }
    const control = this.control;
    if (control) {
      const share = shares.find((entry) => entry.member.id === control.target.to);
      if (share && this.controlSlot(control)) share.controlPhase = control.active ? 'active' : control.approved ? 'approved' : 'pending';
      else {
        this.retireControl();
        this.snapshot.error = '共享或输入连接已变化，已停止控制。';
      }
    }
    this.snapshot.focusedShare = this.resolveFocusedShare();
    this.snapshot.shares = shares;
    this.snapshot.diagnostics = diagnostics;
    this.notify(this.snapshot);
  }

  private send(message: ClientMessage) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch { return false; }
  }

  connect() {
    if (this.stopped) return;
    const url = new URL('/api/signal', window.location.href);
    const access = localAccessToken(this.localAccess, url.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    this.socket = ws;
    this.sampler ??= window.setInterval(() => { void this.sampleHealth(); }, SAMPLE_MS);
    ws.onopen = () => {
      if (this.stopped || this.socket !== ws) return;
      this.send({ type: 'hello', roomId: this.session.roomId, sessionToken: this.session.sessionToken, localAccess: access });
    };
    ws.onmessage = ({ data }) => {
      if (this.stopped || this.socket !== ws) return;
      const message = JSON.parse(data as string) as ServerMessage;
      switch (message.type) {
        case 'welcome':
          this.iceServers = message.iceServers;
          this.version = -1;
          this.update({
            online: true, error: access && !message.nativeAvailable ? '本机主屏授权已失效，可从启动器重新打开页面。' : '',
            chat: message.chat ?? [], chatError: '', tunnelMinutes: message.tunnelMinutes,
            nativeAvailable: message.nativeAvailable === true,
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
          const slot = this.sourceSlot(message.from, message.fromConnectionId);
          if (!slot) return;
          const { signal } = message;
          if (signal.kind === 'reset') {
            if (!slot.native && signal.generation > (slot.generation ?? 0)) {
              this.replaceBrowserPeer(slot, slot.iceMode, signal.generation);
            }
            break;
          }
          if (signal.generation !== slot.generation) break;
          void slot.peer.receive(signal).catch((error: unknown) => {
            if (this.peers.get(message.fromConnectionId) !== slot) return;
            slot.peer.trace.record(`处理远端媒体信令失败 · ${signalErrorName(error)}`);
            slot.negotiationFailed = true;
            this.update({ error: '有画面协商失败，可尝试重连。' });
          });
          break;
        }
        case 'subscribe': this.receiveRequest(message); break;
        case 'subscription': this.receiveQuality(message); break;
        case 'native_status': this.receiveNativeStatus(message); break;
        case 'control_result': {
          const control = this.control;
          const target = control?.target;
          if (!control || !target || message.from !== target.to || message.fromConnectionId !== target.toConnectionId ||
              message.shareId !== target.shareId || message.sourceId !== target.sourceId || message.requestId !== target.requestId) break;
          if (message.status === 'allowed') {
            control.approve();
            this.update();
          } else {
            this.retireControl(false);
            const error = message.status === 'denied' ? '共享者未批准远程控制。'
              : message.status === 'ended' ? '远程控制已结束。' : '该共享暂时不能接受控制请求。';
            this.update({ error });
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
      const error = this.control || this.nativeBusy ? '房间连接已断开，本机共享或远控已停止。' : this.snapshot.error;
      this.retireControl(false);
      this.closePeers();
      this.clearNativeTimer();
      this.update({ online: false, members: [], relayConfigured: false, nativeAvailable: false,
        nativeStatus: NATIVE_IDLE, nativeStopping: false, nativeDecision: undefined, error });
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
    const previous = this.self();
    const previousBrowserShare = previous?.nativeHost ? null : previous?.shareId;
    this.snapshot = { ...this.snapshot, members };
    this.finishNativeStop();
    const liveShares = new Set(members.map((member) => member.shareId).filter((id): id is string => Boolean(id)));
    for (const id of this.preferences.keys()) if (!liveShares.has(id)) this.preferences.delete(id);
    if (this.fullscreenShare && !liveShares.has(this.fullscreenShare)) this.fullscreenShare = null;
    const self = this.self();
    const browserShare = self?.nativeHost ? null : self?.shareId;
    const targets = new Map<string, { member: Member; native: boolean; shareId: string | null }>();
    for (const member of members) {
      if (member.id === this.session.memberId || !member.online) continue;
      const browserId = browserConnection(member);
      const videoId = shareConnection(member);
      // A managed owner's browser may receive our browser share, but only its native transport sends its own video.
      if (browserId && (browserShare || (member.shareId && !member.nativeHost))) {
        targets.set(browserId, { member, native: false, shareId: member.nativeHost ? null : member.shareId });
      }
      if (videoId && member.shareId && member.nativeHost) targets.set(videoId, { member, native: true, shareId: member.shareId });
    }
    for (const [connectionId, slot] of this.peers) {
      const target = targets.get(connectionId);
      if (!target || target.member.id !== slot.memberId || target.native !== slot.native) {
        this.peers.delete(connectionId);
        slot.peer.close();
      } else if (!slot.native && previousBrowserShare && previousBrowserShare !== browserShare) {
        slot.outgoing = undefined;
        slot.sent = 'off';
        slot.decisionKey = undefined;
        slot.peer.resetQuality();
      }
    }

    for (const [connectionId, { member, native, shareId }] of targets) {
      const slot = this.peers.get(connectionId) ?? this.createPeer(member.id, connectionId, native);
      if (!slot) continue;
      if ((slot.incoming?.shareId ?? null) !== shareId) {
        slot.incoming = shareId ? { shareId, wanted: 'off', applied: 'off', pending: false, rejected: false } : null;
        slot.requested = null;
      }
    }
    if (browserShare && !previousBrowserShare) this.finishAdmission();
    this.refreshIncoming();
    this.refreshOutgoing();
    this.update();
  }

  private createPeer(id: string, connectionId: string, native: boolean, replacement?: {
    iceMode: RTCIceTransportPolicy; generation: number; previous: PeerSlot;
  }): PeerSlot | undefined {
    if (!window.RTCPeerConnection) return;
    const iceMode = replacement?.iceMode ?? (this.snapshot.relayOnly ? 'relay' : 'all');
    const generation = replacement?.generation;
    try {
      const peer = new Peer(
        { iceServers: this.iceServers, iceTransportPolicy: iceMode },
        !native && this.session.memberId < id,
        () => this.self()?.shareId ? this.capture : null,
        (signal) => this.send({ type: 'signal', to: id, toConnectionId: connectionId, signal: { ...signal, generation } }),
        () => {
          const slot = this.sourceSlot(id, connectionId);
          if (!slot || slot.peer !== peer) return;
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
          const slot = this.sourceSlot(id, connectionId);
          if (!slot || slot.peer !== peer) return;
          slot.negotiationFailed = true;
          this.update({ error: '有画面暂时无法连接。' });
        },
        native ? (channel) => this.attachInputChannel(id, connectionId, channel) : undefined,
        replacement?.previous.peer.trace.snapshot().current,
      );
      const slot: PeerSlot = {
        memberId: id, native, peer, health: new MediaHealth(), diagnostics: new ConnectionStats(), stats: null,
        connectionId, iceMode, generation, incoming: null, requested: null, sent: 'off', applying: false,
      };
      this.peers.set(connectionId, slot);
      return slot;
    } catch {
      this.update({ error: '浏览器无法启动画面连接，请检查 WebRTC 配置。' });
    }
  }

  private attachInputChannel(id: string, connectionId: string, channel: RTCDataChannel) {
    const slot = this.sourceSlot(id, connectionId);
    if (!slot?.native || channel.label !== REMOTE_INPUT_CHANNEL ||
        !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null ||
        (slot.inputChannel && slot.inputChannel.readyState !== 'closed')) {
      channel.close();
      return;
    }
    slot.inputChannel = channel;
    channel.addEventListener('message', ({ data }) => {
      const control = this.control;
      if (control && this.controlSlot(control) === slot && control.receive(channel, data)) {
        if (this.sendControlInput(id, control.target.shareId, { type: 'heartbeat' })) this.update();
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

  private controlSlot(control: ControlViewer) {
    const { target, channel } = control;
    const member = this.snapshot.members.find(({ id }) => id === target.to);
    const slot = this.sourceSlot(target.to, target.toConnectionId);
    if (this.snapshot.online && member?.online && member.shareId === target.shareId && shareConnection(member) === target.toConnectionId &&
        member.remoteControl?.sourceId === target.sourceId && member.remoteControl.status !== 'disabled' &&
        slot?.native && slot.peer.state === 'connected' && slot.inputChannel === channel && channel.readyState === 'open' &&
        slot.incoming?.shareId === target.shareId && slot.incoming.wanted !== 'off' && slot.incoming.applied !== 'off' &&
        slot.peer.remote.getVideoTracks()[0]?.readyState === 'live') return slot;
    return undefined;
  }

  requestControl(memberId: string, shareId: string) {
    const share = this.snapshot.shares.find((entry) => entry.member.id === memberId && entry.shareId === shareId);
    const slot = this.incomingSlot(memberId);
    const channel = slot?.inputChannel;
    if (this.control || !share?.controlReady || !slot || !channel || share.member.remoteControl?.status !== 'available') return false;
    if (!globalThis.crypto?.randomUUID) {
      this.update({ error: '当前环境无法安全地申请远控，请通过 HTTPS 或本机地址打开房间。' });
      return false;
    }
    const target = { to: memberId, toConnectionId: slot.connectionId, shareId,
      sourceId: share.member.remoteControl.sourceId, requestId: crypto.randomUUID() };
    if (!this.send({ type: 'control_request', ...target })) {
      this.update({ error: '房间未连接，未能发出控制请求。' });
      return false;
    }
    this.control = new ControlViewer(target, channel, performance.now());
    this.controlTimer = window.setInterval(() => {
      const control = this.control;
      if (!control) return;
      if (control.expired(performance.now())) {
        const error = control.approved ? '共享者已同意，但未收到输入授权。可重新申请。' : '控制请求已超时，可重新申请。';
        this.retireControl();
        this.update({ error });
      } else if (control.active) this.sendControlInput(memberId, shareId, { type: 'heartbeat' });
    }, 500);
    this.update({ error: '' });
    return true;
  }

  sendControlInput(memberId: string, shareId: string, event: RemoteInput) {
    const control = this.control;
    if (!control?.active || control.target.to !== memberId || control.target.shareId !== shareId) return false;
    const slot = this.controlSlot(control);
    if (!slot) {
      this.update(); // Retires control if its connection, source, or channel has changed.
      return false;
    }
    // A brief video mute does not invalidate an open input channel. Don't send new actions blindly,
    // but continue heartbeats and release keys or buttons already held by the visitor.
    const release = (event.type === 'button' || event.type === 'key') && !event.down;
    if (slot.peer.remote.getVideoTracks()[0]?.muted && event.type !== 'heartbeat' && !release) return false;
    if (control.send(event)) return true;
    this.retireControl();
    this.update({ error: '输入连接不稳定，已停止控制。' });
    return false;
  }

  endControl(memberId: string, shareId: string) {
    if (this.control?.target.to !== memberId || this.control.target.shareId !== shareId) return;
    const active = this.control.active;
    this.retireControl();
    this.update({ error: active ? '已停止远程控制。' : '已取消控制请求。' });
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
    if (this.thumbnailMode.collapsed) this.collapsedFocus = this.resolveFocusedShare(false) ?? this.collapsedFocus;
    const focusedShare = this.resolveFocusedShare();
    this.reconcileQuality(focusedShare);
    const flows: Flow[] = [];
    for (const member of this.snapshot.members) {
      const slot = this.incomingSlot(member.id);
      const incoming = slot?.incoming;
      if (!incoming || !member.shareTier) continue;
      const needsPause = incoming.wanted === 'off' && slot.requested && slot.requested.quality !== 'off';
      if (slot.peer.state !== 'connected' && !needsPause) continue;
      flows.push({ id: member.id, tier: member.shareTier, order: member.shareOrder ?? 0, wanted: incoming.wanted,
        current: incoming.applied, focused: incoming.shareId === focusedShare });
    }
    const decisions = allocateQuality(flows, this.inbound.level, DEFAULT_BUDGET.inbound, { probe: this.inbound.probe });
    for (const [id, decision] of decisions) {
      const slot = this.incomingSlot(id)!;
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

  private resolveFocusedShare(includeFullscreen = true): string | null {
    const { collapsed, selected, grid } = this.thumbnailMode;
    const shares = this.snapshot.members.filter((member) => {
      if (!member.shareId || !member.shareTier || !member.online) return false;
      if (member.id === this.session.memberId) return Boolean(this.capture && !member.nativeHost);
      const slot = this.incomingSlot(member.id);
      return Boolean(slot?.incoming && wantedQuality(member.shareTier, 0, this.preferences.get(member.shareId)) !== 'off');
    });
    if (includeFullscreen && shares.some(({ shareId }) => shareId === this.fullscreenShare)) return this.fullscreenShare;
    if (grid && !collapsed) return null;
    const available = collapsed ? shares.filter((member) => {
      const state = this.incomingSlot(member.id)?.peer.state;
      return member.id === this.session.memberId || (state !== 'failed' && state !== 'disconnected' && state !== 'closed');
    }) : shares;
    const candidates = available.length ? available : shares;
    const preferred = collapsed ? this.collapsedFocus : selected;
    return (candidates.find(({ shareId }) => shareId === preferred)
      ?? candidates.find(({ id, roomOwner }) => roomOwner && id !== this.session.memberId)
      ?? candidates.find(({ id }) => id !== this.session.memberId)
      ?? candidates[0])?.shareId ?? null;
  }

  private reconcileQuality(focusedShare: string | null) {
    const members = this.snapshot.members;
    const shareCount = members.filter(({ online, shareId, shareTier }) =>
      online && shareId && shareTier && wantedQuality(shareTier, 0, this.preferences.get(shareId)) !== 'off').length;
    for (const member of members) {
      const incoming = this.incomingSlot(member.id)?.incoming;
      if (!incoming || !member.shareTier) continue;
      const focused = incoming.shareId === focusedShare;
      incoming.wanted = this.thumbnailMode.collapsed && !focused ? 'off'
        : wantedQuality(member.shareTier, shareCount, this.preferences.get(incoming.shareId),
          focused && incoming.shareId === this.fullscreenShare, focused);
    }
  }

  setQuality(id: string, quality: WatchQuality) {
    const incoming = this.incomingSlot(id)?.incoming;
    if (!incoming) return;
    const retrying = incoming.wanted === quality && incoming.rejected;
    this.preferences.set(incoming.shareId, quality);
    this.refreshIncoming(retrying ? id : undefined);
    this.update();
  }

  retryQuality(id: string) {
    this.refreshIncoming(id);
    this.update();
  }

  setThumbnailMode(collapsed: boolean, selected: string | null, grid = false) {
    const previous = this.thumbnailMode;
    if (previous.collapsed === collapsed && previous.selected === selected && previous.grid === grid) return;
    if (collapsed && (!previous.collapsed || previous.selected !== selected)) this.collapsedFocus = selected;
    this.thumbnailMode = { collapsed, selected, grid };
    this.refreshIncoming();
    this.update();
  }

  setFullscreenShare(shareId: string | null) {
    if (this.fullscreenShare === shareId) return;
    this.fullscreenShare = shareId;
    this.refreshIncoming();
    this.update();
  }

  sendChat(text: string) {
    text = text.trim();
    return this.snapshot.online && text.length > 0 && text.length <= CHAT_TEXT_LIMIT && this.send({ type: 'chat', text });
  }

  private receiveRequest(message: Extract<ServerMessage, { type: 'subscribe' }>) {
    const slot = this.sourceSlot(message.from, message.fromConnectionId);
    const local = this.self();
    if (!slot || slot.native || local?.nativeHost || local?.shareId !== message.shareId) return;
    if (slot.outgoing?.shareId === message.shareId && slot.outgoing.requestId >= message.requestId) return;
    slot.outgoing = { shareId: message.shareId, requestId: message.requestId, quality: message.quality };
    slot.peer.trace.record(`已收到画质申请 · ${message.quality}`);
    this.refreshOutgoing();
  }

  private refreshOutgoing() {
    const local = this.self();
    if (!this.capture || !local?.shareId || local.nativeHost || !local.shareTier || this.stopped) return;
    const flows: Flow[] = [];
    for (const [connectionId, slot] of this.peers) {
      const request = slot.outgoing;
      if (slot.native || !request || request.shareId !== local.shareId ||
          (slot.peer.state !== 'connected' && request.quality !== 'off')) continue;
      flows.push({ id: connectionId, tier: local.shareTier, order: request.requestId, wanted: request.quality, current: slot.sent });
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
          const sent = this.send({ type: 'subscription', to: slot.memberId, toConnectionId: slot.connectionId, shareId: request.shareId,
            requestId: request.requestId, quality: applied, reason: applied === null ? 'unsupported' : reason });
          slot.peer.trace.record(sent ? `已回复画质申请 · ${applied ?? '应用失败'}` : '画质回复未发出 · 信令未连接');
        }
        if (slot.outgoing !== request) this.refreshOutgoing();
      });
    }
  }

  private receiveQuality(message: Extract<ServerMessage, { type: 'subscription' }>) {
    const slot = this.sourceSlot(message.from, message.fromConnectionId);
    if (slot?.incoming?.shareId !== message.shareId || slot.requested?.requestId !== message.requestId) return;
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
          return slot.health.sample(stats, performance.now(), peer.sendFrameRateLimit);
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

  private clearNativeTimer() {
    window.clearTimeout(this.nativeTimer);
    this.nativeTimer = undefined;
  }

  private finishNativeStop() {
    const self = this.self();
    if (!this.snapshot.nativeStopping || this.snapshot.nativeStatus.phase !== 'idle' || self?.nativeConnectionId || self?.nativeHost) return;
    this.clearNativeTimer();
    this.snapshot = { ...this.snapshot, nativeStopping: false };
  }

  private receiveNativeStatus(status: NativeStatus) {
    if (!this.snapshot.nativeAvailable) return;
    const decision = status.request?.requestId === this.snapshot.nativeDecision ? this.snapshot.nativeDecision : undefined;
    this.snapshot = { ...this.snapshot, nativeStatus: status, nativeDecision: decision };
    if (!this.snapshot.nativeStopping && status.phase !== 'starting') this.clearNativeTimer();
    this.finishNativeStop();
    this.update();
  }

  startNative(adminFallbackId?: string) {
    if (!this.snapshot.online || !this.snapshot.nativeAvailable || this.nativeBusy || this.admission || this.capture) return false;
    if (adminFallbackId && adminFallbackId !== this.snapshot.nativeStatus.adminFallbackId) return false;
    if (!this.send({ type: 'native_start', adminFallbackId })) return false;
    this.clearNativeTimer();
    this.nativeTimer = window.setTimeout(() => {
      if (this.snapshot.nativeStatus.phase !== 'starting') return;
      const stopping = this.stopNative();
      this.update({ error: stopping ? '本机主屏启动超时，正在停止共享。' : '本机主屏启动超时，请停止后重试。' });
    }, 30_000);
    this.update({ error: '', nativeStatus: { type: 'native_status', phase: 'starting' } });
    return true;
  }

  cancelAdminFallback(adminFallbackId: string) {
    if (this.snapshot.nativeStatus.adminFallbackId !== adminFallbackId) return;
    this.send({ type: 'native_stop' });
    this.update({ nativeStatus: NATIVE_IDLE });
  }

  stopNative() {
    if (!this.snapshot.online || !this.snapshot.nativeAvailable || !this.nativeBusy || this.snapshot.nativeStopping) return false;
    if (!this.send({ type: 'native_stop' })) return false;
    this.clearNativeTimer();
    this.nativeTimer = window.setTimeout(() => {
      this.update({ nativeStopping: false, error: '尚未确认本机主屏停止，请重试或离开房间。' });
    }, 8000);
    this.update({ error: '', nativeStopping: true });
    return true;
  }

  decideNative(requestId: string, approved: boolean) {
    const { nativeAvailable, nativeStatus, nativeStopping, nativeDecision } = this.snapshot;
    if (!nativeAvailable || nativeStatus.phase !== 'sharing' || nativeStopping || nativeStatus.request?.requestId !== requestId || nativeDecision === requestId) return false;
    if (!this.send({ type: 'native_decision', requestId, approved })) return false;
    this.update({ nativeDecision: requestId, error: '' });
    return true;
  }

  stopNativeControl() {
    return this.snapshot.nativeAvailable && !this.snapshot.nativeStopping && Boolean(this.snapshot.nativeStatus.controller) &&
      this.send({ type: 'native_stop_control' });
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
    if (stream && this.nativeBusy) throw new SharingError('请先停止本机主屏共享。');
    const previous = this.capture;
    const revision = ++this.captureRevision;
    if (stream && !this.self()?.shareId) await this.admitShare(confirmedOverflow);
    else if (!stream) this.finishAdmission(new SharingError('共享已取消。'));
    if (revision !== this.captureRevision || this.stopped) return;
    if (stream && !previous) this.approvedOverflow = confirmedOverflow;
    if (!stream) this.approvedOverflow = false;
    this.capture = stream;
    this.refreshIncoming();
    this.update();
    if (!stream) this.send({ type: 'sharing', sharing: false });
    const results = await this.syncPeers();
    if (stream && this.captureRevision === revision && !this.stopped && results.some(({ status }) => status === 'rejected')) {
      this.capture = previous?.getVideoTracks().some((track) => track.readyState === 'live') ? previous : null;
      await this.syncPeers();
      if (!this.capture) this.send({ type: 'sharing', sharing: false });
      this.refreshIncoming();
      this.update();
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
    const slot = this.incomingSlot(id);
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

  setRelayTest(id: string, relayOnly: boolean) {
    const diagnostic = this.snapshot.diagnostics.find(({ member }) => member.id === id);
    const connectionId = diagnostic?.member.connectionId;
    const slot = connectionId ? this.sourceSlot(id, connectionId) : undefined;
    if (!this.snapshot.online || !diagnostic?.canTestRoute || !slot || (relayOnly && !this.snapshot.relayConfigured)) return false;
    const iceMode = relayOnly ? 'relay' : 'all';
    if (slot.iceMode === iceMode) return true;
    // Each side uses a different parity so simultaneous switches agree on the newer connection.
    const parity = this.session.memberId < id ? 0 : 1;
    let generation = (slot.generation ?? 0) + 1;
    if (generation % 2 !== parity) generation++;
    return this.replaceBrowserPeer(slot, iceMode, generation, true);
  }

  private replaceBrowserPeer(previous: PeerSlot, iceMode: RTCIceTransportPolicy, generation: number, announce = false) {
    const { memberId, connectionId, incoming } = previous;
    const next = this.createPeer(memberId, connectionId, false, { iceMode, generation, previous });
    if (!next) return false;
    if (announce && !this.send({ type: 'signal', to: memberId, toConnectionId: connectionId, signal: { kind: 'reset', generation } })) {
      this.peers.set(connectionId, previous);
      next.peer.close();
      return false;
    }
    previous.peer.close();
    if (incoming) next.incoming = { shareId: incoming.shareId, wanted: incoming.wanted, applied: 'off', pending: false, rejected: false };
    next.peer.trace.record(announce ? (iceMode === 'relay' ? '重新建立媒体连接 · 仅 TURN 中继' : '重新建立媒体连接 · 直连优先') : '对端请求重新建立媒体连接');
    this.update();
    return true;
  }

  restartMedia(id: string) {
    const browserId = this.snapshot.members.find((member) => member.id === id)?.connectionId;
    const slot = this.incomingSlot(id) ?? (browserId ? this.peers.get(browserId) : undefined);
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
    if (this.stopped) return;
    this.retireControl();
    if (this.snapshot.nativeAvailable && this.nativeBusy && !this.snapshot.nativeStopping) this.send({ type: 'native_stop' });
    if (leave) this.send({ type: 'leave' });
    this.stopped = true;
    this.finishAdmission(new SharingError('已离开房间。'));
    this.clearNativeTimer();
    window.clearTimeout(this.timer);
    window.clearInterval(this.sampler);
    this.socket?.close();
    this.closePeers();
  }
}

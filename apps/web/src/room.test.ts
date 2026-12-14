import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_INPUT_CHANNEL } from '@multi-live/protocol';
import type { ClientMessage, Member, ServerMessage } from '@multi-live/protocol';
import { emptyRoom, Room } from './room';

class Socket {
  static OPEN = 1;
  readyState = Socket.OPEN;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: ClientMessage[] = [];
  constructor() { sockets.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  emit(message: ServerMessage) { this.onmessage?.({ data: JSON.stringify(message) }); }
  close() {}
}

class Stream {
  tracks: MediaStreamTrack[] = [];
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(({ kind }) => kind === 'video'); }
  addTrack(track: MediaStreamTrack) { this.tracks.push(track); }
  removeTrack(track: MediaStreamTrack) { this.tracks = this.tracks.filter((entry) => entry !== track); }
}

class PeerConnection {
  connectionState = 'new';
  signalingState = 'stable';
  remoteDescription?: RTCSessionDescriptionInit;
  localDescription?: RTCSessionDescriptionInit;
  onconnectionstatechange?: () => void;
  ontrack?: (event: { track: unknown }) => void;
  ondatachannel?: (event: { channel: unknown }) => void;
  closed = false;
  constructor(readonly configuration: RTCConfiguration = {}) { connections.push(this); }
  addTransceiver() {}
  getTransceivers() { return []; }
  getSenders() { return []; }
  async setRemoteDescription(description: RTCSessionDescriptionInit) { this.remoteDescription = description; }
  async setLocalDescription() { this.localDescription = { type: 'answer', sdp: 'answer' }; }
  markConnected() { this.connectionState = 'connected'; this.onconnectionstatechange?.(); }
  close() { this.closed = true; this.connectionState = 'closed'; }
}

class Channel extends EventTarget {
  label = REMOTE_INPUT_CHANNEL;
  ordered = true;
  maxRetransmits = null;
  maxPacketLifeTime = null;
  readyState = 'open';
  bufferedAmount = 0;
  sent: unknown[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  grant(requestId: string) {
    this.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ type: 'grant', requestId, grant: '4fa12963-496e-42f2-b845-7345124bf4f7' }),
    }));
  }
  close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
}

const page = new URL('http://127.0.0.1:5173/');
const session = { roomId: 'room', memberId: 'z', sessionToken: 'session' };
const self = { id: 'z', name: '你', online: true, sharing: false, shareId: null, shareTier: null, shareOrder: null, connectionId: 'self-browser' } satisfies Member;
const browser: Member = { ...self, id: 'b', name: '来访者', connectionId: 'browser', sharing: true, shareTier: 'standard', shareId: 'browser-share' };
const host: Member = { ...self, id: 'a', name: '共享者', connectionId: 'host-browser', nativeConnectionId: 'host-native', nativeHost: true,
  sharing: true, shareTier: 'standard', shareId: 'host-share', remoteControl: { sourceId: 'screen', status: 'available' } };
const sockets: Socket[] = [];
const connections: PeerConnection[] = [];
let room: Room;
let snapshot: typeof emptyRoom;

function connect(members: Member[], nativeAvailable?: true, iceServers: { urls: string | string[]; username?: string; credential?: string }[] = []) {
  room = new Room(session, (value) => { snapshot = value; }, () => {});
  room.connect();
  const socket = sockets[0];
  socket.onopen?.();
  socket.emit({ type: 'welcome', members, version: 1, iceServers, chat: [], nativeAvailable });
  return socket;
}

function offer(socket: Socket, member: Member, connectionId: string) {
  socket.emit({ type: 'signal', from: member.id, fromConnectionId: connectionId,
    signal: { kind: 'description', description: { type: 'offer', sdp: connectionId } } });
}

beforeEach(() => {
  sockets.length = 0;
  connections.length = 0;
  snapshot = emptyRoom;
  vi.stubGlobal('location', page);
  vi.stubGlobal('window', {
    location: page, RTCPeerConnection: PeerConnection,
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
    setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args),
    clearInterval: (...args: Parameters<typeof clearInterval>) => clearInterval(...args),
  });
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('RTCPeerConnection', PeerConnection);
  vi.stubGlobal('MediaStream', Stream);
});

afterEach(() => {
  room?.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('room native browser routing', () => {
  it('pauses non-focused remote shares while collapsed and restores saved quality preferences on expand', async () => {
    const other: Member = { ...browser, id: 'c', name: '另一路共享', connectionId: 'other-browser', shareId: 'other-share' };
    const socket = connect([self, browser, other]);
    offer(socket, browser, browser.connectionId!);
    offer(socket, other, other.connectionId!);
    await vi.waitFor(() => expect(socket.sent.filter(({ type }) => type === 'signal')).toHaveLength(2));
    for (const connection of connections) connection.markConnected();
    const initial = socket.sent.filter((entry) => entry.type === 'subscribe');
    expect(initial).toHaveLength(2);

    room.setThumbnailMode(false, browser.shareId!);
    expect(snapshot.shares.find(({ member }) => member.id === browser.id)?.wanted).toBe('hd');
    expect(snapshot.shares.find(({ member }) => member.id === other.id)?.wanted).toBe('preview');
    const focusedRequest = socket.sent.filter((entry) => entry.type === 'subscribe' && entry.to === browser.id).at(-1)!;
    expect(focusedRequest).toHaveProperty('type', 'subscribe');
    if (focusedRequest.type !== 'subscribe') throw new Error('Missing focus subscription');
    socket.emit({ type: 'subscription', from: browser.id, fromConnectionId: browser.connectionId!, shareId: browser.shareId!,
      requestId: focusedRequest.requestId, quality: 'hd' });

    const backgroundRequest = initial.find(({ to }) => to === other.id)!;
    socket.emit({ type: 'subscription', from: other.id, fromConnectionId: other.connectionId!, shareId: other.shareId!,
      requestId: backgroundRequest.requestId, quality: 'preview' });
    room.setThumbnailMode(true, browser.shareId!);
    const paused = socket.sent.at(-1);
    if (paused?.type !== 'subscribe') throw new Error('Missing pause subscription');
    expect(paused).toMatchObject({ to: other.id, shareId: other.shareId, quality: 'off' });
    expect(snapshot.shares.find(({ member }) => member.id === browser.id)?.wanted).toBe('hd');
    expect(socket.sent.filter((entry) => entry.type === 'subscribe' && entry.to === browser.id).at(-1)).toEqual(focusedRequest);

    room.setThumbnailMode(false, browser.shareId!);
    const resumed = socket.sent.at(-1);
    if (resumed?.type !== 'subscribe') throw new Error('Missing resume subscription');
    expect(resumed).toMatchObject({ to: other.id, shareId: other.shareId, quality: 'preview' });
    socket.emit({ type: 'subscription', from: other.id, fromConnectionId: other.connectionId!, shareId: other.shareId!,
      requestId: paused.requestId, quality: 'off' });
    expect(snapshot.shares.find(({ member }) => member.id === other.id)).toMatchObject({ applied: 'preview', pending: true });
    socket.emit({ type: 'subscription', from: other.id, fromConnectionId: other.connectionId!, shareId: other.shareId!,
      requestId: resumed.requestId, quality: 'preview' });
    expect(snapshot.shares.find(({ member }) => member.id === other.id)?.applied).toBe('preview');
    expect(snapshot.shares.find(({ member }) => member.id === browser.id)?.wanted).toBe('hd');
  });

  it('moves the collapsed focus when its remote share ends', async () => {
    const other: Member = { ...browser, id: 'c', name: '另一路共享', connectionId: 'other-browser', shareId: 'other-share' };
    const socket = connect([self, browser, other]);
    offer(socket, browser, browser.connectionId!);
    offer(socket, other, other.connectionId!);
    await vi.waitFor(() => expect(socket.sent.filter(({ type }) => type === 'signal')).toHaveLength(2));
    for (const connection of connections) connection.markConnected();
    room.setThumbnailMode(true, browser.shareId!);
    expect(socket.sent.at(-1)).toMatchObject({ to: other.id, quality: 'off' });
    socket.emit({ type: 'members', version: 2, members: [self, other] });
    expect(socket.sent.at(-1)).toMatchObject({ type: 'subscribe', to: other.id, shareId: other.shareId, quality: 'hd' });
    expect(snapshot.shares.find(({ member }) => member.id === other.id)?.wanted).toBe('hd');
  });

  it('keeps the existing collapsed focus on new shares and returns to it after fullscreen', async () => {
    const owner: Member = { ...host, roomOwner: true };
    const socket = connect([self, browser]);
    connections[0].markConnected();
    room.setThumbnailMode(true, null);
    expect(snapshot.focusedShare).toBe(browser.shareId);
    socket.emit({ type: 'members', version: 2, members: [self, browser, owner] });
    connections[1].markConnected();
    expect(snapshot.focusedShare).toBe(browser.shareId);
    expect(socket.sent.some((message) => message.type === 'subscribe' && message.to === owner.id)).toBe(false);
    room.setFullscreenShare(owner.shareId);
    expect(snapshot.focusedShare).toBe(owner.shareId);
    expect(socket.sent).toContainEqual(expect.objectContaining({ type: 'subscribe', to: owner.id, quality: 'ultra' }));
    room.setFullscreenShare(null);
    expect(snapshot.focusedShare).toBe(browser.shareId);
    expect(socket.sent).toContainEqual(expect.objectContaining({ type: 'subscribe', to: owner.id, quality: 'off' }));
    room.setThumbnailMode(false, null);
    expect(snapshot.focusedShare).toBe(owner.shareId);
    room.setThumbnailMode(false, null, true);
    expect(snapshot.focusedShare).toBeNull();
  });

  it('disables relay-only test when the room has no TURN server', () => {
    connect([self, browser]);
    const connection = connections[0];
    expect(room.setRelayTest(browser.id, true)).toBe(false);
    expect(connection.configuration.iceTransportPolicy).toBe('all');
    expect(connections).toHaveLength(1);
    expect(connection.closed).toBe(false);
  });

  it('replaces both ICE generations without changing another member’s connection', async () => {
    const other = { ...browser, id: 'c', connectionId: 'other-browser', shareId: 'other-share' };
    const socket = connect([self, browser, other], undefined, [{ urls: 'turn:relay.example:3478', username: 'temporary', credential: 'temporary' }]);
    const [direct, unrelated] = connections;
    direct.markConnected();
    room.setQuality(browser.id, 'ultra');
    expect(room.setRelayTest(browser.id, true)).toBe(true);
    const relay = connections[2];
    expect(direct.closed).toBe(true);
    expect(unrelated.closed).toBe(false);
    expect(relay.configuration.iceTransportPolicy).toBe('relay');
    expect(snapshot.diagnostics.find(({ member }) => member.id === browser.id)).toMatchObject({
      iceMode: 'relay', stats: null, receiving: { wanted: 'ultra', applied: 'off' },
    });
    expect(socket.sent.at(-1)).toMatchObject({ type: 'signal', to: browser.id, signal: { kind: 'reset', generation: 1 } });

    offer(socket, browser, 'browser');
    await Promise.resolve();
    expect(relay.remoteDescription).toBeUndefined();
    const from = { from: browser.id, fromConnectionId: browser.connectionId! };
    socket.emit({ type: 'signal', ...from, signal: { kind: 'reset', generation: 2 } });
    const simultaneous = connections[3];
    expect(relay.closed).toBe(true);
    expect(simultaneous.configuration.iceTransportPolicy).toBe('relay');
    socket.emit({ type: 'signal', ...from, signal: { kind: 'reset', generation: 1 } });
    expect(connections).toHaveLength(4);
    socket.emit({ type: 'signal', ...from, signal: { kind: 'description', generation: 2, description: { type: 'offer', sdp: 'new offer' } } });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ signal: { kind: 'description', generation: 2, description: { type: 'answer' } } }));
    simultaneous.markConnected();
    expect(socket.sent.at(-1)).toMatchObject({ type: 'subscribe', to: browser.id, quality: 'ultra' });

    expect(room.setRelayTest(browser.id, false)).toBe(true);
    expect(simultaneous.closed).toBe(true);
    expect(connections[4].configuration.iceTransportPolicy).toBe('all');
    expect(snapshot.diagnostics.find(({ member }) => member.id === browser.id)?.iceMode).toBe('all');
    expect(socket.sent.at(-1)).toMatchObject({ type: 'signal', to: browser.id, signal: { kind: 'reset', generation: 3 } });
  });

  it('keeps browser and native signaling separate for one member, including subscriptions', async () => {
    const socket = connect([{ ...self, sharing: true, shareId: 'my-browser-share', shareTier: 'standard' }, host]);
    offer(socket, host, 'host-browser');
    offer(socket, host, 'host-native');
    offer(socket, host, 'stale');
    await vi.waitFor(() => expect(socket.sent.filter(({ type }) => type === 'signal')).toHaveLength(2));
    expect(connections).toHaveLength(2);
    for (const connection of connections) connection.markConnected();
    expect(socket.sent.filter(({ type }) => type === 'subscribe')).toEqual([
      expect.objectContaining({ to: host.id, toConnectionId: 'host-native', shareId: 'host-share' }),
    ]);
    expect(socket.sent.filter((entry) => entry.type === 'signal').map((entry) => entry.toConnectionId).sort()).toEqual(['host-browser', 'host-native']);
    await room.setCapture(new Stream() as unknown as MediaStream);
    for (const [connection, requestId] of [['host-browser', 1], ['host-native', 2]] as const) {
      socket.emit({ type: 'subscribe', from: host.id, fromConnectionId: connection, shareId: 'my-browser-share', requestId, quality: 'off' });
    }
    await vi.waitFor(() => expect(socket.sent.filter((entry) => entry.type === 'subscription')).toEqual([
      expect.objectContaining({ to: host.id, toConnectionId: 'host-browser', shareId: 'my-browser-share', requestId: 1 }),
    ]));
  });

  it('watches another browser while sharing its own native source without subscribing to itself', async () => {
    const socket = connect([{ ...host, id: self.id, connectionId: self.connectionId }, browser], true);
    offer(socket, browser, 'browser');
    await vi.waitFor(() => expect(socket.sent.some(({ type }) => type === 'signal')).toBe(true));
    expect(connections).toHaveLength(1);
    connections[0].markConnected();
    expect(snapshot.shares.map(({ member }) => member.id)).toEqual([browser.id]);
    expect(socket.sent.filter(({ type }) => type === 'subscribe')).toEqual([expect.objectContaining({ toConnectionId: 'browser' })]);
  });

  it('separates signaling approval from exact-channel grant and retains pending control across track mute', () => {
    const socket = connect([self, host]);
    const peer = connections[0];
    const channel = new Channel();
    const track = Object.assign(new EventTarget(), { muted: false, kind: 'video', readyState: 'live' });
    peer.ontrack?.({ track });
    peer.ondatachannel?.({ channel });
    peer.markConnected();
    const subscription = socket.sent.find((entry) => entry.type === 'subscribe')!;
    socket.emit({ type: 'subscription', from: host.id, fromConnectionId: 'host-native', shareId: 'host-share', requestId: subscription.requestId, quality: 'preview' });
    expect(room.requestControl(host.id, 'host-share')).toBe(true);
    const request = socket.sent.find((entry) => entry.type === 'control_request')!;
    const range = { from: host.id, shareId: request.shareId, sourceId: request.sourceId, requestId: request.requestId };
    track.muted = true;
    track.dispatchEvent(new Event('mute'));
    expect(snapshot.shares[0].controlPhase).toBe('pending');
    socket.emit({ type: 'control_result', fromConnectionId: 'host-browser', ...range, status: 'allowed' });
    expect(snapshot.shares[0].controlPhase).toBe('pending');
    socket.emit({ type: 'control_result', fromConnectionId: 'host-native', ...range, status: 'allowed' });
    expect(snapshot.shares[0].controlPhase).toBe('approved');
    expect(room.sendControlInput(host.id, 'host-share', { type: 'key', code: 'KeyA', down: true })).toBe(false);
    channel.grant('stale');
    expect(channel.sent).toHaveLength(0);
    channel.grant(request.requestId);
    expect(snapshot.shares[0].controlPhase).toBe('active');
    expect(room.sendControlInput(host.id, 'host-share', { type: 'key', code: 'KeyA', down: true })).toBe(false);
    track.muted = false;
    track.dispatchEvent(new Event('unmute'));
    expect(room.sendControlInput(host.id, 'host-share', { type: 'key', code: 'KeyA', down: true })).toBe(true);
    channel.close();
    expect(snapshot.shares[0].controlPhase).toBeUndefined();
    expect(snapshot.error).toContain('停止控制');
    channel.grant(request.requestId);
    expect(channel.sent).toHaveLength(2);
  });

  it('times out signaling-only approval from a legacy native host and rejects a delayed grant', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const legacy = { ...host, nativeConnectionId: undefined };
    const socket = connect([self, legacy]);
    const peer = connections[0];
    const channel = new Channel();
    peer.ontrack?.({ track: Object.assign(new EventTarget(), { muted: false, kind: 'video', readyState: 'live' }) });
    peer.ondatachannel?.({ channel });
    peer.markConnected();
    const subscription = socket.sent.find((entry) => entry.type === 'subscribe')!;
    expect(subscription.toConnectionId).toBe(legacy.connectionId);
    const source = { from: host.id, fromConnectionId: legacy.connectionId! };
    socket.emit({ type: 'subscription', ...source, shareId: subscription.shareId, requestId: subscription.requestId, quality: 'preview' });
    expect(room.requestControl(host.id, 'host-share')).toBe(true);
    const request = socket.sent.find((entry) => entry.type === 'control_request')!;
    socket.emit({ type: 'control_result', ...source, shareId: request.shareId, sourceId: request.sourceId,
      requestId: request.requestId, status: 'allowed' });
    vi.advanceTimersByTime(30_000);
    expect(snapshot.shares[0].controlPhase).toBeUndefined();
    expect(snapshot.error).toContain('未收到输入授权');
    expect(socket.sent.at(-1)).toMatchObject({ type: 'control_cancel', requestId: request.requestId });
    channel.grant(request.requestId);
    expect(channel.sent).toEqual([]);
  });

  it('only sends current owner decisions and does not allow capture while stopping native share', async () => {
    const socket = connect([self], true);
    expect(room.startNative()).toBe(true);
    expect(room.startNative()).toBe(false);
    socket.emit({ type: 'native_status', phase: 'sharing', request: { requestId: 'current', name: '访客' } });
    expect(room.decideNative('old', true)).toBe(false);
    expect(room.decideNative('current', false)).toBe(true);
    expect(room.decideNative('current', true)).toBe(false);
    expect(room.stopNative()).toBe(true);
    socket.emit({ type: 'members', version: 2, members: [{ ...host, id: self.id, connectionId: self.connectionId }] });
    socket.emit({ type: 'native_status', phase: 'idle' });
    expect(room.nativeBusy).toBe(true);
    await expect(room.setCapture(new Stream() as unknown as MediaStream)).rejects.toThrow('先停止本机主屏');
    socket.emit({ type: 'members', version: 3, members: [self] });
    expect(room.nativeBusy).toBe(false);
    expect(socket.sent.map(({ type }) => type)).toEqual(['hello', 'native_start', 'native_decision', 'native_stop']);
  });
});

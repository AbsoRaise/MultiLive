import { z } from 'zod';

const id = z.string().uuid();
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const name = z.string().trim().min(1).max(32);
const iceUrl = z.string().trim().min(1).max(512).regex(/^(stun|stuns|turn|turns):(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?(\?transport=(udp|tcp))?$/i).refine((value) => !value.toLowerCase().includes('?transport=') || /^(turn|turns):/i.test(value));
export const createBody = z.object({
  name,
  stunUrls: z.array(iceUrl).max(4).default([]),
  turnUrls: z.array(iceUrl).max(4).default([]),
  turnSecret: z.string().min(1).max(512).optional(),
}).refine(({ stunUrls, turnUrls }) => stunUrls.every((url) => url.startsWith('stun:') || url.startsWith('stuns:')) &&
  turnUrls.every((url) => url.startsWith('turn:') || url.startsWith('turns:')))
  .refine(({ turnUrls, turnSecret }) => turnUrls.length === 0 || Boolean(turnSecret), { message: 'TURN_SECRET is required for room TURN URLs.' });
export const joinBody = z.object({ name, inviteToken: token, nativeHost: z.literal(true).optional() });

const description = z.object({ type: z.enum(['offer', 'answer']), sdp: z.string().min(1).max(96_000) });
const candidate = z.object({
  candidate: z.string().max(6_000),
  sdpMid: z.string().max(128).nullable().optional(),
  sdpMLineIndex: z.int().min(0).max(128).nullable().optional(),
  usernameFragment: z.string().max(256).nullable().optional(),
});
const generation = z.int().positive();
const signal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('description'), description, generation: generation.optional() }),
  z.object({ kind: z.literal('candidate'), candidate, generation: generation.optional() }),
  z.object({ kind: z.literal('reset'), generation }),
]);

const quality = z.enum(['off', 'preview-low', 'preview', 'hd-low', 'hd', 'ultra']);
const qualityReason = z.enum(['pressure', 'budget', 'unsupported']);
const target = { to: id, toConnectionId: id };
const subscription = { ...target, shareId: id, requestId: z.int().positive() };
const controlRange = { shareId: id, sourceId: id, requestId: id };
const controlStatus = z.enum(['disabled', 'available', 'busy']);
const controlResult = z.enum(['allowed', 'denied', 'ended', 'unavailable']);
export const REMOTE_INPUT_CHANNEL = 'multilive-input-v1';
export type ControlRange = z.infer<z.ZodObject<typeof controlRange>>;
export type ControlStatus = z.infer<typeof controlStatus>;
export type ControlResult = z.infer<typeof controlResult>;
export type RemoteControl = { sourceId: string; status: ControlStatus };

export const CHAT_TEXT_LIMIT = 500;
export const CHAT_HISTORY_LIMIT = 50;
export const chatText = z.string().trim().min(1).max(CHAT_TEXT_LIMIT);

export const clientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chat'), text: chatText }),
  z.object({ type: z.literal('hello'), roomId: id, sessionToken: token, localAccess: token.optional() }),
  z.object({ type: z.literal('native_hello'), roomId: id, sessionToken: token }),
  z.object({ type: z.literal('native_start'), adminFallbackId: id.optional() }),
  z.object({ type: z.literal('native_stop') }),
  z.object({ type: z.literal('native_stop_control') }),
  z.object({ type: z.literal('native_decision'), requestId: id, approved: z.boolean() }),
  z.object({ type: z.literal('operator_pending'), ...target, ...controlRange }),
  z.object({ type: z.literal('signal'), ...target, signal }),
  z.object({ type: z.literal('sharing'), sharing: z.boolean(), confirmedOverflow: z.boolean().optional() }),
  z.object({ type: z.literal('subscribe'), ...subscription, quality }),
  z.object({ type: z.literal('subscription'), ...subscription, quality: quality.nullable(), reason: qualityReason.optional() }),
  z.object({ type: z.literal('control_state'), shareId: id, sourceId: id, status: controlStatus }),
  z.object({ type: z.literal('control_request'), ...target, ...controlRange }),
  z.object({ type: z.literal('control_cancel'), ...target, ...controlRange }),
  z.object({ type: z.literal('control_result'), ...target, ...controlRange, status: controlResult.exclude(['unavailable']) }),
  z.object({ type: z.literal('leave') }),
]);

export type ClientMessage = z.infer<typeof clientMessage>;
export type Quality = z.infer<typeof quality>;
export type QualityReason = z.infer<typeof qualityReason>;
export type ShareTier = 'standard' | 'overflow';
export type Signal = z.infer<typeof signal>;
export type Session = { roomId: string; memberId: string; sessionToken: string; inviteToken?: string };
export type Member = { id: string; name: string; online: boolean; sharing: boolean; shareId: string | null; shareTier: ShareTier | null; shareOrder: number | null; connectionId: string | null; nativeHost?: true; nativeConnectionId?: string; remoteControl?: RemoteControl };
export type NativeStatus = { type: 'native_status'; phase: 'idle' | 'starting' | 'sharing'; request?: { requestId: string; name: string }; controller?: string; error?: string; adminFallbackId?: string; administrator?: true };
export type LocalAccess = { accessToken: string; publicOrigin: string };
export type IceServer = { urls: string | string[]; username?: string; credential?: string };
type Source = { from: string; fromConnectionId: string };
type Subscription = Source & { shareId: string; requestId: number };
export type ChatMessage = { id: string; author: { id: string; name: string }; text: string; sentAt: number };
export type ServerMessage =
  | { type: 'welcome'; version: number; members: Member[]; iceServers: IceServer[]; chat: ChatMessage[]; tunnelMinutes?: number; nativeAvailable?: true }
  | NativeStatus
  | { type: 'operator_decision'; requestId: string; approved: boolean }
  | { type: 'operator_stop' }
  | { type: 'tunnel_expiring'; minutes: number }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'chat_error'; message: string }
  | { type: 'members'; version: number; members: Member[] }
  | ({ type: 'control_request' } & Source & ControlRange)
  | ({ type: 'control_cancel' } & Source & ControlRange)
  | ({ type: 'control_result'; status: ControlResult } & Source & ControlRange)
  | ({ type: 'signal'; signal: Signal } & Source)
  | ({ type: 'subscribe'; quality: Quality } & Subscription)
  | ({ type: 'subscription'; quality: Quality | null; reason?: QualityReason } & Subscription)
  | { type: 'error'; code: string; message: string };

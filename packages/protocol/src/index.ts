import { z } from 'zod';

const id = z.string().uuid();
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const name = z.string().trim().min(1).max(32);
export const createBody = z.object({ name });
export const joinBody = z.object({ name, inviteToken: token });

const description = z.object({ type: z.enum(['offer', 'answer']), sdp: z.string().min(1).max(96_000) });
const candidate = z.object({
  candidate: z.string().max(6_000),
  sdpMid: z.string().max(128).nullable().optional(),
  sdpMLineIndex: z.int().min(0).max(128).nullable().optional(),
  usernameFragment: z.string().max(256).nullable().optional(),
});
const signal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('description'), description }),
  z.object({ kind: z.literal('candidate'), candidate }),
]);

const quality = z.enum(['off', 'preview-low', 'preview', 'hd-low', 'hd']);
const qualityReason = z.enum(['pressure', 'budget', 'unsupported']);
const target = { to: id, toConnectionId: id };
const subscription = { ...target, shareId: id, requestId: z.int().positive() };

export const CHAT_TEXT_LIMIT = 500;
export const CHAT_HISTORY_LIMIT = 50;
export const chatText = z.string().trim().min(1).max(CHAT_TEXT_LIMIT);

export const clientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chat'), text: chatText }),
  z.object({ type: z.literal('hello'), roomId: id, sessionToken: token }),
  z.object({ type: z.literal('signal'), ...target, signal }),
  z.object({ type: z.literal('sharing'), sharing: z.boolean(), confirmedOverflow: z.boolean().optional() }),
  z.object({ type: z.literal('subscribe'), ...subscription, quality }),
  z.object({ type: z.literal('subscription'), ...subscription, quality: quality.nullable(), reason: qualityReason.optional() }),
  z.object({ type: z.literal('leave') }),
]);

export type ClientMessage = z.infer<typeof clientMessage>;
export type Quality = z.infer<typeof quality>;
export type QualityReason = z.infer<typeof qualityReason>;
export type ShareTier = 'standard' | 'overflow';
export type Signal = z.infer<typeof signal>;
export type Session = { roomId: string; memberId: string; sessionToken: string; inviteToken?: string };
export type Member = { id: string; name: string; online: boolean; sharing: boolean; shareId: string | null; shareTier: ShareTier | null; shareOrder: number | null; connectionId: string | null };
export type IceServer = { urls: string | string[]; username?: string; credential?: string };
type Source = { from: string; fromConnectionId: string };
type Subscription = Source & { shareId: string; requestId: number };
export type ChatMessage = { id: string; author: { id: string; name: string }; text: string; sentAt: number };
export type ServerMessage =
  | { type: 'welcome'; version: number; members: Member[]; iceServers: IceServer[]; chat: ChatMessage[]; tunnelMinutes?: number }
  | { type: 'tunnel_expiring'; minutes: number }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'chat_error'; message: string }
  | { type: 'members'; version: number; members: Member[] }
  | ({ type: 'signal'; signal: Signal } & Source)
  | ({ type: 'subscribe'; quality: Quality } & Subscription)
  | ({ type: 'subscription'; quality: Quality | null; reason?: QualityReason } & Subscription)
  | { type: 'error'; code: string; message: string };

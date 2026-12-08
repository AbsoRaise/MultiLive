import { useState } from 'react';
import type { Session } from '@multi-live/protocol';
import type { LocalAccessState } from './features/room/local-access';
import { forgetSession, hasIncomingInvite, readSession } from './features/room/session';
import { LobbyPage } from './pages/LobbyPage';
import { RoomPage } from './pages/RoomPage';

export function App({ localAccess }: { localAccess: LocalAccessState }) {
  const [session, setSession] = useState<Session | null>(() => hasIncomingInvite() ? null : readSession());
  if (!session) return <LobbyPage onEnter={setSession} localAccess={localAccess}/>;
  return <RoomPage session={session} localAccess={localAccess} onLeave={() => {
    forgetSession();
    setSession(null);
  }}/>;
}

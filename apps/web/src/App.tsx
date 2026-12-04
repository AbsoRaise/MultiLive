import { useState } from 'react';
import type { Session } from '@multi-live/protocol';
import { forgetSession, hasIncomingInvite, readSession } from './features/room/session';
import { LobbyPage } from './pages/LobbyPage';
import { RoomPage } from './pages/RoomPage';

export function App() {
  const [session, setSession] = useState<Session | null>(() => hasIncomingInvite() ? null : readSession());
  if (!session) return <LobbyPage onEnter={setSession}/>;
  return <RoomPage session={session} onLeave={() => {
    forgetSession();
    setSession(null);
  }}/>;
}

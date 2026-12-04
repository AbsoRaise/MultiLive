import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import concurrently from 'concurrently';
import { startLoopbackTurn } from './loopback.mjs';

const secret = randomBytes(32).toString('hex');
const turn = await startLoopbackTurn(secret);
const flag = new URL('./.loss-active', import.meta.url);
const lossWatcher = setInterval(() => turn.setMediaLoss(existsSync(flag)), 100).unref();
console.log(`Loopback TURN listening on ${turn.url}`);
const { result } = concurrently([{
  // Run the current bundle on one loopback origin; no Vite dev lock or API proxy.
  command: 'npm run build -w @multi-live/web && npm start',
  name: 'app',
  env: { HOST: '127.0.0.1', API_PORT: process.env.PLAYWRIGHT_RELAY_PORT || '5173', STUN_URLS: '', TURN_URLS: turn.url, TURN_SECRET: secret },
}]);
try { await result; }
catch { process.exitCode = 1; }
finally { clearInterval(lossWatcher); turn.close(); }

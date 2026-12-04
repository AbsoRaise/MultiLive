import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readConfig } from '#config';
import { buildServer } from '#server';

const development = process.argv.includes('--dev');
const config = readConfig(process.env, development);
const webDist = new URL('../../web/dist/', import.meta.url);
if (!development && !statSync(new URL('index.html', webDist), { throwIfNoEntry: false })?.isFile()) {
  throw new Error('Frontend build is missing. Run npm run build before starting the server.');
}

const { app } = await buildServer(config, development ? undefined : fileURLToPath(webDist));
const address = await app.listen({ host: config.host, port: config.port });
console.log(`Multi-live server listening at ${address}`);

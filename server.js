import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicApp } from './src/public-app.js';
import { createAdminApp } from './src/admin-app.js';
import { findLocationByToken } from './src/db.js';
import * as live from './src/live.js';
import { startCalendarSync } from './src/calendar.js';

const root = path.dirname(fileURLToPath(import.meta.url));

const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 3000);
const PUBLIC_HOST = process.env.PUBLIC_HOST || '0.0.0.0';
const ADMIN_PORT = Number(process.env.ADMIN_PORT || 3001);
const ADMIN_HOST = process.env.ADMIN_HOST || '127.0.0.1';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PUBLIC_PORT}`).replace(/\/+$/, '');

// Express "trust proxy": leave unset when the public server faces the internet directly.
// Behind a reverse proxy, set it (e.g. "loopback" or "1") so the real client IP is logged.
function parseTrustProxy(value) {
  if (!value || value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

if (!existsSync(path.join(root, 'static', 'app.css'))) {
  console.warn('static/app.css is missing; run `npm run build` to build the styles.');
}

const publicServer = createPublicApp({ root, trustProxy: parseTrustProxy(process.env.TRUST_PROXY) })
  .listen(PUBLIC_PORT, PUBLIC_HOST, () => {
    console.log(`Check-in server (public) listening on http://${PUBLIC_HOST}:${PUBLIC_PORT}`);
  });

const adminServer = createAdminApp({ root, publicBaseUrl: PUBLIC_BASE_URL })
  .listen(ADMIN_PORT, ADMIN_HOST, () => {
    console.log(`Admin server (private) listening on http://${ADMIN_HOST}:${ADMIN_PORT}`);
  });

// Live-update WebSockets: /c/<secret>/live for a check-in page, /api/live for the admin.
live.attach(publicServer, (req) => {
  const token = /^\/c\/([^/?]+)\/live(?:\?|$)/.exec(req.url)?.[1];
  return (token && findLocationByToken(token)?.id) || undefined;
});
live.attach(adminServer, (req) => (req.url === '/api/live' ? null : undefined));

startCalendarSync();

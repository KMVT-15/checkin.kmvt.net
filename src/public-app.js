// The internet-facing server: only serves the check-in page for valid secret location URLs.
import express from 'express';
import path from 'node:path';
import * as db from './db.js';
import * as live from './live.js';

// Wrong-PIN lockout, per IP. Kept in memory, so it resets when the server restarts.
const MAX_FAILS = 10;
const WINDOW_MS = 15 * 60 * 1000;
const fails = new Map(); // ip -> { count, first }

function currentFails(ip) {
  const entry = fails.get(ip);
  if (entry && Date.now() - entry.first > WINDOW_MS) {
    fails.delete(ip);
    return undefined;
  }
  return entry;
}

const isLockedOut = (ip) => (currentFails(ip)?.count ?? 0) >= MAX_FAILS;

// Returns true on the attempt that triggers the lockout.
function recordFail(ip) {
  let entry = currentFails(ip);
  if (!entry) fails.set(ip, (entry = { count: 0, first: Date.now() }));
  entry.count++;
  return entry.count === MAX_FAILS;
}

setInterval(() => { for (const ip of fails.keys()) currentFails(ip); }, WINDOW_MS).unref();

function clientIp(req) {
  return (req.ip || '').replace(/^::ffff:/, '') || null;
}

const userAgentOf = (req) => (req.get('user-agent') || '').slice(0, 300);

function notFound(req, res) {
  res.status(404).type('text/plain').send('Not found');
}

export function createPublicApp({ root, trustProxy }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);

  app.use((req, res, next) => {
    res.set({
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cache-Control': 'no-store',
    });
    next();
  });

  app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
  app.use('/assets', express.static(path.join(root, 'static')));

  // Resolve the secret token to a location, or 404 without saying why.
  app.use('/c/:token', (req, res, next) => {
    req.location = db.findLocationByToken(req.params.token);
    if (!req.location) return notFound(req, res);
    next();
  });

  app.get('/c/:token', (req, res) => res.sendFile(path.join(root, 'public', 'checkin.html')));

  // The location's name and who is checked in there (first names only).
  app.get('/c/:token/state', (req, res) => {
    res.json({ name: req.location.name, here: db.hereAt(req.location.id) });
  });

  app.post('/c/:token/check-in', express.json({ limit: '1kb' }), (req, res) => {
    const location = req.location;
    const ip = clientIp(req);
    const userAgent = userAgentOf(req);

    if (isLockedOut(ip)) {
      return res.status(429).json({ error: 'Too many wrong PINs. Please wait 15 minutes and try again.' });
    }

    const pin = String(req.body?.pin ?? '');
    const operator = /^\d{4,8}$/.test(pin) ? db.findOperatorByPin(pin) : undefined;
    if (!operator) {
      db.logEvent({ type: 'failed_pin', location_id: location.id, ip, user_agent: userAgent });
      if (recordFail(ip)) {
        db.logEvent({
          type: 'locked_out', location_id: location.id, ip, user_agent: userAgent,
          detail: `${MAX_FAILS} wrong PINs; blocked for 15 minutes`,
        });
      }
      live.changed(location.id);
      return res.status(401).json({ error: 'PIN not recognized.' });
    }

    const result = db.checkIn(operator, location, ip, userAgent);
    // Checking in can also close a forgotten check-in at another location.
    live.changed();
    res.json({ firstName: operator.first_name, ...result });
  });

  // Checking out needs no PIN: the page shows who is checked in, with a button for each.
  app.post('/c/:token/check-out', express.json({ limit: '1kb' }), (req, res) => {
    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad request.' });
    const result = db.checkOut(id, req.location, clientIp(req), userAgentOf(req));
    live.changed(req.location.id);
    res.json(result);
  });

  app.use(notFound);
  return app;
}

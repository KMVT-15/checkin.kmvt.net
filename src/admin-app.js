// The private admin server. It has no login of its own: keep it reachable only over Tailscale.
import express from 'express';
import path from 'node:path';
import * as db from './db.js';
import * as live from './live.js';
import * as calendar from './calendar.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const bad = (message) => new HttpError(400, message);
const notFound = () => new HttpError(404, 'Not found.');

function operatorInput(body) {
  const input = {
    first_name: String(body.first_name ?? '').trim(),
    last_name: String(body.last_name ?? '').trim(),
    phone: String(body.phone ?? '').trim(),
    pin: String(body.pin ?? '').trim(),
    calendar_names: commaList(body.calendar_names),
  };
  if (!input.first_name) throw bad('First name is required.');
  if (!/^\d{4,8}$/.test(input.pin)) throw bad('PIN must be 4 to 8 digits.');
  return input;
}

// " AJ,Anthony , " -> "AJ, Anthony"
function commaList(value) {
  return String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean).join(', ');
}

function locationName(body) {
  const name = String(body.name ?? '').trim();
  if (!name) throw bad('Location name is required.');
  return name;
}

function isoOrNull(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw bad(`${label} is not a valid date.`);
  return date.toISOString();
}

function checkinInput(body) {
  const input = {
    operator_id: Number(body.operator_id),
    location_id: Number(body.location_id),
    in_at: isoOrNull(body.in_at, 'Check-in time'),
    out_at: isoOrNull(body.out_at, 'Check-out time'),
  };
  if (!db.getOperator(input.operator_id)) throw bad('Choose an operator.');
  if (!db.getLocation(input.location_id)) throw bad('Choose a location.');
  if (!input.in_at) throw bad('Check-in time is required.');
  if (input.out_at && input.out_at <= input.in_at) throw bad('Check-out must be after check-in.');
  return input;
}

export function createAdminApp({ root, publicBaseUrl }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '20kb' }));

  // Changes must be sent as JSON, which browsers won't do cross-site without CORS. This stops
  // another website open in the admin's browser from posting forms to this server.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && !req.is('application/json')) {
      return res.status(415).json({ error: 'Expected a JSON request.' });
    }
    next();
  });

  // Tell every open page (admin and check-in) to reload after any successful change made here.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET') res.on('finish', () => res.statusCode < 400 && live.changed());
    next();
  });

  const withUrl = (location) => ({ ...location, url: `${publicBaseUrl}/c/${location.token}` });

  app.get('/api/dashboard', (req, res) => {
    const last = new Map(db.lastVisits().map((visit) => [visit.location_id, visit]));
    const productions = calendar.coverage();
    res.json({
      calendarReady: calendar.calendarReady(),
      locations: db.locationNames().map(({ id, name }) => ({
        id, name, last: last.get(id) ?? null, productions: productions.get(id) ?? null,
      })),
      open: db.listCheckins({ open: true }),
      // Wrong PINs stay in the full log, not the dashboard.
      events: db.listEvents({ limit: 20, types: ['check_in', 'check_out', 'auto_closed', 'admin_check_out'] }),
    });
  });

  // Operators
  app.get('/api/operators', (req, res) => res.json(db.listOperators()));

  app.post('/api/operators', (req, res) => {
    res.status(201).json(db.createOperator(operatorInput(req.body)));
  });

  app.put('/api/operators/:id', (req, res) => {
    if (!db.updateOperator(Number(req.params.id), operatorInput(req.body))) throw notFound();
    res.json({ ok: true });
  });

  app.delete('/api/operators/:id', (req, res) => {
    if (!db.deleteOperator(Number(req.params.id))) throw notFound();
    res.json({ ok: true });
  });

  // Locations
  app.get('/api/locations', (req, res) => res.json(db.listLocations().map(withUrl)));

  app.post('/api/locations', (req, res) => {
    res.status(201).json(withUrl(db.createLocation(locationName(req.body))));
  });

  app.put('/api/locations/:id', (req, res) => {
    if (!db.renameLocation(Number(req.params.id), locationName(req.body))) throw notFound();
    res.json({ ok: true });
  });

  app.put('/api/locations/:id/calendar', (req, res) => {
    if (!db.setLocationCalendarMatch(Number(req.params.id), commaList(req.body.calendar_match))) throw notFound();
    res.json({ ok: true });
  });

  // Calendar meetings between `from` and `to` (ISO timestamps), with operators and locations matched.
  app.get('/api/calendar', (req, res) => {
    const from = new Date(req.query.from || Date.now());
    const to = new Date(req.query.to || from.getTime() + 14 * 86400000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw bad('Invalid date range.');
    res.json(calendar.calendarView(from, to));
  });

  // Edit a calendar event, which confirms it as a production. Location and operators are each
  // "auto" (as the calendar says), or for location a location id or "none", and for operators a
  // list of operator ids.
  app.put('/api/calendar/overrides', (req, res) => {
    const key = String(req.body.key ?? '');
    if (!key) throw bad('Missing event key.');
    const { location = 'auto', operators = 'auto' } = req.body;
    let storedLocation = null;
    if (location === 'none') storedLocation = '';
    else if (location !== 'auto') {
      if (!db.getLocation(Number(location))) throw bad('That location no longer exists.');
      storedLocation = String(Number(location));
    }
    let storedOperators = null;
    if (operators !== 'auto') {
      if (!Array.isArray(operators)) throw bad('Operators must be a list.');
      storedOperators = [...new Set(operators.map(Number))];
      if (storedOperators.some((id) => !db.getOperator(id))) throw bad('An operator no longer exists.');
    }
    db.setCalendarOverride(key, { location: storedLocation, operators: storedOperators });
    res.json({ ok: true });
  });

  // Undo an edit: back to what the calendar says (and unconfirmed, unless it has call and start times).
  app.delete('/api/calendar/overrides', (req, res) => {
    const key = String(req.body.key ?? '');
    if (!key) throw bad('Missing event key.');
    db.clearCalendarOverride(key);
    res.json({ ok: true });
  });

  app.post('/api/calendar/refresh', async (req, res) => {
    await calendar.sync();
    res.json({ ok: true });
  });

  app.post('/api/locations/:id/regenerate', (req, res) => {
    if (!db.regenerateLocationToken(Number(req.params.id))) throw notFound();
    res.json({ ok: true });
  });

  app.delete('/api/locations/:id', (req, res) => {
    if (!db.deleteLocation(Number(req.params.id))) throw notFound();
    res.json({ ok: true });
  });

  // Check-ins, newest first. Optional filters: operator_id, location_id, limit.
  app.get('/api/checkins', (req, res) => {
    const { operator_id, location_id, limit } = req.query;
    res.json(db.listCheckins({ operator_id, location_id, limit }));
  });

  app.post('/api/checkins', (req, res) => {
    res.status(201).json(db.createCheckin(checkinInput(req.body)));
  });

  app.put('/api/checkins/:id', (req, res) => {
    if (!db.updateCheckin(Number(req.params.id), checkinInput(req.body))) throw notFound();
    res.json({ ok: true });
  });

  app.post('/api/checkins/:id/close', (req, res) => {
    if (!db.closeCheckin(Number(req.params.id))) throw notFound();
    res.json({ ok: true });
  });

  app.delete('/api/checkins/:id', (req, res) => {
    if (!db.deleteCheckin(Number(req.params.id))) throw notFound();
    res.json({ ok: true });
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  app.use('/assets', express.static(path.join(root, 'static')));
  app.use(express.static(path.join(root, 'admin'), { extensions: ['html'] }));

  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (/UNIQUE constraint failed: operators\.pin/.test(err.message)) {
      return res.status(409).json({ error: 'That PIN is already used by another operator.' });
    }
    if (/UNIQUE constraint failed: checkins\.operator_id/.test(err.message)) {
      return res.status(409).json({ error: 'That operator is already checked in somewhere.' });
    }
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  });

  return app;
}

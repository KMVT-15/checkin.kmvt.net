import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_PATH = path.resolve(root, process.env.DB_PATH || 'data/tracker.db');
mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;  -- safe with WAL, and much faster per check-in
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS operators (
    id INTEGER PRIMARY KEY,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL DEFAULT '',
    pin TEXT UNIQUE,              -- NULL once the operator is deleted, freeing the PIN
    phone TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    deleted_at TEXT               -- soft delete keeps their name on old check-ins
  );

  CREATE TABLE IF NOT EXISTS locations (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token TEXT UNIQUE,            -- the secret part of the check-in URL; NULL once deleted
    created_at TEXT NOT NULL,
    deleted_at TEXT
  );

  CREATE TABLE IF NOT EXISTS checkins (
    id INTEGER PRIMARY KEY,
    operator_id INTEGER NOT NULL REFERENCES operators(id),
    location_id INTEGER NOT NULL REFERENCES locations(id),
    in_at TEXT NOT NULL,
    in_ip TEXT,
    in_ip_new INTEGER NOT NULL DEFAULT 0,   -- 1 if this IP had never been used at this location before
    out_at TEXT,
    out_ip TEXT,
    out_ip_new INTEGER NOT NULL DEFAULT 0,
    out_by TEXT,                            -- 'operator', 'admin' or 'auto'
    edited_at TEXT                          -- set when an admin adds or changes the check-in
  );
  CREATE UNIQUE INDEX IF NOT EXISTS checkins_one_open ON checkins(operator_id) WHERE out_at IS NULL;
  CREATE INDEX IF NOT EXISTS checkins_in_at ON checkins(in_at);
  CREATE INDEX IF NOT EXISTS checkins_operator ON checkins(operator_id, in_at);
  CREATE INDEX IF NOT EXISTS checkins_location ON checkins(location_id, out_at);
  -- Who is checked in right now, without walking years of finished check-ins.
  CREATE INDEX IF NOT EXISTS checkins_open ON checkins(in_at) WHERE out_at IS NULL;

  -- Everything that happens at a check-in page (plus admin check-outs), including wrong PINs.
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    type TEXT NOT NULL,           -- check_in, check_out, failed_pin, locked_out, auto_closed, admin_check_out
    operator_id INTEGER REFERENCES operators(id),
    location_id INTEGER REFERENCES locations(id),
    ip TEXT,
    new_ip INTEGER NOT NULL DEFAULT 0,
    user_agent TEXT,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS events_at ON events(at);
  -- Covers the "new IP" check and the per-location IP list without reading the table.
  DROP INDEX IF EXISTS events_location_ip;
  CREATE INDEX IF NOT EXISTS events_location_ip_type ON events(location_id, ip, type, at);
`);

// Manual edits to calendar events, kept across calendar refreshes. Having a row confirms the event as
// a production. `event_key` is the event's key from calendar.js; NULL means "as the calendar says".
db.exec(`
  CREATE TABLE IF NOT EXISTS calendar_overrides (
    event_key TEXT PRIMARY KEY,
    location TEXT,     -- a location id, or '' for no location
    operators TEXT,    -- JSON array of operator ids ([] = nobody)
    updated_at TEXT NOT NULL
  );
`);

// Columns added after the first release; existing databases get them on startup.
function addColumn(table, column, definition) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
// Comma-separated names this operator goes by in calendar events, e.g. "AJ".
addColumn('operators', 'calendar_names', "TEXT NOT NULL DEFAULT ''");
// Comma-separated words that mark a calendar meeting as being at this location, e.g. "MVCC, 500 Castro".
addColumn('locations', 'calendar_match', "TEXT NOT NULL DEFAULT ''");

const now = () => new Date().toISOString();
const newToken = () => randomBytes(16).toString('base64url');

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---------- Operators ----------

export function listOperators() {
  return db.prepare(`
    SELECT o.id, o.first_name, o.last_name, o.pin, o.phone, o.calendar_names, o.created_at,
      (SELECT l.name FROM checkins s JOIN locations l ON l.id = s.location_id
        WHERE s.operator_id = o.id AND s.out_at IS NULL) AS checked_in_location,
      (SELECT MAX(s.in_at) FROM checkins s WHERE s.operator_id = o.id) AS last_checkin_at
    FROM operators o
    WHERE o.deleted_at IS NULL
    ORDER BY o.first_name COLLATE NOCASE, o.last_name COLLATE NOCASE
  `).all();
}

export function getOperator(id) {
  return db.prepare('SELECT * FROM operators WHERE id = ? AND deleted_at IS NULL').get(id);
}

export function findOperatorByPin(pin) {
  return db.prepare('SELECT * FROM operators WHERE pin = ? AND deleted_at IS NULL').get(pin);
}

export function createOperator({ first_name, last_name, pin, phone, calendar_names }) {
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO operators (first_name, last_name, pin, phone, calendar_names, created_at) VALUES (?, ?, ?, ?, ?, ?)
  `).run(first_name, last_name, pin, phone, calendar_names, now());
  return getOperator(lastInsertRowid);
}

export function updateOperator(id, { first_name, last_name, pin, phone, calendar_names }) {
  const { changes } = db.prepare(`
    UPDATE operators SET first_name = ?, last_name = ?, pin = ?, phone = ?, calendar_names = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(first_name, last_name, pin, phone, calendar_names, id);
  return changes > 0;
}

export function deleteOperator(id) {
  return tx(() => {
    closeOpenCheckins('operator_id', id);
    const { changes } = db.prepare(`
      UPDATE operators SET deleted_at = ?, pin = NULL WHERE id = ? AND deleted_at IS NULL
    `).run(now(), id);
    return changes > 0;
  });
}

// ---------- Locations ----------

export function listLocations() {
  const locations = db.prepare(`
    SELECT l.id, l.name, l.token, l.calendar_match, l.created_at,
      (SELECT COUNT(*) FROM checkins s WHERE s.location_id = l.id AND s.out_at IS NULL) AS open_count
    FROM locations l
    WHERE l.deleted_at IS NULL
    ORDER BY l.name COLLATE NOCASE
  `).all();
  const ips = db.prepare(`
    SELECT location_id, ip, COUNT(*) AS uses, MAX(at) AS last_at
    FROM events
    WHERE ip IS NOT NULL AND type IN ('check_in', 'check_out')
    GROUP BY location_id, ip
    ORDER BY uses DESC
  `).all();
  // The 10 most-used IPs per location are plenty to spot an odd one.
  for (const loc of locations) loc.known_ips = ips.filter((r) => r.location_id === loc.id).slice(0, 10);
  return locations;
}

export function getLocation(id) {
  return db.prepare('SELECT * FROM locations WHERE id = ? AND deleted_at IS NULL').get(id);
}

export function findLocationByToken(token) {
  return db.prepare('SELECT * FROM locations WHERE token = ? AND deleted_at IS NULL').get(token);
}

export function createLocation(name) {
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO locations (name, token, created_at) VALUES (?, ?, ?)
  `).run(name, newToken(), now());
  return getLocation(lastInsertRowid);
}

export function setLocationCalendarMatch(id, words) {
  const { changes } = db.prepare(`
    UPDATE locations SET calendar_match = ? WHERE id = ? AND deleted_at IS NULL
  `).run(words, id);
  return changes > 0;
}

export function calendarOverrides() {
  const rows = db.prepare('SELECT event_key, location, operators FROM calendar_overrides').all();
  return new Map(rows.map((r) => [r.event_key, {
    location: r.location,
    operators: r.operators === null ? null : JSON.parse(r.operators),
  }]));
}

export function clearCalendarOverride(eventKey) {
  db.prepare('DELETE FROM calendar_overrides WHERE event_key = ?').run(eventKey);
}

export function setCalendarOverride(eventKey, { location, operators }) {
  db.prepare(`
    INSERT INTO calendar_overrides (event_key, location, operators, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (event_key) DO UPDATE SET location = excluded.location, operators = excluded.operators,
      updated_at = excluded.updated_at
  `).run(eventKey, location, operators === null ? null : JSON.stringify(operators), now());
}

// What the calendar needs to place meetings.
export function locationsForCalendar() {
  return db.prepare('SELECT id, name, calendar_match FROM locations WHERE deleted_at IS NULL').all();
}

export function renameLocation(id, name) {
  const { changes } = db.prepare(`
    UPDATE locations SET name = ? WHERE id = ? AND deleted_at IS NULL
  `).run(name, id);
  return changes > 0;
}

export function regenerateLocationToken(id) {
  const { changes } = db.prepare(`
    UPDATE locations SET token = ? WHERE id = ? AND deleted_at IS NULL
  `).run(newToken(), id);
  return changes > 0;
}

export function deleteLocation(id) {
  return tx(() => {
    closeOpenCheckins('location_id', id);
    const { changes } = db.prepare(`
      UPDATE locations SET deleted_at = ?, token = NULL WHERE id = ? AND deleted_at IS NULL
    `).run(now(), id);
    return changes > 0;
  });
}

// ---------- Checking in and out (from the public check-in page) ----------

function openCheckinFor(operatorId) {
  return db.prepare('SELECT * FROM checkins WHERE operator_id = ? AND out_at IS NULL').get(operatorId);
}

function isNewIp(locationId, ip) {
  if (!ip) return false;
  const seen = db.prepare(`
    SELECT 1 FROM events WHERE location_id = ? AND ip = ? AND type IN ('check_in', 'check_out') LIMIT 1
  `).get(locationId, ip);
  return !seen;
}

export function checkIn(operator, location, ip, userAgent) {
  return tx(() => {
    const open = openCheckinFor(operator.id);
    if (open && open.location_id === location.id) return { status: 'already_in', since: open.in_at };

    const at = now();
    if (open) {
      // They never checked out of their last check-in somewhere else. Close it so the new one can
      // start, and flag it so an admin can fix the check-out time.
      db.prepare(`UPDATE checkins SET out_at = ?, out_by = 'auto' WHERE id = ?`).run(at, open.id);
      logEvent({
        type: 'auto_closed', operator_id: operator.id, location_id: open.location_id, at,
        detail: `Still checked in when they checked in at ${location.name}`,
      });
    }

    const newIp = isNewIp(location.id, ip);
    db.prepare(`
      INSERT INTO checkins (operator_id, location_id, in_at, in_ip, in_ip_new) VALUES (?, ?, ?, ?, ?)
    `).run(operator.id, location.id, at, ip, newIp ? 1 : 0);
    logEvent({
      type: 'check_in', operator_id: operator.id, location_id: location.id, at,
      ip, new_ip: newIp, user_agent: userAgent,
    });
    return { status: 'in', at };
  });
}

export function checkOut(checkinId, location, ip, userAgent) {
  return tx(() => {
    const open = db.prepare(`
      SELECT c.*, o.first_name FROM checkins c JOIN operators o ON o.id = c.operator_id WHERE c.id = ?
    `).get(checkinId);
    if (!open || open.out_at || open.location_id !== location.id) return { status: 'not_in' };

    const at = now();
    const newIp = isNewIp(location.id, ip);
    db.prepare(`
      UPDATE checkins SET out_at = ?, out_ip = ?, out_ip_new = ?, out_by = 'operator' WHERE id = ?
    `).run(at, ip, newIp ? 1 : 0, open.id);
    logEvent({
      type: 'check_out', operator_id: open.operator_id, location_id: location.id, at,
      ip, new_ip: newIp, user_agent: userAgent,
    });
    return { status: 'out', firstName: open.first_name, since: open.in_at, at };
  });
}

// Who is checked in at a location right now, for its public check-in page (first names only).
export function hereAt(locationId) {
  return db.prepare(`
    SELECT c.id, c.in_at, o.first_name
    FROM checkins c JOIN operators o ON o.id = c.operator_id
    WHERE c.location_id = ? AND c.out_at IS NULL
    ORDER BY c.in_at
  `).all(locationId);
}

// ---------- Check-ins (admin) ----------

function filterSql({ operator_id, location_id, from, to, types }, alias, timeCol) {
  const where = [];
  const args = [];
  if (types?.length) { where.push(`${alias}.type IN (${types.map(() => '?').join(', ')})`); args.push(...types); }
  if (operator_id) { where.push(`${alias}.operator_id = ?`); args.push(Number(operator_id)); }
  if (location_id) { where.push(`${alias}.location_id = ?`); args.push(Number(location_id)); }
  if (from) { where.push(`${alias}.${timeCol} >= ?`); args.push(from); }
  if (to) { where.push(`${alias}.${timeCol} < ?`); args.push(to); }
  return { where, args };
}

export function listCheckins(filters = {}) {
  const { where, args } = filterSql(filters, 's', 'in_at');
  if (filters.open) where.push('s.out_at IS NULL');
  return db.prepare(`
    SELECT s.*, o.first_name, o.last_name, o.phone, o.deleted_at AS operator_deleted,
      l.name AS location_name, l.deleted_at AS location_deleted
    FROM checkins s
    JOIN operators o ON o.id = s.operator_id
    JOIN locations l ON l.id = s.location_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY s.in_at DESC
    LIMIT ?
  `).all(...args, Number(filters.limit) || 2000);
}

// Just ids and names, for the dashboard.
export function locationNames() {
  return db.prepare(`
    SELECT id, name FROM locations WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE
  `).all();
}

// Check-ins at a location that were still going at `since` or started after it.
export function checkinsAtLocationSince(locationId, since) {
  return db.prepare(`
    SELECT in_at, out_at FROM checkins WHERE location_id = ? AND (out_at IS NULL OR out_at > ?)
  `).all(locationId, since);
}

// The most recent finished check-in at each location. One index lookup per location, so it stays
// instant however much history there is.
export function lastVisits() {
  return db.prepare(`
    SELECT c.location_id, c.in_at, c.out_at, o.first_name, o.last_name
    FROM locations l
    JOIN checkins c ON c.id = (
      SELECT id FROM checkins
      WHERE location_id = l.id AND out_at IS NOT NULL
      ORDER BY out_at DESC LIMIT 1
    )
    JOIN operators o ON o.id = c.operator_id
    WHERE l.deleted_at IS NULL
  `).all();
}

export function getCheckin(id) {
  return db.prepare('SELECT * FROM checkins WHERE id = ?').get(id);
}

export function createCheckin({ operator_id, location_id, in_at, out_at }) {
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO checkins (operator_id, location_id, in_at, out_at, out_by, edited_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(operator_id, location_id, in_at, out_at, out_at ? 'admin' : null, now());
  return getCheckin(lastInsertRowid);
}

export function updateCheckin(id, { operator_id, location_id, in_at, out_at }) {
  const existing = getCheckin(id);
  if (!existing) return false;
  let outBy = existing.out_by;
  if (!out_at) outBy = null;
  else if (!existing.out_at) outBy = 'admin';
  db.prepare(`
    UPDATE checkins SET operator_id = ?, location_id = ?, in_at = ?, out_at = ?, out_by = ?, edited_at = ?
    WHERE id = ?
  `).run(operator_id, location_id, in_at, out_at, outBy, now(), id);
  return true;
}

function adminCheckOut(checkin) {
  const at = now();
  db.prepare(`UPDATE checkins SET out_at = ?, out_by = 'admin' WHERE id = ?`).run(at, checkin.id);
  logEvent({ type: 'admin_check_out', operator_id: checkin.operator_id, location_id: checkin.location_id, at });
}

export function closeCheckin(id) {
  return tx(() => {
    const checkin = getCheckin(id);
    if (!checkin || checkin.out_at) return false;
    adminCheckOut(checkin);
    return true;
  });
}

export function deleteCheckin(id) {
  return db.prepare('DELETE FROM checkins WHERE id = ?').run(id).changes > 0;
}

function closeOpenCheckins(column, id) {
  const open = db.prepare(`SELECT * FROM checkins WHERE ${column} = ? AND out_at IS NULL`).all(id);
  for (const checkin of open) adminCheckOut(checkin);
}

// ---------- Events ----------

export function logEvent({ type, operator_id = null, location_id = null, at = now(), ip = null, new_ip = false, user_agent = null, detail = null }) {
  db.prepare(`
    INSERT INTO events (at, type, operator_id, location_id, ip, new_ip, user_agent, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(at, type, operator_id, location_id, ip, new_ip ? 1 : 0, user_agent, detail);
}

export function listEvents(filters = {}) {
  const { where, args } = filterSql(filters, 'e', 'at');
  return db.prepare(`
    SELECT e.*, o.first_name, o.last_name, l.name AS location_name
    FROM events e
    LEFT JOIN operators o ON o.id = e.operator_id
    LEFT JOIN locations l ON l.id = e.location_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY e.id DESC
    LIMIT ?
  `).all(...args, Number(filters.limit) || 2000);
}

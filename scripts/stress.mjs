// Stress test. Starts its own copy of the server on ports 3200/3201 with a throwaway database
// (never data/tracker.db), then:
//   1. runs thousands of check-in/check-out cycles at once from 150 operators across 25 locations,
//      with wrong PINs, forgotten check-outs and odd IPs mixed in, while admin pages and check-in
//      pages read data and listen for live updates;
//   2. checks the database agrees exactly with what the operators did;
//   3. adds years of history and times every page's request against it.
//
//   node scripts/stress.mjs [--cycles 10000] [--history 200000] [--keep]
//
// --keep leaves the server running at the end so you can look at the pages.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const CYCLES = option('cycles', 10000);
const HISTORY = option('history', 200000);
const KEEP = args.includes('--keep');
const OPERATORS = 150;
const LOCATIONS = 25;
const ADMIN_SOCKETS = 20;
const PUBLIC = 'http://127.0.0.1:3200';
const ADMIN = 'http://127.0.0.1:3201';

const dir = mkdtempSync(path.join(tmpdir(), 'control-room-stress-'));
const dbPath = path.join(dir, 'stress.db');
const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  stdio: ['ignore', 'ignore', 'inherit'],
  env: {
    ...process.env,
    PUBLIC_HOST: '127.0.0.1', PUBLIC_PORT: '3200', ADMIN_PORT: '3201',
    PUBLIC_BASE_URL: PUBLIC, DB_PATH: dbPath,
    TRUST_PROXY: 'loopback', // lets the test pretend to be many control rooms via X-Forwarded-For
  },
});

const problems = [];
const timings = {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const chance = (p) => Math.random() < p;

async function call(label, url, { method = 'GET', body, ip } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (ip) headers['X-Forwarded-For'] = ip;
  const started = performance.now();
  try {
    const send = () => fetch(url, { method, headers, body: body && JSON.stringify(body) });
    // A pooled connection left idle past the server's 5 s keep-alive can be reset as it's reused
    // (it happens after the history insert). Browsers retry those silently; so do we, once, for
    // reads only.
    const retry = (err) => (method === 'GET' && err.cause?.code === 'ECONNRESET' ? send() : Promise.reject(err));
    const res = await send().catch(retry);
    const data = await res.json().catch(() => null);
    if (res.status >= 500) problems.push(`${label}: HTTP ${res.status}`);
    return { status: res.status, data };
  } catch (err) {
    problems.push(`${label}: ${err.message}${err.cause ? ` (${err.cause.code ?? err.cause.message})` : ''}`);
    return { status: 0, data: null };
  } finally {
    (timings[label] ??= []).push(performance.now() - started);
  }
}

function report(title) {
  console.log(`\n${title}`);
  console.log('  request                     count     p50     p95     max');
  for (const [label, list] of Object.entries(timings)) {
    const sorted = [...list].sort((a, b) => a - b);
    const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(1);
    console.log(`  ${label.padEnd(26)} ${String(list.length).padStart(6)} ${at(0.5).padStart(7)} ${at(0.95).padStart(7)} ${sorted.at(-1).toFixed(1).padStart(7)}  ms`);
  }
  for (const key of Object.keys(timings)) delete timings[key];
}

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${ADMIN}/api/locations`)).ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('Server did not start');
}

// ---------- Setup ----------

await waitForServer();
console.log(`Throwaway database: ${dbPath}`);

const locations = [];
for (let i = 1; i <= LOCATIONS; i++) {
  const { data } = await call('setup', `${ADMIN}/api/locations`, { method: 'POST', body: { name: `City ${String(i).padStart(2, '0')}` } });
  locations.push({ ...data, roomIp: `10.0.${i}.10` });
}
const operators = [];
for (let i = 1; i <= OPERATORS; i++) {
  const body = { first_name: `Op${String(i).padStart(3, '0')}`, last_name: 'Test', pin: String(200000 + i), phone: `408555${String(i).padStart(4, '0')}` };
  const { data } = await call('setup', `${ADMIN}/api/operators`, { method: 'POST', body });
  operators.push({ ...data, home: locations[i % LOCATIONS], openAt: null });
}
delete timings.setup;

// ---------- Live-update listeners ----------

const sockets = [];
function listen(url) {
  const socket = { messages: 0, errors: 0 };
  socket.ws = new WebSocket(url);
  socket.ws.onmessage = () => socket.messages++;
  socket.ws.onerror = () => socket.errors++;
  sockets.push(socket);
  return new Promise((resolve) => { socket.ws.onopen = resolve; });
}
await Promise.all([
  ...Array.from({ length: ADMIN_SOCKETS }, () => listen(`${ADMIN.replace('http', 'ws')}/api/live`)),
  ...locations.map((l) => listen(`${PUBLIC.replace('http', 'ws')}/c/${l.token}/live`)),
]);

// ---------- Phase 1: load ----------

const expected = { checkIns: 0, checkOuts: 0, autoClosed: 0, alreadyIn: 0, failedPins: 0 };
const kiosk = (location, part) => `${PUBLIC}/c/${location.token}/${part}`;

async function operatorDay(op, cycles) {
  for (let i = 0; i < cycles; i++) {
    const location = chance(0.9) ? op.home : pick(locations);
    const ip = chance(0.03) ? `203.0.113.${1 + Math.floor(Math.random() * 250)}` : location.roomIp;

    const { data } = await call('check in', kiosk(location, 'check-in'), { method: 'POST', body: { pin: op.pin }, ip });
    const want = op.openAt === location.id ? 'already_in' : 'in';
    if (data?.status !== want) problems.push(`${op.first_name} check-in at ${location.name}: got ${data?.status}, expected ${want}`);
    if (want === 'in') {
      expected.checkIns++;
      if (op.openAt) expected.autoClosed++;
    } else expected.alreadyIn++;
    op.openAt = location.id;

    if (chance(0.03)) continue; // forgot to check out

    const state = await call('page state', kiosk(location, 'state'), { ip });
    const mine = state.data?.here.find((h) => h.first_name === op.first_name);
    if (!mine) {
      problems.push(`${op.first_name} not shown as checked in at ${location.name}`);
      continue;
    }
    const out = await call('check out', kiosk(location, 'check-out'), { method: 'POST', body: { id: mine.id }, ip });
    if (out.data?.status !== 'out') problems.push(`${op.first_name} check-out at ${location.name}: got ${out.data?.status}`);
    else {
      expected.checkOuts++;
      op.openAt = null;
    }
  }
}

async function wrongPins() {
  for (let i = 0; i < 300; i++) {
    const ip = `198.51.100.${i % 250}`;
    // Two misses per address: well under the lockout.
    for (let n = 0; n < 2; n++) {
      if (i >= 250 && n === 1) break; // addresses 250-299 reuse 0-49; keep each IP at <= 3 misses
      const { status } = await call('wrong PIN', kiosk(pick(locations), 'check-in'), { method: 'POST', body: { pin: '000000' }, ip });
      if (status === 401) expected.failedPins++;
      else problems.push(`wrong PIN from ${ip}: got HTTP ${status}, expected 401`);
    }
  }
  // One address guessing: blocked after 10 misses.
  for (let n = 1; n <= 12; n++) {
    const { status } = await call('wrong PIN', kiosk(locations[0], 'check-in'), { method: 'POST', body: { pin: String(900000 + n) }, ip: '192.0.2.66' });
    const want = n <= 10 ? 401 : 429;
    if (status !== want) problems.push(`guesser attempt ${n}: got HTTP ${status}, expected ${want}`);
    if (status === 401) expected.failedPins++;
  }
}

let loadDone = false;
async function adminReader() {
  while (!loadDone) {
    await call('dashboard', `${ADMIN}/api/dashboard`);
    await call('log (500 rows)', `${ADMIN}/api/checkins?limit=500`);
    await call('operators', `${ADMIN}/api/operators`);
    await call('locations', `${ADMIN}/api/locations`);
  }
}

console.log(`\nPhase 1: ${CYCLES} check-in/out cycles from ${OPERATORS} operators at once…`);
const started = performance.now();
const readers = Array.from({ length: 5 }, adminReader);
await Promise.all([
  ...operators.map((op) => operatorDay(op, Math.ceil(CYCLES / OPERATORS))),
  wrongPins(),
]);
loadDone = true;
await Promise.all(readers);
const seconds = (performance.now() - started) / 1000;
await sleep(300); // let the last live-update messages arrive
console.log(`  ${expected.checkIns} check-ins, ${expected.checkOuts} check-outs, ${expected.autoClosed} forgotten check-outs closed, ${expected.failedPins} wrong PINs in ${seconds.toFixed(1)} s`);
const adminMessages = sockets.slice(0, ADMIN_SOCKETS).map((s) => s.messages);
const kioskMessages = sockets.slice(ADMIN_SOCKETS).map((s) => s.messages);
console.log(`  live updates per admin page: ${Math.min(...adminMessages)}–${Math.max(...adminMessages)}; per check-in page: ${Math.min(...kioskMessages)}–${Math.max(...kioskMessages)}`);
if (sockets.some((s) => s.errors || s.ws.readyState !== WebSocket.OPEN)) problems.push('a live-update socket errored or closed');
if (adminMessages.some((n) => n === 0) || kioskMessages.some((n) => n === 0)) problems.push('a live-update socket got no messages');
report('Request times during the load:');

// ---------- Phase 2: does the database agree? ----------

console.log('\nPhase 2: checking the database…');
const db = new DatabaseSync(dbPath);
const one = (sql, ...params) => Object.values(db.prepare(sql).get(...params))[0];
const checks = [
  ['check-ins recorded', one("SELECT COUNT(*) FROM events WHERE type = 'check_in'"), expected.checkIns],
  ['check-outs recorded', one("SELECT COUNT(*) FROM events WHERE type = 'check_out'"), expected.checkOuts],
  ['forgotten check-outs closed', one("SELECT COUNT(*) FROM checkins WHERE out_by = 'auto'"), expected.autoClosed],
  ['wrong PINs recorded', one("SELECT COUNT(*) FROM events WHERE type = 'failed_pin'"), expected.failedPins],
  ['lockouts recorded', one("SELECT COUNT(*) FROM events WHERE type = 'locked_out'"), 1],
  ['check-in rows', one('SELECT COUNT(*) FROM checkins'), expected.checkIns],
  ['still checked in', one('SELECT COUNT(*) FROM checkins WHERE out_at IS NULL'), operators.filter((o) => o.openAt).length],
  ['operators checked in twice', one('SELECT COUNT(*) FROM (SELECT operator_id FROM checkins WHERE out_at IS NULL GROUP BY operator_id HAVING COUNT(*) > 1)'), 0],
  ['check-outs before check-ins', one('SELECT COUNT(*) FROM checkins WHERE out_at < in_at'), 0],
  // "new IP" must be flagged exactly once per location + IP pair.
  ['"new IP" flags', one("SELECT COUNT(*) FROM events WHERE new_ip = 1"),
    one("SELECT COUNT(*) FROM (SELECT DISTINCT location_id, ip FROM events WHERE type IN ('check_in', 'check_out'))")],
];
for (const op of operators) {
  const open = db.prepare('SELECT location_id FROM checkins WHERE operator_id = ? AND out_at IS NULL').get(op.id);
  if ((open?.location_id ?? null) !== op.openAt) problems.push(`${op.first_name} open at ${open?.location_id}, expected ${op.openAt}`);
}
for (const [label, actual, want] of checks) {
  console.log(`  ${actual === want ? 'ok  ' : 'FAIL'} ${label}: ${actual}${actual === want ? '' : ` (expected ${want})`}`);
  if (actual !== want) problems.push(`${label}: ${actual}, expected ${want}`);
}

// ---------- Phase 3: years of history ----------

console.log(`\nPhase 3: adding ${HISTORY} older check-ins (about ${Math.round(HISTORY / 365 / 2)} a day for 2 years) and timing every page…`);
const insertCheckin = db.prepare(`
  INSERT INTO checkins (operator_id, location_id, in_at, in_ip, out_at, out_ip, out_by) VALUES (?, ?, ?, ?, ?, ?, 'operator')
`);
const insertEvent = db.prepare('INSERT INTO events (at, type, operator_id, location_id, ip) VALUES (?, ?, ?, ?, ?)');
const twoYears = 2 * 365 * 24 * 3600 * 1000;
const firstLoad = Date.now() - 24 * 3600 * 1000;
db.exec('BEGIN');
for (let i = 0; i < HISTORY; i++) {
  const op = pick(operators);
  const location = chance(0.9) ? op.home : pick(locations);
  const inAt = firstLoad - twoYears + Math.random() * twoYears;
  const outAt = inAt + (1 + Math.random() * 5) * 3600 * 1000;
  const [inIso, outIso] = [new Date(inAt).toISOString(), new Date(outAt).toISOString()];
  insertCheckin.run(op.id, location.id, inIso, location.roomIp, outIso, location.roomIp);
  insertEvent.run(inIso, 'check_in', op.id, location.id, location.roomIp);
  insertEvent.run(outIso, 'check_out', op.id, location.id, location.roomIp);
}
db.exec('COMMIT');
db.close();

const someOperator = operators[7];
const someLocation = locations[3];
for (let i = 0; i < 20; i++) {
  await call('dashboard', `${ADMIN}/api/dashboard`);
  await call('log (500 rows)', `${ADMIN}/api/checkins?limit=500`);
  await call('log, one operator', `${ADMIN}/api/checkins?limit=500&operator_id=${someOperator.id}`);
  await call('log, one location', `${ADMIN}/api/checkins?limit=500&location_id=${someLocation.id}`);
  await call('operators', `${ADMIN}/api/operators`);
  await call('locations', `${ADMIN}/api/locations`);
  await call('page state', kiosk(someLocation, 'state'));
  const { data } = await call('check in', kiosk(someLocation, 'check-in'), { method: 'POST', body: { pin: someOperator.pin } });
  if (data?.status === 'in' || data?.status === 'already_in') {
    const state = await call('page state', kiosk(someLocation, 'state'));
    const mine = state.data.here.find((h) => h.first_name === someOperator.first_name);
    await call('check out', kiosk(someLocation, 'check-out'), { method: 'POST', body: { id: mine.id } });
  }
}
report(`Request times with ${HISTORY + expected.checkIns} check-ins in the database:`);

// ---------- Done ----------

for (const s of sockets) s.ws.close();
if (problems.length) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems.slice(0, 30)) console.log(`  - ${p}`);
} else {
  console.log('\nNo problems found.');
}

if (KEEP) {
  console.log(`\nServer still running. Admin: ${ADMIN}  Check-in page: ${PUBLIC}/c/${locations[0].token}`);
  console.log('Press Ctrl+C to stop; the throwaway database is deleted then.');
  const stop = () => { server.kill(); rmSync(dir, { recursive: true, force: true }); process.exit(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} else {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
  process.exit(problems.length ? 1 : 0);
}

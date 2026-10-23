// Reads the operations Google Calendar (its public iCal feed), works out which events are
// productions operators are sent to (council meetings and other shoots), and who is assigned to each.
//
// The feed is fetched every few minutes and kept in memory, already expanded into single dates
// (repeating events, skipped dates and one-off changes included). Matching names to operators and
// productions to locations happens when the admin asks, so edits to operators or locations show
// straight away without waiting for the next fetch.
import ICAL from 'ical.js';
import * as db from './db.js';
import * as live from './live.js';

const FEED_URL = process.env.CALENDAR_ICS_URL || '';
const REFRESH_MS = 5 * 60 * 1000;
const PAST_DAYS = 90;
const FUTURE_DAYS = 365;
const PROBLEM_DAYS = 90; // how far ahead to look for unmatched names and locations
const DAY = 24 * 60 * 60 * 1000;

let cache = { events: [], syncedAt: null, error: null };
let syncing = null;

// ---------- Times ----------

// Wall-clock time in `timeZone` -> Date. Used for all-day events and "floating" times (no zone).
function zonedDate(timeZone, { year, month, day, hour = 0, minute = 0, second = 0 }) {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsetAt = (ms) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric',
      }).formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]),
    );
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - ms;
  };
  let ms = asUtc - offsetAt(asUtc);
  ms = asUtc - offsetAt(ms); // second pass settles daylight-saving edges
  return new Date(ms);
}

// Date -> wall-clock parts in `timeZone`.
function wallClock(date, timeZone) {
  return Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    }).formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]),
  );
}

function toDate(time, timeZone) {
  if (time.isDate || time.zone === ICAL.Timezone.localTimezone || !time.zone) return zonedDate(timeZone, time);
  return time.toJSDate();
}

// ---------- Reading event titles ----------

const CLOCK = String.raw`(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\.?)?`;
const CALL_AFTER = new RegExp(String.raw`call\s*time:?\s*${CLOCK}`, 'i'); // "Call Time 5:30 PM"
const CALL_BEFORE = new RegExp(String.raw`${CLOCK}\s*call\s*time`, 'i'); // "5:30 PM Call Time"
const START_AFTER = new RegExp(String.raw`start\s*time:?\s*${CLOCK}`, 'i');
const START_BEFORE = new RegExp(String.raw`${CLOCK}\s*start\s*time`, 'i');

function clock(summary, after, before) {
  const m = summary.match(after) || summary.match(before);
  if (!m) return null;
  return { hour: Number(m[1]) % 12, minute: Number(m[2] || 0), pm: m[3] ? m[3].toLowerCase() === 'p' : null };
}

// Call and start times from the title ("Call Time 5:30 PM | Start Time 6:30 PM"), as minutes
// after midnight. A missing AM/PM borrows the other time's ("Start Time 6:30" next to "5:30 PM").
function titleTimes(summary) {
  const call = clock(summary, CALL_AFTER, CALL_BEFORE);
  const start = clock(summary, START_AFTER, START_BEFORE);
  const minutes = (t, other) => t && (t.hour + ((t.pm ?? other?.pm ?? true) ? 12 : 0)) * 60 + t.minute;
  return { call: minutes(call, start), start: minutes(start, call) };
}

// "MVCC - Call Time ..." -> "MVCC"; "LAHCFD - Making a Go Bag Class - Call Time ..." keeps the class name.
function bodyName(summary) {
  return summary
    .replace(/^\s*cancel+ed\s*[-:]\s*/i, '')
    .replace(/^\s*\[[^\]]*\]\s*/, '')
    .split(/\s+-\s+(?=call|\d)|\s*\(/i)[0]
    .trim();
}

// Who is assigned: whatever follows the last " - " after the times.
// "Sydney & Aubrey Training" -> Sydney, and Aubrey as a trainee. "TBD" -> nobody yet.
function assignedNames(summary) {
  const startAt = summary.search(/start\s*time/i);
  const dash = summary.lastIndexOf(' - ');
  if (startAt < 0 || dash < startAt) return [];
  return summary
    .slice(dash + 3)
    .split(/\s*(?:&|,|\/|\band\b|\+)\s*/i)
    .map((part) => ({ name: part.replace(/\btraining\b/i, '').trim(), trainee: /\btraining\b/i.test(part) }))
    .filter((p) => p.name && !/^\[?tbd\]?$/i.test(p.name));
}

function plainText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>|<\/(p|div|li|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .trim();
}

const hasTimes = (text) => /call\s*time/i.test(text) && /start\s*time/i.test(text);

// Every event is kept. Events with a call time and a start time, in the title (council meetings:
// "MVCC - Call Time 5:30 PM | Start Time 6:30 PM - Aubrey") or the description (other shoots), are
// confirmed productions automatically. Any other event becomes one when an admin edits it; until
// then it's just shown on the calendar.
function describe(key, item, start, end, allDay, timeZone) {
  const summary = (item.summary || '').trim() || '(No title)';
  const description = plainText(item.description);
  const timesFrom = hasTimes(summary) ? summary : hasTimes(description) ? description : null;
  const event = {
    key,
    summary,
    location: (item.location || '').trim(),
    start: start.toISOString(),
    end: end.toISOString(),
    allDay,
    cancelled: item.component.getFirstPropertyValue('status') === 'CANCELLED' || /\bcancel+ed\b/i.test(summary),
    production: {
      confirmed: false,
      body: bodyName(summary),
      title: summary,
      callAt: start.toISOString(), // an edited event's own time stands in for its call time
      startAt: null,
      titleCallTime: null,
      people: [],
    },
  };
  if (!timesFrom) return event;

  const body = bodyName(summary);
  const times = titleTimes(timesFrom);
  // The event's own time in Google is the call time. The start time comes from the text, on the same day.
  const day = wallClock(start, timeZone);
  const startAt = times.start === null ? null
    : zonedDate(timeZone, { ...day, hour: Math.floor(times.start / 60), minute: times.start % 60 });
  const firstLine = description.split('\n').map((l) => l.trim()).find(Boolean) || '';
  return {
    ...event,
    production: {
      confirmed: true,
      body,
      // The description usually opens with the full name: "City of Mountain View - City Council Meeting".
      title: firstLine && firstLine.length < 120 && !/call\s*time/i.test(firstLine) ? firstLine : body,
      callAt: start.toISOString(),
      startAt: startAt && startAt.toISOString(),
      // The text says a different call time from where the event sits in the calendar.
      titleCallTime: times.call !== null && times.call !== day.hour * 60 + day.minute
        ? `${String(Math.floor(times.call / 60)).padStart(2, '0')}:${String(times.call % 60).padStart(2, '0')}`
        : null,
      people: assignedNames(summary),
    },
  };
}

// ---------- Parsing the feed ----------

export function parseCalendar(text, from, to) {
  const calendar = new ICAL.Component(ICAL.parse(text));
  const timeZone = calendar.getFirstPropertyValue('x-wr-timezone') || 'America/Los_Angeles';
  for (const zone of calendar.getAllSubcomponents('vtimezone')) ICAL.TimezoneService.register(zone);

  // One-off changes to a repeating event share its UID and carry a RECURRENCE-ID.
  const masters = new Map();
  const changes = [];
  for (const component of calendar.getAllSubcomponents('vevent')) {
    const event = new ICAL.Event(component);
    if (event.isRecurrenceException()) changes.push(event);
    else masters.set(event.uid, event);
  }
  const orphans = [];
  for (const change of changes) {
    const master = masters.get(change.uid);
    if (master) master.relateException(change);
    else orphans.push(change);
  }

  const events = [];
  // `key` identifies an event across fetches: its UID, plus for one date of a repeating event the
  // date it was originally scheduled for, so it stays the same if that date is moved.
  const add = (item, startTime, endTime, originalTime) => {
    const key = originalTime ? `${item.uid}/${toDate(originalTime, timeZone).toISOString()}` : item.uid;
    const allDay = startTime.isDate;
    const start = toDate(startTime, timeZone);
    const end = endTime ? toDate(endTime, timeZone) : new Date(start.getTime() + (allDay ? DAY : 0));
    const event = end > from && start < to && describe(key, item, start, end, allDay, timeZone);
    if (event) events.push(event);
  };

  for (const event of [...masters.values(), ...orphans]) {
    if (!event.isRecurring()) {
      add(event, event.startDate, event.endDate, event.recurrenceId);
      continue;
    }
    const iterator = event.iterator();
    for (let next = iterator.next(), guard = 0; next && guard < 5000; next = iterator.next(), guard++) {
      if (toDate(next, timeZone) >= to) break;
      const details = event.getOccurrenceDetails(next);
      add(details.item, details.startDate, details.endDate, details.recurrenceId);
    }
  }
  // ical.js can return the same date twice when it has a one-off change; keep one.
  const unique = [...new Map(events.map((e) => [e.key, e])).values()];
  return unique.sort((a, b) => a.start.localeCompare(b.start));
}

// ---------- Fetching ----------

export async function sync() {
  if (!FEED_URL) return;
  syncing ??= (async () => {
    try {
      const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`Google Calendar returned HTTP ${res.status}`);
      const now = Date.now();
      const text = await res.text();
      const events = parseCalendar(text, new Date(now - PAST_DAYS * DAY), new Date(now + FUTURE_DAYS * DAY));
      const changed = JSON.stringify(events) !== JSON.stringify(cache.events) || cache.error;
      cache = { events, syncedAt: new Date().toISOString(), error: null };
      if (changed) live.changed();
    } catch (err) {
      console.error('Calendar sync failed:', err.message);
      const changed = cache.error !== err.message;
      cache = { ...cache, error: err.message };
      if (changed) live.changed();
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

export function startCalendarSync() {
  if (!FEED_URL) return;
  sync();
  setInterval(sync, REFRESH_MS).unref();
}

// ---------- Matching names and locations ----------

const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const list = (s) => String(s || '').split(',').map(norm).filter(Boolean);

const opName = (op) => [op.first_name, op.last_name].filter(Boolean).join(' ');

// Who a calendar name refers to. In order:
//   1. full name ("Alex Jordy")
//   2. first name; if several share it, the one without nicknames (the others go by those)
//   3. nickname
function nameMatcher(operators) {
  const byFull = new Map();
  const byFirst = new Map();
  const byNickname = new Map();
  const push = (map, key, op) => map.set(key, [...(map.get(key) || []), op]);
  for (const op of operators) {
    push(byFull, norm(opName(op)), op);
    push(byFirst, norm(op.first_name), op);
    for (const nickname of list(op.calendar_names)) push(byNickname, nickname, op);
  }
  return (name) => {
    const key = norm(name);
    let found = byFull.get(key) || [];
    if (found.length !== 1) {
      found = byFirst.get(key) || [];
      if (found.length > 1) {
        const plain = found.filter((op) => !list(op.calendar_names).length);
        if (plain.length) found = plain;
      }
    }
    if (!found.length) found = byNickname.get(key) || [];
    if (found.length === 1) return { operator: { id: found[0].id, name: opName(found[0]) } };
    return { operator: null, problem: found.length ? 'ambiguous' : 'unknown' };
  };
}

function locationMatcher(locations) {
  return (event) => {
    const everything = norm([event.summary, event.location, event.production.title].join(' '));
    // Keywords set on a location win; the longest matching keyword or name is the most specific.
    let best = null;
    let bestLength = 0;
    for (const loc of locations) {
      for (const word of list(loc.calendar_match)) {
        if (` ${everything} `.includes(` ${word} `) && word.length > bestLength) [best, bestLength] = [loc, word.length];
      }
    }
    if (best) return best;
    // Locations without keywords match by name in the event's address (or its full title if it has
    // no address), so "Los Altos Hills" beats "Los Altos". Setting keywords turns this off for that
    // location.
    const place = norm(event.location || event.production.title);
    for (const loc of locations.filter((l) => !list(l.calendar_match).length)) {
      const name = norm(loc.name);
      if (name && ` ${place} `.includes(` ${name} `) && name.length > bestLength) [best, bestLength] = [loc, name.length];
    }
    return best;
  };
}

// The calendar between two dates, with operators and locations matched, plus a summary of
// names and productions that couldn't be matched in the coming weeks.
export function calendarView(from, to) {
  const operators = db.listOperators();
  const locations = db.locationsForCalendar();
  const matchName = nameMatcher(operators);
  const matchLocation = locationMatcher(locations);
  const overrides = db.calendarOverrides();
  const operatorById = new Map(operators.map((op) => [op.id, op]));
  const locationById = new Map(locations.map((loc) => [String(loc.id), loc]));
  const place = (loc) => (loc ? { id: loc.id, name: loc.name } : null);

  // Matched from the calendar first (`auto`), then any manual override on top.
  const resolve = (event) => {
    const auto = {
      location: place(matchLocation(event)),
      people: event.production.people.map((p) => ({ ...p, ...matchName(p.name) })),
    };
    // Saving an edit, even one that keeps the calendar's values, confirms the event.
    const edited = overrides.has(event.key);
    const override = overrides.get(event.key) || { location: null, operators: null };
    const overriddenPeople = override.operators?.filter((id) => operatorById.has(id)).map((id) => {
      const op = operatorById.get(id);
      return { name: op.first_name, trainee: false, operator: { id, name: opName(op) } };
    });
    return {
      ...event,
      production: {
        ...event.production,
        confirmed: event.production.confirmed || edited,
        edited,
        auto,
        location: override.location === null ? auto.location : place(locationById.get(override.location)),
        people: overriddenPeople ?? auto.people,
        overridden: { location: override.location !== null, people: override.operators !== null },
      },
    };
  };

  const events = cache.events
    .filter((e) => new Date(e.end) > from && new Date(e.start) < to)
    .map(resolve);

  const now = Date.now();
  const unknownNames = new Map();
  const ambiguousNames = new Map();
  const unplaced = new Map();
  for (const event of cache.events) {
    const start = new Date(event.start).getTime();
    if (event.cancelled || start < now - DAY || start > now + PROBLEM_DAYS * DAY) continue;
    const resolved = resolve(event).production;
    if (!resolved.confirmed) continue;
    for (const p of resolved.people) {
      if (p.problem === 'unknown') unknownNames.set(p.name, (unknownNames.get(p.name) || 0) + 1);
      if (p.problem === 'ambiguous') ambiguousNames.set(p.name, (ambiguousNames.get(p.name) || 0) + 1);
    }
    if (!resolved.location) unplaced.set(resolved.body, (unplaced.get(resolved.body) || 0) + 1);
  }
  const counted = (map) => [...map].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

  return {
    configured: Boolean(FEED_URL),
    syncedAt: cache.syncedAt,
    error: cache.error,
    events,
    problems: { unknownNames: counted(unknownNames), ambiguousNames: counted(ambiguousNames), unplaced: counted(unplaced) },
  };
}

// ---------- Coverage: which productions each location has, and whether anyone came ----------

const LATE_FOR_MS = 8 * 60 * 60 * 1000; // a missed production shows as late for this long after call time
const NEXT_DAYS = 60; // how far ahead to look for a location's next production

// Whether there's calendar data to show: configured, and fetched at least once.
export const calendarReady = () => Boolean(FEED_URL && cache.syncedAt);

// Per location id: the production being covered now (`current`), one whose call time has passed
// with nobody there (`late`), and the next one coming up (`next`). Worked out from the calendar
// and check-ins each time; nothing is stored.
//
// A production is covered once anyone has been checked in at its location at or after its call
// time (arriving early counts if they're still there at call time). It stays covered after they
// check out: end times are ignored.
export function coverage(now = new Date()) {
  const result = new Map();
  if (!FEED_URL) return result;
  const { events } = calendarView(new Date(now - LATE_FOR_MS), new Date(now.getTime() + NEXT_DAYS * DAY));
  const phones = new Map(db.listOperators().map((op) => [op.id, op.phone]));
  const slim = (e) => ({
    key: e.key,
    title: e.production.title,
    body: e.production.body,
    summary: e.summary,
    address: e.location,
    location: e.production.location,
    cancelled: e.cancelled,
    callAt: e.production.callAt,
    startAt: e.production.startAt,
    people: e.production.people.map((p) => ({
      name: p.name,
      trainee: p.trainee,
      operator: p.operator && { ...p.operator, phone: phones.get(p.operator.id) || '' },
    })),
  });

  const byLocation = new Map();
  for (const e of events) {
    const loc = e.production.location;
    // Only confirmed productions count; unconfirmed ones are for the calendar page.
    if (!loc || e.cancelled || !e.production.confirmed) continue;
    byLocation.set(loc.id, [...(byLocation.get(loc.id) || []), e]);
  }

  for (const [locationId, list] of byLocation) {
    const checkins = db.checkinsAtLocationSince(locationId, new Date(now - LATE_FOR_MS).toISOString());
    // Check-ins that cover a production: there at some point at or after its call time.
    const coveringCheckins = (e) => {
      const call = new Date(e.production.callAt).getTime();
      return checkins.filter((c) => new Date(c.in_at) <= now && (!c.out_at || new Date(c.out_at).getTime() > call));
    };
    const covered = (e) => coveringCheckins(e).length > 0;
    // How long after call time the first person arrived; 0 if someone was already there.
    const arrivedLateMs = (e) => {
      const call = new Date(e.production.callAt).getTime();
      const firstIn = Math.min(...coveringCheckins(e).map((c) => new Date(c.in_at).getTime()));
      return Math.max(0, firstIn - call);
    };
    // Call time passed, within the last LATE_FOR_MS.
    const started = list.filter((e) => {
      const call = new Date(e.production.callAt).getTime();
      return call <= now.getTime() && call > now.getTime() - LATE_FOR_MS;
    });
    const upcoming = list.filter((e) => new Date(e.production.callAt) > now);
    const current = started.filter(covered).at(-1);
    const late = started.filter((e) => !covered(e)).at(-1);
    result.set(locationId, {
      current: current ? { ...slim(current), arrivedLateMs: arrivedLateMs(current) } : null,
      late: late ? slim(late) : null,
      next: upcoming[0] ? slim(upcoming[0]) : null,
    });
  }
  return result;
}

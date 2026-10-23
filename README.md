# Control Room Tracker

Operators check in and out of council control rooms with a PIN, so you can see who is where and
when. Each location has its own secret check-in URL; a separate admin server shows who's checked
in where, and keeps a log of every check-in and the IP address it came from.

One Node process runs two servers:

| Server   | Default address  | Who reaches it                          |
|----------|------------------|-----------------------------------------|
| Check-in | `0.0.0.0:3000`   | The public internet (control room PCs)  |
| Admin    | `127.0.0.1:3001` | You, over Tailscale. It has no login.   |

Stack: Node 22.13+ (built-in `node:sqlite`), Express, plain HTML/JS, Tailwind.

Styling follows the 2026 KMVT brand guide and matches the city SOP site and KMVT Continuity:
brand purple, blue and green (in `src/styles.css`), and Jost as the free stand-in for Brandon
Grotesque and Futura PT. Fonts and logo are served from `static/`, so the public page makes no
third-party requests.

## Setup

```bash
npm install
npm run build      # builds static/app.css with Tailwind
cp .env.example .env
npm start
```

Then open the admin at http://127.0.0.1:3001, add a location, add operators, and open the
location's URL on that control room's PC.

While working on the pages, run `npm run watch:css` and `npm run dev` together.

## Configuration (`.env`)

- `PUBLIC_BASE_URL`: the address operators use for the check-in server, e.g.
  `https://checkin.example.org`. The admin builds each location's URL from it.
- `TRUST_PROXY`: set this if the check-in server sits behind a reverse proxy, or every check-in is
  logged with the proxy's IP. Use `loopback` when the proxy runs on the same machine.
- `ADMIN_HOST`: keep `127.0.0.1` and run `tailscale serve --bg 3001`, or set it to this machine's
  Tailscale IP (`100.x.y.z`). Don't set it to `0.0.0.0` on an internet-facing machine.
- `DB_PATH`: SQLite file, `data/tracker.db` by default. Back this file up.
- `CALENDAR_ICS_URL`: the operations Google Calendar's public iCal feed, for the Calendar page:
  `https://calendar.google.com/calendar/ical/<calendar id>/public/basic.ics`, where the calendar ID
  is the `src=` part of its embed link. Leave unset to turn the Calendar page off.

## How it behaves

**Check-in page** (`/c/<secret>`): when nobody is checked in, it shows a PIN pad. After an
operator checks in, the page stays on them: their first name, check-in time and elapsed time, with
a Check out button (no PIN needed, but it asks to confirm). "Another operator checking in?" brings
the PIN pad back for the rare second operator. Unknown URLs get a plain 404.

- Anyone who has the URL can see the first name of whoever is checked in and check them out. Every
  check-out is logged with its IP.
- Checking in while already checked in at the same location just says so.
- Checking in while still checked in at *another* location checks them out of the old one and
  flags it "Didn't check out" in the log, so you can fix the real check-out time.
- After 10 wrong PINs in 15 minutes, an IP is blocked for 15 minutes. Wrong PINs and lockouts are
  recorded in the database's `events` table but not shown in the admin.

**IP tracking**: every check-in and check-out records the IP and browser. Nothing is blocked by
IP. One from an IP that has never been used at that location before gets a "New" badge, and the
Locations page lists the IPs each location has used.

**Admin**
- Dashboard: every location, staffed (green, with who, check-in time and elapsed time) or
  unstaffed (gray, with who was there last), and a button to check someone out. Anyone checked in
  for over 12 hours is highlighted.
- Operators: name, phone, PIN (4–8 digits, unique). Deleting an operator frees their PIN and keeps
  their past check-ins.
- Locations: the check-in URL for each, with Copy and "New URL" (the old URL stops working).
- Log: the latest 500 check-ins, filterable by operator and location. Edit (or delete) any of them,
  add one by hand, and export what's shown to CSV.

**Calendar** (admin): productions from the operations Google Calendar, refreshed every 5 minutes,
as a month grid or a week list.
- A production is any event with a call time and a start time, in its title (council meetings,
  e.g. `MVCC - Call Time 5:30 PM | Start Time 6:30 PM - Aubrey`) or its description (other shoots).
  Everything else on the calendar is ignored. The event's time in Google is the call time; the start
  time comes from the text. If the text's call time disagrees, it's flagged "Title says call …".
- Whoever is named after the last " - " in the title is assigned (`William & Moses Training` is
  William, with Moses training; `TBD` is unassigned). A name matches an operator's full name, then
  first name (when several share it, the one without nicknames), then nicknames set on the Operators
  page. Names matching nobody, or more than one operator, are listed at the top of the page.
- A location with calendar keywords (set on the Locations page, e.g. its street address) gets the
  productions mentioning them. Locations without keywords match by name in the production's address;
  the longest match wins, so "Los Altos Hills" beats "Los Altos".
- Any production's location and operators can be set by hand with Edit; that's kept across
  refreshes (in the `calendar_overrides` table) until reset.
- Repeating events, skipped dates and one-off changes are expanded with ical.js. The calendar
  itself isn't stored in the database.

**Live updates**: every page, admin and check-in, updates on its own the moment anything changes,
over a WebSocket (`/api/live` and `/c/<secret>/live`) that reconnects by itself if dropped.
`tailscale serve` and Caddy pass WebSockets through as-is; nginx needs the usual
`proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`.

Times of day use colons (24-hour HH:MM, e.g. 14:42); lengths of time use units, so the two never
look alike. Running timers tick every second (34s, 12m 04s, 2h 05m 09s); finished ones are to the
minute (12m, 3h 05m). US phone numbers show as (XXX) XXX-XXXX.

## Stress test

```bash
npm run stress
```

Starts its own server on ports 3200/3201 with a throwaway database (your data is never touched),
runs 10,000 check-in/out cycles from 150 operators at once with wrong PINs and forgotten
check-outs mixed in, checks the database matches exactly, then adds 200,000 older check-ins and
times every page. Add `-- --keep` to leave that server up and look at the pages.

PINs are stored in plain text so the admin can show them; with 4–8 digits, hashing wouldn't
protect them anyway. The admin server's only protection is network access, so keep it on
Tailscale.

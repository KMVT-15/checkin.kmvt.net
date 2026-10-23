// Helpers shared by every admin page.

async function api(path, method = 'GET', data) {
  const options = { method, headers: {} };
  if (method !== 'GET') {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(data ?? {});
  }
  const res = await fetch('/api' + path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

const fullName = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ') || 'Unknown';

const pad = (n) => String(n).padStart(2, '0');

// Fixed times are 24-hour HH:MM, e.g. 18:02.
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// "Thu, Oct 22"
function fmtDate(iso) {
  return iso ? new Date(iso).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '';
}

// "Thu, Oct 22 · 18:02"
function fmtDateTime(iso) {
  return iso ? `${fmtDate(iso)} · ${fmtTime(iso)}` : '';
}

// Lengths of time use units so they never look like a time of day (those use colons).
// A finished one, to the minute: 45s, 12m, 3h 05m.
function fmtDuration(ms) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor(secs / 60) % 60;
  if (h) return `${h}h ${pad(m)}m`;
  return m ? `${m}m` : `${secs}s`;
}

// A running timer, to the second: 34s, 12m 04s, 2h 05m 09s.
function fmtTimer(ms) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor(secs / 60) % 60;
  const s = secs % 60;
  if (h) return `${h}h ${pad(m)}m ${pad(s)}s`;
  return m ? `${m}m ${pad(s)}s` : `${s}s`;
}

const elapsed = (iso) => fmtTimer(Date.now() - new Date(iso));

// (408) 555-3344 for US numbers; anything else is shown as typed.
function fmtPhone(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : phone ?? '';
}

function phoneLink(phone, cls = '') {
  return phone ? `<a href="tel:${esc(phone)}" class="hover:underline ${cls}">${esc(fmtPhone(phone))}</a>` : '';
}

// "2026-10-22T18:05:09" in local time, for <input type="datetime-local" step="1">.
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function ipCell(ip, isNew, userAgent) {
  if (!ip) return '<span class="text-muted">—</span>';
  const title = userAgent ? ` title="${esc(userAgent)}"` : '';
  const flag = isNew
    ? ' <span class="badge bg-tint-yellow text-accent-yellow" title="First time this IP has been used at this location">New</span>'
    : '';
  return `<span class="font-mono text-xs text-muted"${title}>${esc(ip)}</span>${flag}`;
}

const EVENT_TYPES = {
  check_in: ['Checked in', 'bg-tint-green text-accent-green'],
  check_out: ['Checked out', 'bg-tint-blue text-kmvt-blue'],
  failed_pin: ['Wrong PIN', 'bg-tint-red text-accent-red'],
  locked_out: ['Locked out', 'bg-accent-red text-white'],
  auto_closed: ["Didn't check out", 'bg-tint-yellow text-accent-yellow'],
  admin_check_out: ['Checked out by admin', 'bg-tint-gray text-accent-gray'],
};

function eventBadge(type) {
  const [label, cls] = EVENT_TYPES[type] || [type, 'bg-tint-gray text-accent-gray'];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

// Something failed (the server said no, or it couldn't be reached). Successes need no message:
// the page updates itself.
function showError(message) {
  const el = document.createElement('div');
  el.className = 'fixed right-4 bottom-4 z-50 rounded bg-accent-red px-4 py-2 font-heading text-sm font-bold text-white shadow-lg';
  el.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), 5000);
}

// Runs an async action and shows any error.
async function attempt(fn) {
  try {
    return await fn();
  } catch (err) {
    showError(err.message);
  }
}

// A modal in the site's style, used instead of the browser's confirm() and prompt().
// With `value` it asks for text and resolves to it (`optional` allows it blank). With `choices`
// ([{ value, label }]) it asks to pick one and resolves to its value. Otherwise it resolves to true.
// Cancel, Escape or clicking outside resolves to null.
function modal({ title, message = '', value = null, optional = false, placeholder = '', choices = null, confirmLabel = 'OK', danger = false }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'dialog';
  dialog.innerHTML = `
    <form class="space-y-4 p-6">
      <h2 class="section-title"></h2>
      ${message ? '<p class="message"></p>' : ''}
      ${value !== null ? `<input class="input" name="value" ${optional ? '' : 'required'} autocomplete="off">` : ''}
      ${choices ? `<div class="space-y-1">${choices.map((c, i) => `
        <label class="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-card">
          <input type="radio" name="choice" value="${esc(c.value)}" class="accent-kmvt-purple" ${i === 0 ? 'checked' : ''} required>
          ${esc(c.label)}
        </label>`).join('')}</div>` : ''}
      <div class="flex justify-end gap-2">
        <button type="button" class="btn" data-cancel>Cancel</button>
        <button type="submit" class="btn ${danger ? 'border-accent-red bg-accent-red text-white hover:bg-accent-red hover:brightness-110' : 'btn-primary'}"></button>
      </div>
    </form>`;
  dialog.querySelector('h2').textContent = title;
  if (message) dialog.querySelector('.message').textContent = message;
  dialog.querySelector('[type="submit"]').textContent = confirmLabel;
  const form = dialog.querySelector('form');
  if (value !== null) Object.assign(form.elements.value, { value, placeholder });
  document.body.append(dialog);

  return new Promise((resolve) => {
    // Every way out calls this directly rather than relying on the dialog's "close" event, which
    // some browsers don't fire for a dialog opened on top of another one.
    const finish = (result) => {
      if (!dialog.isConnected) return;
      dialog.close();
      dialog.remove();
      resolve(result);
    };
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      finish(value !== null ? form.elements.value.value.trim() : choices ? form.elements.choice.value : true);
    });
    dialog.querySelector('[data-cancel]').addEventListener('click', () => finish(null));
    dialog.addEventListener('click', (e) => { if (e.target === dialog) finish(null); });
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); }); // Escape
    dialog.addEventListener('close', () => finish(null));
    dialog.showModal();
    if (value !== null) form.elements.value.select();
  });
}

// Live updates: calls `onChange` when the page opens, whenever the server reports a change, and
// after reconnecting. Elements with data-since="<iso>" show a ticking elapsed time, and
// data-until="<iso>" a countdown.
function live(onChange) {
  // At most one reload at a time; changes that arrive meanwhile trigger one more afterwards.
  let loading = false;
  let again = false;
  const refresh = async () => {
    if (loading) { again = true; return; }
    loading = true;
    try {
      await onChange();
    } finally {
      loading = false;
      if (again) { again = false; refresh(); }
    }
  };

  let retries = 0;
  const connect = () => {
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live`);
    socket.onopen = () => { retries = 0; refresh(); };
    socket.onmessage = refresh;
    socket.onclose = () => setTimeout(connect, Math.min(1000 * 2 ** retries++, 15000));
  };
  connect();
  refresh();
}

setInterval(() => {
  for (const el of document.querySelectorAll('[data-since]')) el.textContent = elapsed(el.dataset.since);
  for (const el of document.querySelectorAll('[data-until]')) el.textContent = fmtTimer(new Date(el.dataset.until) - Date.now());
}, 1000);

function renderNav() {
  const links = [
    ['/', 'Dashboard'],
    ['/calendar', 'Calendar'],
    ['/operators', 'Operators'],
    ['/locations', 'Locations'],
    ['/log', 'Log'],
  ];
  const current = location.pathname.replace(/\.html$/, '').replace(/\/index$/, '/');
  document.getElementById('nav').innerHTML = `
    <header class="mx-auto max-w-6xl px-4 pt-6">
      <div class="flex flex-wrap items-end justify-between gap-4 border-b-[3px] border-kmvt-purple pb-3">
        <a href="/" class="logo-lockup block h-8 text-kmvt-purple" aria-label="KMVT 15 Silicon Valley Community Media"></a>
        <nav class="flex items-center gap-1">
          ${links.map(([href, label]) => `
            <a href="${href}" class="rounded px-3 py-1.5 font-heading text-sm font-bold ${current === href ? 'bg-tint-purple text-kmvt-purple' : 'text-muted hover:bg-card hover:text-ink'}">${label}</a>
          `).join('')}
        </nav>
      </div>
    </header>`;
}

renderNav();

// WebSockets that tell open pages "something changed", so they reload their data without anyone
// refreshing. Only the word "changed" goes over the socket; pages fetch the data as usual.
// Browsers don't count WebSockets toward their 6-connections-per-server limit, so every tab can
// have its own.
import { WebSocketServer } from 'ws';

const wss = new WebSocketServer({ noServer: true });
const clients = new Map(); // socket -> location id, or null for admin pages (they hear everything)

// Accept WebSocket connections on `server`. `resolve(req)` returns the location id for a check-in
// page, null for an admin page, or undefined to refuse the connection.
export function attach(server, resolve) {
  server.on('upgrade', (req, socket, head) => {
    const locationId = resolve(req);
    if (locationId === undefined) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.set(ws, locationId);
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('close', () => {
        clients.delete(ws);
        due.delete(ws);
      });
      ws.on('error', () => ws.terminate());
    });
  });
}

// Pass the location where the change happened, or nothing if it could affect any location.
// Notices are batched: each page hears at most one "changed" per 100 ms, however busy it gets.
const due = new Set();
let flushTimer = null;

export function changed(locationId = null) {
  for (const [ws, subscribedTo] of clients) {
    if (subscribedTo === null || locationId === null || subscribedTo === locationId) due.add(ws);
  }
  flushTimer ??= setTimeout(flush, 100);
}

function flush() {
  flushTimer = null;
  for (const ws of due) if (ws.readyState === ws.OPEN) ws.send('changed');
  due.clear();
}

// Ping every 30 seconds: keeps idle connections open through proxies, and drops sockets whose
// page vanished without closing them (a PC that lost power, say).
setInterval(() => {
  for (const ws of clients.keys()) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000).unref();

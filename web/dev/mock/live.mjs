// Fake /ws/live: status + JPEG frames out, LiveClientMessage in (input applies only while the owner drives).
import { WebSocket, WebSocketServer } from 'ws';
import { browserStatus, emitStatus } from './state.mjs';

const INPUT_TYPES = new Set(['mouse', 'wheel', 'key', 'text', 'nav', 'tab']);
const FORWARDED = new Set(['action', 'step', 'agent.status']);

export function createLiveHub(getState, { frameMs = 150, idleFrameMs = 2500, startDelayMs = 800 } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const clients = new Set();
  const inputLog = [];

  const send = (c, msg) => {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
  };
  const status = () => ({ type: 'status', status: browserStatus(getState()) });

  function onMessage(c, data, isBinary) {
    const s = getState();
    let msg;
    try {
      msg = isBinary ? null : JSON.parse(data.toString('utf8'));
    } catch {
      msg = null;
    }
    if (!msg || typeof msg.type !== 'string') return send(c, { type: 'error', message: 'Unreadable message' });
    inputLog.push({ at: Date.now(), control: s.control, msg });
    if (inputLog.length > 2000) inputLog.splice(0, inputLog.length - 2000);
    if (msg.type === 'quality') c.quality = Math.max(20, Math.min(90, Number(msg.quality) || 60));
    else if (msg.type === 'refresh') c.wantsFrame = true;
    else if (msg.type === 'control' && (msg.control === 'human' || msg.control === 'agent')) {
      s.control = msg.control;
      s.browser.touch(true);
      emitStatus(s);
    } else if (INPUT_TYPES.has(msg.type) && s.control === 'human' && s.browser.running) s.browser.input(msg);
  }

  function connect(ws) {
    const s = getState();
    const c = { ws, quality: 60, sentVersion: 0, lastSent: 0, wantsFrame: true };
    clients.add(c);
    s.viewers = clients.size;
    send(c, status());
    if (!s.browser.running && !s.startTimer) {
      // Like browser.ensureStarted(): a viewer connecting boots the browser in the background.
      s.startTimer = setTimeout(() => {
        s.startTimer = null;
        s.browser.running = true;
        s.browser.touch(true);
      }, startDelayMs);
    }
    ws.on('message', (data, isBinary) => onMessage(c, data, isBinary));
    ws.on('close', () => {
      clients.delete(c);
      getState().viewers = clients.size;
    });
    ws.on('error', () => clients.delete(c));
  }

  const timer = setInterval(() => {
    const b = getState().browser;
    if (!clients.size || !b.running) return;
    if (b.animating()) b.version++;
    const now = Date.now();
    for (const c of clients) {
      if (c.ws.readyState !== WebSocket.OPEN || c.ws.bufferedAmount > 2_000_000) continue;
      if (c.wantsFrame || c.sentVersion !== b.version || now - c.lastSent > idleFrameMs) {
        c.ws.send(b.frame(c.quality), { binary: true });
        c.sentVersion = b.version;
        c.lastSent = now;
        c.wantsFrame = false;
      }
    }
  }, frameMs);
  timer.unref?.();

  return {
    inputLog,
    get size() {
      return clients.size;
    },
    /** Subscribes the hub to a (new) state's event bus. */
    attach(s) {
      s.listeners.add((ev) => {
        if (ev.type === 'browser') for (const c of clients) send(c, { type: 'status', status: ev.data });
        else if (FORWARDED.has(ev.type)) for (const c of clients) send(c, { type: 'event', event: ev });
      });
    },
    handleUpgrade(req, socket, head) {
      if (getState().wsDown) {
        socket.destroy();
        return;
      }
      if (!getState().auth.authenticated) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, connect);
    },
    dropAll() {
      for (const c of clients) c.ws.terminate();
      clients.clear();
    },
    close() {
      clearInterval(timer);
      this.dropAll();
      wss.close();
    },
  };
}

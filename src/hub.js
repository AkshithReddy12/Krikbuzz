// WebSocket hub: sends every ball of a match to every connected fan.
// Balls always come from the database. wake() only says "look now", so a missed
// wake-up delays a ball by up to pollMs but never loses it. The poll also picks
// up balls bowled by another copy of the server when Redis (see bus.js) is off or down.
import { WebSocketServer } from 'ws';
import { ballsSince, getMatch, isSeq, publicBall } from './matches.js';

const frame = (row) => ({ seq: row.seq, data: JSON.stringify({ type: 'ball', ...publicBall(row) }) });

export function createHub({
  pollMs = 400, heartbeatMs = 30_000, aliveMs = 10_000, maxBufferedBytes = 1e6, replayBatch = 500, closeMs = 5000,
} = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const channels = new Map(); // matchId -> { fans, lastSeq, reading, readAgain }

  // A fan too slow to keep up is dropped; they reconnect with their last seq.
  function send(fan, data) {
    if (fan.ws.bufferedAmount > maxBufferedBytes) fan.ws.terminate();
    else fan.ws.send(data, () => {});
  }

  function sendBall(fan, { seq, data }) {
    if (seq <= fan.seq) return; // already replayed
    fan.seq = seq;
    send(fan, data);
  }

  // Sends new balls. One read per match at a time keeps them in order.
  async function wake(matchId) {
    const channel = channels.get(matchId);
    if (!channel) return;
    channel.readAgain = true;
    if (channel.reading) return;
    channel.reading = true;
    try {
      while (channel.readAgain) {
        channel.readAgain = false;
        for (const ball of (await ballsSince(matchId, channel.lastSeq)).map(frame)) {
          channel.lastSeq = ball.seq;
          for (const fan of channel.fans) {
            if (fan.waiting) fan.waiting.push(ball);
            else sendBall(fan, ball);
          }
        }
      }
    } catch (err) {
      console.error('hub could not read balls, retrying:', err.message);
    }
    channel.reading = false;
  }

  // Replays missed balls in batches, so a long replay can't fill memory. Live
  // balls queue in fan.waiting, and sendBall skips any the replay covered.
  async function replay(fan, matchId) {
    let rows;
    do {
      rows = await ballsSince(matchId, fan.seq, replayBatch);
      await Promise.all(rows.map(frame).map(({ seq, data }) => new Promise((sent) => {
        fan.seq = seq;
        fan.ws.send(data, sent);
      })));
    } while (rows.length === replayBatch && fan.ws.readyState === fan.ws.OPEN);
    const { waiting } = fan;
    fan.waiting = null;
    waiting.forEach((ball) => sendBall(fan, ball));
  }

  function join(ws, match, since) {
    const channel = channels.get(match.id) ?? { fans: new Set(), lastSeq: match.last_seq };
    channels.set(match.id, channel);
    // A since from the future would silence the fan, so cap it at the last ball.
    const fan = { ws, seq: Math.min(since ?? match.last_seq, match.last_seq), waiting: [] };
    channel.fans.add(fan); // before the replay reads, so no ball falls in between
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => { ws.silent = false; });
    ws.on('close', () => {
      channel.fans.delete(fan);
      if (channel.fans.size === 0 && channels.get(match.id) === channel) channels.delete(match.id);
    });
    replay(fan, match.id).catch((err) => {
      console.error('replay failed:', err.message);
      ws.close(1011, 'replay failed, reconnect'); // never go live with a gap
    });
  }

  async function onUpgrade(req, socket, head) {
    const reject = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on('error', () => socket.destroy());
    try {
      const url = new URL(`http://localhost${req.url}`);
      const since = url.searchParams.get('since');
      if (url.pathname !== '/ws') return reject('404 Not Found');
      if (since !== null && !isSeq(since)) return reject('400 Bad Request');
      const match = await getMatch(url.searchParams.get('matchId'));
      if (!match) return reject('404 Not Found');
      wss.handleUpgrade(req, socket, head, (ws) => join(ws, match, since === null ? null : Number(since)));
    } catch (err) {
      console.error('websocket connect failed:', err.message);
      reject('503 Service Unavailable');
    }
  }

  const poll = setInterval(() => channels.forEach((_, id) => wake(id)), pollMs);
  // Finds connections that died silently, such as a phone that lost network.
  const heartbeat = setInterval(() => wss.clients.forEach((ws) => {
    if (ws.silent) return ws.terminate();
    ws.silent = true; // until the pong arrives
    ws.ping(() => {});
  }), heartbeatMs);
  // Browsers hide pings from the page, so it gets a message too. It drops a connection silent for 20 seconds.
  const alive = setInterval(() => channels.forEach(({ fans }) => fans.forEach((fan) => send(fan, '{"type":"alive"}'))), aliveMs);

  return {
    attach: (server) => server.on('upgrade', onUpgrade),
    wake,
    isWatched: (matchId) => channels.has(matchId),
    watched: () => [...channels.keys()],
    // Sends any other message, such as chat, to every fan of a match.
    broadcast(matchId, message) {
      const data = JSON.stringify(message);
      channels.get(matchId)?.fans.forEach((fan) => send(fan, data));
    },
    close() {
      [poll, heartbeat, alive].forEach((timer) => clearInterval(timer));
      wss.clients.forEach((ws) => ws.close(1001, 'server restarting'));
      // A frozen fan never answers the close, and must not hold up a deploy.
      setTimeout(() => wss.clients.forEach((ws) => ws.terminate()), closeMs).unref();
    },
  };
}

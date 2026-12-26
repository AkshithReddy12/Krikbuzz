// Keeps several copies of the server in step through Redis pub/sub, so fans see the
// same match whichever copy they are connected to.
// Redis only carries news: everything is stored in Postgres first. While Redis is down,
// each copy still serves its own fans, and balls reach all of them through the hub's
// poll. Once it is back, pages are told to load the rest of what they missed.
import { randomUUID } from 'node:crypto';
import { createClient } from '@redis/client';

export function createBus({ url, hub, channel = 'krikbuzz', beatMs = 5000 }) {
  if (!url) return { wake: hub.wake, broadcast: hub.broadcast, isWatched: hub.isWatched, close() {} }; // one copy
  const me = randomUUID();
  const watched = new Map(); // matchId -> when another copy last said it has fans there
  let publisher, subscriber, lastHeard, down = false;
  const isRecent = (time) => Date.now() - time < beatMs * 3;

  // Never waited for, and never throws: a Redis problem must not hold up the match.
  const publish = (news) => { publisher.publish(channel, JSON.stringify({ from: me, ...news })).catch(() => {}); };

  const refreshFans = () => hub.watched().forEach((id) => hub.broadcast(id, { type: 'refresh' }));

  function hear({ from, watching, wake, matchId, message, refresh }) {
    if (from === me) { // our own fans have it already, but it proves that Redis works both ways
      lastHeard = Date.now();
      if (!down) return;
      down = false;
      console.log('redis is back');
      refreshFans();
      publish({ refresh: true });
      return;
    }
    watching?.forEach((id) => watched.set(id, Date.now()));
    if (wake) hub.wake(wake);
    if (message) hub.broadcast(matchId, message);
    if (refresh) refreshFans();
  }

  function setDown(reason) {
    if (!down) console.error('redis is down, so other copies miss live messages:', reason);
    down = true;
  }

  const beat = () => publish({ watching: hub.watched() });

  function open() {
    // Without the offline queue, a long outage can't fill memory or end in a flood of old news.
    const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 2000, reconnectStrategy: (tries) => Math.min(100 * 2 ** tries, 2000) } });
    client.on('error', (err) => setDown(err.message || err.code));
    client.on('ready', beat);
    return client;
  }

  function start() {
    [publisher, subscriber].forEach((client) => client?.destroy());
    lastHeard = Date.now();
    [publisher, subscriber] = [open(), open()];
    publisher.connect().catch(() => {}); // it keeps trying, and 'error' logs why
    subscriber.connect().then(() => subscriber.subscribe(channel, (text) => {
      try { hear(JSON.parse(text)); } catch (err) { console.error('could not use a message from redis:', err.message); }
    })).then(beat).catch(() => {});
  }
  start();

  const timer = setInterval(() => {
    if (isRecent(lastHeard)) return beat();
    setDown('no answer'); // a connection can die without an error, so start again
    start();
  }, beatMs);

  return {
    wake(matchId) { hub.wake(matchId); publish({ wake: matchId }); },
    broadcast(matchId, message) { hub.broadcast(matchId, message); publish({ matchId, message }); },
    isWatched: (matchId) => hub.isWatched(matchId) || isRecent(watched.get(matchId) ?? 0),
    close() {
      clearInterval(timer);
      [publisher, subscriber].forEach((client) => client.destroy());
    },
  };
}

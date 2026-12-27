// Usage: npm run load-test -- https://the-live-link.example 50
// Opens many fans at once and checks that every ball reaches every fan in time, with no
// gap and no repeat, also after they lose their connection. It only reads: no accounts.
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

// How far this computer's clock is behind the server's, to within about 0.1 s. The Date
// header has whole seconds, so this waits for the moment it changes.
async function clockGap(url) {
  for (let before, tries = 0; tries < 60; tries++) {
    const start = Date.now();
    const date = Date.parse((await fetch(`${url}/api/health`)).headers.get('date'));
    if (before && date > before) return date - (start + Date.now()) / 2;
    before = date;
    await sleep(20);
  }
  throw new Error('the server\'s clock doesn\'t move');
}

// `limitMs` is from the ball being stored to a fan receiving it.
export async function loadTest({ url, fans: count = 50, matchId = 'demo', watchMs = 20_000, awayMs = 6000, catchUpMs = 15_000, limitMs = 1000, log = console.log }) {
  const problems = new Set(), fans = [], delays = [];
  const latest = () => Math.max(...fans.map((fan) => fan.last ?? 0));

  // `since` 0 may start at a later ball than 1, because old games are cleared.
  function connect(fan, since) {
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws?matchId=${matchId}&since=${since}`);
    const missed = latest(); // a fan is live once it has every ball up to here
    Object.assign(fan, { ws, last: since || undefined, liveAt: Infinity });
    ws.on('open', () => { if (since >= missed) fan.liveAt = Date.now(); });
    ws.on('error', (err) => problems.add(`a connection failed: ${err.message}`));
    ws.on('close', (code) => { if (fan.ws === ws) problems.add(`the server closed a connection (${code})`); });
    ws.on('message', (data) => {
      const { type, seq, at } = JSON.parse(data);
      if (type !== 'ball' || fan.ws !== ws) return;
      if (fan.last && seq !== fan.last + 1) problems.add(`ball ${seq} came after ball ${fan.last}`);
      fan.last = seq;
      // Balls that wait behind a replay are left out: how long that takes is measured by caughtUp.
      const age = Date.now() + gap - Date.parse(at);
      if (age < Date.now() - fan.liveAt) delays.push(Math.round(age));
      if (seq >= missed) fan.liveAt = Math.min(fan.liveAt, Date.now());
    });
  }
  function drop(fan) {
    const { ws } = fan;
    fan.ws = null;
    ws.terminate();
  }

  // Waits until these fans have every ball bowled up to now. Returns how long it took.
  async function caughtUp(group, target, what) {
    const start = Date.now();
    while (group.some((fan) => !(fan.last >= target))) {
      if (Date.now() - start > catchUpMs) {
        problems.add(`${what}: ${group.filter((fan) => !(fan.last >= target)).length} of ${group.length} fans didn't get every ball in ${catchUpMs / 1000} s`);
        break;
      }
      await sleep(10);
    }
    return Date.now() - start;
  }

  // Prints the delays since the last call.
  function report(what) {
    const sorted = delays.splice(0).sort((a, b) => a - b);
    const at = (part) => sorted[Math.ceil(sorted.length * part) - 1];
    if (!sorted.length) return problems.add(`${what}: no new ball arrived`);
    log(`${what}: ${sorted.length} deliveries, half within ${at(0.5)} ms, 99% within ${at(0.99)} ms, slowest ${at(1)} ms`);
    if (at(1) > limitMs) problems.add(`${what}: a ball took ${at(1)} ms to reach a fan`);
  }

  const gap = await clockGap(url);
  const res = await fetch(`${url}/api/matches/${matchId}/balls`);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const now = (await res.json()).balls.at(-1)?.seq ?? 0;
  const add = (since) => { const fan = {}; fans.push(fan); connect(fan, since); return fan; };

  const first = Array.from({ length: count }, () => add(now));
  await sleep(watchMs);
  await caughtUp(first, latest(), 'watching');
  report(`${count} fans watching`);

  const lost = first.slice(0, Math.ceil(count / 2));
  lost.forEach(drop);
  await sleep(awayMs);
  lost.forEach((fan) => connect(fan, fan.last));
  log(`${lost.length} fans back after ${awayMs / 1000} s: caught up in ${await caughtUp(lost, latest(), 'reconnecting')} ms`);

  const everything = Array.from({ length: count }, () => add(0));
  log(`${count} more fans asking for every ball at once: caught up in ${await caughtUp(everything, latest(), 'asking for every ball')} ms`);
  await sleep(watchMs / 2);
  await caughtUp(fans, latest(), 'at the end');
  report(`${fans.length} fans, during and after that`);

  fans.forEach(drop);
  return [...problems];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [url = 'http://localhost:3000', fans = 50] = process.argv.slice(2);
  const problems = await loadTest({ url: url.replace(/\/$/, ''), fans: Number(fans) }).catch((err) => [err.message]);
  console.log(problems.length ? `FAILED\n- ${problems.join('\n- ')}` : 'PASSED: every ball reached every fan within 1 second, with no gap and no repeat');
  process.exitCode = problems.length ? 1 : 0;
}

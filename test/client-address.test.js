import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { clientAddress } from '../src/client-address.js';
import { pool, query } from '../src/db.js';
import { migrate } from '../scripts/migrate.js';

after(() => pool.end());

const from = (value, ip = '10.0.0.1', header = 'cf-connecting-ip') =>
  clientAddress({ ip, get: (name) => (name === 'cf-connecting-ip' ? value : undefined) }, header);

test('the named header decides, and only when it holds one address', () => {
  assert.equal(from('203.0.113.9'), '203.0.113.9');
  assert.equal(from('203.0.113.9', '10.0.0.1', ''), '10.0.0.1', 'no header named, so none is believed');
  for (const odd of [undefined, '', 'junk', '1.2.3.4, 5.6.7.8', '1.2.3.4:80']) assert.equal(from(odd), '10.0.0.1');
});

test('one IPv6 network counts as one address, however it is written', () => {
  const same = ['2001:db8:0:7::1', '2001:0DB8::7:a:b:c:d', '2001:db8:0:7:ffff:ffff:ffff:ffff', '2001:db8:0:7::1.2.3.4'];
  for (const ip of same) assert.equal(from(ip), '2001:db8:0:7::/64', ip);
  assert.equal(from('2001:db8:0:8::1'), '2001:db8:0:8::/64');
  assert.equal(from('::1'), '0:0:0:0::/64');
  assert.equal(from('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(from('::ffff:203.0.113.9'), '203.0.113.9', 'not one address for all of IPv4');
});

// The real server, set up as on Render, where the number of proxies changes between requests.
async function start(t) {
  const code = "import('./src/app.js').then(({ createApp }) => { const s = createApp().listen(0, () => console.log(s.address().port)); })";
  const env = { ...process.env, CLIENT_IP_HEADER: 'CF-Connecting-IP', TRUST_PROXY_HOPS: '1' };
  const server = spawn(process.execPath, ['-e', code], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => server.kill());
  const [port] = await once(server.stdout, 'data');
  return (path, options) => fetch(`http://127.0.0.1:${Number(port)}/api${path}`, options);
}

test('health says if the header arrives', async (t) => {
  const call = await start(t);
  const health = async (headers) => (await call('/health', { headers })).json();
  assert.deepEqual(await health({ 'cf-connecting-ip': '203.0.113.9' }), { status: 'ok', proxyHops: 0, clientIpHeader: true });
  assert.deepEqual(await health({}), { status: 'ok', proxyHops: 0, clientIpHeader: false });
});

test('wrong passwords count for the address in the header, whatever the proxies or X-Forwarded-For say', async (t) => {
  if (!(await query('SELECT 1').then(() => true, () => false))) return t.skip('Postgres is not running');
  await migrate({ log: () => {} });
  const email = `address-${process.pid}-${Date.now()}@test.local`;
  t.after(() => query('DELETE FROM rate_limits WHERE strpos(key, $1) > 0', [email]));
  const call = await start(t);
  const login = async (ip, i) => (await call('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, 'x-forwarded-for': `6.6.6.${i}, ${ip}, 10.0.0.${i}` },
    body: JSON.stringify({ email, password: `wrong ${i}` }),
  })).status;
  const statuses = [];
  for (let i = 0; i < 13; i++) statuses.push(await login('203.0.113.9', i));
  assert.deepEqual(statuses, [...Array(10).fill(401), 429, 429, 429]);
  assert.equal(await login('198.51.100.7', 12), 401, 'another network, behind the same proxy, is not blocked');
});

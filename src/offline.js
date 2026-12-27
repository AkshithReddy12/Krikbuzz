// Builds /sw.js, the script that lets the page open without internet.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// `extra` maps the address of each file outside the public folder to its place on disk.
export function serviceWorker(publicDir, extra) {
  const script = readFileSync(join(publicDir, 'sw.js'), 'utf8');
  const files = readdirSync(publicDir).filter((name) => name !== 'sw.js').map((name) => [`/${name}`, join(publicDir, name)]);
  const all = [...files, ...Object.entries(extra)].sort(([a], [b]) => (a < b ? -1 : 1));
  const hash = createHash('sha256').update(script);
  for (const [path, place] of all) hash.update(path).update(readFileSync(place));
  const paths = all.map(([path]) => (path === '/index.html' ? '/' : path));
  const version = hash.digest('hex').slice(0, 16);
  return { version, script: `const VERSION = '${version}';\nconst FILES = ${JSON.stringify(paths)};\n${script}` };
}

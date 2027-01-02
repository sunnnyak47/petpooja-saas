/**
 * frontend/src/lib/api.js already unwraps the HTTP body, so `r.data.data` with
 * no fallback to `r.data` is always undefined: the screen silently renders
 * empty. This shipped an empty POS menu once; keep it from coming back.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../frontend/src');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return walk(p);
  return /\.jsx?$/.test(e.name) ? [p] : [];
});

test('no API response is unwrapped twice without a fallback', () => {
  const bad = [];
  for (const file of walk(ROOT)) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const hit = line.match(/\b(r|res|\w+Res)\.data\??\.data(?![\w])(.*)/);
      // A plain `r.data` elsewhere on the line is the fallback.
      const fallback = hit && new RegExp(`\\b${hit[1]}\\??\\.data(?!\\??\\.data)`);
      if (hit && !/^\s*(\*|\/\/)/.test(line) && !fallback.test(line)) {
        bad.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  expect(bad).toEqual([]);
});

#!/usr/bin/env node
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = resolve('dist');
if (!existsSync(join(dist, 'index.html'))) {
  console.error('dist/index.html not found — run `npm run build` first.');
  process.exit(1);
}
const html = readFileSync(join(dist, 'index.html'));
const gz = (buf) => gzipSync(buf, { level: 9 }).length;
const kb = (n) => `${(n / 1024).toFixed(2)} KB`;

// Extract initial assets referenced directly by index.html.
const refs = new Set();
const re = /(?:src|href)="([^"]+)"/g;
let m;
while ((m = re.exec(html.toString('utf8')))) {
  const path = m[1];
  // Match /assets/... at root or under a GitHub Pages project base (/repo/assets/...).
  const marker = '/assets/';
  const idx = path.indexOf(marker);
  if (idx >= 0 && /\.(js|css)$/.test(path)) refs.add(path.slice(idx + 1));
}
const assetsDir = join(dist, 'assets');
const assetFiles = readdirSync(assetsDir);
let initialJs = 0;
let initialCss = 0;
let allJs = 0;
let allCss = 0;
const rows = [];
for (const file of assetFiles.sort()) {
  const buf = readFileSync(join(assetsDir, file));
  const g = gz(buf);
  const isJs = file.endsWith('.js');
  const isCss = file.endsWith('.css');
  if (isJs) allJs += g;
  if (isCss) allCss += g;
  const initial = refs.has(`assets/${file}`);
  if (initial && isJs) initialJs += g;
  if (initial && isCss) initialCss += g;
  if (isJs || isCss) rows.push({ file, raw: buf.length, gz: g, initial });
}
const initialTotal = initialJs + initialCss + gz(html);
const allTotal = allJs + allCss;
const fonts = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(woff2?|ttf|otf|eot)$/i.test(name)) fonts.push(p);
  }
}
walk(dist);

const budgets = [
  ['initial JS gzip', initialJs, 100 * 1024],
  ['initial CSS gzip', initialCss, 14 * 1024],
  ['initial HTML+CSS+JS gzip', initialTotal, 125 * 1024],
  ['all JS chunks gzip', allJs, 175 * 1024],
  ['all JS+CSS gzip', allTotal, 200 * 1024],
  ['web font bytes', 0, 0],
];
let failed = false;
console.log('\nheaven bundle report');
console.log('──────────────────────────────────────────────────────────────');
for (const r of rows) {
  console.log(`${r.initial ? 'initial' : 'lazy   '} ${r.file.padEnd(34)} ${kb(r.raw).padStart(10)} raw  ${kb(r.gz).padStart(10)} gzip`);
}
console.log('──────────────────────────────────────────────────────────────');
for (const [name, value, limit] of budgets) {
  const ok = value <= limit;
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(28)} ${kb(value).padStart(10)} / ${kb(limit)}`);
}
if (fonts.length) {
  failed = true;
  console.log(`FAIL  web fonts present: ${fonts.join(', ')}`);
}
if (failed) {
  console.error('\nBundle budget exceeded.');
  process.exit(1);
}
console.log('\nAll bundle budgets pass.');

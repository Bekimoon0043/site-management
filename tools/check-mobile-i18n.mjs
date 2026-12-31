// Fails when a mobile screen shows an English UI literal (label="…", title="…", <Text>…</Text>) that has no Amharic
// in mobile/src/lib/ui-i18n.ts (or the keyed dictionaries via t()/tx()). Run: npm run check:mobile-i18n
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'mobile', 'src');
const dict = readFileSync(join(root, 'lib', 'ui-i18n.ts'), 'utf8');
const body = dict.slice(dict.indexOf('UI_AM'), dict.indexOf('\n};'));
const keys = new Set();
for (const m of body.matchAll(/(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|\b([A-Za-z_][A-Za-z0-9_]*))\s*:\s*['"]/g)) {
  keys.add((m[1] ?? m[2] ?? m[3]).replace(/\\'/g, "'"));
}

const files = [];
const walk = (d) => { for (const x of readdirSync(d)) { const p = join(d, x); if (statSync(p).isDirectory()) walk(p); else if (x.endsWith('.tsx')) files.push(p); } };
walk(join(root, 'app'));

// Not UI text: code fragments the regex can catch, sample values, codes.
const ignore = (s) => /[=;&|?!]|=>|\bparams\b|rowsWhere|EXPO_/.test(s) || /^[A-Z]{1,3}-([\dA-Z-]+( Rev [A-Z])?)?$/.test(s) || /^CAT \d/.test(s) || !/[A-Za-z]{2}/.test(s)
  || /^[a-z_.]+$/.test(s) || s.length > 160;
const missing = new Map();
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  const found = [];
  for (const m of src.matchAll(/\b(?:label|title|subtitle|hint|placeholder|confirmLabel|emptyTitle|emptyBody|body|message|description)="([^"{}]+)"/g)) found.push(m[1]);
  for (const m of src.matchAll(/<Text\b[^>]*>([^<>{}\n]*[A-Za-z][^<>{}\n]*)</g)) found.push(m[1]);
  for (const raw of found) {
    const s = raw.trim();
    if (!s || ignore(s) || keys.has(s)) continue;
    const r = relative(root, f);
    if (!missing.has(r)) missing.set(r, new Set());
    missing.get(r).add(s);
  }
}
let n = 0;
for (const [f, set] of missing) { n += set.size; console.log(`${f}:\n  ${[...set].map((x) => JSON.stringify(x)).join('\n  ')}`); }
console.log(n ? `\n${n} English UI string(s) without Amharic — add them to mobile/src/lib/ui-i18n.ts` : 'All mobile UI literals have Amharic.');
process.exit(n ? 1 : 0);

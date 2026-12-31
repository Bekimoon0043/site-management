// Web console Amharic check: every literal passed to L('…') / L("…") (or its alias tx) in web/src must have an Amharic
// entry in web/src/lib/i18n.ts or web/src/lib/i18n-am/*.ts. Usage: node tools/check-web-i18n.mjs [--list]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..', 'web', 'src');
const files = [];
(function walk(d) {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) { if (f !== '__tests__') walk(p); }
    else if (/\.tsx?$/.test(f)) files.push(p);
  }
})(root);

const dictFiles = files.filter((f) => /[\\/]lib[\\/](i18n\.ts|i18n-am[\\/])/.test(f));
const dictText = dictFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
const keys = new Set();
// 'key': '…'  "key": '…'  key: '…'
for (const m of dictText.matchAll(/(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([A-Za-z_][A-Za-z0-9_]*))\s*:\s*['"]/g)) {
  const k = (m[1] ?? m[2] ?? m[3]).replace(/\\(['"\\])/g, '$1');
  keys.add(k);
}

const missing = new Map();
let used = 0;
for (const f of files) {
  if (dictFiles.includes(f)) continue;
  const src = readFileSync(f, 'utf8');
  for (const m of src.matchAll(/\b(?:L|tx)\(\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")\s*\)/g)) {
    used++;
    const k = (m[1] ?? m[2]).replace(/\\(['"\\])/g, '$1');
    if (!keys.has(k)) {
      const rel = relative(root, f);
      if (!missing.has(k)) missing.set(k, rel);
    }
  }
}

if (missing.size) {
  console.log(`${missing.size} web UI string(s) passed to L() have no Amharic (of ${used} uses):`);
  for (const [k, f] of [...missing].slice(0, process.argv.includes('--list') ? Infinity : 40)) console.log(`  ${f}: ${JSON.stringify(k)}`);
  process.exit(1);
}
console.log(`All ${used} web UI strings passed to L() have Amharic.`);

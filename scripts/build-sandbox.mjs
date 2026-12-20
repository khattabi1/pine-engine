// SPDX-License-Identifier: AGPL-3.0-only
// Builds dist/sandbox/frame.html: sandbox/frame.html with the PineTS browser bundle and sandbox/worker.js inlined.
// Usage: node scripts/build-sandbox.mjs [--probe]   (--probe adds a test-only handler; never ship that build)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const probe = process.argv.includes('--probe');

const bundlePath = 'dist/pinets.min.browser.js';
if (!existsSync(new URL(bundlePath, root))) throw new Error(`${bundlePath} is missing: run npm run build:prod:browser first`);

const engine = read(bundlePath).replace(/\/\/# sourceMappingURL=.*$/m, '');
let worker = read('sandbox/worker.js');
worker = worker.replace('/*PROBE*/', probe ? read('sandbox/probe.js') : '');

// a JS string literal that is safe inside an inline <script>
const literal = (s) => JSON.stringify(s).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

let html = read('sandbox/frame.html');
for (const [mark, code] of [['/*ENGINE*/', engine], ['/*WORKER*/', worker]]) {
    const at = html.indexOf(mark + "''");
    if (at < 0) throw new Error(`marker ${mark} not found`);
    html = html.slice(0, at) + literal(code) + html.slice(at + mark.length + 2);
}

mkdirSync(new URL('dist/sandbox/', root), { recursive: true });
const out = probe ? 'dist/sandbox/frame.probe.html' : 'dist/sandbox/frame.html';
writeFileSync(new URL(out, root), html);
console.log(`${out}: ${html.length} bytes${probe ? ' (probe build, tests only)' : ''}`);

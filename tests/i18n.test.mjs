// node --test tests/i18n.test.mjs: every text the app shows has its Spanish version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { ES } from '../web/i18n.js';

const WEB = new URL('../web/', import.meta.url);
const read = (f) => readFileSync(new URL(f, WEB), 'utf8');
const LIT = String.raw`('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")`;
const unq = (s) => s.slice(1, -1).replace(/\\(.)/g, '$1');
const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();

function jsKeys() {
  const keys = new Set();
  for (const f of readdirSync(WEB).filter((x) => x.endsWith('.js') && x !== 'i18n.js')) {
    const src = read(f);
    for (const m of src.matchAll(new RegExp(String.raw`\bt\(\s*` + LIT, 'g'))) keys.add(unq(m[1]));
    for (const m of src.matchAll(new RegExp(String.raw`\btn\([^,()]+(?:\([^()]*\))?[^,()]*,\s*` + LIT + String.raw`\s*,\s*` + LIT, 'g'))) { keys.add(unq(m[1])); keys.add(unq(m[2])); }
  }
  return keys;
}
// Words that stay as they are in both languages.
const SAME = new Set(['Notes', 'The Mind Factory', 'TheMindFactory', 'Memois', 'TMF', '/', '··', '0:00', '×', '−15', '+15', '1×', 'Cortex', '‹']);
function htmlKeys() {
  const html = read('index.html').replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const keys = new Set();
  for (const m of html.matchAll(/>([^<>]+)</g)) if (m[1].trim()) keys.add(m[1].trim());
  for (const m of html.matchAll(/\s(?:aria-label|placeholder|title)="([^"]+)"/g)) keys.add(m[1]);
  keys.add(html.match(/name="description" content="([^"]+)"/)[1]);
  return [...keys].filter((k) => !SAME.has(k));
}

test('every t() text in the app has a Spanish version with the same placeholders', () => {
  const keys = jsKeys();
  assert.ok(keys.size > 300, `found ${keys.size} texts`);
  const missing = [...keys].filter((k) => !(k in ES));
  assert.deepEqual(missing, [], 'add these to ES in web/i18n.js');
  for (const k of keys) assert.equal(vars(ES[k]), vars(k), `placeholders differ: ${k}`);
});

test('the fixed texts of index.html have a Spanish version', () => {
  assert.deepEqual(htmlKeys().filter((k) => !(k in ES)), [], 'add these to ES in web/i18n.js');
});

test('server and browser errors and notice titles are translated', () => {
  for (const k of ['Transcript ready', 'Transcription failed', 'Live now', 'Upload failed']) assert.ok(k in ES, k);
});

test('each release note is written in both languages', () => {
  for (const e of JSON.parse(read('changelog.json'))) {
    for (const l of ['es', 'en']) {
      assert.ok(e[l]?.title && e[l].items.length, `${e.version} ${l}`);
      for (const it of e[l].items) assert.ok(it.title && it.text, `${e.version} ${l}`);
    }
    assert.equal(e.es.items.length, e.en.items.length, e.version);
  }
});

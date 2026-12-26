import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put } from '../testkit.ts';
import * as g from './guard.ts';
import { GUARD_ID_RE, guardsDir, declVersion, readGuards } from './guard.ts';

const decl = (extra = '', msg = 'Message.\n') => `---\nid: g-one\nbehaviour: b\nfact: f\nparent: bug\nsource: user order\nevent: before-tool\neffect: block\n${extra}---\n${msg}`;
const G = 'guards/global/g-one/GUARD.md';

test('GUARD_ID_RE: accepts valid slugs, rejects invalid', () => {
  for (const ok of ['no-force-push', 'a1']) assert.ok(GUARD_ID_RE.test(ok), ok);
  for (const bad of ['A', '-a', 'a-', 'a--b', '1a', 'a_b', '', 'é']) assert.ok(!GUARD_ID_RE.test(bad), bad);
});

test('guardsDir: <root>/guards', () => {
  assert.equal(guardsDir('/r'), '/r/guards');
});

test('declVersion: 8 hex, same text same version, one char changes it', () => {
  const v = declVersion('abc');
  assert.match(v, /^[0-9a-f]{8}$/);
  assert.equal(declVersion('abc'), v);
  assert.notEqual(declVersion('abd'), v);
  assert.match(declVersion(''), /^[0-9a-f]{8}$/);
});

test('declVersion: CRLF and LF text give one version', () => {
  assert.equal(declVersion('a\r\nb\r\n'), declVersion('a\nb\n'));
});

test('declVersion: unicode and quotes hash without throwing and differ', () => {
  const a = declVersion('é "q" ü');
  const b = declVersion('e "q" u');
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.notEqual(a, b);
});

test('readGuards: no guards folder gives []', () => {
  assert.deepEqual(readGuards(tmp()), []);
});

test('readGuards: reads scope, id, dir, fm, body and version of one guard', () => {
  const b = tmp();
  const raw = decl();
  put(b, G, raw);
  const r = readGuards(b);
  assert.equal(r.length, 1);
  assert.equal(r[0].id, 'g-one');
  assert.equal(r[0].scope, 'global');
  assert.equal(r[0].dir, join(b, 'guards', 'global', 'g-one'));
  assert.ok(r[0].fm);
  assert.equal(r[0].fm.event, 'before-tool');
  assert.equal(r[0].body, 'Message.\n');
  assert.equal(r[0].version, declVersion(raw));
});

test('readGuards: scopes then ids in name order, project scope included', () => {
  const b = tmp();
  put(b, 'guards/proj/b-two/GUARD.md', decl());
  put(b, 'guards/global/z-last/GUARD.md', decl());
  put(b, 'guards/global/a-first/GUARD.md', decl());
  const r = readGuards(b);
  assert.deepEqual(r.map(g => g.id), ['a-first', 'z-last', 'b-two']);
  assert.deepEqual(r.map(g => g.scope), ['global', 'global', 'proj']);
});

test('readGuards: event list parses as an array', () => {
  const b = tmp();
  put(b, G, decl().replace('event: before-tool', 'event: [before-tool, after-tool]'));
  const fm = readGuards(b)[0].fm;
  assert.ok(fm);
  assert.deepEqual(fm.event, ['before-tool', 'after-tool']);
});

test('readGuards: message keeps quotes, newlines and unicode verbatim', () => {
  const b = tmp();
  const msg = 'Say "x" - don\'t.\n\nLine two é ü 日本\n';
  put(b, G, decl('', msg));
  assert.equal(readGuards(b)[0].body, msg);
});

test('readGuards: CRLF declaration parses and its body has no frontmatter', () => {
  const b = tmp();
  put(b, G, decl().replace(/\n/g, '\r\n'));
  const g = readGuards(b)[0];
  assert.ok(g.fm);
  assert.equal(g.fm.id, 'g-one');
  assert.ok(g.body.startsWith('Message.'));
});

test('readGuards: a nested map value reads as empty, not as a throw', () => {
  const b = tmp();
  put(b, G, decl('match:\n  tool: Bash\n'));
  const fm = readGuards(b)[0].fm;
  assert.ok(fm);
  assert.equal(fm.match, '');
});

test('readGuards: hasCheck is true only when check.ts exists in the guard folder', () => {
  const b = tmp();
  put(b, G, decl());
  put(b, 'guards/global/g-two/GUARD.md', decl());
  put(b, 'guards/global/g-one/check.ts', 'export default () => true;\n');
  const r = readGuards(b);
  const g1 = r.find(g => g.id === 'g-one');
  const g2 = r.find(g => g.id === 'g-two');
  assert.ok(g1 && g2);
  assert.equal(g1.hasCheck, true);
  assert.equal(g2.hasCheck, false);
});

test('readGuards: check.mjs is not a valid check; check.ts stays authoritative when both exist', () => {
  const b = tmp();
  put(b, 'guards/global/g-mjs/GUARD.md', decl());
  put(b, 'guards/global/g-mjs/check.mjs', 'export default () => true;\n');
  put(b, 'guards/global/g-both/GUARD.md', decl());
  put(b, 'guards/global/g-both/check.mjs', 'export default () => true;\n');
  put(b, 'guards/global/g-both/check.ts', 'export default () => true;\n');
  const by = new Map(readGuards(b).map(g => [g.id, g.hasCheck]));
  assert.equal(by.get('g-mjs'), false);
  assert.equal(by.get('g-both'), true);
});

test('readGuards: legacyCheck is true only when check.mjs exists in the guard folder', () => {
  const b = tmp();
  put(b, 'guards/global/g-plain/GUARD.md', decl());
  put(b, 'guards/global/g-mjs/GUARD.md', decl());
  put(b, 'guards/global/g-mjs/check.mjs', 'export default () => true;\n');
  put(b, 'guards/global/g-both/GUARD.md', decl());
  put(b, 'guards/global/g-both/check.mjs', 'export default () => true;\n');
  put(b, 'guards/global/g-both/check.ts', 'export default () => true;\n');
  const by = new Map(readGuards(b).map(g => [g.id, g.legacyCheck]));
  assert.equal(by.get('g-plain'), false);
  assert.equal(by.get('g-mjs'), true);
  assert.equal(by.get('g-both'), true);
});

test('readGuards: skips .removed at scope and id level, and skips .locks', () => {
  const b = tmp();
  put(b, G, decl());
  put(b, 'guards/global/.removed/old/abc12345/GUARD.md', decl());
  put(b, 'guards/global/.removed/old/GUARD.md', decl());
  put(b, 'guards/.removed/x/GUARD.md', decl());
  put(b, 'guards/.locks/race-guard/GUARD.md', decl());
  assert.equal(readGuards(b).length, 1);
});

test('readGuards: folder without GUARD.md and a stray file are skipped', () => {
  const b = tmp();
  put(b, G, decl());
  mkdirSync(join(b, 'guards/global/half'), { recursive: true });
  put(b, 'guards/global/notes.txt', 'x\n');
  assert.deepEqual(readGuards(b).map(g => g.id), ['g-one']);
});

test('readGuards: no frontmatter gives fm null and the whole text as body', () => {
  const b = tmp();
  put(b, G, 'Just text.\n');
  const g = readGuards(b)[0];
  assert.equal(g.fm, null);
  assert.equal(g.body, 'Just text.\n');
});

test('readGuards: empty GUARD.md gives fm null, empty body, a version', () => {
  const b = tmp();
  put(b, G, '');
  const g = readGuards(b)[0];
  assert.equal(g.fm, null);
  assert.equal(g.body, '');
  assert.match(g.version, /^[0-9a-f]{8}$/);
});

test('readGuards: unreadable GUARD.md (a directory) gives error unreadable and does not throw', () => {
  const b = tmp();
  put(b, G, decl());
  mkdirSync(join(b, 'guards/global/g-dir/GUARD.md'), { recursive: true });
  const r = readGuards(b);
  assert.equal(r.length, 2);
  const bad = r.find(g => g.id === 'g-dir');
  const ok = r.find(g => g.id === 'g-one');
  assert.ok(bad && ok);
  assert.equal(bad.error, 'unreadable');
  assert.equal(bad.fm, null);
  assert.equal(ok.error, undefined);
});

test('guardFoldersWithoutDecl: lists a folder with no GUARD.md, in scope order, hidden folders skipped', () => {
  const root = tmp();
  put(root, 'guards/global/ok/GUARD.md', decl());
  put(root, 'guards/global/misnamed/GUARD.txt', decl());
  put(root, 'guards/p/empty/check.ts', 'x');
  put(root, 'guards/global/.removed/x/GUARD.md', decl());
  assert.deepEqual(g.guardFoldersWithoutDecl(root).map(f => `${f.scope}/${f.id}`), ['global/misnamed', 'p/empty']);
});

test('readGuards: unreadable GUARD.md returns error unreadable with empty fields', () => {
  const b = tmp();
  mkdirSync(join(b, 'guards/global/g-bad/GUARD.md'), { recursive: true });
  assert.deepEqual(readGuards(b), [{
    id: 'g-bad',
    scope: 'global',
    dir: join(b, 'guards/global/g-bad'),
    fm: null,
    body: '',
    version: '',
    hasCheck: false,
    legacyCheck: false,
    error: 'unreadable',
  }]);
});

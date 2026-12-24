import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, symlinkSync } from 'node:fs';
import { tmp, put, note } from '../testkit.mjs';
import { parse } from '../infra/frontmatter.mjs';
import { noteProblems, isInvalid, fieldProblems, notesRoot, knowledgeFiles, noteRel, extractFactSource, factSources, isInvalidFactLine, stripInvalidFacts, summaryWarns, SUMMARY_MAX } from './note.mjs';

const N = 'knowledge/p/x.md';

test('noteProblems: a complete note has no problems', () => {
  assert.deepEqual(noteProblems(N, { source: 's', created: 'c', summary: 'x' }), []);
});

test('noteProblems: no frontmatter is one problem', () => {
  assert.deepEqual(noteProblems(N, null), [`${N}: missing frontmatter`]);
});

test('noteProblems: each missing field is named in order source, created, summary', () => {
  assert.deepEqual(noteProblems(N, {}), ['source', 'created', 'summary'].map(k => `${N}: missing frontmatter field '${k}'`));
  assert.deepEqual(noteProblems(N, { source: 's', created: 'c' }), [`${N}: missing frontmatter field 'summary'`]);
  assert.deepEqual(noteProblems(N, { source: 's', summary: 'x', created: '' }), [`${N}: missing frontmatter field 'created'`]);
});

test('fieldProblems: arbitrary key list, empty value counts as missing', () => {
  assert.deepEqual(fieldProblems('r', { a: 1, b: '' }, ['a', 'b']), ["r: missing frontmatter field 'b'"]);
  assert.deepEqual(fieldProblems('r', undefined, ['a']), ['r: missing frontmatter']);
});

test('isInvalid: a note is invalid when invalid_at is set; absent or empty is live', () => {
  assert.equal(isInvalid({ invalid_at: '2026-02-01' }), true);
  assert.equal(isInvalid({ summary: 's' }), false);
  assert.equal(isInvalid({ invalid_at: '' }), false);
  assert.equal(isInvalid(null), false);
  assert.equal(isInvalid(undefined), false);
});

test('notesRoot / noteRel: <bank>/knowledge and knowledge/<scope>/<file>', () => {
  assert.equal(notesRoot('/b'), '/b/knowledge');
  assert.equal(noteRel('p', 'a.md'), 'knowledge/p/a.md');
});

test('summaryWarns: a summary over SUMMARY_MAX warns, at or under it does not', () => {
  const ok = { summary: 'x'.repeat(SUMMARY_MAX) };
  const long = { summary: 'x'.repeat(SUMMARY_MAX + 1) };
  assert.deepEqual(summaryWarns(N, ok), []);
  assert.deepEqual(summaryWarns(N, long), [`warn: ${N}: summary ${SUMMARY_MAX + 1} chars, over ${SUMMARY_MAX} (one line)`]);
});

test('knowledgeFiles: alias symlink to a listed note is dropped, outside link excluded, own-root link to unlisted note kept once', () => {
  const b = tmp(), out = tmp();
  put(b, 'knowledge/p/real.md', note('R')); put(out, 'o.md', 'x');
  symlinkSync(join(b, 'knowledge/p/real.md'), join(b, 'knowledge/p/alias.md'));
  symlinkSync(join(out, 'o.md'), join(b, 'knowledge/p/out.md'));
  assert.deepEqual(knowledgeFiles(b), ['p/real.md']);
  assert.deepEqual(knowledgeFiles(join(b, 'nobank')), []);
});

test('knowledgeFiles: lists invalidated notes; callers exclude them via isInvalid on parsed frontmatter', () => {
  const b = tmp();
  put(b, 'knowledge/p/live.md', note('Live'));
  put(b, 'knowledge/p/dead.md', note('Dead', 'invalid_at: 2026-02-01\n'));
  assert.deepEqual(knowledgeFiles(b), ['p/dead.md', 'p/live.md']);
  /** @param {string} rel */
  const fmOf = rel => parse(readFileSync(join(b, 'knowledge', rel), 'utf8')).fm;
  assert.equal(isInvalid(fmOf('p/dead.md')), true);
  assert.equal(isInvalid(fmOf('p/live.md')), false);
});

test('noteProblems: subject note with per-fact (source: ...) needs no frontmatter source; overview may omit source', () => {
  const body = '- Fact one (source: src/a.ts)\n- Fact two (source: cmd foo(1), 2026-11-22)\n';
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, body), []);
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, '- No source here\n'), [`${N}: missing frontmatter field 'source'`]);
  assert.deepEqual(noteProblems('knowledge/p/overview.md', { created: 'c', summary: 'x' }, body), []);
  assert.deepEqual(noteProblems('overview.md', { created: 'c', summary: 'x' }, '- No source here\n'), []);
});

test('noteProblems: invalidation-only note needs no source; live fact note without source fails', () => {
  const dead = '- Old fact (source: src/a.ts; invalid_at: 2026-11-22)\n';
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, dead), []);
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, '# Old\n\n## Older\n- Old fact (invalid_at: 2026-11-22)\n'), []);
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, '# Now\n- Live fact\n- Old fact (invalid_at: 2026-11-22)\n'), [`${N}: missing frontmatter field 'source'`]);
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, '#1 live fact\n- Old fact (invalid_at: 2026-11-22)\n'), [`${N}: missing frontmatter field 'source'`]);
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, '# Old\n'), [`${N}: missing frontmatter field 'source'`]);
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, '- Live fact\n- Old fact (invalid_at: 2026-11-22)\n'), [`${N}: missing frontmatter field 'source'`]);
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }, '- Live fact\n'), [`${N}: missing frontmatter field 'source'`]);
  assert.deepEqual(noteProblems(N, { created: 'c', summary: 'x' }), [`${N}: missing frontmatter field 'source'`]);
  assert.deepEqual(noteProblems(N, { summary: 'x' }, dead), [`${N}: missing frontmatter field 'created'`]);
});

test('extractFactSource / factSources / isInvalidFactLine / stripInvalidFacts', () => {
  assert.equal(extractFactSource('- X (source: src/a.ts)'), 'src/a.ts');
  assert.equal(extractFactSource('- X (source: cmd foo(bar), 2026-11-22; invalid_at: 2026-11-22)'), 'cmd foo(bar), 2026-11-22');
  assert.equal(extractFactSource('- X (source: src/a.ts) (invalid_at: 2026-11-22)'), 'src/a.ts');
  assert.equal(extractFactSource('- X (source: user 2026-11-22 "see a) and (b")'), 'user 2026-11-22 "see a) and (b"');
  assert.equal(extractFactSource("- X (source: Bob's PR)"), "Bob's PR");
  assert.equal(extractFactSource('a (source: unclosed'), '');
  assert.deepEqual(factSources('- A (source: a.md)\n```\n- B (source: ignored.md)\n```\n- C (source: c.md)\n'), ['a.md', 'c.md']);
  assert.equal(isInvalidFactLine('- A (source: a.md; invalid_at: 2026-11-22)'), true);
  assert.equal(isInvalidFactLine('- A (source: a.md) (invalid_at: 2026-11-22)'), true);
  assert.equal(isInvalidFactLine('- A (source: a.md)'), false);
  const raw = '---\ncreated: 2026-11-22\nsummary: s\n---\n- Keep (source: a.md)\n- Drop (source: b.md; invalid_at: 2026-11-22)\n';
  assert.equal(stripInvalidFacts(raw), '---\ncreated: 2026-11-22\nsummary: s\n---\n- Keep (source: a.md)\n');
});

test('stripInvalidFacts: frontmatter preserved verbatim, body invalid fact lines dropped', () => {
  const withFm = '---\nnote: (a; invalid_at: 2026-01-01)\n---\nbody (b; invalid_at: 2026-01-02)\n';
  assert.equal(stripInvalidFacts(withFm), '---\nnote: (a; invalid_at: 2026-01-01)\n---\n');
  const fmTwo = '---\ncreated: x\nnote: (a; invalid_at: 2026-01-01)\n---\nkept\n';
  assert.equal(stripInvalidFacts(fmTwo), fmTwo);
  assert.equal(stripInvalidFacts('hello\n(a; invalid_at: x)\nworld\n'), 'hello\nworld\n');
  assert.equal(stripInvalidFacts('A\n---\n(a; invalid_at: x)\nB\n'), 'A\n---\nB\n');
});

test('stripInvalidFacts: an fm-terminating --- on line 2 still starts the body', () => {
  assert.equal(stripInvalidFacts('---\n---\n(a; invalid_at: x)\n'), '---\n---\n');
});

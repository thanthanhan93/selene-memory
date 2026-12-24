import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.mjs';
import { parse } from '../infra/frontmatter.mjs';
import { today } from '../infra/time.mjs';
import { LOG_NAME_HEAD_RE, logSlug, logDate, logOpenMs, closedMs, setClosedFrontmatter, closeLogFile } from './log.mjs';

test('LOG_NAME_HEAD_RE, logSlug, logDate, logOpenMs: <yyyy-mm-dd>-<hhmm>-<slug>.md', () => {
  const d = today();
  assert.ok(LOG_NAME_HEAD_RE.test(`${d}-0615-my-log.md`));
  assert.ok(!LOG_NAME_HEAD_RE.test(`x${d}-0615-a.md`));
  assert.ok(!LOG_NAME_HEAD_RE.test(`${d}-a.md`));
  assert.equal(logSlug(`${d}-0615-my-log.md`), 'my-log');
  assert.equal(logSlug('plain.md'), 'plain');
  assert.equal(logDate(`${d}-0615-my-log.md`), d);
  assert.equal(logDate('notes.md'), '?');
  const [y, m, dd] = d.split('-').map(Number);
  assert.equal(logOpenMs(`${d}-0930-a.md`), new Date(y, m - 1, dd, 9, 30).getTime());
  assert.equal(logOpenMs('bad.md'), 0);
});

test('setClosedFrontmatter / closedMs: closed stamp round trip', () => {
  const iso = new Date(Date.now() - 3600e3).toISOString();
  const t = setClosedFrontmatter('body\n', iso, { session: 's1', cwd: '/x' });
  assert.equal(t, `---\nclosed: ${iso}\nsession: s1\ncwd: /x\n---\nbody\n`);
  assert.equal(closedMs(t), Date.parse(iso));
  assert.equal(closedMs('body only\n'), 0);
  assert.equal(closedMs('---\nclosed: nope\n---\nb\n'), 0);
  const iso2 = new Date(Date.now() - 1800e3).toISOString();
  const parsed = parse(setClosedFrontmatter(t, iso2));
  assert.ok(parsed.fm);
  assert.equal(parsed.fm.closed, iso2);
});

test('closeLogFile stamps closed: in an existing log and errors on a missing file', () => {
  assert.throws(() => closeLogFile(''), /file not found/);
  assert.throws(() => closeLogFile('/nonexistent/file.md'), /file not found/);
  const d = tmp();
  const f = join(d, 'l.md');
  writeFileSync(f, '---\nsession: s1\n---\nbody\n');
  const iso = new Date(Date.now() - 1200e3).toISOString();
  closeLogFile(f, iso);
  const out = readFileSync(f, 'utf8');
  assert.match(out, new RegExp(`closed: ${iso}`));
  assert.equal(closedMs(out), Date.parse(iso));
  assert.match(out, /session: s1/);
});

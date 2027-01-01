import { test } from 'node:test';
import assert from 'node:assert/strict';
import { today } from '../infra/time.ts';
import { LOG_NAME_HEAD_RE, logSlug, logOpenMs } from './log.ts';

test('LOG_NAME_HEAD_RE, logSlug, logOpenMs: <yyyy-mm-dd>-<hhmm>-<slug>.md', () => {
  const d = today();
  assert.ok(LOG_NAME_HEAD_RE.test(`${d}-0615-my-log.md`));
  assert.ok(!LOG_NAME_HEAD_RE.test(`x${d}-0615-a.md`));
  assert.ok(!LOG_NAME_HEAD_RE.test(`${d}-a.md`));
  assert.equal(logSlug(`${d}-0615-my-log.md`), 'my-log');
  assert.equal(logSlug('plain.md'), 'plain');
  const [y, m, dd] = d.split('-').map(Number);
  assert.equal(logOpenMs(`${d}-0930-a.md`), new Date(y, m - 1, dd, 9, 30).getTime());
  assert.equal(logOpenMs('bad.md'), 0);
});

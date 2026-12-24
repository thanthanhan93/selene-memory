import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SECRET_PATTERNS, scanExempt, secretHits } from './secrets.mjs';

/** @param {string} label @returns {RegExp} */
const pat = label => /** @type {[string, RegExp]} */ (SECRET_PATTERNS.find(([l]) => l === label))[1];

const S = {
  'aws key': ['AK', 'IA', 'ABCD1234EFGH5678'].join(''),
  'github token': ['gh', 'p_', 'x'.repeat(36)].join(''),
  'api key sk-': ['s', 'k-', 'test'.repeat(5)].join(''),
  'slack token': ['xo', 'xb-', '0000000000-fakefakefake'].join(''),
  'private key': ['-----BEG', 'IN RSA ', 'PRIVATE KEY-----'].join(''),
  'jwt': ['eyJ', 'fakeheaderpart', '.eyJ', 'fakepayloadpart', '.', 'fakesigpart1'].join(''),
  'gcp api key': ['AI', 'za', 'x'.repeat(35)].join(''),
  'stripe key': ['s', 'k_live_', 'FAKEFAKEFAKEFAKEFAKE'].join(''),
  'npm token': ['np', 'm_', 'x'.repeat(36)].join(''),
  'url credentials': ['https://', 'fakeuser', ':', 'fakepass123', '@host.example'].join(''),
  'bearer token': ['Bearer ', 'x'.repeat(20)].join(''),
  'assignment': ['api_', 'key = \'', 'fakefakefake123', '\''].join(''),
};

const NEAR = {
  'aws key': 'AKIAABCD1234EFGH567',
  'github token': 'ghx_' + 'x'.repeat(36),
  'api key sk-': 'sk-short',
  'slack token': 'xoxz-0000000000-fakefakefake',
  'private key': '-----BEGIN PUBLIC KEY-----',
  'jwt': 'eyJfakeheaderpart.fakepayloadpart',
  'gcp api key': 'AIza' + 'x'.repeat(34),
  'stripe key': 'pk_live_FAKEFAKEFAKEFAKEFAKE',
  'npm token': 'npm_' + 'x'.repeat(35),
  'url credentials': 'https://host.example/path',
  'bearer token': 'Bearer short',
  'assignment': 'api_key = process.env.FAKE_KEY',
};

for (const [label, sample] of Object.entries(S)) {
  test(`secrets: ${label} sample matches`, () => {
    assert.match(sample, pat(label));
    assert.deepEqual(secretHits(`x ${sample} y`), [{ line: 1, name: label }]);
  });
}

for (const [label, sample] of Object.entries(NEAR)) {
  test(`secrets: ${label} near miss is not a hit`, () => {
    assert.doesNotMatch(sample, pat(label));
    assert.ok(!secretHits(sample).some(h => h.name === label));
  });
}

/** @param {string} s */
const envRule = s => SECRET_PATTERNS.some(([l, re]) => l === 'env assignment' && re.test(s));

test('secrets: env assignment flags env-style secret assignments', () => {
  const pw = 'fakepw1', tok = 'faketok1';
  for (const s of [`PGPASSWORD=${pw}`, `DB_PASSWORD=${pw}`, `GITHUB_TOKEN=${tok}`, `export API_KEY="${tok}"`])
    assert.ok(envRule(s), s);
});

test('secrets: env assignment leaves non-secrets alone', () => {
  for (const s of ['ANTHROPIC_AUTH_TOKEN=$NINEROUTER_KEY', 'max_tokens=4096', 'key: true', 'TOKEN=<your-token>', 'KEY=${KEY}', 'MY_KEY=abc', 'password=hunter2', 'BANK_CTX_WARN_TOKENS=1000', 'GIT_CONFIG_KEY_0=core.hooksPath', 'MAX_TOKEN=100000']) {
    assert.ok(!envRule(s), s);
  }
});

test('secrets: scanExempt covers only .html under docs/ and work/<p>/docs/', () => {
  assert.ok(scanExempt('work/cds-morpheus/docs/x/page.html'));
  assert.ok(scanExempt('docs/p/page.HTML'));
  assert.ok(!scanExempt('work/p/docs/x/note.md'));
  assert.ok(!scanExempt('work/p/log/page.html'));
  assert.ok(!scanExempt('knowledge/p/page.html'));
});

test('secretHits: one hit per matching line and pattern, 1-based line, none for clean text', () => {
  assert.deepEqual(secretHits(`clean\n${S['aws key']}\nx`), [{ line: 2, name: 'aws key' }]);
  assert.deepEqual(secretHits('nothing here'), []);
  assert.deepEqual(secretHits(`${S['aws key']} and ${S['bearer token']}`), [{ line: 1, name: 'aws key' }, { line: 1, name: 'bearer token' }]);
});

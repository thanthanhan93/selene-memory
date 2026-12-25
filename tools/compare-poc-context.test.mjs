import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareRun, loadProtocol, problemsFor, resolveProtocolText } from './compare-poc-context.mjs';

const PROTO_OLD = '# Group memory protocol\n\nOld protocol line.\n';
const PROTO_NEW = '# Group memory protocol\n\nNew protocol line with more detail.\n';
const GUIDE = '# Group cds guide\n\n- Use small commits.\n';
const INBOX = '## Said today\n- Owner wants short replies first.\n';
const PROTOCOL_TEXT = { exact: PROTO_OLD, trimmed: PROTO_OLD.trim() };
const NEW_PROTOCOL_TEXT = { exact: PROTO_NEW, trimmed: PROTO_NEW.trim() };
const META = { kind: { name: 'one-group bot' }, cmdKey: 'protocol' };
const CTX = { roots: [], pocProtocol: PROTOCOL_TEXT, newProtocol: NEW_PROTOCOL_TEXT };

test('running without --poc exits 2 and names the missing option', () => {
  const script = fileURLToPath(new URL('./compare-poc-context.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /missing --poc <dir>/);
});

test('resolveProtocolText replaces the three placeholders like context.mjs', () => {
  const out = resolveProtocolText('${MEMORY_BANK:-$HOME/bank}|${BANK_BIN}|${BANK_REF}', {
    bank: '/b',
    bankBin: '/r/bin/bank.mjs',
    bankRef: '/r/prompts/protocol',
  });
  assert.equal(out, '/b|/r/bin/bank.mjs|/r/prompts/protocol');
});

test('loadProtocol keeps the trailing newline in exact and trims it in trimmed', () => {
  const root = mkdtempSync(join(tmpdir(), 'compare-proto-'));
  try {
    mkdirSync(join(root, 'prompts'), { recursive: true });
    writeFileSync(join(root, 'prompts', 'group-protocol.md'), 'Bank at ${MEMORY_BANK:-$HOME/bank}\n');
    const p = loadProtocol(root, '/tmp/b');
    assert.equal(p.exact, 'Bank at /tmp/b\n');
    assert.equal(p.trimmed, 'Bank at /tmp/b');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('different protocol texts with the same guide, me and inbox pass after each side is stripped', () => {
  const surrounding = `${GUIDE}\n${INBOX}`;
  const pocOut = `${PROTO_OLD.trim()}\n\n${surrounding}`;
  const newOut = `${PROTO_NEW.trim()}\n\n${surrounding}`;
  const meta = { kind: { name: 'one-group bot' }, cmdKey: 'group cds' };
  const r = compareRun(
    { status: 0, stdout: pocOut, stderr: '' },
    { status: 0, stdout: newOut, stderr: '' },
    meta,
    CTX,
  );
  assert.deepEqual(r.protocol, []);
  assert.deepEqual(r.expectProblems, []);
  assert.equal(r.same, true);
  assert.equal(r.pStdout, r.nStdout);
});

test('protocol on one side and missing on the other fails even when the rest is identical', () => {
  const pocOut = `${GUIDE}${PROTO_OLD}`;
  const newOut = GUIDE;
  const r = compareRun(
    { status: 0, stdout: pocOut, stderr: '' },
    { status: 0, stdout: newOut, stderr: '' },
    META,
    CTX,
  );
  assert.equal(r.same, false);
  assert.deepEqual(r.protocol, ['protocol occurrences in stdout: poc=1 new=0']);
  assert.equal(r.pStdout, `${GUIDE}~PROTOCOL~`);
  assert.equal(r.nStdout, GUIDE);
});

test('protocol twice on one side and once on the other fails even when the rest is identical', () => {
  const pocOut = `${GUIDE}${PROTO_OLD}${PROTO_OLD}`;
  const newOut = `${GUIDE}${PROTO_NEW}`;
  const r = compareRun(
    { status: 0, stdout: pocOut, stderr: '' },
    { status: 0, stdout: newOut, stderr: '' },
    META,
    CTX,
  );
  assert.equal(r.same, false);
  assert.deepEqual(r.protocol, ['protocol occurrences in stdout: poc=2 new=1']);
  assert.equal(r.pStdout, `${GUIDE}~PROTOCOL~~PROTOCOL~`);
  assert.equal(r.nStdout, `${GUIDE}~PROTOCOL~`);
});

test('a protocol moved relative to guide, me and inbox fails even when its count matches', () => {
  const meta = { kind: { name: 'one-group bot' }, cmdKey: 'group cds' };
  const middleOut = `${GUIDE}\n${PROTO_OLD.trim()}\n\n${INBOX}`;
  const endOut = `${GUIDE}\n\n${INBOX}${PROTO_NEW}`;
  const r = compareRun(
    { status: 0, stdout: middleOut, stderr: '' },
    { status: 0, stdout: endOut, stderr: '' },
    meta,
    CTX,
  );
  assert.equal(r.same, false);
  assert.deepEqual(r.protocol, []);
  assert.deepEqual(r.expectProblems, []);
  assert.notEqual(r.pStdout, r.nStdout);
  assert.ok(r.pStdout.indexOf('~PROTOCOL~') < r.pStdout.indexOf(INBOX));
  assert.ok(r.nStdout.indexOf('~PROTOCOL~') > r.nStdout.indexOf(INBOX));
});

test('a literal marker inside surrounding content cannot hide a moved protocol', () => {
  const meta = { kind: { name: 'one-group bot' }, cmdKey: 'group cds' };
  const guide = `${GUIDE}- Keep ~/bank literal.\n- Literal ~PROTOCOL~ and <PROTOCOL> text.\n`;
  const inbox = INBOX;
  const oldMarkerRun = compareRun(
    { status: 0, stdout: `${guide}\n${PROTO_OLD.trim()}<PROTOCOL>\n${inbox}`, stderr: '' },
    { status: 0, stdout: `${guide}\n<PROTOCOL>${PROTO_NEW}\n${inbox}`, stderr: '' },
    meta,
    CTX,
  );
  assert.equal(oldMarkerRun.same, false);
  assert.deepEqual(oldMarkerRun.protocol, []);
  assert.deepEqual(oldMarkerRun.expectProblems, []);
  assert.notEqual(oldMarkerRun.pStdout, oldMarkerRun.nStdout);

  const newMarkerRun = compareRun(
    { status: 0, stdout: `${guide}\n${PROTO_OLD.trim()}~PROTOCOL~\n${inbox}`, stderr: '' },
    { status: 0, stdout: `${guide}\n~PROTOCOL~${PROTO_NEW}\n${inbox}`, stderr: '' },
    meta,
    CTX,
  );
  assert.equal(newMarkerRun.same, false);
  assert.deepEqual(newMarkerRun.protocol, []);
  assert.deepEqual(newMarkerRun.expectProblems, []);
  assert.notEqual(newMarkerRun.pStdout, newMarkerRun.nStdout);
});

test('a real content marker on both sides with no protocol passes escaped', () => {
  const meta = { kind: { name: 'one-group bot' }, cmdKey: 'group cds' };
  const guide = `${GUIDE}- Keep ~/bank literal.\n- Literal ~PROTOCOL~ and <PROTOCOL> text.\n`;
  const out = `${guide}${INBOX}`;
  const r = compareRun(
    { status: 0, stdout: out, stderr: '' },
    { status: 0, stdout: out, stderr: '' },
    meta,
    CTX,
  );
  assert.equal(r.same, true);
  assert.deepEqual(r.protocol, []);
  assert.deepEqual(r.expectProblems, []);
  assert.equal(r.pStdout, `${guide.replaceAll('~', '~~')}${INBOX}`);
});

test('protocol text containing a tilde is removed rather than escaped', () => {
  const meta = { kind: { name: 'one-group bot' }, cmdKey: 'group cds' };
  const proto = '# Group memory protocol\n\n- Bank at ~/bank\n';
  const protocol = { exact: proto, trimmed: proto.trim() };
  const ctx = { roots: [], pocProtocol: protocol, newProtocol: protocol };
  const out = `${GUIDE}- Keep ~/bank literal.\n${INBOX}${proto.trim()}`;
  const r = compareRun(
    { status: 0, stdout: out, stderr: '' },
    { status: 0, stdout: out, stderr: '' },
    meta,
    ctx,
  );
  assert.equal(r.same, true);
  assert.deepEqual(r.protocol, []);
  assert.deepEqual(r.expectProblems, []);
  assert.equal(r.pStdout, `${GUIDE}- Keep ~~/bank literal.\n${INBOX}~PROTOCOL~`);
});

test('a change in surrounding guide, me or inbox text or order still fails', () => {
  const meta = { kind: { name: 'one-group bot' }, cmdKey: 'group cds' };
  const surrounding = `${GUIDE}\n${INBOX}`;
  const textChanged = surrounding.replace('Use small commits.', 'Use tiny commits.');
  const textRun = compareRun(
    { status: 0, stdout: `${PROTO_OLD.trim()}\n\n${surrounding}`, stderr: '' },
    { status: 0, stdout: `${PROTO_NEW.trim()}\n\n${textChanged}`, stderr: '' },
    meta,
    CTX,
  );
  assert.equal(textRun.same, false);
  assert.deepEqual(textRun.protocol, []);
  assert.deepEqual(textRun.expectProblems, []);
  assert.notEqual(textRun.pStdout, textRun.nStdout);

  const reordered = `${INBOX}\n${GUIDE}`;
  const orderRun = compareRun(
    { status: 0, stdout: `${PROTO_OLD.trim()}\n\n${surrounding}`, stderr: '' },
    { status: 0, stdout: `${PROTO_NEW.trim()}\n\n${reordered}`, stderr: '' },
    meta,
    CTX,
  );
  assert.equal(orderRun.same, false);
  assert.deepEqual(orderRun.protocol, []);
  assert.deepEqual(orderRun.expectProblems, []);
  assert.notEqual(orderRun.pStdout, orderRun.nStdout);
});

test('expected-content checks still see the protocol heading before stripping', () => {
  assert.deepEqual(problemsFor('one-group bot', 'protocol', `${PROTO_OLD.trim()}\n\n${GUIDE}`), []);
  const missing = problemsFor('one-group bot', 'protocol', GUIDE);
  assert.ok(missing.some(m => m.includes('Group memory protocol')), missing.join('\n'));
  const r = compareRun(
    { status: 0, stdout: GUIDE, stderr: '' },
    { status: 0, stdout: GUIDE, stderr: '' },
    META,
    CTX,
  );
  assert.equal(r.same, false);
  assert.ok(r.expectProblems.some(m => m.includes('Group memory protocol')));
});

test('context role allows PoC listing skills while new does not, and rejects any other diff', () => {
  const meta = { kind: { name: 'one-group bot' }, cmdKey: 'role' };
  const ok = compareRun(
    { status: 0, stdout: JSON.stringify({ hit: true, role: 'bot', mode: 'main', context: ['rules', 'skills', 'protocol', 'glossary'] }) + '\n', stderr: '' },
    { status: 0, stdout: JSON.stringify({ hit: true, role: 'bot', mode: 'main', context: ['rules', 'protocol', 'glossary'] }) + '\n', stderr: '' },
    meta,
    CTX,
  );
  assert.equal(ok.same, true);

  const otherField = compareRun(
    { status: 0, stdout: JSON.stringify({ hit: true, role: 'bot', mode: 'main', context: ['rules', 'skills', 'protocol', 'glossary'] }) + '\n', stderr: '' },
    { status: 0, stdout: JSON.stringify({ hit: false, role: 'bot', mode: 'main', context: ['rules', 'protocol', 'glossary'] }) + '\n', stderr: '' },
    meta,
    CTX,
  );
  assert.equal(otherField.same, false);

  const missingOther = compareRun(
    { status: 0, stdout: JSON.stringify({ hit: true, role: 'bot', mode: 'main', context: ['rules', 'skills', 'protocol', 'glossary'] }) + '\n', stderr: '' },
    { status: 0, stdout: JSON.stringify({ hit: true, role: 'bot', mode: 'main', context: ['rules', 'protocol'] }) + '\n', stderr: '' },
    meta,
    CTX,
  );
  assert.equal(missingOther.same, false);

  const stillHasSkills = compareRun(
    { status: 0, stdout: JSON.stringify({ hit: true, role: 'bot', mode: 'main', context: ['rules', 'skills', 'protocol', 'glossary'] }) + '\n', stderr: '' },
    { status: 0, stdout: JSON.stringify({ hit: true, role: 'bot', mode: 'main', context: ['rules', 'skills', 'protocol', 'glossary'] }) + '\n', stderr: '' },
    meta,
    CTX,
  );
  assert.equal(stillHasSkills.same, true);
});

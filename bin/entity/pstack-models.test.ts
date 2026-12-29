import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../infra/roots.ts';
import { tmp, put } from '../testkit.ts';
import { parseModels, renderSheet, modelNames, registryProblems, readPstackVersion, versionProblems, DISPATCH_REL, PSTACK_MODELS_REL, PSTACK_VERSION_REL } from './pstack-models.ts';

const realText = () => readFileSync(join(ROOT, PSTACK_MODELS_REL), 'utf8');

const EFFORT_SEC = [
  '## Effort levels',
  '| cli | carry | levels |',
  '| --- | --- | --- |',
  '| claude | `@level` | low, medium, high, xhigh, max |',
  '| opencode | `#variant` | low, medium, high, max |',
  '| agy | `-<level>` id suffix | low, medium, high, xhigh |',
].join('\n');

const PRESETS_SEC = [
  '## Presets',
  '| preset |',
  '| --- |',
  '| cheap (default) |',
].join('\n');

const FIXTURE_DISPATCH = [
  '## Roles',
  '| role | file |',
  '| --- | --- |',
  '| implementer | prompts/agents/implementer.md |',
  '| reviewer | prompts/agents/reviewer.md |',
  '## Presets',
  '| preset | implementer | reviewer |',
  '| --- | --- | --- |',
  '| cheap (default) | agy | claude |',
  '| claude-only | claude | claude |',
  '',
].join('\n');

const FIXTURE_MODELS = [
  '## Models',
  '| pstack role | claude | opencode | agy |',
  '| --- | --- | --- | --- |',
  '| feature, refactoring | m-c-fast | m-o-fast | m-a-fast |',
  '| arena runners | m-c-strong, m-c-fast | m-o-strong, m-o-fast | m-a-strong, m-a-fast |',
  '| reviewer | m-c-strong | m-o-strong | m-a-strong |',
  '| lead | role-lead | - | - |',
  '| escalation | - | - | m-a-esc |',
  '| default effort | medium | high | medium |',
  '| session hook | on | on | on |',
  EFFORT_SEC,
  '',
].join('\n');

test('parseModels parses roles, presets (stripping default), models, and effort', () => {
  assert.equal(DISPATCH_REL, join('prompts', 'protocol', 'dispatch.md'));
  const { roles, presets, models, effort, opencodeNotes } = parseModels(FIXTURE_MODELS, FIXTURE_DISPATCH);
  assert.deepEqual(roles, [
    { role: 'implementer', file: 'prompts/agents/implementer.md', needs: [] },
    { role: 'reviewer', file: 'prompts/agents/reviewer.md', needs: [] },
  ]);
  assert.deepEqual(opencodeNotes, []);
  assert.deepEqual(presets, [
    { preset: 'cheap', cells: { implementer: 'agy', reviewer: 'claude' } },
    { preset: 'claude-only', cells: { implementer: 'claude', reviewer: 'claude' } },
  ]);
  assert.equal(models.length, 7);
  assert.deepEqual(models[0], {
    pstackRole: 'feature, refactoring',
    claude: 'm-c-fast',
    opencode: 'm-o-fast',
    agy: 'm-a-fast',
  });
  assert.deepEqual(models.at(-1), { pstackRole: 'session hook', claude: 'on', opencode: 'on', agy: 'on' });
  assert.deepEqual(effort, [
    { cli: 'claude', carry: '`@level`', levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { cli: 'opencode', carry: '`#variant`', levels: ['low', 'medium', 'high', 'max'] },
    { cli: 'agy', carry: '`-<' + 'level>` id suffix', levels: ['low', 'medium', 'high', 'xhigh'] },
  ]);
});

test('readPstackVersion reads pstack/version and returns empty when missing', () => {
  assert.equal(PSTACK_VERSION_REL, join('prompts', 'pstack', 'version'));
  const d = tmp();
  put(d, 'prompts/pstack/version', '1.2.3\n');
  assert.equal(readPstackVersion(d), '1.2.3');
  assert.equal(readPstackVersion(tmp()), '');
});

test('renderSheet renders role rows, effort levels, and tail settings per CLI from fixture', () => {
  const parsed = parseModels(FIXTURE_MODELS, FIXTURE_DISPATCH);

  const claude = renderSheet(parsed, 'claude');
  assert.ok(claude.endsWith('\n'));
  assert.match(claude, /\(levels: low, medium, high, xhigh, max\)/);
  assert.match(claude, /^feature, refactoring: m-c-fast$/m);
  assert.match(claude, /^arena runners: m-c-strong, m-c-fast$/m);
  assert.match(claude, /^reviewer: m-c-strong$/m);
  assert.match(claude, /^lead: role-lead$/m);
  assert.doesNotMatch(claude, /^escalation:/m);
  assert.match(claude, /\nreviewer: m-c-strong\nlead: role-lead\n\ndefault effort: medium\nsession hook: on\n$/);

  const opencode = renderSheet(parsed, 'opencode');
  assert.ok(opencode.endsWith('\n'));
  assert.match(opencode, /`#variant` \(levels: low, medium, high, max\)/);
  assert.match(opencode, /^default effort: high$/m);
  assert.doesNotMatch(opencode, /^escalation:/m);
  assert.match(opencode, /^feature, refactoring: m-o-fast$/m);
  assert.match(opencode, /\nreviewer: m-o-strong\n\ndefault effort: high\nsession hook: on\n$/);

  const agy = renderSheet(parsed, 'agy');
  assert.ok(agy.endsWith('\n'));
  assert.match(agy, /Each cell holds an `agy` display name at the default effort \(levels: low, medium, high, xhigh; default Medium\); pass it directly as `Model` on `invoke_subagent`\./);
  assert.match(agy, /^feature, refactoring: M A Fast \(Medium\)$/m);
  assert.match(agy, /^escalation: M A Esc \(Medium\)$/m);
  assert.match(agy, /\nescalation: M A Esc \(Medium\)\n\ndefault effort: medium\nsession hook: on\n$/);
});

test('renderSheet renders header from fixture Effort levels table, drops bare-array tolerance, and throws on missing CLI ladder', () => {
  const fixture = [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet | m-a | g-a |',
    '## Effort levels',
    '| cli | carry | levels |',
    '| --- | --- | --- |',
    '| opencode | `#variant` | alpha, beta |',
    '| agy | `-<level>` id suffix | one, two |',
    '',
  ].join('\n');
  const parsed = parseModels(fixture);

  const oc = renderSheet(parsed, 'opencode');
  assert.ok(oc.includes('(levels: alpha, beta)'), oc);
  assert.ok(!oc.includes('low, medium, high, max'), oc);
  assert.match(oc, /a value without a level runs at the default effort; raise the level only after a run failed its check, and record why on the ticket\./);

  const agyNoDefault = renderSheet(parsed, 'agy');
  assert.ok(agyNoDefault.includes('(levels: one, two).') || agyNoDefault.includes('(levels: one, two);'), agyNoDefault);
  assert.ok(!agyNoDefault.includes('; default'), agyNoDefault);

  assert.throws(() => renderSheet(parsed, 'claude'), /effort.*claude/i);
  assert.throws(() => renderSheet(parsed.models, 'opencode'), /parseModels/);
});

test('modelNames splits comma panels, strips @effort and #variant, and excludes default effort and session hook', () => {
  const names = modelNames([
    { pstackRole: 'feature', claude: 'sonnet @high', opencode: 'm-a#high, m-b @xhigh, vendor/model-x#high', agy: '-' },
    { pstackRole: 'default effort', claude: 'session', opencode: '-', agy: '-' },
    { pstackRole: 'session hook', claude: 'on', opencode: 'on', agy: 'on' },
  ]);
  assert.deepEqual([...names].sort(), ['m-a', 'm-b', 'sonnet', 'vendor/model-x']);
});

test('orca seats row: rendered only on claude, excluded from modelNames and registry scans', () => {
  const real = parseModels(realText(), readFileSync(join(ROOT, DISPATCH_REL), 'utf8'));
  const byRole = Object.fromEntries(real.models.map(row => [row.pstackRole, row]));
  assert.equal(byRole['orca seats']?.claude, 'antigravity');
  const claude = renderSheet(real, 'claude');
  assert.match(claude, /^orca seats: antigravity$/m);
  assert.match(claude, /\nsession hook: on\norca seats: antigravity\n/);
  assert.doesNotMatch(renderSheet(real, 'opencode'), /orca seats/);
  assert.doesNotMatch(renderSheet(real, 'agy'), /orca seats/);
  assert.equal(modelNames(real).has('antigravity'), false);
  assert.deepEqual(registryProblems(realText(), ROOT), []);

  const d = tmp();
  put(d, 'prompts/agents/a.md', 'a worker on antigravity\n');
  put(d, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/a.md |',
    '## Presets',
    '| preset | implementer |',
    '| --- | --- |',
    '| cheap | claude |',
    '',
  ].join('\n'));
  const fixture = [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet | m-o | m-a |',
    '| implementer | role-implementer | - | - |',
    '| orca seats | antigravity | - | - |',
    EFFORT_SEC,
    '',
  ].join('\n');
  assert.deepEqual(registryProblems(fixture, d), []);
});

test('registryProblems: real repo is clean, accepts bare cells, and reports fixture errors', () => {
  assert.deepEqual(registryProblems(realText(), ROOT), []);

  const clean = tmp();
  put(clean, 'prompts/agents/implementer.md', '# implementer\nno model names here\n');
  put(clean, 'prompts/pstack/bank.md', '# bank\nSonnet capitalized does not trigger\n');
  put(clean, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/implementer.md |',
    '## Presets',
    '| preset | implementer | lead |',
    '| --- | --- | --- |',
    '| cheap (default) | claude | claude |',
    '',
  ].join('\n'));
  const cleanText = [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet | vendor/model-x | vendor/agy-x |',
    '| lead | role-lead | - | - |',
    '| implementer | role-implementer | - | - |',
    '| session hook | on | on | on |',
    EFFORT_SEC,
    '',
  ].join('\n');
  assert.deepEqual(registryProblems(cleanText, clean), []);

  const badDir = tmp();
  put(badDir, 'prompts/agents/x.md', 'line 1\nuse sonnet here\nand vendor/model-x#high here\n');
  put(badDir, 'prompts/pstack/bank.md', 'use sonnet here\n');
  put(badDir, 'prompts/protocol/dispatch.md', [
    '## Roles',
    'mention sonnet in Roles prose',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/missing.md |',
    '## Presets',
    '| preset | implementer | ghost |',
    '| --- | --- | --- |',
    '| bad | unknowncli | agy |',
    '',
  ].join('\n'));
  const badText = [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet @high | vendor/model-x#high | vendor/agy-x-high |',
    EFFORT_SEC,
    '',
  ].join('\n');
  const probs = registryProblems(badText, badDir);
  assert.ok(probs.includes('prompts/protocol/dispatch.md: role "implementer" file "prompts/agents/missing.md" missing'), probs.join('\n'));
  assert.ok(probs.includes('prompts/protocol/dispatch.md: preset "bad" names unknown role "ghost"'), probs.join('\n'));
  assert.ok(probs.includes('prompts/protocol/dispatch.md: preset "bad" role "implementer" names unknown CLI "unknowncli"'), probs.join('\n'));
  assert.ok(probs.includes('prompts/agents/x.md:2 model name "sonnet" outside prompts/pstack/models.md'), probs.join('\n'));
  assert.ok(probs.includes('prompts/agents/x.md:3 model name "vendor/model-x" outside prompts/pstack/models.md'), probs.join('\n'));
  assert.ok(probs.includes('prompts/pstack/bank.md:1 model name "sonnet" outside prompts/pstack/models.md'), probs.join('\n'));
  assert.ok(probs.includes('prompts/protocol/dispatch.md:2 model name "sonnet" outside prompts/pstack/models.md'), probs.join('\n'));

  const missingDispatchDir = tmp();
  assert.ok(registryProblems(cleanText, missingDispatchDir).includes('prompts/protocol/dispatch.md: missing or empty'));
});

test('registryProblems: prose and fences in the Models section are scanned, table rows are not', () => {
  const d = tmp();
  put(d, 'prompts/agents/a.md', 'x\n');
  put(d, 'prompts/protocol/dispatch.md', `## Roles\n| role | file |\n| --- | --- |\n| implementer | prompts/agents/a.md |\n${PRESETS_SEC}\n`);
  const text = [
    '| opus |',
    '## Models', 'cell holds `opus @xhigh` here', '```', '## Fake', 'opus in fence', '```',
    '| pstack role | claude | opencode | agy |', '| --- | --- | --- | --- |', '| feature | opus | - | - |',
    EFFORT_SEC, '',
  ].join('\n');
  const probs = registryProblems(text, d);
  assert.deepEqual(probs, [
    'prompts/pstack/models.md:1 model name "opus" outside prompts/pstack/models.md',
    'prompts/pstack/models.md:3 model name "opus" outside prompts/pstack/models.md',
    'prompts/pstack/models.md:6 model name "opus" outside prompts/pstack/models.md',
  ]);
});

test('registryProblems: flags empty Models table, empty role, empty cells, and trailing comma entries', () => {
  const d = tmp();
  put(d, 'prompts/agents/a.md', 'x\n');
  put(d, 'prompts/protocol/dispatch.md', `## Roles\n| role | file |\n| --- | --- |\n| implementer | prompts/agents/a.md |\n${PRESETS_SEC}\n`);
  const noModels = [
    '## Models', '| pstack role | claude | opencode | agy |', '| --- | --- | --- | --- |',
    EFFORT_SEC, '',
  ].join('\n');
  assert.ok(registryProblems(noModels, d).includes('prompts/pstack/models.md: Models table missing or empty'));

  const badCells = [
    '## Models', '| pstack role | claude | opencode | agy |', '| --- | --- | --- | --- |',
    '| | sonnet | - | - |',
    '| feature | sonnet @high |  | vendor/agy-x-high |',
    '| arena | opus @high, | m-a | - |',
    EFFORT_SEC, '',
  ].join('\n');
  const probs = registryProblems(badCells, d);
  assert.ok(probs.includes('prompts/pstack/models.md: Models row has empty pstack role'), probs.join('\n'));
  assert.ok(probs.some(p => p.includes('Models row "feature" has empty opencode cell')), probs.join('\n'));
  assert.ok(probs.some(p => p.includes('Models row "arena" claude cell "opus @high," has empty entry')), probs.join('\n'));
});

test('registryProblems: accepts opencode #level entries, reports unknown level, and flags claude and agy suffixes', () => {
  const d = tmp();
  put(d, 'prompts/agents/a.md', 'x\n');
  put(d, 'prompts/protocol/dispatch.md', `## Roles\n| role | file |\n| --- | --- |\n| implementer | prompts/agents/a.md |\n${PRESETS_SEC}\n`);
  const models = (...rows: string[]) => [
    '## Models', '| pstack role | claude | opencode | agy |', '| --- | --- | --- | --- |',
    ...rows,
    EFFORT_SEC, '',
  ].join('\n');

  assert.deepEqual(registryProblems(models('| feature | sonnet | m#high | vendor/agy-x |'), d), []);
  assert.deepEqual(registryProblems(models('| arena runners | opus, sonnet | m-a#medium, m-b#max | vendor/agy-x, vendor/agy-y |'), d), []);

  const unknown = registryProblems(models('| feature | sonnet | m#turbo | vendor/agy-x |'), d);
  assert.deepEqual(unknown, [
    'prompts/pstack/models.md: Models row "feature" opencode cell "m#turbo" carries unknown effort level "turbo" (opencode levels: low, medium, high, max)',
  ]);

  const probs = registryProblems(models('| feature | sonnet @high | m @xhigh | vendor/agy-x-medium |'), d);
  assert.equal(probs.length, 3, probs.join('\n'));
  assert.ok(probs.some(p => p.includes('Models row "feature" claude cell "sonnet @high"')), probs.join('\n'));
  assert.ok(probs.includes('prompts/pstack/models.md: Models row "feature" opencode cell "m @xhigh" carries an effort suffix (use #<level> from the Effort levels row)'), probs.join('\n'));

  const spaced = registryProblems(models('| feature | sonnet | m #high | vendor/agy-x |'), d);
  assert.deepEqual(spaced, [
    'prompts/pstack/models.md: Models row "feature" opencode cell "m #high" carries an effort suffix (use #<level> from the Effort levels row)',
  ]);
  assert.ok(!probs.some(p => p.includes('opencode cell') && /chosen per unit/.test(p)), probs.join('\n'));
  assert.ok(probs.some(p => p.includes('Models row "feature" agy cell "vendor/agy-x-medium"')), probs.join('\n'));
});

test('registryProblems: flags missing/empty Effort levels, unknown CLI, and derives agy suffix check from parsed levels', () => {
  const d = tmp();
  put(d, 'prompts/agents/a.md', 'x\n');
  put(d, 'prompts/protocol/dispatch.md', `## Roles\n| role | file |\n| --- | --- |\n| implementer | prompts/agents/a.md |\n${PRESETS_SEC}\n`);
  const missing = [
    '## Models', '| pstack role | claude | opencode | agy |', '| --- | --- | --- | --- |',
    '| feature | sonnet | m-a | vendor/agy-x-medium |', '',
  ].join('\n');
  assert.deepEqual(registryProblems(missing, d), ['prompts/pstack/models.md: Effort levels table missing or empty']);

  const custom = [
    '## Models', '| pstack role | claude | opencode | agy |', '| --- | --- | --- | --- |',
    '| feature | sonnet | m-a | g-turbo |',
    '## Effort levels', '| cli | carry | levels |', '| --- | --- | --- |',
    '| codex | `@level` | low |',
    '| agy | `-<level>` id suffix | turbo |', '',
  ].join('\n');
  const customProbs = registryProblems(custom, d);
  assert.ok(customProbs.some(p => p.includes('unknown CLI "codex"')), customProbs.join('\n'));
  assert.ok(customProbs.some(p => p.includes('agy cell "g-turbo" carries an effort name suffix')), customProbs.join('\n'));
});

test('versionProblems: validates missing, empty, invalid, and valid pstack/version', () => {
  const missing = tmp();
  assert.deepEqual(versionProblems(missing), ['prompts/pstack/version: missing']);

  const empty = tmp();
  put(empty, 'prompts/pstack/version', '   \n');
  assert.deepEqual(versionProblems(empty), ['prompts/pstack/version: empty']);

  for (const bad of ['v0.9.146', '../0.9.146', '0.9.146/../../etc', '0.9.146/foo', '0.9', '1.2.3.4', 'main', '--upload-pack=x', '0.9.146#ref', '0.9.146+build', '0.9.146-..', '0.9.146-', '0.9.146 rc1']) {
    const d = tmp();
    put(d, 'prompts/pstack/version', `${bad}\n`);
    const probs = versionProblems(d);
    assert.equal(probs.length, 1, `expected invalid for "${bad}"`);
    assert.ok(probs[0].includes(`invalid version "${bad}"`), probs[0]);
  }

  for (const good of ['0.9.146', '1.0.0', '0.10.2-alpha.1', '1.2.3-rc-1']) {
    const d = tmp();
    put(d, 'prompts/pstack/version', `${good}\n`);
    assert.deepEqual(versionProblems(d), [], `expected valid for "${good}"`);
  }
  assert.deepEqual(versionProblems(ROOT), []);
});

test('prompts/bots/bot.md: holds no literal model names', () => {
  const bot = readFileSync(join(ROOT, 'prompts', 'bots', 'bot.md'), 'utf8');
  const names = [...modelNames(parseModels(realText(), '').models)];
  for (const name of names) {
    assert.ok(!bot.includes(name), `prompts/bots/bot.md leaked model name "${name}"`);
  }
});

test('pstack/bank.md: Rebase Replace payloads are identical', () => {
  const bank = readFileSync(join(ROOT, 'prompts', 'pstack', 'bank.md'), 'utf8');
  const rebasePayloads = [...bank.matchAll(/^- \*\*Replace\*\* "Rebase into [^"]+" with: (.+)$/gm)].map(m => m[1]);
  assert.equal(rebasePayloads.length, 3, 'expected 3 Rebase Replace bullets');
  assert.equal(new Set(rebasePayloads).size, 1, `expected identical Rebase payloads, got: ${rebasePayloads.join(' | ')}`);
});

test('parseModels, renderSheet, modelNames, registryProblems edge cases', () => {
  assert.deepEqual(parseModels('', ''), { roles: [], presets: [], models: [], effort: [], opencodeNotes: [] });

  const reorderedModels = [
    '## Models',
    '| agy | opencode | claude | pstack role |',
    '| --- | --- | --- | --- |',
    '| a1 | o1 | c1 | r1 |',
    '| a2 |',
    '|',
    '## Effort levels',
    '| carry | cli | levels |',
    '| --- | --- | --- |',
    '| `@level` | claude | low, high |',
    '| | agy |',
    '| `@x` |',
  ].join('\n');
  const reorderedDispatch = [
    '## Roles',
    '| file | role |',
    '| --- | --- |',
    '| f1 | r1 |',
    '| f2 |',
    '## Presets',
    '| preset | implementer |',
    '| --- | --- |',
    '| p1 | agy |',
    '| p2 |',
  ].join('\n');
  const p = parseModels(reorderedModels, reorderedDispatch);
  assert.deepEqual(p.roles, [{ role: 'r1', file: 'f1', needs: [] }, { role: '', file: 'f2', needs: [] }]);
  assert.deepEqual(p.presets, [{ preset: 'p1', cells: { implementer: 'agy' } }, { preset: 'p2', cells: { implementer: '' } }]);
  assert.deepEqual(p.models, [
    { pstackRole: 'r1', claude: 'c1', opencode: 'o1', agy: 'a1' },
    { pstackRole: '', claude: '', opencode: '', agy: 'a2' },
    { pstackRole: '', claude: '', opencode: '', agy: '' },
  ]);
  assert.deepEqual(p.effort, [
    { cli: 'claude', carry: '`@level`', levels: ['low', 'high'] },
    { cli: 'agy', carry: '', levels: [] },
    { cli: '', carry: '`@x`', levels: [] },
  ]);

  const fallbackParsed = parseModels([
    '## Models', '| role | c | o | a |', '| --- | --- | --- | --- |', '| r1 | c1 | o1 | a1 |', '| r2 |',
    '## Effort levels', '| k | x | lv |', '| --- | --- | --- |', '| claude | c | low |',
  ].join('\n'), [
    '## Roles', '| r | p |', '| --- | --- |', '| r1 | f1 |', '| r2 |',
    '## Presets', '| preset |', '| --- |', '| p1 |',
  ].join('\n'));
  assert.deepEqual(fallbackParsed.roles, [{ role: 'r1', file: 'f1', needs: [] }, { role: 'r2', file: '', needs: [] }]);
  assert.deepEqual(fallbackParsed.presets, [{ preset: 'p1', cells: {} }]);
  assert.deepEqual(fallbackParsed.models, [
    { pstackRole: 'r1', claude: 'c1', opencode: 'o1', agy: 'a1' },
    { pstackRole: 'r2', claude: '', opencode: '', agy: '' },
  ]);
  assert.deepEqual(fallbackParsed.effort, [{ cli: 'claude', carry: 'c', levels: ['low'] }]);
  assert.deepEqual(parseModels('## Effort levels\n| cli | levels | carry |\n| --- | --- | --- |\n| agy | mid |\n').effort, [
    { cli: 'agy', carry: '', levels: ['mid'] },
  ]);

  assert.throws(() => renderSheet(null, 'claude'), { message: 'renderSheet requires parseModels result { models, effort }' });
  assert.throws(() => renderSheet({}, 'claude'), { message: 'renderSheet requires parseModels result { models, effort }' });
  assert.throws(() => renderSheet({ models: [] }, 'claude'), { message: 'renderSheet requires parseModels result { models, effort }' });
  const agyDash = renderSheet(parseModels([
    '## Models', '| pstack role | claude | opencode | agy |', '| --- | --- | --- | --- |',
    '| default effort | - | - | - |',
    '## Effort levels', '| cli | carry | levels |', '| --- | --- | --- |', '| agy | `-<level>` | low |',
  ].join('\n')), 'agy');
  assert.doesNotMatch(agyDash, /default `-/);
  assert.ok(agyDash.startsWith('# pstack model configuration\n\n'));
  assert.ok(agyDash.includes('\n\nGenerated by bank setup from prompts/pstack/models.md; edit that file, not this one.\n\n'));

  assert.deepEqual([...modelNames(null)], []);
  assert.deepEqual([...modelNames([{ pstackRole: 'r', claude: '-, m1', opencode: '-', agy: '' }])], ['m1']);

  assert.deepEqual(registryProblems('', tmp()), ['prompts/pstack/models.md: missing or empty']);
  assert.deepEqual(registryProblems(123 as unknown as string, tmp()), ['prompts/pstack/models.md: missing or empty']);
  const d = tmp();
  put(d, 'prompts/agents/a.md', 'm.1+2\n');
  put(d, 'prompts/protocol/dispatch.md', `## Roles\n| role | file |\n| --- | --- |\n| implementer | prompts/agents/a.md |\n${PRESETS_SEC}\n`);
  const commaProbs = registryProblems([
    '## Models', '| pstack role | claude | opencode | agy |', '| --- | --- | --- | --- |',
    '| feature | opus @high, sonnet | m.1+2 | m-b-low, m-a |',
    '## Effort levels', '| carry | cli | levels |', '| --- | --- | --- |',
    '| `-<level>` | agy | low, medium, high, xhigh |',
    '| `@x` |',
  ].join('\n'), d);
  assert.ok(commaProbs.includes('prompts/agents/a.md:1 model name "m.1+2" outside prompts/pstack/models.md'), commaProbs.join('\n'));
  assert.ok(commaProbs.includes('prompts/pstack/models.md: Effort levels row names unknown CLI ""'), commaProbs.join('\n'));
  assert.equal(commaProbs.length, 4, commaProbs.join('\n'));
});

const MINIMAL_MODELS = [
  '## Models',
  '| pstack role | claude | opencode | agy |',
  '| --- | --- | --- | --- |',
  '| feature | sonnet | m-a | g-a |',
  EFFORT_SEC,
  '',
].join('\n');

test('registryProblems: flags a Roles row pstack need with no Models row', () => {
  const d = tmp();
  put(d, 'prompts/agents/implementer.md', '# implementer\n');
  put(d, 'prompts/agents/reviewer.md', '# reviewer\n');
  put(d, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | pstack need | file |',
    '| --- | --- | --- |',
    '| implementer | `feature`, `bug-fix` | prompts/agents/implementer.md |',
    '| reviewer | `reviewer` | prompts/agents/reviewer.md |',
    PRESETS_SEC,
    '',
  ].join('\n'));
  const withoutReviewer = [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet | m-a | g-a |',
    '| bug-fix | sonnet | m-a | g-a |',
    EFFORT_SEC,
    '',
  ].join('\n');
  assert.deepEqual(registryProblems(withoutReviewer, d), [
    'prompts/protocol/dispatch.md: role "reviewer" pstack need "reviewer" has no row in prompts/pstack/models.md',
  ]);

  const withReviewer = [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet | m-a | g-a |',
    '| bug-fix | sonnet | m-a | g-a |',
    '| reviewer | opus | m-b | g-b |',
    EFFORT_SEC,
    '',
  ].join('\n');
  assert.deepEqual(registryProblems(withReviewer, d), []);

  const emptyCell = withReviewer.replace('| reviewer | opus | m-b | g-b |', '| reviewer | opus |  | g-b |');
  const cellProbs = registryProblems(emptyCell, d);
  assert.ok(
    cellProbs.includes('prompts/pstack/models.md: Models row "reviewer" has empty opencode cell (use "-" to omit)'),
    cellProbs.join('\n'),
  );
});

test('registryProblems: flags a missing or empty Presets table and accepts one with a preset row', () => {
  const problemsFor = (...presetLines: string[]) => {
    const d = tmp();
    put(d, 'prompts/agents/implementer.md', '# implementer\n');
    put(d, 'prompts/protocol/dispatch.md', [
      '## Roles',
      '| role | file |',
      '| --- | --- |',
      '| implementer | prompts/agents/implementer.md |',
      ...presetLines,
      '',
    ].join('\n'));
    return registryProblems(MINIMAL_MODELS, d);
  };
  const missing = ['prompts/protocol/dispatch.md: Presets table missing or empty'];
  assert.deepEqual(problemsFor(), missing);
  assert.deepEqual(problemsFor('## Presets'), missing);
  assert.deepEqual(problemsFor('## Presets', '| preset |', '| --- |'), missing);
  assert.deepEqual(problemsFor(PRESETS_SEC), []);
});

test('registryProblems: flags an agent .md file on disk with no Roles row', () => {
  const d = tmp();
  put(d, 'prompts/agents/implementer.md', '# implementer\n');
  put(d, 'prompts/agents/orphan.md', '# orphan\n');
  put(d, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/implementer.md |',
    PRESETS_SEC,
    '',
  ].join('\n'));
  const probs = registryProblems(MINIMAL_MODELS, d);
  assert.equal(probs.length, 1, probs.join('\n'));
  assert.match(probs[0], /^prompts\/agents\/orphan\.md: /);
});

test('registryProblems: flags plugin.json agents missing an entry that a Roles row lists', () => {
  const d = tmp();
  put(d, 'prompts/agents/implementer.md', '# implementer\n');
  put(d, 'prompts/agents/reviewer.md', '# reviewer\n');
  put(d, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/implementer.md |',
    '| reviewer | prompts/agents/reviewer.md |',
    PRESETS_SEC,
    '',
  ].join('\n'));
  put(d, '.claude-plugin/plugin.json', JSON.stringify({
    name: 'luna-bank',
    agents: ['./prompts/agents/implementer.md'],
  }));
  const probs = registryProblems(MINIMAL_MODELS, d);
  assert.equal(probs.length, 1, probs.join('\n'));
  assert.match(probs[0], /^\.claude-plugin\/plugin\.json: .*prompts\/agents\/reviewer\.md/);
});

test('registryProblems: flags plugin.json agents carrying an entry no Roles row lists', () => {
  const d = tmp();
  put(d, 'prompts/agents/implementer.md', '# implementer\n');
  put(d, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/implementer.md |',
    PRESETS_SEC,
    '',
  ].join('\n'));
  put(d, '.claude-plugin/plugin.json', JSON.stringify({
    name: 'luna-bank',
    agents: ['./prompts/agents/implementer.md', './prompts/agents/ghost.md'],
  }));
  const probs = registryProblems(MINIMAL_MODELS, d);
  assert.equal(probs.length, 1, probs.join('\n'));
  assert.match(probs[0], /^\.claude-plugin\/plugin\.json: .*prompts\/agents\/ghost\.md/);
});

test('real dispatch.md Roles table parses and each role file exists', () => {
  const dispatchText = readFileSync(join(ROOT, DISPATCH_REL), 'utf8');
  const { roles } = parseModels(realText(), dispatchText);
  assert.ok(roles.length > 0, 'expected Roles rows');
  for (const r of roles) {
    assert.ok(r.role, 'expected non-empty role name');
    assert.ok(r.file && existsSync(join(ROOT, r.file)), `missing role file for ${r.role}: ${r.file}`);
  }
});

test('registryProblems: flags a Roles role outside ROLES even when Presets uses it too', () => {
  const problemsFor = (role: string) => {
    const d = tmp();
    put(d, `prompts/agents/${role}.md`, `# ${role}\n`);
    put(d, 'prompts/protocol/dispatch.md', [
      '## Roles',
      '| role | file |',
      '| --- | --- |',
      `| ${role} | prompts/agents/${role}.md |`,
      '## Presets',
      `| preset | ${role} |`,
      '| --- | --- |',
      '| cheap | claude |',
      '',
    ].join('\n'));
    return registryProblems([
      '## Models',
      '| pstack role | claude | opencode | agy |',
      '| --- | --- | --- | --- |',
      `| ${role} | m-c | m-o | m-a |`,
      EFFORT_SEC,
      '',
    ].join('\n'), d);
  };
  assert.deepEqual(problemsFor('ghost'), ['prompts/protocol/dispatch.md: role "ghost" is not a known role']);
  assert.deepEqual(problemsFor('reviewer'), []);
});

test('registryProblems: flags a preset whose lead has no Models row', () => {
  const d = tmp();
  put(d, 'prompts/agents/implementer.md', '# implementer\n');
  put(d, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | pstack need | file |',
    '| --- | --- | --- |',
    '| implementer | `feature, refactoring`, `bug-fix` | prompts/agents/implementer.md |',
    '## Presets',
    '| preset | lead | implementer |',
    '| --- | --- | --- |',
    '| solo | claude | claude |',
    '',
  ].join('\n'));
  const models = (...extraRows: string[]) => [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature, refactoring | m-c | - | - |',
    '| bug-fix | m-c | - | - |',
    ...extraRows,
    EFFORT_SEC,
    '',
  ].join('\n');
  assert.deepEqual(registryProblems(models(), d), [
    'prompts/pstack/models.md: missing row "lead" for preset "solo" role "lead"',
  ]);
  assert.deepEqual(registryProblems(models('| lead | m-lead | - | - |'), d), []);
});

test('registryProblems: flags a preset role whose needed Models row has no model for the preset CLI', () => {
  const d = tmp();
  put(d, 'prompts/agents/reviewer.md', '# reviewer\n');
  put(d, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | pstack need | file |',
    '| --- | --- | --- |',
    '| reviewer | `reviewer` | prompts/agents/reviewer.md |',
    '## Presets',
    '| preset | reviewer |',
    '| --- | --- |',
    '| company | opencode |',
    '',
  ].join('\n'));
  const models = (opencode: string) => [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    `| reviewer | m-c | ${opencode} | m-a |`,
    EFFORT_SEC,
    '',
  ].join('\n');
  assert.deepEqual(registryProblems(models('-'), d), [
    'prompts/pstack/models.md: row "reviewer" has no opencode model for preset "company" role "reviewer"',
  ]);
  assert.deepEqual(registryProblems(models('m-o'), d), []);
});

test('renderSheet: agy formats display names, panels, passthroughs, and effort qualifiers', () => {
  const sheet = (defaultEffort: string, rows: string[]) => renderSheet(parseModels([
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    ...rows,
    ...(defaultEffort ? [`| default effort | medium | high | ${defaultEffort} |`] : []),
    '| session hook | on | on | on |',
    EFFORT_SEC,
    '',
  ].join('\n')), 'agy');

  const medium = sheet('medium', [
    '| gen | - | - | gemini-4-foo |',
    '| nogen | - | - | gemini-bar |',
    '| ver | - | - | claude-baz-5-5 |',
    '| panel | - | - | gemini-4-foo, gemini-bar |',
    '| pass | - | - | inherit, inherit-parent, auto, flash_lite, flash, pro |',
  ]);
  assert.match(medium, /^gen: Gemini Foo \(Medium\)$/m);
  assert.match(medium, /^nogen: Gemini Bar \(Medium\)$/m);
  assert.match(medium, /^ver: Claude Baz 5\.5 \(Medium\)$/m);
  assert.match(medium, /^panel: Gemini Foo \(Medium\), Gemini Bar \(Medium\)$/m);
  assert.match(medium, /^pass: inherit, inherit-parent, auto, flash_lite, flash, pro$/m);
  assert.match(medium, /^default effort: medium$/m);
  assert.match(medium, /^session hook: on$/m);

  const noEffort = sheet('', [
    '| gen | - | - | gemini-4-foo |',
    '| ver | - | - | claude-baz-5-5 |',
  ]);
  assert.match(noEffort, /^gen: Gemini Foo$/m);
  assert.match(noEffort, /^ver: Claude Baz 5\.5$/m);
  assert.ok(!noEffort.includes('; default'), noEffort);

  const xhigh = sheet('xhigh', [
    '| gen | - | - | gemini-4-foo |',
  ]);
  assert.match(xhigh, /^gen: Gemini Foo \(XHigh\)$/m);
  assert.match(xhigh, /\(levels: low, medium, high, xhigh; default XHigh\)/);
});

test('renderSheet includes opencode escalation rule without repeating header, and omits role rows on agy', () => {
  const modelsText = [
    '## Models',
    'On opencode, synthetic pass rule.',
    'When that run also fails its check, synthetic escalation rule with fallback `vendor/fallback#high`.',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature, refactoring | m-c | m-o#high | m-a |',
    '| reviewer | m-c-rev | m-o-rev#medium | m-a-rev |',
    '| default effort | medium | high | medium |',
    EFFORT_SEC,
    '',
  ].join('\n');
  const dispatchText = [
    '## Roles',
    '| role | pstack need | file |',
    '| --- | --- | --- |',
    '| implementer | `feature, refactoring` | prompts/agents/implementer.md |',
    '| reviewer | `reviewer` | prompts/agents/reviewer.md |',
    '',
  ].join('\n');
  const parsed = parseModels(modelsText, dispatchText);

  const oc = renderSheet(parsed, 'opencode');
  assert.ok(!oc.includes('On opencode, synthetic pass rule.'), oc);
  assert.ok(oc.includes('When that run also fails its check, synthetic escalation rule with fallback `vendor/fallback#high`.'), oc);

  for (const cli of ['claude', 'opencode']) {
    const sheet = renderSheet(parsed, cli);
    assert.match(sheet, /\n## Role sheet rows\nimplementer: feature, refactoring\nreviewer: reviewer\n$/, cli);
    if (cli !== 'opencode') assert.ok(!sheet.includes('synthetic escalation rule'), cli);
  }
  const agy = renderSheet(parsed, 'agy');
  assert.doesNotMatch(agy, /## Role sheet rows/);
  assert.ok(!agy.includes('synthetic escalation rule'), agy);
});

test('real models.md yields opencode escalation notes', () => {
  const dispatchText = readFileSync(join(ROOT, DISPATCH_REL), 'utf8');
  const { opencodeNotes } = parseModels(realText(), dispatchText);
  assert.ok(opencodeNotes.length > 0, 'expected non-empty opencodeNotes from prompts/pstack/models.md');
});

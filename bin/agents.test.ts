import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './infra/roots.ts';
import { parse } from './infra/frontmatter.ts';
import { ROLES } from './entity/role-map.ts';
import { parseModels, PSTACK_MODELS_REL, DISPATCH_REL } from './entity/pstack-models.ts';

const AGENTS_DIR = join(ROOT, 'prompts', 'agents');
const EXPECTED = ['implementer', 'researcher', 'reviewer', 'thinker'];

test('agents/*.md define the exact role set without pinned models', () => {
  const files = readdirSync(AGENTS_DIR).filter(f => f.endsWith('.md')).sort();
  const parsed = files.map(f => ({ file: f, ...parse(readFileSync(join(AGENTS_DIR, f), 'utf8')) }));

  for (const { file, fm } of parsed) assert.ok(fm, `${file}: missing frontmatter`);
  assert.deepEqual(parsed.map(a => (a.fm as Record<string, unknown>).name).sort(), EXPECTED);

  for (const { file, fm } of parsed) {
    assert.ok(fm);
    assert.equal('model' in fm, false, `${file}: must not pin a model`);
    assert.equal(fm.mode, 'subagent', `${file}: must declare mode: subagent`);
    assert.match(String(fm.disallowedTools ?? ''), /\bAgent\b/, `${file}: disallowedTools must contain Agent`);
  }
});

test('every role in protocol/dispatch.md Roles appears in ROLES', () => {
  const parsed = parseModels(readFileSync(join(ROOT, PSTACK_MODELS_REL), 'utf8'), readFileSync(join(ROOT, DISPATCH_REL), 'utf8'));
  for (const r of parsed.roles.map(x => x.role)) {
    assert.ok(ROLES.includes(r), `ROLES missing ${r}`);
  }
});

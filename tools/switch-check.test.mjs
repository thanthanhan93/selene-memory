import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT_DIR, callerConfig, tmp } from '../bin/feature/setup/setup-helpers.mjs';

function oldCheckout() {
  const root = tmp('switch-old-');
  for (const entry of ['bin', 'config', 'prompts', 'adapters', 'hooks', '.claude-plugin', 'CLAUDE.md']) {
    cpSync(join(ROOT_DIR, entry), join(root, entry), { recursive: true });
  }
  mkdirSync(join(root, 'prompts/commands/curate'));
  writeFileSync(join(root, 'prompts/commands/curate/SKILL.md'), '# curate\n');
  writeFileSync(join(root, 'bin/cmd/skills-sync.mjs'), [
    "import { existsSync, mkdirSync, symlinkSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "const bank = process.env.MEMORY_BANK;",
    "const links = [[join(process.env.HOME, '.claude/skills/learned-global'), join(bank, 'skills/global/learned-global')], [join(process.cwd(), '.claude/skills/learned-repo'), join(bank, 'skills/proj/learned-repo')]];",
    "export default { run() { for (const [p, target] of links) if (!existsSync(p)) { mkdirSync(dirname(p), { recursive: true }); symlinkSync(target, p); } return 0; } };",
  ].join('\n') + '\n');
  const registry = join(root, 'bin/registry.mjs');
  writeFileSync(registry, readFileSync(registry, 'utf8').replace('export const COMMANDS = [', "export const COMMANDS = [\n  { name: 'skills-sync', summary: 'link learned skills', load: () => import('./cmd/skills-sync.mjs') },"));
  return root;
}

test('switch check writes nothing to the caller CLAUDE_CONFIG_DIR or XDG folders', () => {
  const caller = callerConfig(), before = caller.snapshot();
  const r = spawnSync(process.execPath, [join(ROOT_DIR, 'tools/switch-check.mjs'), '--old', oldCheckout()], {
    env: { ...process.env, ...caller.vars },
    encoding: 'utf8',
  });
  assert.deepEqual(caller.snapshot(), before);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^new uninstall: exit 0$/m);
  assert.match(r.stdout, /^differences: none$/m);
});

test('switch check allows the expected old-system SOUL.md conflict on new setup', () => {
  const old = oldCheckout();
  const botTemplate = join(old, 'prompts/bots/bot.md');
  writeFileSync(botTemplate, `${readFileSync(botTemplate, 'utf8')}\nOld system line.\n`);
  const oldSetupBots = join(old, 'bin/feature/setup/setup-bots.mjs');
  writeFileSync(oldSetupBots, readFileSync(oldSetupBots, 'utf8').replace('if (dirty && !ctx.dry) writeSoulHashes(hashes);', ''));
  const caller = callerConfig(), before = caller.snapshot();
  const r = spawnSync(process.execPath, [join(ROOT_DIR, 'tools/switch-check.mjs'), '--old', old], {
    env: { ...process.env, ...caller.vars },
    encoding: 'utf8',
  });
  assert.deepEqual(caller.snapshot(), before);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^new setup: exit 1 \(expected conflict: conflict ~\/\.orca\/bots\/demo-bot\/SOUL\.md\)$/m);
  assert.match(r.stdout, /^new uninstall: exit 0$/m);
  assert.match(r.stdout, /^differences: none$/m);
});

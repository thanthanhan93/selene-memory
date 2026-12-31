// Role register command: records a terminal handle's role and optional item in the role map.
import { bankDir } from '../../infra/roots.ts';
import { okId } from '../../entity/backlog.ts';
import { ROLES, isValidHandle, roleMode, writeRoleEntry } from '../../entity/role-map.ts';
import { usageError } from '../../infra/help.ts';

const ROLE_REGISTER_USAGE = `usage: bank role-register --terminal <handle> --role <${ROLES.join('|')}> [--item <id>]`;

function parseArgs(args: string[]): { ok: true; terminal: string; role: string; item: string } | { ok: false } {
  let terminal = '', role = '', item = '', hasItem = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--terminal') terminal = args[++i] ?? '';
    else if (a === '--role') role = args[++i] ?? '';
    else if (a === '--item') { hasItem = true; item = args[++i] ?? ''; }
    else return { ok: false };
  }
  const itemOk = !hasItem || okId(item);
  if (!isValidHandle(terminal) || !roleMode(role) || !itemOk) return { ok: false };
  return { ok: true, terminal, role, item };
}

export function roleRegisterMain(args: string[] = [], { bank = bankDir() }: { bank?: string } = {}) {
  const parsed = parseArgs(args);
  if (!parsed.ok) {
    console.error(usageError('role-register', ROLE_REGISTER_USAGE));
    return 2;
  }
  try {
    const entry = writeRoleEntry(parsed.terminal, parsed.role, { bank, ...(parsed.item ? { item: parsed.item } : {}) });
    console.log(`registered ${entry.handle} as ${entry.role} (${entry.mode})`);
    return 0;
  } catch (e) {
    console.error(`bank: role-register: ${(e as Error).message}`);
    return 1;
  }
}

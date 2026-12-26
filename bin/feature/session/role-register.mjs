// Role register command: records a terminal handle's role and optional item in the role map.
import { BANK } from '../../infra/roots.mjs';
import { okId } from '../../entity/backlog.mjs';
import { ROLES, isValidHandle, roleMode, writeRoleEntry } from '../../entity/role-map.mjs';
import { usageError } from '../../infra/help.mjs';

const ROLE_REGISTER_USAGE = `usage: bank role-register --terminal <handle> --role <${ROLES.join('|')}> [--item <id>]`;

/** @param {string[]} args */
function parseArgs(args) {
  let terminal = '', role = '', item = '', hasItem = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--terminal') terminal = args[++i] ?? '';
    else if (a === '--role') role = args[++i] ?? '';
    else if (a === '--item') { hasItem = true; item = args[++i] ?? ''; }
    else return { ok: false };
  }
  const itemOk = !hasItem || okId(item);
  return { ok: isValidHandle(terminal) && Boolean(roleMode(role)) && itemOk, terminal, role, item };
}

/**
 * @param {string[]} [args]
 * @param {{ bank?: string }} [opts]
 */
export function roleRegisterMain(args = [], { bank = BANK } = {}) {
  const parsed = parseArgs(args);
  if (!parsed.ok) {
    console.error(usageError('role-register', ROLE_REGISTER_USAGE));
    return 2;
  }
  try {
    const entry = writeRoleEntry(/** @type {string} */ (parsed.terminal), /** @type {string} */ (parsed.role), { bank, ...(parsed.item ? { item: parsed.item } : {}) });
    console.log(`registered ${entry.handle} as ${entry.role} (${entry.mode})`);
    return 0;
  } catch (e) {
    console.error(`bank: role-register: ${/** @type {Error} */ (e).message}`);
    return 1;
  }
}

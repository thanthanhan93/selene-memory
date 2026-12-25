import { cfg } from '../bin/infra/config.mjs';
import { board } from './lib/board.mjs';
import { fitsAnswer } from './lib/limits.mjs';
import { openBoard } from './lib/open-board.mjs';
import { bankFingerprint } from './lib/rev.mjs';
import { statusBarSummary } from './lib/status-bar.mjs';
import { move } from './lib/move.mjs';
import { log, ticket } from './lib/ticket.mjs';
import { readTickets } from './lib/tickets.mjs';

/** @type {ReturnType<typeof setInterval> | undefined} */
let timer;

/** @param {(input: unknown) => unknown} fn */
const answers = fn => async (/** @type {unknown} */ input) => fitsAnswer(await fn(input));

/** @param {any} orca */
function keepStatusBarFresh(orca) {
  let lastRev = '';
  const tick = async () => {
    try {
      const rev = bankFingerprint();
      if (rev === lastRev) return;
      await orca.host.call('statusBar.update', { id: 'bank', ...statusBarSummary(readTickets()) });
      lastRev = rev;
    } catch (e) { orca.log(`bank status: ${/** @type {Error} */ (e).message}`); }
  };
  tick();
  clearInterval(timer);
  timer = setInterval(tick, cfg('plugin.poll_ms'));
}

/** @param {any} orca */
export default function activate(orca) {
  orca.panels.handle('board', answers(board));
  orca.panels.handle('ticket', answers(ticket));
  orca.panels.handle('log', answers(log));
  orca.panels.handle('move', answers(move));
  orca.commands.register('bank.open', () => openBoard(orca.host));
  keepStatusBarFresh(orca);
}

export function deactivate() { clearInterval(timer); }

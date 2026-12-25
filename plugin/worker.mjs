import { cfg } from '../bin/infra/config.mjs';
import { board } from './lib/board.mjs';
import { resetLearnGitCache } from './lib/learn-git.mjs';
import {
  learnApplyRecs,
  learnDay,
  learnDays,
  learnDecide,
  learnFile,
  learnSearch,
  waitingLearnCount,
} from './lib/learn.mjs';
import { fitsAnswer } from './lib/limits.mjs';
import { openBoard } from './lib/open-board.mjs';
import { bankFingerprint } from './lib/rev.mjs';
import { statusBarSummary } from './lib/status-bar.mjs';
import { bankSearch } from './lib/bank-search.mjs';
import { file } from './lib/bank-file.mjs';
import { files } from './lib/bank-files.mjs';
import { move } from './lib/move.mjs';
import { currentFile, currentView, openFile, openLearn, resetReader } from './lib/reader.mjs';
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
      await orca.host.call('statusBar.update', { id: 'bank', ...statusBarSummary(readTickets(), waitingLearnCount()) });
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
  orca.panels.handle('files', answers(files));
  orca.panels.handle('file', answers(file));
  orca.panels.handle('bankSearch', answers(bankSearch));
  orca.panels.handle('openFile', answers(input => openFile(input, orca.host, orca.panels)));
  orca.panels.handle('currentFile', answers(currentFile));
  orca.panels.handle('openLearn', answers(input => openLearn(input, orca.host, orca.panels)));
  orca.panels.handle('currentView', answers(currentView));
  orca.panels.handle('learnDays', answers(learnDays));
  orca.panels.handle('learnDay', answers(learnDay));
  orca.panels.handle('learnFile', answers(learnFile));
  orca.panels.handle('learnSearch', answers(learnSearch));
  orca.panels.handle('learnDecide', answers(learnDecide));
  orca.panels.handle('learnApplyRecs', answers(learnApplyRecs));
  orca.commands.register('bank.open', () => openBoard(orca.host));
  keepStatusBarFresh(orca);
}

export function deactivate() { clearInterval(timer); resetReader(); resetLearnGitCache(); }

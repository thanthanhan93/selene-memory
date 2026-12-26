import { cfg } from '../bin/infra/config.ts';
import { board } from './lib/board.ts';
import { resetLearnGitCache } from './lib/learn-git.ts';
import {
  learnApplyRecs,
  learnDay,
  learnDays,
  learnDecide,
  learnFile,
  learnSearch,
  waitingLearnCount,
} from './lib/learn.ts';
import { fitsAnswer } from './lib/limits.ts';
import { openBoard } from './lib/open-board.ts';
import type { Host } from './lib/open-board.ts';
import { bankFingerprint } from './lib/rev.ts';
import { statusBarSummary } from './lib/status-bar.ts';
import { bankSearch } from './lib/bank-search.ts';
import { file } from './lib/bank-file.ts';
import { files } from './lib/bank-files.ts';
import { move } from './lib/move.ts';
import { currentFile, currentView, openFile, openLearn, resetReader } from './lib/reader.ts';
import { log, ticket } from './lib/ticket.ts';
import { readTickets } from './lib/tickets.ts';

interface OrcaWorker {
  panels: {
    handle: (name: string, fn: (input: unknown) => Promise<unknown>) => void;
    post?: (event: string, payload: unknown) => void;
  };
  commands: { register: (id: string, fn: () => unknown) => void };
  host: Host;
  log: (message: string) => void;
}

let timer: ReturnType<typeof setInterval> | undefined;

const answers = (fn: (input: unknown) => unknown): (input: unknown) => Promise<unknown> => async (input: unknown) => fitsAnswer(await fn(input));

function keepStatusBarFresh(orca: OrcaWorker): void {
  let lastRev = '';
  const tick = async () => {
    try {
      const rev = bankFingerprint();
      if (rev === lastRev) return;
      await orca.host.call('statusBar.update', { id: 'bank', ...statusBarSummary(readTickets(), waitingLearnCount()) });
      lastRev = rev;
    } catch (e) { orca.log(`bank status: ${(e as Error).message}`); }
  };
  tick();
  clearInterval(timer);
  timer = setInterval(tick, cfg('plugin.poll_ms'));
}

export default function activate(orca: OrcaWorker): void {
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

export function deactivate(): void { clearInterval(timer); resetReader(); resetLearnGitCache(); }

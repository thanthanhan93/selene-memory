// Hook input reader: the one owner of reading stdin whole. Reading `process.stdin.isTTY` makes a pipe non-blocking, so a blocking `readFileSync(0)` after it throws EAGAIN on input over the pipe buffer or arriving late; `isatty(0)` leaves the pipe alone. Used by: bin/bank.mjs, bin/cmd/guard.mjs, bin/feature/work/ledger-hook.mjs.
import { readFileSync } from 'node:fs';
import { isatty } from 'node:tty';

export const stdinIsTerminal = () => isatty(0);

/** The whole of stdin as text; '' on a terminal. Throws when the read fails. */
export const readStdin = () => (stdinIsTerminal() ? '' : readFileSync(0, 'utf8'));

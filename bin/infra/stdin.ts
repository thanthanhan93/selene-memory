// Hook input reader: the one owner of reading stdin whole; reading `process.stdin.isTTY` makes a pipe non-blocking, so use `isatty(0)` before `readFileSync(0)` to avoid EAGAIN.
import { readFileSync } from 'node:fs';
import { isatty } from 'node:tty';

export const stdinIsTerminal = () => isatty(0);

/** The whole of stdin as text; '' on a terminal. Throws when the read fails. */
export const readStdin = () => (stdinIsTerminal() ? '' : readFileSync(0, 'utf8'));

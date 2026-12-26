// Path of opencode's own SQLite store: cfg paths.opencode_db, else $XDG_DATA_HOME/opencode/opencode.db.
import { join } from 'node:path';
import { homedir } from 'node:os';
import { cfg } from './config.ts';

export const opencodeDbPath = (): string => cfg('paths.opencode_db') || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db');

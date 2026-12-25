// Path of opencode's own SQLite store: cfg paths.opencode_db, else $XDG_DATA_HOME/opencode/opencode.db. Used by: bin/entity/owner-messages.mjs.
import { join } from 'node:path';
import { homedir } from 'node:os';
import { cfg } from './config.mjs';

export const opencodeDbPath = () => cfg('paths.opencode_db') || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db');

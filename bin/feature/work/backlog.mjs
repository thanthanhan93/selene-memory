import { existsSync, mkdirSync, writeFileSync, rmSync, linkSync, unlinkSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { clip } from '../../infra/fs.mjs';
import { branch, git, gitChecked, project, repoRoot } from '../../infra/git.mjs';
import { parse, setFm } from '../../infra/frontmatter.mjs';
import { today } from '../../infra/time.mjs';
import { BANK, NO_BANK } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { isProjectName } from '../../entity/project.mjs';
import { defaultProject } from '../../entity/session-projects.mjs';
import { appendAction } from '../../entity/action-ledger.mjs';
import { orcaTerminalHandle, readRoleEntry } from '../../entity/role-map.mjs';
import { spawnBankBg } from '../../infra/bg.mjs';
import { usageError } from '../../infra/help.mjs';
import { assignParentColors, mutateItemRef, tagsOf, setTags, claimKey, linkText, ownerOf, bdir, itemPath, claimPath, items, doneItems, doneParents, byTaken, itemLine, isOpen, doneChecker, slug, okId, okNewId, ITEM_KEY_RE, ID_MAX, KINDS, STATUSES, DISPATCHER_LANES, deriveLane, intentOf, commentsOf, formatComment, appendComment, setIntent, setCause, setCatchable, setParent, updateTodos, formatShow, withItemLock, withKeyLock, projectKeyPrefix, nextKeyNum, resolveItemId, resolveItemFile, parentAncestors, openChildren, mutateItem, closeItem } from '../../entity/backlog.mjs';

const ADD_USAGE = `usage: bank backlog add "<title> (<=5 words)" --kind <${KINDS.join('|')}> [--parent <key|id>] [--id <id>] [--source <s>] [--intent "<finish line>"] [--assignee <agent>] [--waits-on <item|condition>] [--cause <path:line|PR n>] [--catchable yes|no]`;
const DONE_REMINDER = 'reminder: update the session log in place; run log-close <logfile> if the user says the session is finished';
const VERBS = ['list', 'show', 'add', 'tag', 'status', 'assign', 'comment', 'todo', 'claim', 'start', 'done', 'release', 'drop', 'sync'];

const TODO_USAGE = 'usage: bank backlog todo <id> (--add "<text>" | --done <n,...> | --replace <n> "<text>")';
const TODO_FLAGS = new Set(['--done', '--add', '--replace']);
/** @type {Record<string, Set<string>>} */
const VERB_FLAGS = {
  list: new Set(),
  show: new Set(),
  add: new Set(['--kind', '--parent', '--id', '--source', '--intent', '--assignee', '--waits-on', '--cause', '--catchable']),
  tag: new Set(),
  status: new Set(['--intent', '--parent', '--waits-on', '--dispatch', '--comment', '--by', '--cause', '--catchable']),
  assign: new Set(['--reason', '--comment', '--by']),
  comment: new Set(['--by']),
  todo: TODO_FLAGS,
  claim: new Set(['--branch', '--checkout']),
  start: new Set(['--assignee', '--by']),
  done: new Set(['--evidence', '--force']),
  release: new Set(['--force']),
  drop: new Set(['--force']),
  sync: new Set(['--bg']),
};
const VALUE_FLAGS = ['--id', '--source', '--intent', '--kind', '--parent', '--evidence', '--assignee', '--waits-on', '--dispatch', '--comment', '--reason', '--by', '--done', '--add', '--branch', '--checkout', '--cause', '--catchable'];
const TWO_VALUE_FLAGS = ['--replace'];
const badFlagVal = (/** @type {string | undefined} */ v) => v === undefined || v.startsWith('--') || !String(v).trim();
// eslint-disable-next-line no-control-regex -- strips ASCII control chars from single-line fields
const oneLine = (/** @type {unknown} */ s) => String(s || '').replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
// eslint-disable-next-line no-control-regex -- rejects ASCII control chars in tokens
const badToken = (/** @type {string | undefined} */ s) => badFlagVal(s) || /[\x00-\x20\x7f]/.test(/** @type {string} */ (s));
const isListWaitsOn = (/** @type {unknown} */ v) => /^\[.*\]$/.test(String(v || '').trim());

const resolveAuthor = (/** @type {{ hasFlag: (k: string) => boolean, flag: (k: string) => string }} */ { hasFlag, flag }) => (hasFlag('--by') ? flag('--by').trim() : readRoleEntry(orcaTerminalHandle())?.role || 'user');

/**
 * @typedef {{
 *   proj: string,
 *   d: string,
 *   p: (id: string) => string,
 *   c: (id: string) => string,
 *   args: string[],
 *   hasFlag: (k: string) => boolean,
 *   flag: (k: string) => string,
 *   flags: (k: string) => (string | undefined)[],
 *   pairFlags: (k: string) => Array<[string | undefined, string | undefined]>,
 *   seen: Set<string>,
 *   positional: string[],
 * }} BacklogCtx
 */

function parseVerbArgs(/** @type {string[]} */ args) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Map<string, (string | undefined)[]>} */
  const single = new Map();
  /** @type {Map<string, Array<[string | undefined, string | undefined]>>} */
  const pairs = new Map();
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    if (!k.startsWith('--')) { positional.push(k); continue; }
    seen.add(k);
    if (TWO_VALUE_FLAGS.includes(k)) {
      const a = args[i + 1], b = a !== undefined && !a.startsWith('--') ? args[i + 2] : undefined;
      if (!pairs.has(k)) pairs.set(k, []);
      /** @type {Array<[string | undefined, string | undefined]>} */ (pairs.get(k)).push([a, b]);
      if (a !== undefined && !a.startsWith('--')) {
        i++;
        if (b !== undefined && !b.startsWith('--')) i++;
      }
    } else if (VALUE_FLAGS.includes(k)) {
      const v = args[i + 1];
      if (!single.has(k)) single.set(k, []);
      /** @type {(string | undefined)[]} */ (single.get(k)).push(v);
      if (v !== undefined && !v.startsWith('--')) i++;
    }
  }
  const hasFlag = (/** @type {string} */ k) => seen.has(k);
  const flag = (/** @type {string} */ k) => (single.has(k) ? /** @type {string} */ (/** @type {(string | undefined)[]} */ (single.get(k))[0]) : '');
  const flags = (/** @type {string} */ k) => single.get(k) ?? [];
  const pairFlags = (/** @type {string} */ k) => pairs.get(k) ?? [];
  return { hasFlag, flag, flags, pairFlags, seen, positional };
}

function listCleanupLines(/** @type {string} */ proj, /** @type {ReturnType<typeof items>} */ all) {
  const out = all.filter(x => x.state === 'idle').map(x => `idle link: ${x.id} [${x.reason}] ${x.owner} (backlog release ${x.id})`);
  for (const id of doneParents(proj)) out.push(`${id}: all children done`);
  const todoMax = cfg('backlog.done_todo_max_count');
  for (const d of doneItems(proj, cfg('windows.backlog_done_days'))) {
    for (const t of d.openTodos.slice(0, todoMax)) out.push(`done ${d.id} (${d.date}) has open Todo: ${clip(t, 100)}`);
    if (d.openTodos.length > todoMax) out.push(`…${d.openTodos.length - todoMax} more in done/${d.id}-${d.date}.md`);
  }
  return out;
}

async function listVerb(/** @type {BacklogCtx} */ X) {
  const all = items(X.proj);
  all.sort(byTaken);
  const { workerStates, workerFlags } = await import('./worker-state.mjs');
  const ws = await workerStates(X.proj, { items: all });
  const openIds = new Set(all.map(x => x.id));
  for (const x of all) {
    const wf = ws ? workerFlags(ws.get(x.id) ?? { leads: [] }, x.status) : [];
    console.log(itemLine(wf.length ? { ...x, flags: [...(x.flags || []), ...wf] } : x));
    if (x.parent) console.log(`    parent: ${x.parent} (${openIds.has(x.parent) ? 'open' : 'closed'})`);
    if (x.status === 'blocked') {
      const last = commentsOf(x.body).at(-1);
      if (last) console.log(`    blocked: ${clip(last.replace(/^-\s*/, ''), 100)}`);
    }
  }
  /** @type {string[]} */
  let cl = [];
  try { cl = listCleanupLines(X.proj, all); } catch {}
  if (cl.length) {
    if (all.length) console.log('');
    console.log('Cleanup (commands in the protocol):');
    for (const l of cl) console.log(l);
  }
  return 0;
}

function showVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  process.stdout.write(formatShow(readFileSync(X.p(a), 'utf8'), a));
  return 0;
}

function validateMetaFlags(/** @type {string} */ verb, /** @type {{ hasFlag: (k: string) => boolean, flag: (k: string) => string }} */ { hasFlag, flag }) {
  let cause = '', catchable = '';
  if (hasFlag('--cause')) {
    const raw = flag('--cause');
    cause = oneLine(raw);
    if (badFlagVal(raw) || !cause) return { ok: false, error: `bank: backlog ${verb}: --cause needs a non-empty cause` };
  }
  if (hasFlag('--catchable')) {
    const raw = flag('--catchable');
    catchable = oneLine(raw);
    if (badFlagVal(raw) || !['yes', 'no'].includes(catchable)) return { ok: false, error: `bank: backlog ${verb}: --catchable must be yes or no` };
  }
  return { ok: true, cause, catchable };
}

async function addVerb(/** @type {BacklogCtx} */ X) {
  const { proj, d, p, c, hasFlag, flag, positional } = X;
  const kind = flag('--kind');
  if (!KINDS.includes(kind)) { console.error(usageError('backlog', ADD_USAGE)); return 2; }
  const title = positional.join(' ').replace(/\s+/g, ' ').trim();
  if (!title) { console.error(usageError('backlog', 'bank: backlog add: missing <title> (an argument starting with -- is read as a flag)')); return 2; }
  if (slug(title).split('-').filter(Boolean).length > 5) { console.error(usageError('backlog', 'title too long: <=5 words; put the sentence in --intent')); return 2; }
  const idOverride = flag('--id');
  if (idOverride && !okNewId(idOverride)) { console.error(usageError('backlog', `bank: backlog: bad id '${idOverride}' (give --id <a-z0-9->)`)); return 2; }
  let parent = '';
  if (hasFlag('--parent')) {
    const raw = flag('--parent');
    if (badFlagVal(raw)) { console.error(usageError('backlog', 'bank: backlog add: --parent needs a key or id')); return 2; }
    const resolved = resolveItemFile(proj, raw);
    if (!resolved) { console.error(usageError('backlog', `bank: backlog add: unknown --parent ${raw}; run backlog list`)); return 2; }
    parent = resolved.id;
  }
  if (hasFlag('--intent') && badFlagVal(flag('--intent'))) { console.error(usageError('backlog', 'bank: backlog add: --intent needs a non-empty finish line')); return 2; }
  if (hasFlag('--assignee') && badToken(flag('--assignee'))) { console.error(usageError('backlog', 'bank: backlog add: --assignee needs a non-empty agent id')); return 2; }
  if (hasFlag('--waits-on') && (badFlagVal(flag('--waits-on')) || isListWaitsOn(flag('--waits-on')))) { console.error(usageError('backlog', 'bank: backlog add: --waits-on needs a single item id or condition')); return 2; }
  const meta = validateMetaFlags('add', X);
  if (!meta.ok) { console.error(usageError('backlog', meta.error)); return 2; }
  const source = oneLine(flag('--source'));
  const intent = oneLine(flag('--intent'));
  const assignee = hasFlag('--assignee') ? flag('--assignee').trim() : '';
  let waitsOn = hasFlag('--waits-on') ? oneLine(flag('--waits-on')) : '';
  if (waitsOn && !intent) { console.error(usageError('backlog', 'bank: backlog add: --waits-on requires --intent')); return 2; }
  if (waitsOn) {
    if (ITEM_KEY_RE.test(waitsOn)) {
      const target = resolveItemFile(proj, waitsOn);
      if (!target) { console.error(usageError('backlog', `bank: backlog add: unknown --waits-on '${waitsOn}'; run backlog list`)); return 2; }
      if (target.done || target.id === (idOverride || '')) {
        console.error(usageError('backlog', `bank: backlog add: waits-on '${waitsOn}' is invalid or already done`)); return 2;
      }
      waitsOn = target.id;
    } else if (okId(waitsOn) && (waitsOn === (idOverride || '') || (!isOpen(proj, waitsOn) && doneChecker(proj)(waitsOn)))) {
      console.error(usageError('backlog', `bank: backlog add: waits-on '${waitsOn}' is invalid or already done`)); return 2;
    }
  }
  const kp = projectKeyPrefix(proj);
  if (!kp.ok) { console.error(kp.error); return 2; }
  const status = deriveLane(proj, { intent, waitsOn });
  const body = [
    `# ${title}`,
    ...(intent ? [`Intent: ${intent}`] : []),
    ...(parent ? [`Parent: ${parent}`] : []),
    ...(meta.cause ? [`Cause: ${meta.cause}`] : []),
    ...(meta.catchable ? [`catchable: ${meta.catchable}`] : []),
    'Todo:\n',
  ].join('\n');
  let id = '', key = '';
  const rc = withKeyLock(proj, () => {
    key = `${kp.prefix}-${nextKeyNum(proj)}`;
    id = idOverride || slug(`${key}-${title}`, ID_MAX);
    if (!okNewId(id)) { console.error(usageError('backlog', `bank: backlog: bad id '${id}' (give --id <a-z0-9->)`)); return 2; }
    if (existsSync(p(id))) { console.error(usageError('backlog', `${id} exists; pick another --id`)); return 2; }
    const fmLines = [
      `key: ${key}`,
      `created: ${today()}`,
      `kind: ${kind}`,
      `status: ${status}`,
      ...(assignee ? [`assignee: ${assignee}`] : []),
      ...(waitsOn ? [`waits-on: ${waitsOn}`] : []),
      ...(source ? [`source: ${source}`] : []),
    ];
    if (parent) assignParentColors(proj, parent);
    mkdirSync(d, { recursive: true }); rmSync(c(id), { force: true });
    try {
      writeFileSync(p(id), `---\n${fmLines.join('\n')}\n---\n${body}`, { flag: 'wx' });
    } catch (e) {
      const err = /** @type {NodeJS.ErrnoException} */ (e);
      if (err.code === 'EEXIST') { console.error(usageError('backlog', `${id} exists; pick another --id`)); return 2; }
      throw e;
    }
    return 0;
  });
  if (rc !== 0) return rc;
  appendAction({ project: proj, item: id, action: 'backlog:add', detail: `${kind}: ${title}`, meta: { key } });
  console.log(id); return 0;
}

async function statusVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { proj, hasFlag, flag, positional } = X;
  const nextArg = positional[1];
  const isEditOnly = !nextArg && (hasFlag('--intent') || hasFlag('--parent') || hasFlag('--waits-on') || hasFlag('--cause') || hasFlag('--catchable'));
  if (!isEditOnly) {
    if (!nextArg || !STATUSES.includes(nextArg)) { console.error(usageError('backlog', `bank: backlog status: <status> must be one of ${STATUSES.join('|')}`)); return 2; }
    if (nextArg === 'done') { console.error(usageError('backlog', `bank: backlog status: use backlog done ${a} to mark an item done`)); return 2; }
  }
  if (hasFlag('--intent') && badFlagVal(flag('--intent'))) { console.error(usageError('backlog', 'bank: backlog status: --intent needs a non-empty finish line')); return 2; }
  if (hasFlag('--parent') && badFlagVal(flag('--parent'))) { console.error(usageError('backlog', 'bank: backlog status: --parent needs a key, id or none')); return 2; }
  if (hasFlag('--waits-on') && (badFlagVal(flag('--waits-on')) || isListWaitsOn(flag('--waits-on')))) { console.error(usageError('backlog', 'bank: backlog status: --waits-on needs a single item id or condition')); return 2; }
  if (!isEditOnly && hasFlag('--waits-on') && nextArg !== 'todo') { console.error(usageError('backlog', 'bank: backlog status: --waits-on is only valid for todo')); return 2; }
  if (hasFlag('--dispatch') && badToken(flag('--dispatch'))) { console.error(usageError('backlog', 'bank: backlog status: --dispatch needs a non-empty dispatch id')); return 2; }
  if (hasFlag('--dispatch') && (isEditOnly || nextArg !== 'running')) { console.error(usageError('backlog', 'bank: backlog status: --dispatch is only valid for running')); return 2; }
  if (hasFlag('--comment') && badFlagVal(flag('--comment'))) { console.error(usageError('backlog', 'bank: backlog status: --comment needs non-empty text')); return 2; }
  if (hasFlag('--by') && badToken(flag('--by'))) { console.error(usageError('backlog', 'bank: backlog status: --by needs a non-empty author')); return 2; }
  const meta = validateMetaFlags('status', X);
  if (!meta.ok) { console.error(usageError('backlog', meta.error)); return 2; }

  const author = resolveAuthor(X);
  const res = applyStatus(X, a, { isEditOnly, nextArg, author });
  if (!res.ok) { console.error(usageError('backlog', res.error)); return res.code || 2; }
  appendAction({ project: proj, item: a, action: 'backlog:status', detail: `${res.cur || 'unset'} -> ${res.next}` });
  console.log(`${a}: ${res.cur || 'unset'} -> ${res.next}`);
  return 0;
}

/**
 * @param {{ proj: string, hasFlag: (f: string) => boolean, flag: (f: string) => string }} X
 * @param {string} a
 * @param {{ isEditOnly?: boolean, nextArg?: string, author?: string }} [opts]
 */
export function applyStatus(X, a, { isEditOnly, nextArg, author } = {}) {
  const { proj, hasFlag, flag } = X;
  const newIntent = hasFlag('--intent') ? oneLine(flag('--intent')) : '';
  const commentText = hasFlag('--comment') ? flag('--comment').trim() : '';
  if (!isEditOnly && nextArg === 'blocked' && !commentText) return { ok: false, code: 2, error: `bank: backlog status: ${a}: blocked requires --comment "<the obstacle>"` };
  const resolvedAuthor = author || resolveAuthor(X);
  const dispatchId = hasFlag('--dispatch') ? flag('--dispatch').trim() : '';

  return mutateItem(proj, a, content => {
    const { fm, body } = parse(content);
    const cur = STATUSES.includes(/** @type {string} */ (fm?.status)) ? /** @type {string} */ (fm?.status) : '';
    if (fm && Object.hasOwn(fm, 'waits-on') && typeof fm['waits-on'] !== 'string' && !(hasFlag('--waits-on') && (isEditOnly || nextArg === 'todo'))) {
      return { ok: false, code: 2, error: `bank: backlog status: ${a}: malformed waits-on (expected string, not a list)` };
    }
    if (isEditOnly && hasFlag('--waits-on') && DISPATCHER_LANES.has(cur)) {
      return { ok: false, code: 2, error: `bank: backlog status: ${a}: --waits-on is only valid for todo` };
    }
    const intent = newIntent || intentOf(body);
    if (!isEditOnly && nextArg !== 'triage' && !intent) return { ok: false, code: 2, error: `bank: backlog status: ${a}: cannot leave triage without an Intent` };
    if (isEditOnly && hasFlag('--waits-on') && !intent) return { ok: false, code: 2, error: `bank: backlog status: ${a}: --waits-on requires an Intent` };

    const assignee = typeof fm?.assignee === 'string' ? fm.assignee.trim() : '';
    if (!isEditOnly && nextArg === 'running' && !assignee) return { ok: false, code: 2, error: `bank: backlog status: ${a}: running requires an assignee` };

    const existingWait = typeof fm?.['waits-on'] === 'string' ? fm['waits-on'].trim() : '';
    const newWait = hasFlag('--waits-on') ? oneLine(flag('--waits-on')) : '';
    let waitsOn = hasFlag('--waits-on') ? newWait : (isEditOnly || nextArg === 'todo' || nextArg === 'triage' ? existingWait : '');
    if ((!isEditOnly && nextArg === 'todo') || (isEditOnly && hasFlag('--waits-on'))) {
      if (!waitsOn) return { ok: false, code: 2, error: `bank: backlog status: ${a}: todo requires --waits-on <item|condition>` };
      if (ITEM_KEY_RE.test(waitsOn)) {
        const target = resolveItemFile(proj, waitsOn);
        if (!target) return { ok: false, code: 2, error: `bank: backlog status: ${a}: unknown --waits-on '${waitsOn}'; run backlog list` };
        if (target.done || target.id === a) {
          return { ok: false, code: 2, error: `bank: backlog status: ${a}: waits-on '${waitsOn}' is invalid or already done` };
        }
        waitsOn = target.id;
      } else if (okId(waitsOn) && (waitsOn === a || (!isOpen(proj, waitsOn) && doneChecker(proj)(waitsOn)))) {
        return { ok: false, code: 2, error: `bank: backlog status: ${a}: waits-on '${waitsOn}' is invalid or already done` };
      }
    }
    const existingWaitId = existingWait ? (ITEM_KEY_RE.test(existingWait) ? resolveItemId(proj, existingWait) : (okId(existingWait) ? existingWait : '')) : '';
    if (!isEditOnly && (nextArg === 'ready' || nextArg === 'running') && existingWaitId && isOpen(proj, existingWaitId)) {
      return { ok: false, code: 2, error: `bank: backlog status: ${a}: waits-on open item '${existingWait}'` };
    }

    const parentRaw = hasFlag('--parent') ? String(flag('--parent')).trim() : '';
    const removeParent = hasFlag('--parent') && parentRaw === 'none';
    let parentId = '';
    if (hasFlag('--parent') && !removeParent) {
      const target = resolveItemFile(proj, parentRaw);
      if (!target) return { ok: false, code: 2, error: `bank: backlog status: ${a}: unknown --parent ${parentRaw}; run backlog list` };
      if (target.id === a) return { ok: false, code: 2, error: `bank: backlog status: ${a}: parent cannot be the item itself` };
      if (parentAncestors(proj, target.id).includes(a)) return { ok: false, code: 2, error: `bank: backlog status: ${a}: parent ${target.id} is a descendant of ${a}` };
      parentId = target.id;
    }

    const keepLane = isEditOnly && hasFlag('--parent') && !hasFlag('--intent') && !hasFlag('--waits-on');
    const next = keepLane
      ? (cur || deriveLane(proj, { status: cur, intent, waitsOn }))
      : isEditOnly
        ? deriveLane(proj, { status: cur, intent, waitsOn })
        : (DISPATCHER_LANES.has(/** @type {string} */ (nextArg)) || (!hasFlag('--intent') && !hasFlag('--waits-on') && nextArg === 'triage'))
          ? nextArg
          : deriveLane(proj, { status: '', intent, waitsOn });

    let nextContent = newIntent ? setIntent(content, newIntent) : content;
    if (hasFlag('--cause')) nextContent = setCause(nextContent, oneLine(flag('--cause')));
    if (hasFlag('--catchable')) nextContent = setCatchable(nextContent, oneLine(flag('--catchable')));
    if (hasFlag('--parent')) nextContent = setParent(nextContent, removeParent ? null : parentId);
    /** @type {Record<string, string | null>} */
    const kv = { status: /** @type {string} */ (next), 'waits-on': next === 'todo' ? waitsOn : null };
    if (next === 'running' && dispatchId) kv.dispatch = dispatchId;
    nextContent = setFm(nextContent, kv);
    if (commentText) nextContent = appendComment(nextContent, formatComment(resolvedAuthor, commentText));
    if (parentId) assignParentColors(proj, parentId);
    return { ok: true, content: nextContent, cur, next };
  });
}

function assignVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { proj, hasFlag, flag, positional } = X;
  const agent = positional[1];
  if (badToken(agent)) { console.error(usageError('backlog', 'bank: backlog assign: missing or invalid <agent>')); return 2; }
  if (hasFlag('--reason') && badFlagVal(flag('--reason'))) { console.error(usageError('backlog', 'bank: backlog assign: --reason needs non-empty text')); return 2; }
  if (hasFlag('--comment') && badFlagVal(flag('--comment'))) { console.error(usageError('backlog', 'bank: backlog assign: --comment needs non-empty text')); return 2; }
  if (hasFlag('--by') && badToken(flag('--by'))) { console.error(usageError('backlog', 'bank: backlog assign: --by needs a non-empty author')); return 2; }
  const reason = (hasFlag('--reason') ? flag('--reason') : hasFlag('--comment') ? flag('--comment') : '').replace(/[\r\n]+/g, ' ').trim();
  const author = resolveAuthor(X);
  const res = mutateItem(proj, a, content => {
    const { fm } = parse(content);
    const prev = typeof fm?.assignee === 'string' ? fm.assignee.trim() : '';
    if (prev === agent && !reason) return { ok: true, content, noop: true };
    const msg = prev && prev !== agent ? `assignee ${prev} -> ${agent}${reason ? `: ${reason}` : ''}` : `assignee ${agent}${reason ? `: ${reason}` : ''}`;
    let nextContent = setFm(content, { assignee: agent });
    nextContent = appendComment(nextContent, formatComment(author, msg));
    return { ok: true, content: nextContent, msg };
  });
  if (!res.ok) { console.error(res.error); return res.code || 2; }
  if (res.noop) { console.log(`${a}: already assigned to ${agent}`); return 0; }
  appendAction({ project: proj, item: a, action: 'backlog:assign', detail: res.msg });
  console.log(`${a}: ${res.msg}`);
  return 0;
}

function commentVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { proj, hasFlag, flag, positional } = X;
  const text = positional.slice(1).join(' ').replace(/[\r\n]+/g, ' ').trim();
  if (!text) { console.error(usageError('backlog', 'bank: backlog comment: missing "<text>"')); return 2; }
  if (hasFlag('--by') && badToken(flag('--by'))) { console.error(usageError('backlog', 'bank: backlog comment: --by needs a non-empty author')); return 2; }
  const author = resolveAuthor(X);
  const res = mutateItem(proj, a, content => {
    const entry = formatComment(author, text);
    return { ok: true, content: appendComment(content, entry), entry };
  });
  if (!res.ok) { console.error(res.error); return res.code || 2; }
  console.log(res.entry);
  return 0;
}

function parseTodoDone(/** @type {(string | undefined)[]} */ doneRaw) {
  const done = [];
  for (const v of doneRaw) {
    if (badFlagVal(v)) return { ok: false, error: 'bank: backlog todo: --done needs a 1-based open todo index' };
    for (const s of /** @type {string} */ (v).split(',').map(x => x.trim())) {
      if (!/^\d+$/.test(s)) return { ok: false, error: 'bank: backlog todo: --done needs a 1-based open todo index' };
      done.push(Number(s));
    }
  }
  return { ok: true, done };
}

function parseTodoReplace(/** @type {Array<[string | undefined, string | undefined]>} */ replaceRaw) {
  const replace = [];
  for (const [idxRaw, textRaw] of replaceRaw) {
    if (badFlagVal(idxRaw) || !/^\d+$/.test(/** @type {string} */ (idxRaw).trim())) {
      return { ok: false, error: 'bank: backlog todo: --replace needs a 1-based open todo index' };
    }
    if (badFlagVal(textRaw)) {
      return { ok: false, error: 'bank: backlog todo: --replace needs non-empty replacement text' };
    }
    const text = /** @type {string} */ (textRaw).replace(/[\r\n]+/g, ' ').trim();
    if (!text) return { ok: false, error: 'bank: backlog todo: --replace needs non-empty replacement text' };
    replace.push({ index: Number(/** @type {string} */ (idxRaw).trim()), text });
  }
  return { ok: true, replace };
}

function todoVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { proj, flags, pairFlags, seen, positional } = X;
  for (const f of seen) if (!TODO_FLAGS.has(f)) { console.error(usageError('backlog', `bank: backlog todo: unknown flag ${f}`)); return 2; }
  if (positional.length > 1) { console.error(usageError('backlog', TODO_USAGE)); return 2; }
  const doneRaw = flags('--done'), addRaw = flags('--add'), replaceRaw = pairFlags('--replace');
  if (!doneRaw.length && !addRaw.length && !replaceRaw.length) { console.error(usageError('backlog', TODO_USAGE)); return 2; }
  const parsedDone = parseTodoDone(doneRaw);
  if (!parsedDone.ok) { console.error(usageError('backlog', parsedDone.error)); return 2; }
  for (const v of addRaw) if (badFlagVal(v)) { console.error(usageError('backlog', 'bank: backlog todo: --add needs non-empty text')); return 2; }
  const add = addRaw.map(v => /** @type {string} */ (v).replace(/[\r\n]+/g, ' ').trim());
  const parsedReplace = parseTodoReplace(replaceRaw);
  if (!parsedReplace.ok) { console.error(usageError('backlog', parsedReplace.error)); return 2; }
  const res = mutateItem(proj, a, content => updateTodos(content, { done: parsedDone.done, add, replace: parsedReplace.replace }));
  if (!res.ok) { console.error(usageError('backlog', `bank: backlog todo: ${a}: ${res.error}`)); return res.code || 2; }
  console.log(`updated todo: ${a}`);
  return 0;
}

function explicitClaimTarget(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { hasFlag, flag } = X;
  if (!hasFlag('--branch') || !hasFlag('--checkout')) {
    console.error(usageError('backlog', 'bank: backlog claim: --branch and --checkout must be used together'));
    return { code: 2 };
  }
  const me = flag('--branch'), dir = flag('--checkout');
  if (badToken(me) || me === '?' || me === 'HEAD' || me.split('/').includes('..')) {
    console.error(usageError('backlog', `bank: backlog claim: ${a}: invalid --branch '${me || ''}'`)); return { code: 2 };
  }
  if (badFlagVal(dir) || !existsSync(dir)) {
    console.error(usageError('backlog', `bank: backlog claim: ${a}: --checkout directory does not exist`)); return { code: 2 };
  }
  const cd = git('rev-parse', '--path-format=absolute', '--git-common-dir', { cwd: dir });
  if (!cd) { console.error(usageError('backlog', `bank: backlog claim: ${a}: --checkout '${dir}' is not a git checkout`)); return { code: 2 }; }
  return { me, cd };
}

function currentClaimTarget(/** @type {string} */ a) {
  const [gd, cd] = git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir').split('\n');
  if (gd && gd === cd) { console.error(`bank: backlog: ${a}: main checkout refused; git -C ${git('rev-parse', '--show-toplevel') || '.'} worktree add .worktrees/<branch> -b <branch>, then claim ${a} from there`); return { code: 1 }; }
  const me = claimKey();
  if (!me) { console.error(`bank: backlog: ${a}: no branch (detached HEAD or not a git checkout); create a branch, then claim ${a}`); return { code: 1 }; }
  return { me, cd };
}

function warnItemBranchName(/** @type {string} */ a, /** @type {string} */ b) {
  if (b === a) return;
  console.error(`bank: backlog claim: warning: ${a}: branch '${b}' is not '${a}'; item worktrees are named .worktrees/<id> on branch <id>`);
}

function claimVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { proj, d, p, c } = X;
  const target = X.hasFlag('--branch') || X.hasFlag('--checkout')
    ? explicitClaimTarget(X, a)
    : currentClaimTarget(a);
  if (target.code) return target.code;
  const { me, cd } = target;
  warnItemBranchName(a, /** @type {string} */ (me));
  const t = join(d, `.tmp-${process.pid}-${randomUUID()}`);
  writeFileSync(t, linkText(/** @type {string} */ (me), /** @type {string} */ (cd)));
  try {
    return withItemLock(proj, a, () => {
      try {
        linkSync(t, c(a));
        if (!existsSync(p(a))) { unlinkSync(c(a)); console.error(`bank: backlog: ${a} was just done`); return 2; }
        appendAction({ project: proj, branch: /** @type {string} */ (me), item: a, action: 'backlog:claim', detail: /** @type {string} */ (me) });
        console.log(`claimed ${a} by ${me}`);
        return 0;
      } catch (e) {
        const err = /** @type {NodeJS.ErrnoException} */ (e);
        if (err.code !== 'EEXIST') throw e;
        const owner = ownerOf(proj, a);
        if (owner === me) { console.log(`claimed ${a} by ${me}`); return 0; }
        console.log(`${a} taken by ${owner}`);
        return 1;
      }
    });
  } finally {
    try { unlinkSync(t); } catch {}
  }
}

const START_USAGE = 'usage: bank backlog start <id> --assignee <agent> [--by <author>]';

/** Resolves origin's default branch; an unset origin/HEAD falls back to the usual names. */
function originDefaultBranch(/** @type {string} */ root) {
  const head = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD', { cwd: root });
  if (head.startsWith('origin/')) return head.slice('origin/'.length);
  for (const b of ['main', 'master']) if (git('rev-parse', '--verify', '-q', `refs/remotes/origin/${b}`, { cwd: root })) return b;
  return '';
}

/** Runs `git fetch origin` and resolves the start ref `origin/<default-branch>`; a failed fetch warns on stderr and keeps the last-fetched refs, so an offline rerun still starts. */
function ensureOriginBase(/** @type {string} */ root) {
  if (!gitChecked('fetch', 'origin', { cwd: root, long: true }).ok) console.error('bank: backlog start: warning: git fetch origin failed; starting from the last-fetched origin refs');
  const name = originDefaultBranch(root);
  return name ? { ok: true, base: `origin/${name}` } : { ok: false, error: `no origin remote with a default-branch ref under ${root}` };
}

/** Creates or reuses `.worktrees/<id>` on branch `<id>`, branched from `base` (a full ref like `origin/<default-branch>`); never resets or deletes an existing worktree or its commits. */
function ensureWorktree(/** @type {string} */ root, /** @type {string} */ id, /** @type {string} */ base) {
  const wt = join(root, '.worktrees', id);
  if (existsSync(wt)) {
    const b = branch(wt);
    return b === id ? { ok: true, wt } : { ok: false, error: `.worktrees/${id} exists on branch '${b || 'unknown'}', not '${id}'; not touched` };
  }
  const own = git('rev-parse', '--verify', '-q', `refs/heads/${id}`, { cwd: root });
  mkdirSync(join(root, '.worktrees'), { recursive: true });
  git('worktree', 'add', wt, ...(own ? [id] : ['-b', id, base]), { cwd: root, long: true });
  return existsSync(wt) && branch(wt) === id ? { ok: true, wt } : { ok: false, error: `git worktree add failed (branch '${id}' may be checked out elsewhere)` };
}

/** Start preconditions, all checked before anything changes. */
function startPrecheck(/** @type {BacklogCtx} */ X, /** @type {string} */ id) {
  const { proj, p } = X;
  const cwdProject = project();
  if (cwdProject && cwdProject !== proj) return { ok: false, error: `item ${id} belongs to project '${proj}' but this checkout is '${cwdProject}'; run backlog start from that project's checkout` };
  if (!existsSync(p(id))) return { ok: false, error: `unknown item ${id}; run backlog list` };
  const parsed = parse(readFileSync(p(id), 'utf8'));
  if (!intentOf(parsed?.body || '')) return { ok: false, error: `${id}: no Intent: line; set one with backlog status ${id} --intent "<finish line>"` };
  const waitsOn = typeof parsed?.fm?.['waits-on'] === 'string' ? parsed.fm['waits-on'].trim() : '';
  const waitId = waitsOn ? (ITEM_KEY_RE.test(waitsOn) ? resolveItemId(proj, waitsOn) : (okId(waitsOn) ? waitsOn : '')) : '';
  if (waitId && isOpen(proj, waitId)) return { ok: false, error: `${id}: waits-on open item '${waitsOn}'` };
  const owner = ownerOf(proj, id);
  if (owner && owner !== id) return { ok: false, error: `${id}: linked to branch '${owner}', not '${id}'` };
  const fmStatus = parsed?.fm?.status;
  return { ok: true, status: STATUSES.includes(fmStatus) ? fmStatus : '' };
}

/** One command for a bot or coordinator starting a ticket: fetch, worktree, claim, assign, running; prints the absolute worktree path. */
async function startVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { hasFlag, flag } = X;
  if (badToken(flag('--assignee'))) { console.error(usageError('backlog', START_USAGE)); return 2; }
  if (hasFlag('--by') && badToken(flag('--by'))) { console.error(usageError('backlog', 'bank: backlog start: --by needs a non-empty author')); return 2; }
  const pre = startPrecheck(X, a);
  if (!pre.ok) { console.error(`bank: backlog start: ${pre.error}`); return 2; }
  const root = repoRoot();
  if (!root) { console.error('bank: backlog start: not a git checkout'); return 2; }
  /** @type {string[]} */
  const doneSteps = [];
  /** @param {string} name @param {() => Record<string, any> | Promise<Record<string, any>>} fn */
  const step = async (name, fn) => {
    const r = await fn();
    if (r.ok) { doneSteps.push(name); return r; }
    console.error(`bank: backlog start: step '${name}' failed: ${r.error}; done before the failure: ${doneSteps.join(', ') || 'none'}`);
    return null;
  };
  /** @param {string[]} xs */
  const verbCtx = xs => ({ ...X, args: xs, ...parseVerbArgs(xs) });
  const byArgs = hasFlag('--by') ? ['--by', flag('--by')] : [];
  const fetched = await step('git fetch origin', () => ensureOriginBase(root));
  if (!fetched) return 1;
  const wtd = await step(`git worktree add .worktrees/${a}`, () => ensureWorktree(root, a, fetched.base));
  if (!wtd) return 1;
  const claimArgs = ['--branch', a, '--checkout', root];
  const claimed = await step('backlog claim', () => (claimVerb(verbCtx(claimArgs), a) === 0
    ? { ok: true }
    : { ok: false, error: `claim ${a} refused, see the message above` }));
  if (!claimed) return 1;
  const assignArgs = [a, flag('--assignee'), ...byArgs];
  const assigned = await step('backlog assign', () => (assignVerb(verbCtx(assignArgs), a) === 0
    ? { ok: true }
    : { ok: false, error: 'assign refused, see the message above' }));
  if (!assigned) return 1;
  if (pre.status !== 'running') {
    const statusArgs = [a, 'running', ...byArgs];
    const moved = await step('backlog status running', async () => (await statusVerb(verbCtx(statusArgs), a) === 0
      ? { ok: true }
      : { ok: false, error: 'status running refused, see the message above' }));
    if (!moved) return 1;
  }
  console.log(wtd.wt);
  return 0;
}

function releaseVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { proj, c, args } = X;
  return withItemLock(proj, a, () => {
    const prev = ownerOf(proj, a);
    if (prev && prev !== claimKey() && !args.includes('--force')) { console.log(`${a} taken by ${prev}; --force only if that branch is gone`); return 1; }
    rmSync(c(a), { force: true });
    console.log(`released ${a}${prev ? ` (${prev})` : ''}`);
    return 0;
  });
}

function dropVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { proj, p, c, args } = X;
  return withItemLock(proj, a, () => {
    if (!existsSync(p(a))) { console.error(`unknown item ${a}; run backlog list`); return 2; }
    const prev = ownerOf(proj, a);
    if (prev && prev !== claimKey() && !args.includes('--force')) { console.log(`${a} taken by ${prev}; --force only if that branch is gone`); return 1; }
    if (!args.includes('--force')) {
      const children = openChildren(proj, a);
      if (children.length) { console.log(`${a} has open children: ${children.join(', ')}; close them first or --force`); return 1; }
    }
    rmSync(p(a), { force: true });
    rmSync(c(a), { force: true });
    appendAction({ project: proj, item: a, action: 'backlog:drop', detail: prev || '' });
    console.log(`dropped ${a}${prev ? ` (${prev})` : ''}`);
    return 0;
  });
}

function doneVerb(/** @type {BacklogCtx} */ X, /** @type {string} */ a) {
  const { proj, d, args, flag } = X;
  const ev = flag('--evidence');
  if (args.includes('--evidence') && (!ev || ev.startsWith('--'))) { console.error(usageError('backlog', 'bank: backlog done: --evidence needs a path')); return 2; }
  const res = closeItem(proj, a, /** @type {Parameters<typeof closeItem>[2]} */ (/** @type {unknown} */ ({
    date: today(),
    evidence: ev || 'closed by hand',
    checkOwner: args.includes('--force') ? null : (/** @type {string | null} */ cur) => (cur && cur !== claimKey() ? `${a} taken by ${cur}; --force only if that branch is gone` : ''),
    force: args.includes('--force'),
  })));
  if (!res.ok) {
    if (res.reason === 'taken') { console.log(res.message); return 1; }
    if (res.reason === 'children') { console.log(`${a} has open children: ${(res.children ?? []).join(', ')}; close them first or --force`); return 1; }
    if (res.reason === 'exists') { console.error(`${a} already marked done`); return 2; }
    console.error(`unknown item ${a}; run backlog list`);
    return 2;
  }
  appendAction({ project: proj, item: a, action: 'backlog:done', detail: ev || 'closed by hand' });
  console.log(`done ${a} -> ${relative(d, /** @type {string} */ (res.dest))}`);
  if (res.warn) console.error(res.warn);
  console.log(DONE_REMINDER);
  return 0;
}

/** @param {unknown} tag */
export const isTagSlug = tag => typeof tag === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tag);

/** Adds or removes one tag on the open or done item a ref names; the CLI `backlog tag` and the bank ui tag route both call it. @param {string} proj @param {string} ref @param {'add' | 'rm'} action @param {string} tag @returns {Record<string, any>} */
export function applyTag(proj, ref, action, tag) {
  return mutateItemRef(proj, ref, content => {
    const tags = tagsOf(parse(content).fm);
    if (action === 'rm' && !tags.includes(tag)) return { ok: true, message: `tag ${tag} not present` };
    if (action === 'add' && tags.includes(tag)) return { ok: true, message: `tag ${tag} already present` };
    return { ok: true, content: setTags(content, action === 'add' ? [...tags, tag] : tags.filter(t => t !== tag)), message: `tag ${tag} ${action === 'add' ? 'added' : 'removed'}` };
  });
}

/** @type {Record<string, (X: BacklogCtx, a: string) => number>} */
const TAKEN_VERBS = { release: releaseVerb, drop: dropVerb, done: doneVerb };

/** @param {string} proj @param {string[]} argv */
async function backlogCmd(proj, [verb, ...args]) {
  if (!proj || !isProjectName(proj)) { console.error(usageError('backlog', 'bank: backlog needs a project (git repo or --project <name>)')); return 2; }
  /** @type {BacklogCtx} */
  const X = { proj, d: bdir(proj), p: (/** @type {string} */ id) => itemPath(proj, id), c: (/** @type {string} */ id) => claimPath(proj, id), args, ...parseVerbArgs(args) };
  const allowed = VERB_FLAGS[verb];
  if (allowed) {
    for (const f of X.seen) {
      if (!allowed.has(f)) {
        console.error(usageError('backlog', `bank: backlog ${verb}: unknown flag ${f}`));
        return 2;
      }
    }
  }
  const a = X.positional[0];
  if (verb === 'list') return listVerb(X);
  if (verb === 'tag') {
    const [action, ref, tag] = X.positional;
    if (X.seen.size || X.positional.length !== 3 || !['add', 'rm'].includes(action) || !isTagSlug(tag)) {
      console.error(usageError('backlog', 'usage: bank backlog tag add|rm <id> <lowercase-slug>')); return 2;
    }
    const result = applyTag(proj, ref, /** @type {'add' | 'rm'} */ (action), tag);
    if (!result.ok) { console.error(usageError('backlog', result.error)); return 2; }
    console.log(result.message); return 0;
  }
  if (!a) { console.error(usageError('backlog', `bank: backlog ${verb}: missing <id|title> (an argument starting with -- is read as a flag)`)); return 2; }
  if (verb === 'add') return await addVerb(X);
  const id = resolveItemId(proj, a);
  if (!id) { console.error(`unknown item ${a}; run backlog list`); return 2; }
  if (verb === 'show') return showVerb(X, id);
  if (verb === 'status') return await statusVerb(X, id);
  if (verb === 'assign') return assignVerb(X, id);
  if (verb === 'comment') return commentVerb(X, id);
  if (verb === 'todo') return todoVerb(X, id);
  if (verb === 'claim') return claimVerb(X, id);
  if (verb === 'start') return await startVerb(X, id);
  return Object.hasOwn(TAKEN_VERBS, verb) ? TAKEN_VERBS[verb](X, id) : 2;
}

export async function backlogMain(/** @type {(string | null | undefined)[]} */ args = []) {
  const allRest = /** @type {string[]} */ (args.filter(x => x !== undefined && x !== null));
  if (allRest.some(a => a === '--measure' || a.startsWith('--measure='))) {
    console.error(usageError('backlog', 'bank: backlog: --measure is not supported'));
    return 2;
  }
  if (!existsSync(BANK)) {
    if (allRest[0] === 'sync' && allRest.includes('--bg')) return 0;
    console.error(NO_BANK);
    return 2;
  }
  const i = allRest.indexOf('--project'), proj = i >= 0 ? allRest.splice(i, 2)[1] : defaultProject();
  const verb = allRest[0];
  if (!verb || !VERBS.includes(verb)) {
    console.error(usageError('backlog', `usage: bank backlog <${VERBS.join('|')}> [args]; add: bank backlog add "<title>" --kind <fix|feat|chore|decision> [--parent <key|id>]; sync [--bg]`));
    return 2;
  }
  if (verb === 'sync') {
    const { seen } = parseVerbArgs(allRest.slice(1));
    for (const f of seen) {
      if (!VERB_FLAGS.sync.has(f)) {
        console.error(usageError('backlog', `bank: backlog sync: unknown flag ${f}`));
        return 2;
      }
    }
    return await syncVerb(proj, allRest.includes('--bg'));
  }
  try { return await backlogCmd(proj, allRest); } catch (e) { const err = /** @type {Error} */ (e); console.error(`bank: backlog: ${err.message}`); return 2; }
}

async function syncVerb(/** @type {string} */ proj, /** @type {boolean} */ bg) {
  if (!proj || !isProjectName(proj)) { console.error('bank: backlog sync: no project'); return 0; }
  if (bg) {
    await spawnBankBg(['backlog', 'sync', '--project', proj], /** @type {Parameters<typeof spawnBankBg>[1]} */ (/** @type {unknown} */ ({ label: 'bank: backlog sync --bg', wait: true })));
    return 0;
  }
  try {
    const { syncBacklog } = await import('./backlog-sync.mjs');
    for (const l of syncBacklog(proj).lines) console.log(l);
  } catch (e) { const err = /** @type {Error} */ (e); console.error(`bank: backlog sync: ${err.message}`); }
  return 0;
}

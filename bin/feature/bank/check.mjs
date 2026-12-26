// Bank check: validates bank structure, notes, guards and protocol files and runs guard fixtures.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { BANK, NO_BANK, ROOT } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { git, gitMs, project } from '../../infra/git.mjs';
import { mds, mdsDeep, dirs, load2 } from '../../infra/fs.mjs';
import { parse } from '../../infra/frontmatter.mjs';
import { secretHits } from '../../infra/secrets.mjs';
import { noteProblems, summaryWarns, isInvalid, isInvalidFactLine, extractFactSource, isOverview, notesRoot, noteRel } from '../../entity/note.mjs';
import { readGuards, guardFoldersWithoutDecl } from '../../entity/guard.mjs';
import { guardProblems, folderProblems } from '../../entity/guard-lint.mjs';
import { runFixtures } from '../guard/guard-check.mjs';
import { isStrictGroupJson, groupsRoot, groupDir, guidePath, inboxPath, casesPath, howtoDir, mePath, groupNotebook } from '../../entity/group-memory.mjs';
import { LEARN_DIR_NAME } from '../../entity/learn-proposals.mjs';
import { registryProblems, versionProblems, PSTACK_MODELS_REL } from '../../entity/pstack-models.mjs';
import { groupProtocol } from '../session/context.mjs';

/** @typedef {{ group: string, session: number }} GroupSize */
/** @typedef {{ bad: string[], warn: string[], sizes: GroupSize[], limit: number }} CheckResult */

/** @returns {Array<{ scope: string, file: string, rel: string }>} */
function knowledgeNoteFiles() {
  return mdsDeep(notesRoot(), { soft: true })
    .map(f => ({ scope: f.split('/')[0], file: basename(f), rel: noteRel('', f) }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
}

/** @param {string} root @returns {string[]} */
export function protocolProblems(root = ROOT) {
  const proto = join(root, 'prompts', 'group-protocol.md');
  if (!existsSync(proto) || !load2(proto).trim()) return ['prompts/group-protocol.md: missing or empty'];
  const text = load2(proto);
  const bad = /** @type {string[]} */ ([]);
  const named = new Set();
  const dir = join(root, 'prompts', 'protocol');
  for (const m of text.matchAll(/\$\{BANK_REF\}\/([a-zA-Z0-9._-]+\.md)/g)) {
    named.add(m[1]);
    if (!existsSync(join(dir, m[1]))) bad.push(`prompts/group-protocol.md: ref \${BANK_REF}/${m[1]} missing`);
  }
  const claude = join(root, 'CLAUDE.md');
  if (existsSync(claude)) {
    for (const m of load2(claude).matchAll(/prompts\/protocol\/([a-zA-Z0-9._-]+\.md)/g)) {
      named.add(m[1]);
      if (!existsSync(join(dir, m[1]))) bad.push(`CLAUDE.md: ref prompts/protocol/${m[1]} missing`);
    }
  }
  let files = /** @type {string[]} */ ([]);
  try { files = readdirSync(dir).filter(f => f.endsWith('.md')).sort(); } catch {}
  const allowedUnnamed = new Set(['backlog.md']);
  for (const f of files) if (!named.has(f) && !allowedUnnamed.has(f)) bad.push(`prompts/protocol/${f}: not named in prompts/group-protocol.md`);
  return bad;
}

const LOG_HEADINGS = ['Done', 'Failures', 'Lessons', 'Facts', 'Open', 'Handoff'];
const LOG_SHAPES = [['Done', 'Open'], ['Done', 'Failures', 'Lessons', 'Facts', 'Open']];
/** @param {string[]} lines @param {string} h */
const logHeadingAt = (lines, h) => lines.findIndex(l => new RegExp(`^(?:#+\\s+)?${h}:`).test(l));
/** @param {string[]} lines */
function logHeadingsOk(lines) {
  const present = LOG_HEADINGS.filter(h => logHeadingAt(lines, h) >= 0).sort((a, c) => logHeadingAt(lines, a) - logHeadingAt(lines, c));
  const tail = present.includes('Handoff') ? ['Handoff'] : [];
  return LOG_SHAPES.some(shape => {
    const want = [...shape, ...tail];
    return present.length === want.length && want.every((h, i) => present[i] === h);
  });
}
/** @param {string} body @param {string} rel */
const lintLog = (body, rel) => {
  const b = body.replace(/\n$/, '').split('\n'), w = /** @type {string[]} */ ([]);
  if (!logHeadingsOk(b)) w.push(`warn: ${rel} headings: need Done:, Open: in order with optional Handoff: after Open (historical Done:, Failures:, Lessons:, Facts:, Open:)`);
  if (b.some(l => /^#+\s+(Done|Failures|Lessons|Facts|Open|Handoff):?(\s|$)/.test(l))) w.push(`warn: ${rel} markdown heading: use plain 'Done:', 'Open:', 'Handoff:' (historical 'Failures:', 'Lessons:', 'Facts:')`);
  return w;
};

/** @returns {{ bad: string[], warn: string[] }} */
function knowledgeProblems() {
  const bad = /** @type {string[]} */ ([]);
  const warn = /** @type {string[]} */ ([]);
  const noteWarnChars = cfg('knowledge.note_warn_chars');
  for (const { file, rel } of knowledgeNoteFiles()) {
    let raw;
    try { raw = readFileSync(join(BANK, rel), 'utf8'); }
    catch { bad.push(`${rel}: unreadable`); continue; }
    const { fm, body } = parse(raw);
    bad.push(...noteProblems(rel, fm, body));
    warn.push(...summaryWarns(rel, fm));
    if (!isOverview(file) && !isInvalid(fm) && raw.length > noteWarnChars) {
      warn.push(`warn: ${rel}: ${raw.length} chars, warn at ${noteWarnChars} (split into sub-subjects if multi-topic)`);
    }
  }
  warn.push(...staleRefWarns());
  return { bad, warn };
}

const LINE = /(?<![\w/.:@<>*$~-])(~?\/?(?:[\w.@-]+\/)*[\w@-][\w.@-]*\.[A-Za-z]\w*):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)/g;
const PATH = /(?<![\w/.:@<>*$~})-])(~\/|\/|(?:[\w.@-]+\/)+)[\w.@/-]*/g;
const COMMIT = /\bcommits?\s+`?([0-9a-f]{7,40})\b/gi;

/** @returns {string[]} */
function staleRefWarns() {
  const out = /** @type {string[]} */ ([]);
  const cur = project(), root = git('rev-parse', '--show-toplevel');
  const seen = /** @type {Map<string, boolean>} */ (new Map()), ok = /** @type {Map<string, boolean>} */ (new Map());
  const exists = (/** @type {string} */ f) => { if (!seen.has(f)) seen.set(f, existsSync(f)); return seen.get(f); };
  const has = (/** @type {string} */ cwd, /** @type {string} */ h) => !!cwd && spawnSync('git', ['cat-file', '-e', `${h}^{commit}`], { cwd, stdio: 'ignore', timeout: gitMs() }).status === 0;
  const commit = (/** @type {string} */ h) => { if (!ok.has(h)) ok.set(h, has(root, h) || has(BANK, h)); return ok.get(h); };
  for (const { scope, rel } of knowledgeNoteFiles()) {
    const text = load2(join(BANK, rel));
    if (isInvalid(parse(text).fm)) continue;
    const mine = scope === cur;
    let fence = false;
    text.split('\n').forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) { fence = !fence; return; }
      if (fence || isInvalidFactLine(l)) return;
      const src = /^source:/.test(l) && i < 10;
      const factSrc = !src ? extractFactSource(l) : '';
      const srcSpan = src ? l : factSrc;
      const w = (/** @type {string} */ ref, /** @type {string} */ why) => out.push(`warn: ${rel}:${i + 1}: ${ref} (${why})`);
      for (const m of l.matchAll(LINE)) w(m[0], 'line ref; ref the file only');
      if (srcSpan) for (const m of srcSpan.matchAll(PATH)) {
        const t = m[0].replace(/[.,;:)\]'"`]+$/, '');
        if (!t || /^[<*{]/.test(srcSpan.slice(m.index + m[0].length)) || /^(knowledge|work|rules)\//.test(t)) continue;
        const abs = t.startsWith('/') || t.startsWith('~/');
        if (!abs && (!mine || !root || !(/\.[A-Za-z]\w*$/.test(t) || t.endsWith('/')))) continue;
        if (abs && !t.startsWith('~/') && (/^\/(private\/)?tmp\//.test(t) || !existsSync('/' + t.split('/')[1]))) continue;
        if (!abs && /^\.\.?\//.test(t)) continue;
        const full = t.startsWith('~/') ? join(homedir(), t.slice(2)) : abs ? t : join(root, t);
        if (!exists(full)) w(t, 'missing path');
      }
      for (const m of l.matchAll(COMMIT)) if (!commit(m[1])) w(m[1], 'unknown commit');
    });
  }
  return out;
}

/** @returns {string[]} */
function secretProblems() {
  const bad = /** @type {string[]} */ ([]);
  for (const rel of mdsDeep(BANK, { soft: true })) {
    if (rel === '.git' || rel.startsWith('.git/')) continue;
    let text;
    try { text = readFileSync(join(BANK, rel), 'utf8'); }
    catch { bad.push(`${rel}: unreadable`); continue; }
    for (const { line, name } of secretHits(text)) {
      bad.push(`${rel}:${line}: possible secret (${name}); remove or rotate`);
    }
  }
  return bad;
}

/** @returns {string[]} */
function groupNames() {
  const root = groupsRoot();
  if (!existsSync(root)) return [];
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isDirectory() && e.name !== LEARN_DIR_NAME).map(e => e.name).sort((a, b) => a.localeCompare(b));
}

const HOWTO_REF = /howto\/([A-Za-z0-9][A-Za-z0-9._-]*\.md)/g;
const READ_FIRST = /read\s+`[^`]+\.md`\s+first/i;
const BARE_MD = /^[a-z0-9][a-z0-9._-]*\.md$/;
const BACKTICKED = /`([^`]+)`/g;

/** @param {string} g @returns {string[]} */
function howtoPages(g) {
  const dir = howtoDir(g);
  if (!existsSync(dir)) return [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isFile() && e.name.endsWith('.md')).map(e => e.name).sort();
}

/** @param {string} text @param {Set<string>} existing @returns {Set<string>} */
function howtoNamesInGuide(text, existing) {
  const named = new Set();
  for (const m of text.matchAll(HOWTO_REF)) named.add(m[1]);
  for (const line of text.split('\n')) {
    const readFirst = READ_FIRST.test(line);
    for (const m of line.matchAll(BACKTICKED)) {
      const token = m[1];
      if ((readFirst && BARE_MD.test(token)) || existing.has(token)) named.add(token);
    }
  }
  return named;
}

/** @param {unknown} o @returns {boolean} */
const hasStringText = o => !!o && typeof o === 'object' && !Array.isArray(o) && typeof (/** @type {Record<string, unknown>} */ (o)).text === 'string';

/** @param {unknown} o @returns {boolean} */
const hasCaseFields = o => hasStringText(o) && typeof (/** @type {Record<string, unknown>} */ (o)).lesson === 'string';

/**
 * @param {string} rel
 * @param {string} file
 * @param {(o: unknown) => boolean} okLine
 * @param {string} needs
 * @returns {string[]}
 */
function jsonLinesProblems(rel, file, okLine, needs) {
  if (!existsSync(file)) return [];
  const bad = /** @type {string[]} */ ([]);
  load2(file).split('\n').forEach((line, i) => {
    const s = line.trim();
    if (!s) return;
    let o;
    try { o = JSON.parse(s); }
    catch { bad.push(`${rel}:${i + 1}: malformed line (invalid JSON)`); return; }
    if (!okLine(o)) bad.push(`${rel}:${i + 1}: malformed line (${needs})`);
  });
  return bad;
}

/** @returns {string[]} */
function groupProblems() {
  const bad = /** @type {string[]} */ ([]);
  for (const g of groupNames()) {
    const gj = join(groupDir(g), 'group.json');
    if (!existsSync(gj)) bad.push(`groups/${g}/group.json: missing`);
    else {
      let ok = false;
      try { ok = isStrictGroupJson(JSON.parse(readFileSync(gj, 'utf8'))); } catch { ok = false; }
      if (!ok) bad.push(`groups/${g}/group.json: invalid group.json`);
    }
    const gp = guidePath(g);
    if (!existsSync(gp)) bad.push(`groups/${g}/guide.md: missing`);
    else {
      const existing = new Set(howtoPages(g));
      const named = howtoNamesInGuide(load2(gp), existing);
      for (const name of [...named].filter(n => !existing.has(n)).sort()) {
        bad.push(`groups/${g}/guide.md: names missing howto page ${name}`);
      }
      for (const f of existing) if (!named.has(f)) bad.push(`groups/${g}/howto/${f}: not named in groups/${g}/guide.md`);
    }
    bad.push(...jsonLinesProblems(`groups/${g}/inbox.jsonl`, inboxPath(g), hasStringText, 'needs string text'));
    bad.push(...jsonLinesProblems(`groups/${g}/cases.jsonl`, casesPath(g), hasCaseFields, 'needs string text and lesson'));
  }
  return bad;
}

/** @returns {{ sizes: GroupSize[], warn: string[], limit: number }} */
function sessionSizes() {
  const limit = cfg('context.total_warn_chars');
  const protocol = groupProtocol().length;
  const me = existsSync(mePath()) ? load2(mePath()).trim().length : 0;
  const sizes = /** @type {GroupSize[]} */ ([]);
  const warn = /** @type {string[]} */ ([]);
  for (const g of groupNames()) {
    const session = protocol + me + groupNotebook(g, BANK).length;
    sizes.push({ group: g, session });
    if (session > limit) warn.push(`warn: groups/${g}: session load ${session} chars, warn at ${limit}`);
  }
  return { sizes, warn, limit };
}

/** @param {{ root?: string }} [opts] @returns {CheckResult} */
export function checkData({ root = ROOT } = {}) {
  const bad = protocolProblems(root);
  bad.push(...registryProblems(load2(join(root, PSTACK_MODELS_REL)), root));
  bad.push(...versionProblems(root));
  const warn = /** @type {string[]} */ ([]);
  const knowledge = knowledgeProblems();
  bad.push(...knowledge.bad);
  warn.push(...knowledge.warn);
  bad.push(...secretProblems());
  bad.push(...groupProblems());
  const guards = readGuards(root);
  for (const g of guards) {
    const r = guardProblems(`guards/${g.scope}/${g.id}`, g.fm, g.body, g.hasCheck);
    bad.push(...r.bad);
    warn.push(...r.warn.map(w => `warn: ${w}`));
  }
  bad.push(...folderProblems(guards, guardFoldersWithoutDecl(root), dirs(join(root, 'guards'))));
  for (const p of dirs(join(BANK, 'work'))) {
    for (const f of mds(join(BANK, 'work', p, 'log'))) {
      const pl = parse(load2(join(BANK, 'work', p, 'log', f)));
      warn.push(...lintLog(pl.body || '', `work/${p}/log/${f}`));
    }
  }
  const session = sessionSizes();
  warn.push(...session.warn);
  return { bad: [...new Set(bad)], warn, sizes: session.sizes, limit: session.limit };
}

/** @type {Array<[string, RegExp]>} */
const WARN_GROUPS = [
  ['Summaries', /^warn: .+: summary \d+ chars, over \d+/],
  ['Notes', /^warn: knowledge\/.+: \d+ chars, warn at \d+ \(split into sub-subjects if multi-topic\)$/],
  ['Refs', /^warn: knowledge\/.+:\d+: .+ \((?:line ref; ref the file only|missing path|unknown commit)\)$/],
  ['Groups', /^warn: groups\/[^:]+: (?!session load \d+ chars)/],
  ['Session size', /^warn: groups\/[^:]+: session load \d+ chars, warn at \d+$/],
  ['Guards', /^warn: guards\//],
  ['Log format', /^warn: work\/.*\/log\//],
];

/** @param {string[]} warn @returns {Array<[string, string[]]>} */
function groupWarns(warn) {
  /** @type {Map<string, string[]>} */
  const by = new Map();
  for (const name of [...WARN_GROUPS.map(([n]) => n), 'Other']) by.set(name, []);
  for (const m of warn) {
    const name = WARN_GROUPS.find(([, re]) => re.test(m))?.[0] ?? 'Other';
    const list = by.get(name);
    if (list) list.push(m);
  }
  return [...by].filter(([, ms]) => ms.length > 0);
}

/** @param {CheckResult} result @returns {string} */
export function formatCheck({ bad, warn, sizes, limit }) {
  const out = [bad.length || warn.length ? `bank check: ${bad.length} error, ${warn.length} warn` : 'bank check: ok'];
  if (bad.length) out.push('', 'ERROR', ...bad);
  if (warn.length) {
    out.push('', 'WARN');
    for (const [name, ms] of groupWarns(warn)) out.push(`[${name}] ${ms.length}`, ...ms);
  }
  const w = Math.max(5, ...sizes.map(s => s.group.length));
  out.push('', 'SIZE (chars)', `  ${'group'.padEnd(w)}  session / limit`);
  for (const s of sizes) out.push(`  ${s.group.padEnd(w)}  ${s.session} / ${limit}`);
  return out.join('\n');
}

/** Prints the check and returns 1 when there are errors or no bank, else 0. */
export function check() {
  if (!existsSync(BANK)) { console.error(NO_BANK); return 1; }
  const result = checkData();
  console.log(formatCheck(result));
  return result.bad.length ? 1 : 0;
}

/** Prints the check and returns 1 on errors, 2 on an unexpected failure. @param {{ root?: string }} [opts] */
export async function checkWithFixtures({ root } = {}) {
  try {
    if (!existsSync(BANK)) { console.error(NO_BANK); return 1; }
    const result = checkData({ root });
    const guards = readGuards(root);
    const runs = await Promise.all(guards.map(async g => ({ g, r: await runFixtures(g) })));
    for (const { g, r } of runs) if (!r.pass) result.bad.push(`guards/${g.scope}/${g.id}: fixtures failed: ${r.failed.join(', ')}`);
    console.log(formatCheck(result));
    return result.bad.length ? 1 : 0;
  } catch (e) { console.error(`bank: check: ${e instanceof Error ? e.message : String(e)}`); return 2; }
}

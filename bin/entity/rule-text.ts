// Rule text entity: the one owner of guide line matching, insertion and me.md section edits.
export const stripDash = (s: unknown) => String(s ?? '').trim().replace(/^-\s+/, '').trim();

const sameLine = (a: unknown, b: unknown) => {
  const x = stripDash(a);
  const y = stripDash(b);
  return x !== '' && x === y;
};

export const hasLine = (text: string, line: string) => String(text).split('\n').some(l => sameLine(l, line));

export const appendLine = (text: string, line: string) => {
  const body = String(text).replace(/\n+$/, '');
  const entry = `- ${stripDash(line)}`;
  return body ? `${body}\n${entry}\n` : `${entry}\n`;
};

export const replaceLine = (oldLine: string, newLine: string) => {
  const lead = (oldLine.match(/^\s*/) || [''])[0];
  const dash = /^\s*-\s+/.test(oldLine) ? '- ' : '';
  return `${lead}${dash}${newLine}`;
};

export const findLineIndex = (lines: string[], target: string) => {
  const want = stripDash(target);
  if (!want) return -1;
  return lines.findIndex(l => stripDash(l) === want);
};

const normSimilar = (s: unknown) => stripDash(s).toLowerCase().replace(/\s+/g, ' ').trim();
const tokenRe = /[\p{L}\p{N}]+/gu;
const wordCharRe = /[\p{L}\p{N}]/u;
const PREFIX_RATIO_MIN = 0.75;
const TOKEN_JACCARD_MIN = 0.6;
const STOPWORDS = new Set('must be to the a an of and or in on at for with is are was were this that it as from do all every each'.split(' '));
const SUFFIX_RE = /(?<=.{3})(ing|ed|es|(?<!s)s)$/u;
const FINAL_E_RE = /(?<=.{3})e$/u;
const HEADING_RE = /^#{1,6}\s/;
const HEADING_LINE_RE = /^(#{1,6})\s+(.*?)\s*$/;
const LEGACY_LEARNED_HEADING = 'newly learned';

const wordBoundaryPrefix = (shorter: string, longer: string) => {
  if (!shorter || shorter.length >= longer.length || !longer.startsWith(shorter)) return false;
  return !wordCharRe.test(longer[shorter.length]);
};

const prefixRatioMatch = (a: string, b: string) => {
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return false;
  let common = 0;
  while (common < Math.min(a.length, b.length) && a[common] === b[common]) common += 1;
  return common / longest >= PREFIX_RATIO_MIN;
};

const stem = (token: string) => token.replace(SUFFIX_RE, '').replace(FINAL_E_RE, '');

const contentTokens = (s: string) => new Set((s.match(tokenRe) ?? []).filter(t => !STOPWORDS.has(t)).map(stem));

const tokensMatch = (a: string, b: string) => {
  const ta = contentTokens(a);
  const tb = contentTokens(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  if (shared < 2) return false;
  const union = ta.size + tb.size - shared;
  return shared === Math.min(ta.size, tb.size) || shared / union >= TOKEN_JACCARD_MIN;
};

export const isRewordedLine = (line: unknown, target: unknown) => {
  const a = normSimilar(line);
  const b = normSimilar(target);
  if (!a || !b) return false;
  if (a === b) return true;
  return wordBoundaryPrefix(b, a) || wordBoundaryPrefix(a, b) || prefixRatioMatch(a, b) || tokensMatch(a, b);
};

const isHeading = (line: string) => HEADING_RE.test(line.trim());

export const headingAbove = (lines: string[], index: number) => lines.slice(0, index).filter(isHeading).at(-1) ?? null;

export const sectionEnd = (lines: string[], headingIndex: number) => {
  const next = lines.findIndex((l, i) => i > headingIndex && isHeading(l));
  return next < 0 ? lines.length : next;
};

const normalizeHeading = (s: unknown) => String(s ?? '').replace(/^#+\s*/, '').trim().replace(/\s+/g, ' ').toLowerCase();

const headingOf = (line: string): { level: number; text: string } | null => {
  const m = HEADING_LINE_RE.exec(line.trim());
  return m ? { level: m[1].length, text: normalizeHeading(m[2]) } : null;
};

function findSectionHeading(lines: string[], name: string): number {
  const wanted = normalizeHeading(name);
  if (!wanted) return -1;
  let fallback = -1;
  for (let i = 0; i < lines.length; i++) {
    const h = headingOf(lines[i]);
    if (!h || h.level < 2 || h.text !== wanted) continue;
    if (h.level === 2) return i;
    if (fallback < 0) fallback = i;
  }
  return fallback;
}

function sectionBodyEnd(lines: string[], headingIndex: number): number {
  const level = headingOf(lines[headingIndex])?.level ?? 2;
  for (let i = headingIndex + 1; i < lines.length; i++) {
    const h = headingOf(lines[i]);
    if (h && h.level <= level) return i;
  }
  return lines.length;
}

function sectionInsertIndex(lines: string[], headingIndex: number): number {
  const end = sectionBodyEnd(lines, headingIndex);
  let at = end;
  while (at > headingIndex + 1 && lines[at - 1].trim() === '') at -= 1;
  return at;
}

function preambleInsertIndex(lines: string[]): { at: number; appending: boolean } {
  let at = lines.findIndex(l => {
    const h = headingOf(l);
    return h !== null && h.level >= 2;
  });
  if (at < 0) return { at: lines.length, appending: true };
  while (at > 0 && lines[at - 1].trim() === '') at -= 1;
  return { at, appending: false };
}

function splitDoc(content: string) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailing = content === '' ? true : content.endsWith('\n');
  const lines = content === '' ? [] : content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return { lines, eol, hasTrailing };
}

const joinDoc = (lines: string[], eol: string, hasTrailing: boolean) => (lines.length === 0 ? '' : lines.join(eol) + (hasTrailing ? eol : ''));

const sectionTitle = (section: string) => section.replace(/^#+\s*/, '').trim().replace(/\s+/g, ' ');

interface RuleAddResult { content: string; changed: boolean; alreadyApplied: boolean; createdHeading?: string }

/**
 * Adds a rule line into the named section when the target file has one, creating that section at the end
 * when absent, or into the top-level area before the first H2+ section when no section is named.
 */
export function addRuleLine(content: string, line: string, section?: string): RuleAddResult {
  const entry = stripDash(line);
  if (!entry) throw new Error('rule: empty proposal text');
  if (hasLine(content, line)) return { content, changed: false, alreadyApplied: true };

  const wanted = normalizeHeading(section);
  const { lines, eol, hasTrailing } = splitDoc(content);
  if (wanted && wanted !== LEGACY_LEARNED_HEADING) {
    const headingIndex = findSectionHeading(lines, section ?? '');
    if (headingIndex >= 0) {
      const at = sectionInsertIndex(lines, headingIndex);
      lines.splice(at, 0, `- ${entry}`);
      return { content: joinDoc(lines, eol, hasTrailing || at === lines.length), changed: true, alreadyApplied: false };
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length > 0) lines.push('');
    const title = sectionTitle(section ?? '');
    lines.push(`## ${title}`, `- ${entry}`);
    return { content: joinDoc(lines, eol, true), changed: true, alreadyApplied: false, createdHeading: title };
  }

  const { at, appending } = preambleInsertIndex(lines);
  lines.splice(at, 0, `- ${entry}`);
  return { content: joinDoc(lines, eol, hasTrailing || appending), changed: true, alreadyApplied: false };
}

/** Adds a topic-page pointer into the guide index section or preamble. */
export function addGuidePointer(content: string, line: string): RuleAddResult {
  const entry = stripDash(line);
  if (!entry) throw new Error('guide pointer: empty proposal text');
  if (hasLine(content, line)) return { content, changed: false, alreadyApplied: true };
  const { lines, eol, hasTrailing } = splitDoc(content);
  const indexHeading = findSectionHeading(lines, 'index');
  if (indexHeading >= 0) {
    const at = sectionInsertIndex(lines, indexHeading);
    lines.splice(at, 0, `- ${entry}`);
    return { content: joinDoc(lines, eol, hasTrailing || at === lines.length), changed: true, alreadyApplied: false };
  }
  const { at, appending } = preambleInsertIndex(lines);
  lines.splice(at, 0, `- ${entry}`);
  return { content: joinDoc(lines, eol, hasTrailing || appending), changed: true, alreadyApplied: false };
}

/**
 * Removes one rule line. An empty `## Newly learned` section is removed for older proposals, and an empty
 * heading recorded as created by this write is removed; a pre-existing named heading stays.
 */
export function removeRuleLine(content: string, line: string, { createdHeading = null }: { createdHeading?: string | null } = {}) {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized === '' ? [] : normalized.split('\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const idx = findLineIndex(lines, line);
  if (idx < 0) return { content, changed: false, found: false };
  lines.splice(idx, 1);

  const removeHeadingIfEmpty = (name: string) => {
    const h = findSectionHeading(lines, name);
    if (h < 0) return;
    const end = sectionBodyEnd(lines, h);
    const body = lines.slice(h + 1, end);
    if (!body.every(l => l.trim() === '')) return;
    let start = h;
    if (start > 0 && lines[start - 1].trim() === '') start -= 1;
    lines.splice(start, end - start);
  };
  if (createdHeading) removeHeadingIfEmpty(createdHeading);
  removeHeadingIfEmpty('Newly learned');

  const next = lines.length === 0 ? '' : lines.join('\n') + (hasTrailingNewline ? '\n' : '');
  return { content: next, changed: true, found: true };
}

// Rule text entity: the one owner of guide line matching, insertion and me.md section edits.
const ME_LEARNED_HEADING = '## Newly learned';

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

function findLearnedSection(lines: string[]) {
  const start = lines.findIndex(l => l.trim() === ME_LEARNED_HEADING);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/**
 * Appends a rule line to `me.md` under `## Newly learned`, creating that section at the end if missing.
 * Uses `appendLine` formatting (`- <text>`).
 */
export function appendMeLine(content: string, line: string) {
  const entry = stripDash(line);
  if (!entry) throw new Error('me.md: empty proposal text');
  if (hasLine(content, entry)) return { content, changed: false, alreadyApplied: true };

  const lines = content === '' ? [] : content.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const sec = findLearnedSection(lines);
  if (!sec) {
    const base = content.replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const section = `${ME_LEARNED_HEADING}\n${appendLine('', entry)}`;
    const next = base ? `${base}\n\n${section}` : section;
    return { content: next, changed: true, alreadyApplied: false };
  }

  let insertAt = sec.end;
  while (insertAt > sec.start + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
  lines.splice(insertAt, 0, `- ${entry}`);
  return { content: lines.join('\n') + '\n', changed: true, alreadyApplied: false };
}

/**
 * Removes a rule line from `me.md` and deletes `## Newly learned` if that section becomes empty.
 */
export function removeMeLine(content: string, line: string) {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized === '' ? [] : normalized.split('\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const idx = findLineIndex(lines, line);
  if (idx < 0) return { content, changed: false, found: false };
  lines.splice(idx, 1);

  const sec = findLearnedSection(lines);
  if (sec) {
    const body = lines.slice(sec.start + 1, sec.end);
    if (body.every(l => l.trim() === '')) {
      let removeStart = sec.start;
      if (removeStart > 0 && lines[removeStart - 1].trim() === '') removeStart -= 1;
      lines.splice(removeStart, sec.end - removeStart);
    }
  }
  const next = lines.length === 0 ? '' : lines.join('\n') + (hasTrailingNewline ? '\n' : '');
  return { content: next, changed: true, found: true };
}

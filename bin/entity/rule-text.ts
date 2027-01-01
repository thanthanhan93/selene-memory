// Rule text entity: the one owner of guide line matching, insertion and me.md section edits.
export const stripDash = (s: unknown) => String(s ?? '').trim().replace(/^-\s+/, '').trim();

const tokenRe = /[\p{L}\p{N}]+/gu;
export const ruleKey = (s: unknown) => stripDash(s).replace(/\s+/g, ' ').replace(/[.,;:!?]+$/, '').trim().toLowerCase();

const sameLine = (a: unknown, b: unknown) => {
  const x = stripDash(a);
  const y = stripDash(b);
  return x !== '' && x === y;
};

const hasLine = (text: string, line: string) => String(text).split('\n').some(l => sameLine(l, line));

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

export const findLineIndex = (lines: string[], target: string, from = 0, to = lines.length) => {
  const want = stripDash(target);
  if (!want) return -1;
  for (let i = Math.max(0, from); i < Math.min(to, lines.length); i++) {
    if (stripDash(lines[i]) === want) return i;
  }
  return -1;
};

const normSimilar = (s: unknown) => stripDash(s).toLowerCase().replace(/\s+/g, ' ').trim();
const wordCharRe = /[\p{L}\p{N}]/u;
const PREFIX_RATIO_MIN = 0.75;
const TOKEN_JACCARD_MIN = 0.6;
const STOPWORDS = new Set('must be to the a an of and or in on at for with is are was were this that it as from do all every each'.split(' '));
const SUFFIX_RE = /(?<=.{3})(ing|ed|es|(?<!s)s)$/u;
const FINAL_E_RE = /(?<=.{3})e$/u;
const HEADING_RE = /^#{1,6}\s/;
const HEADING_LINE_RE = /^(#{1,6})\s+(.*?)\s*$/;
const LEGACY_LEARNED_HEADING = 'newly learned';
const TOPIC_PAGES_PREFIX = 'topic pages';

export const topicPagesHeading = (group: string) => `Topic pages in \`~/bank/groups/${group}/howto/\``;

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

export const normalizeSection = (value: unknown): string =>
  typeof value === 'string' ? value.trim().replace(/^#+\s*/, '').trim().replace(/\s+/g, ' ') : '';

const normalizeHeading = (s: unknown) => normalizeSection(s).toLowerCase();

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

function findTopicPagesHeading(lines: string[]): number {
  let fallback = -1;
  for (let i = 0; i < lines.length; i++) {
    const h = headingOf(lines[i]);
    if (!h || h.level < 2 || !h.text.startsWith(TOPIC_PAGES_PREFIX)) continue;
    if (h.level === 2) return i;
    if (fallback < 0) fallback = i;
  }
  return fallback;
}

export function topicPagesSection(content: string): string | null {
  const { lines } = splitDoc(content);
  const index = findTopicPagesHeading(lines);
  return index < 0 ? null : normalizeSection(lines[index]);
}

export const isHeadingNamed = (line: string, name: string) => {
  const wanted = normalizeHeading(name);
  const h = headingOf(line);
  return Boolean(wanted) && h !== null && h.text === wanted;
};

export function sectionRange(lines: string[], section: string): { heading: number; start: number; end: number } | null {
  const heading = findSectionHeading(lines, section);
  if (heading < 0) return null;
  return { heading, start: heading + 1, end: sectionEnd(lines, heading) };
}

export function hasSectionHeading(content: string, section: string): boolean {
  return findSectionHeading(splitDoc(content).lines, section) >= 0;
}

export function sectionHasLine(content: string, section: string, line: string): boolean {
  const { lines } = splitDoc(content);
  const heading = findSectionHeading(lines, section);
  if (heading < 0) return false;
  const end = sectionBodyEnd(lines, heading);
  return findLineIndex(lines, line, heading + 1, end) >= 0;
}

function sectionBodyEnd(lines: string[], headingIndex: number): number {
  const level = headingOf(lines[headingIndex])?.level ?? 2;
  for (let i = headingIndex + 1; i < lines.length; i++) {
    const h = headingOf(lines[i]);
    if (h && h.level <= level) return i;
  }
  return lines.length;
}

function sectionOwnEnd(lines: string[], headingIndex: number): number {
  for (let i = headingIndex + 1; i < lines.length; i++) {
    if (headingOf(lines[i])) return i;
  }
  return lines.length;
}

function sectionInsertIndex(lines: string[], headingIndex: number): number {
  const end = sectionOwnEnd(lines, headingIndex);
  let at = end;
  while (at > headingIndex + 1 && lines[at - 1].trim() === '') at -= 1;
  return at;
}

function preambleInsertIndex(lines: string[]): number {
  let at = lines.findIndex(l => {
    const h = headingOf(l);
    return h !== null && h.level >= 2;
  });
  if (at < 0) return lines.length;
  while (at > 0 && lines[at - 1].trim() === '') at -= 1;
  return at;
}

function splitDoc(content: string) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailing = content === '' ? true : content.endsWith('\n');
  const lines = content === '' ? [] : content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return { lines, eol, hasTrailing };
}

const joinDoc = (lines: string[], eol: string, hasTrailing: boolean) => (lines.length === 0 ? '' : lines.join(eol) + (hasTrailing ? eol : ''));

const sectionTitle = (section: string) => normalizeSection(section);

interface RuleAddResult {
  content: string;
  changed: boolean;
  alreadyApplied: boolean;
  createdHeading?: string;
  createdSeparator?: boolean;
  createdTrailingSeparator?: boolean;
  line?: string;
  index?: number;
  prevLine?: string | null;
  nextLine?: string | null;
}

function insertRuleLine(lines: string[], at: number, entry: string) {
  const prevLine = at > 0 ? lines[at - 1] : null;
  const nextLine = at < lines.length ? lines[at] : null;
  const line = `- ${entry}`;
  lines.splice(at, 0, line);
  return { line, index: at, prevLine, nextLine };
}

export function addRuleLine(content: string, line: string, section?: string): RuleAddResult {
  const entry = stripDash(line);
  if (!entry) throw new Error('rule: empty proposal text');
  if (hasLine(content, line)) return { content, changed: false, alreadyApplied: true };

  const wanted = normalizeHeading(section);
  const { lines, eol, hasTrailing } = splitDoc(content);
  if (wanted) {
    const headingIndex = findSectionHeading(lines, section ?? '');
    if (headingIndex >= 0) {
      const at = sectionInsertIndex(lines, headingIndex);
      const placed = insertRuleLine(lines, at, entry);
      return { content: joinDoc(lines, eol, hasTrailing), changed: true, alreadyApplied: false, ...placed };
    }
    if (wanted === LEGACY_LEARNED_HEADING) throw new Error(`rule: section not found: ${sectionTitle(section ?? '')}`);
    const createdSeparator = lines.length > 0 && lines[lines.length - 1].trim() !== '';
    if (createdSeparator) lines.push('');
    const title = sectionTitle(section ?? '');
    lines.push(`## ${title}`);
    const placed = insertRuleLine(lines, lines.length, entry);
    return { content: joinDoc(lines, eol, hasTrailing), changed: true, alreadyApplied: false, createdHeading: title, createdSeparator, ...placed };
  }

  const at = preambleInsertIndex(lines);
  const placed = insertRuleLine(lines, at, entry);
  return { content: joinDoc(lines, eol, hasTrailing), changed: true, alreadyApplied: false, ...placed };
}

function insertTopicPagesSection(lines: string[], heading: string, entry: string) {
  const next = lines.findIndex(l => {
    const h = headingOf(l);
    return h !== null && h.level >= 2;
  });
  const at = next < 0 ? lines.length : next;
  const createdSeparator = at > 0 && lines[at - 1].trim() !== '';
  const createdTrailingSeparator = next >= 0;
  const pointer = `- ${entry}`;
  const block = [...(createdSeparator ? [''] : []), `## ${heading}`, pointer, ...(createdTrailingSeparator ? [''] : [])];
  lines.splice(at, 0, ...block);
  const index = at + (createdSeparator ? 2 : 1);
  return {
    line: pointer,
    index,
    prevLine: lines[index - 1] ?? null,
    nextLine: index < lines.length - 1 ? lines[index + 1] : null,
    createdSeparator,
    createdTrailingSeparator,
  };
}

export function addGuidePointer(content: string, line: string, group: string): RuleAddResult {
  const entry = stripDash(line);
  if (!entry) throw new Error('guide pointer: empty proposal text');
  const { lines, eol, hasTrailing } = splitDoc(content);
  const topicHeading = findTopicPagesHeading(lines);
  if (topicHeading >= 0) {
    const ownEnd = sectionOwnEnd(lines, topicHeading);
    if (lines.slice(topicHeading + 1, ownEnd).some(l => sameLine(l, line))) {
      return { content, changed: false, alreadyApplied: true };
    }
    const at = sectionInsertIndex(lines, topicHeading);
    const placed = insertRuleLine(lines, at, entry);
    return { content: joinDoc(lines, eol, hasTrailing), changed: true, alreadyApplied: false, ...placed };
  }
  const heading = topicPagesHeading(group);
  const created = insertTopicPagesSection(lines, heading, entry);
  return {
    content: joinDoc(lines, eol, hasTrailing),
    changed: true,
    alreadyApplied: false,
    createdHeading: heading,
    ...created,
  };
}

function headingIndexAbove(lines: string[], index: number): number {
  for (let i = index - 1; i >= 0; i--) {
    if (isHeading(lines[i])) return i;
  }
  return -1;
}

function removeSectionIfEmpty(lines: string[], headingIndex: number, dropPrecedingBlank = true, dropTrailingBlank?: boolean) {
  if (headingIndex < 0 || headingIndex >= lines.length || !isHeading(lines[headingIndex])) return;
  const end = sectionBodyEnd(lines, headingIndex);
  if (!lines.slice(headingIndex + 1, end).every(l => l.trim() === '')) return;
  let start = headingIndex;
  if (dropPrecedingBlank && start > 0 && lines[start - 1].trim() === '') start -= 1;
  let stop = end;
  if (dropTrailingBlank !== undefined) {
    stop = headingIndex + 1;
    if (dropTrailingBlank && stop < end && lines[stop].trim() === '') stop += 1;
  }
  lines.splice(start, stop - start);
}

function spanMatchesAt(lines: string[], exactLines: string[], index: number): boolean {
  if (index < 0 || index + exactLines.length > lines.length) return false;
  return exactLines.every((l, offset) => lines[index + offset] === l);
}

function anchorHits(lines: string[], index: number, spanLen: number, recorded: { prevLine?: string | null; nextLine?: string | null }) {
  const prev = recorded.prevLine;
  const next = recorded.nextLine;
  const last = index + spanLen - 1;
  const prevHit = typeof prev === 'string' ? index > 0 && lines[index - 1] === prev : prev === null && index === 0;
  const nextHit = typeof next === 'string' ? last < lines.length - 1 && lines[last + 1] === next : next === null && last === lines.length - 1;
  return { prevHit, nextHit };
}

function anchorMatches(lines: string[], index: number, spanLen: number, recorded: { prevLine?: string | null; nextLine?: string | null }) {
  const { prevHit, nextHit } = anchorHits(lines, index, spanLen, recorded);
  return prevHit || nextHit;
}

function recordedLineIndex(lines: string[], line: string, exactLines: string[] | null, recorded: { line?: string | null; index?: number; prevLine?: string | null; nextLine?: string | null }): number {
  if (!exactLines) return findLineIndex(lines, line);
  const spanLen = exactLines.length;
  const hasAnchors = recorded.prevLine !== undefined || recorded.nextLine !== undefined;
  const recordedIndex = typeof recorded.index === 'number' && Number.isFinite(recorded.index) ? Math.trunc(recorded.index) : null;
  if (recordedIndex !== null && spanMatchesAt(lines, exactLines, recordedIndex)) {
    if (!hasAnchors || anchorMatches(lines, recordedIndex, spanLen, recorded)) return recordedIndex;
  }
  const exactIndices: number[] = [];
  for (let i = 0; i <= lines.length - spanLen; i++) {
    if (spanMatchesAt(lines, exactLines, i)) exactIndices.push(i);
  }
  const both = exactIndices.filter(i => {
    const { prevHit, nextHit } = anchorHits(lines, i, spanLen, recorded);
    return prevHit && nextHit;
  });
  if (both.length === 1) return both[0];
  if (both.length > 1) return -1;
  const either = exactIndices.filter(i => anchorMatches(lines, i, spanLen, recorded));
  return either.length === 1 ? either[0] : -1;
}

export function removeRuleLine(content: string, line: string, {
  createdHeading = null,
  createdSeparator,
  createdTrailingSeparator,
  line: recordedLine = null,
  index: recordedIndex,
  prevLine,
  nextLine,
}: {
  createdHeading?: string | null;
  createdSeparator?: boolean;
  createdTrailingSeparator?: boolean;
  line?: string | null;
  index?: number;
  prevLine?: string | null;
  nextLine?: string | null;
} = {}) {
  const { lines, eol, hasTrailing } = splitDoc(content);
  const exact = typeof recordedLine === 'string' && recordedLine !== '' ? recordedLine : null;
  const exactLines = exact === null ? null : /[\r\n]/.test(exact) ? exact.split(/\r?\n/) : [exact];
  const spanLen = exactLines ? exactLines.length : 1;
  const idx = recordedLineIndex(lines, line, exactLines, { line: recordedLine, index: recordedIndex, prevLine, nextLine });
  if (idx < 0) return { content, changed: false, found: false };
  const headingIndex = headingIndexAbove(lines, idx);
  lines.splice(idx, spanLen);

  const legacy = recordedLine === null && recordedIndex === undefined;
  if (legacy && headingIndex >= 0 && headingOf(lines[headingIndex])?.text === LEGACY_LEARNED_HEADING) {
    removeSectionIfEmpty(lines, headingIndex);
  }
  if (createdHeading) {
    const created = findSectionHeading(lines, createdHeading);
    if (created >= 0) removeSectionIfEmpty(lines, created, createdSeparator !== false, createdTrailingSeparator);
  }

  return { content: joinDoc(lines, eol, hasTrailing), changed: true, found: true };
}

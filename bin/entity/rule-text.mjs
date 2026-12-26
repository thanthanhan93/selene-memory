// Rule text entity: the one owner of guide line matching, insertion and me.md section edits.
const ME_LEARNED_HEADING = '## Newly learned';

/** @param {unknown} s */
export const stripDash = s => String(s ?? '').trim().replace(/^-\s+/, '').trim();

/** @param {unknown} a @param {unknown} b */
const sameLine = (a, b) => {
  const x = stripDash(a);
  const y = stripDash(b);
  return x !== '' && x === y;
};

/** @param {string} text @param {string} line */
export const hasLine = (text, line) => String(text).split('\n').some(l => sameLine(l, line));

/** @param {string} text @param {string} line */
export const appendLine = (text, line) => {
  const body = String(text).replace(/\n+$/, '');
  const entry = `- ${stripDash(line)}`;
  return body ? `${body}\n${entry}\n` : `${entry}\n`;
};

/** @param {string} oldLine @param {string} newLine */
export const replaceLine = (oldLine, newLine) => {
  const lead = (oldLine.match(/^\s*/) || [''])[0];
  const dash = /^\s*-\s+/.test(oldLine) ? '- ' : '';
  return `${lead}${dash}${newLine}`;
};

/** @param {string[]} lines @param {string} target */
export const findLineIndex = (lines, target) => {
  const want = stripDash(target);
  if (!want) return -1;
  return lines.findIndex(l => stripDash(l) === want);
};

/**
 * Find the line bounds [start, end) of `## Newly learned` in `lines`, or null if absent.
 * `start` is the heading index; `end` is the next `## ` heading index or `lines.length`.
 * @param {string[]} lines
 */
function findLearnedSection(lines) {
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
 * @param {string} content
 * @param {string} line
 */
export function appendMeLine(content, line) {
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
 * @param {string} content
 * @param {string} line
 */
export function removeMeLine(content, line) {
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

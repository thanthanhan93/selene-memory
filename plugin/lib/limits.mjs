// Orca plugin protocol: one worker answer holds at most 1 MiB and 10,000 objects including arrays (recipes.md, "A panel backed by its own worker").
const MAX_BYTES = 1024 * 1024;
const MAX_NODES = 10000;

/** @param {unknown} value */
function countNodes(value) {
  let n = 0;
  const stack = [value];
  while (stack.length) {
    const v = stack.pop();
    if (v && typeof v === 'object') { n++; stack.push(...Object.values(v)); }
  }
  return n;
}

/** @template T @param {T} value @returns {T} */
export function fitsAnswer(value) {
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > MAX_BYTES) throw Object.assign(new Error(`answer is ${bytes} bytes, over the ${MAX_BYTES} byte limit`), { code: 'action_failed' });
  const nodes = countNodes(value);
  if (nodes > MAX_NODES) throw Object.assign(new Error(`answer has ${nodes} objects, over the ${MAX_NODES} limit`), { code: 'action_failed' });
  return value;
}

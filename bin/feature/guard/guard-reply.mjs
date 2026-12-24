// Reply composer: turns the fires of one hook event into one canonical reply. Used by: the guard dispatcher.
import { CELLS, MOMENT_OF } from '../../entity/guard.mjs';
import { hookOut } from '../../infra/hook.mjs';

/** @typedef {{ id: string, effect: string, message?: unknown }} Fire */
/** @typedef {{ hookSpecificOutput?: { hookEventName?: string, permissionDecision?: string, permissionDecisionReason?: string, additionalContext?: string }, decision?: string, reason?: string, systemMessage?: string }} GuardReply */

/** @type {Record<string, string>} */
const DEFAULT = { block: 'blocked' };
const NONE = { reply: /** @type {GuardReply | null} */ (null), errors: /** @type {string[]} */ ([]) };

/** @param {string} moment */
const eventOf = moment => Object.entries(MOMENT_OF).find(([, m]) => m === moment)?.[0];
/** @param {unknown} v */
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
/** @param {unknown} x @param {string[]} ok */
const keep = (x, ok) => plain(x) && typeof (/** @type {Fire} */ (x)).id === 'string' && (/** @type {Fire} */ (x)).id !== '' && ok.includes((/** @type {Fire} */ (x)).effect);
/** @param {Fire} x */
const line = (x) => {
  const m = typeof x.message === 'string' ? x.message.trim() : '';
  return m ? `${x.id}: ${m}` : DEFAULT[x.effect] ? `${x.id}: ${DEFAULT[x.effect]}` : null;
};

/** @param {string} moment @param {unknown} fires */
export function composeReply(moment, fires) {
  try {
    const event = eventOf(moment), ok = Object.hasOwn(CELLS, moment) ? CELLS[/** @type {keyof typeof CELLS} */ (moment)] : undefined;
    if (!event || !ok || !Array.isArray(fires)) return NONE;
    const used = /** @type {Fire[]} */ (fires.filter(x => keep(x, ok)));
    const blocks = used.filter(x => x.effect === 'block');
    const lines = [...blocks, ...used.filter(x => x.effect !== 'block')].map(line).filter(Boolean).join('\n');
    const hasBlock = blocks.length > 0;
    /** @type {GuardReply} */
    let reply = {};
    if (hasBlock && moment === 'before-tool') {
      reply = hookOut(event, { permissionDecision: 'deny', permissionDecisionReason: lines });
    } else if (hasBlock) {
      reply = { decision: 'block', reason: lines };
    } else if (lines) {
      reply = hookOut(event, { additionalContext: lines });
    }
    return { reply: Object.keys(reply).length ? reply : null, errors: [] };
  } catch {
    return NONE;
  }
}

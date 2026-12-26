// Reply composer: turns the fires of one hook event into one canonical reply.
import { CELLS, MOMENT_OF } from '../../entity/guard.ts';
import { hookOut } from '../../infra/hook.ts';

type Fire = { id: string; effect: string; message?: unknown };
export type GuardReply = { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string }; decision?: string; reason?: string; systemMessage?: string };

const DEFAULT: Record<string, string> = { block: 'blocked' };
const NONE: { reply: GuardReply | null; errors: string[] } = { reply: null, errors: [] };

/** @param {string} moment */
const eventOf = moment => Object.entries(MOMENT_OF).find(([, m]) => m === moment)?.[0];
/** @param {unknown} v */
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const keep = (x: unknown, ok: string[]) => plain(x) && typeof (x as Fire).id === 'string' && (x as Fire).id !== '' && ok.includes((x as Fire).effect);
const line = (x: Fire) => {
  const m = typeof x.message === 'string' ? x.message.trim() : '';
  return m ? `${x.id}: ${m}` : DEFAULT[x.effect] ? `${x.id}: ${DEFAULT[x.effect]}` : null;
};

export function composeReply(moment: string, fires: unknown): { reply: GuardReply | null; errors: string[] } {
  try {
    const event = eventOf(moment), ok = Object.hasOwn(CELLS, moment) ? CELLS[moment as keyof typeof CELLS] : undefined;
    if (!event || !ok || !Array.isArray(fires)) return NONE;
    const used = fires.filter(x => keep(x, ok)) as Fire[];
    const blocks = used.filter(x => x.effect === 'block');
    const lines = [...blocks, ...used.filter(x => x.effect !== 'block')].map(line).filter(Boolean).join('\n');
    const hasBlock = blocks.length > 0;
    let reply: GuardReply = {};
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

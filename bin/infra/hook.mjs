// Hook output envelope: the one owner of the hook JSON envelopes printed on stdout.
/** @param {string} event @param {Record<string, unknown>} fields */
export const hookOut = (event, fields) => ({ hookSpecificOutput: { hookEventName: event, ...fields } });
/** @param {string} event @param {string} msg */
export const say = (event, msg) => process.stdout.write(JSON.stringify(hookOut(event, { additionalContext: msg })));
/** @param {string} reason Claude Code Stop hook: `decision: block` keeps the turn running and shows `reason` to the model. */
export const stopBlock = reason => process.stdout.write(JSON.stringify({ decision: 'block', reason }));

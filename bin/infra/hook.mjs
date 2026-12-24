// Hook output envelope: one owner of the `additionalContext` JSON the guards print on stdout (hooks/hooks.json and opencode adapter read it).
/** @param {string} event @param {Record<string, unknown>} fields */
export const hookOut = (event, fields) => ({ hookSpecificOutput: { hookEventName: event, ...fields } });
/** @param {string} event @param {string} msg */
export const say = (event, msg) => process.stdout.write(JSON.stringify(hookOut(event, { additionalContext: msg })));
/** @param {string} reason Claude Code Stop hook: `decision: block` keeps the turn running and shows `reason` to the model. */
export const stopBlock = reason => process.stdout.write(JSON.stringify({ decision: 'block', reason }));

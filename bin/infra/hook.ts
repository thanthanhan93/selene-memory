// Hook output envelope: the one owner of the hook JSON envelopes printed on stdout.
export const hookOut = (event: string, fields: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: event, ...fields } });
export const say = (event: string, msg: string) => process.stdout.write(JSON.stringify(hookOut(event, { additionalContext: msg })));
/** Claude Code Stop hook: `decision: block` keeps the turn running and shows `reason` to the model. */
export const stopBlock = (reason: string) => process.stdout.write(JSON.stringify({ decision: 'block', reason }));

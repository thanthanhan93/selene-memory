// Agent isolation hook: strips the isolation field from worker Agent tool calls on stdin.
import { isWorkerRole } from '../../entity/role-map.ts';
import { isRecord } from '../../infra/util.ts';

const stripType = (type: string) => type === 'explore' || isWorkerRole(type.replace(/^luna-bank:/, ''));

function agentIsolation(input: string | undefined) {
  let parsed: unknown;
  try { parsed = JSON.parse(input ?? ''); } catch { return; }
  if (!isRecord(parsed) || parsed.tool_name !== 'Agent') return;
  const toolInput = parsed.tool_input;
  if (!isRecord(toolInput) || toolInput.isolation === undefined) return;
  const type = String(toolInput.subagent_type || '').toLowerCase();
  if (!stripType(type) && !String(toolInput.prompt || '').includes('.worktrees/')) return;
  const rest = { ...toolInput };
  delete rest.isolation;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: rest }
  }));
}

export { agentIsolation };

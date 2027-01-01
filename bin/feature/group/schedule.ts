// Group schedule: creates, updates, previews and removes the Orca morning learn schedule.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cfg } from '../../infra/config.ts';
import { writeAtomic, underDir } from '../../infra/fs.ts';
import { usageError } from '../../infra/help.ts';
import { orcaCall } from '../../infra/orca.ts';
import { bankDir, cfgDir, homeDir } from '../../infra/roots.ts';
import { orcaBotsDir } from '../../entity/bot.ts';
import { isRecord } from '../../infra/util.ts';

const SCHEDULE_USAGE = 'usage: bank group schedule --bot <name> [--time <HH:MM>] [--timezone <tz>] [--model <id>] [--agent <id>] [--report-dir <path>] [--dry] [--remove]';
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_SCHEDULE_NAME = 'Morning learn (group memory)';
const PROMPT_MARKERS = ['prompts/learn/cron.md', 'bank group learn'];
const stateFile = () => join(cfgDir(), 'group-schedules.json');

type ScheduleArgs =
  | { ok: true; bot: string; time: string; timezone: string; model: string; agent: string; reportDir: string; dry: boolean; remove: boolean }
  | { ok: false; error: string };

function parseArgs(args: string[]): ScheduleArgs {
  let bot = '';
  let time = '';
  let timezone = '';
  let model = '';
  let agent = '';
  let reportDir = '';
  let dry = false;
  let remove = false;

  const valueFlags = new Map([
    ['--bot', (v: string) => { bot = v; }],
    ['--time', (v: string) => { time = v; }],
    ['--timezone', (v: string) => { timezone = v; }],
    ['--model', (v: string) => { model = v; }],
    ['--agent', (v: string) => { agent = v; }],
    ['--report-dir', (v: string) => { reportDir = v; }],
  ]);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry') { dry = true; continue; }
    if (a === '--remove') { remove = true; continue; }
    const setter = valueFlags.get(a);
    if (!setter) return { ok: false, error: `bank: group schedule: unknown argument ${a}` };
    if (i + 1 >= args.length) return { ok: false, error: `bank: group schedule: ${a} needs a value` };
    setter(args[++i]);
  }

  if (!bot) return { ok: false, error: SCHEDULE_USAGE };
  if (!remove) {
    if (!time) return { ok: false, error: 'bank: group schedule: --time <HH:MM> is required' };
    if (!TIME_RE.test(time)) return { ok: false, error: `bank: group schedule: invalid --time ${time} (expected HH:MM)` };
  } else if (time && !TIME_RE.test(time)) {
    return { ok: false, error: `bank: group schedule: invalid --time ${time} (expected HH:MM)` };
  }

  return { ok: true, bot, time, timezone, model, agent, reportDir, dry, remove };
}

type ScheduleEntry = { id: string; bot: string; botId: string };
type ScheduleState = { version: number; schedules: Record<string, ScheduleEntry> };
type StateResult = { ok: true; state: ScheduleState } | { ok: false; error: string };

function readState(): StateResult {
  const file = stateFile();
  if (!existsSync(file)) return { ok: true, state: { version: 1, schedules: {} } };
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, error: `bank: group schedule: cannot read state file ${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `bank: group schedule: invalid JSON in state file ${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!isRecord(parsed) || !isRecord(parsed.schedules)) {
    return { ok: false, error: `bank: group schedule: invalid state file ${file}` };
  }
  const schedules: Record<string, ScheduleEntry> = {};
  for (const [key, value] of Object.entries(parsed.schedules)) {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.bot !== 'string' || typeof value.botId !== 'string') {
      return { ok: false, error: `bank: group schedule: invalid state file ${file}` };
    }
    schedules[key] = { id: value.id, bot: value.bot, botId: value.botId };
  }
  return { ok: true, state: { version: 1, schedules } };
}

function resolveReportDir(bot: { id?: string; name: string }): { ok: true; reportDir: string } | { ok: false; error: string } {
  if (!bot.id) {
    return { ok: false, error: `bank: group schedule: bot ${bot.name} has no id; pass --report-dir` };
  }
  const botsRoot = orcaBotsDir(homeDir());
  const matches: string[] = [];
  if (existsSync(botsRoot)) {
    for (const entry of readdirSync(botsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const dir = join(botsRoot, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try { isDir = statSync(dir).isDirectory(); } catch {}
      }
      if (!isDir) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(dir, 'bot.json'), 'utf8'));
      } catch {
        continue;
      }
      if (isRecord(parsed) && parsed.id === bot.id) matches.push(dir);
    }
  }
  if (matches.length === 1) return { ok: true, reportDir: join(matches[0], 'memory', 'hoc-moi-sang') };
  if (matches.length === 0) {
    return { ok: false, error: `bank: group schedule: no bot folder matches ${bot.name} (id ${bot.id}) in ${botsRoot}; pass --report-dir` };
  }
  return { ok: false, error: `bank: group schedule: multiple bot folders match ${bot.name} (id ${bot.id}): ${matches.join(', ')}` };
}

function writeState(state: ScheduleState) {
  writeAtomic(stateFile(), `${JSON.stringify(state, null, 2)}\n`);
}

function escapeDoubleQuoted(s: string): string {
  return s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('`', '\\`');
}

function buildPrecheck(reportDir: string): string {
  const home = homeDir();
  const pathPart = reportDir.startsWith(`${home}/`)
    ? `$HOME/${escapeDoubleQuoted(reportDir.slice(home.length + 1))}`
    : escapeDoubleQuoted(reportDir);
  return `test ! -e "${pathPart}/$(date +%F).verified.json"`;
}

type OrcaBot = { id?: string; name: string; server?: boolean };
type OrcaAutomation = { id: string; name?: string; bot?: { botId?: string; name?: string }; prompt?: unknown; rrule?: unknown; timezone?: string };

function matchesBot(automation: OrcaAutomation, bot: { id?: string; name: string }): boolean {
  if (bot.id) return automation.bot?.botId === bot.id;
  return automation.bot?.name === bot.name;
}

function isMorningLearnPrompt(automation: OrcaAutomation): boolean {
  const prompt = typeof automation.prompt === 'string' ? automation.prompt : '';
  return PROMPT_MARKERS.some(m => prompt.includes(m));
}

function failUsage(msg: string): number {
  console.error(usageError('group', msg));
  return 2;
}

const errMsg = (res: ReturnType<typeof orcaCall>): string => 'message' in res ? res.message : '';

export function runSchedule(args: string[] = []): number {
  const parsed = parseArgs(args);
  if ('error' in parsed) return failUsage(parsed.error);

  const botsRes = orcaCall(['bot', 'list']);
  if (!botsRes.ok) return failUsage(`bank: group schedule: ${errMsg(botsRes)}`);
  const bots: OrcaBot[] = Array.isArray(botsRes.result?.bots) ? botsRes.result.bots : [];
  const localBots = bots.filter(b => b && !b.server);
  const matchingBots = localBots.filter(b => b.name === parsed.bot || b.id === parsed.bot);
  if (matchingBots.length === 0) return failUsage(`bank: group schedule: unknown bot ${parsed.bot}`);
  if (matchingBots.length > 1) {
    const ids = matchingBots.map(b => b.id || '(no-id)').join(', ');
    return failUsage(`bank: group schedule: ambiguous bot ${parsed.bot}: ${ids}`);
  }
  const bot = matchingBots[0];

  const autosRes = orcaCall(['automations', 'list']);
  if (!autosRes.ok) return failUsage(`bank: group schedule: ${errMsg(autosRes)}`);
  const automations: OrcaAutomation[] = Array.isArray(autosRes.result?.automations) ? autosRes.result.automations : [];

  const stateKey = String(bot.id || bot.name);
  const stateRes = readState();
  if ('error' in stateRes) return failUsage(stateRes.error);
  const state = stateRes.state;
  const stored = state.schedules[stateKey];

  let existing: { automation: OrcaAutomation; source: 'state' | 'match' } | null = null;
  if (stored?.id) {
    const byId = automations.find(a => a?.id === stored.id);
    if (byId) existing = { automation: byId, source: 'state' };
  }
  if (!existing) {
    const matched = automations.filter(a => matchesBot(a, bot) && Boolean(a?.rrule) && isMorningLearnPrompt(a));
    if (matched.length > 1) {
      const ids = matched.map(a => a.id).join(', ');
      return failUsage(`bank: group schedule: multiple morning learn schedules match ${bot.name}: ${ids}`);
    }
    if (matched.length === 1) existing = { automation: matched[0], source: 'match' };
  }

  if (parsed.remove) {
    if (!existing) {
      if (stored && !parsed.dry) {
        delete state.schedules[stateKey];
        writeState(state);
      }
      console.log(`schedule: no morning learn schedule found for ${bot.name}`);
      return 0;
    }
    if (parsed.dry) {
      console.log(`dry-run: would remove schedule ${existing.automation.id} for ${bot.name}`);
      return 0;
    }
    const rmRes = orcaCall(['automations', 'remove', existing.automation.id]);
    if (!rmRes.ok) {
      console.error(`bank: group schedule: failed to remove ${existing.automation.id}: ${errMsg(rmRes)}`);
      return 1;
    }
    delete state.schedules[stateKey];
    writeState(state);
    console.log(`schedule: removed ${existing.automation.id} for ${bot.name}`);
    return 0;
  }

  let reportDir = parsed.reportDir || cfg('group_memory.learn_schedule_report_dir');
  if (!reportDir) {
    const resolved = resolveReportDir(bot);
    if ('error' in resolved) return failUsage(resolved.error);
    reportDir = resolved.reportDir;
  }
  const bank = bankDir();
  if (underDir(reportDir, bank)) {
    return failUsage(`bank: group schedule: report directory ${reportDir} must be local-only outside the bank (${bank})`);
  }
  const precheck = buildPrecheck(reportDir);
  const prompt = `Read ~/.config/luna-bank/framework/prompts/learn/cron.md and follow every step. Report folder: ${reportDir}.`;
  const timezone = parsed.timezone || cfg('group_memory.learn_schedule_timezone');
  const model = parsed.model || cfg('group_memory.learn_schedule_model');
  const agent = parsed.agent || cfg('group_memory.learn_schedule_agent');

  if (!existing) {
    const createArgs = [
      'automations', 'create',
      '--name', DEFAULT_SCHEDULE_NAME,
      '--bot', bot.name,
      '--prompt', prompt,
      '--trigger', 'daily',
      '--time', parsed.time,
      '--timezone', timezone,
      '--runs-in', 'new',
      '--results-to', 'chat',
      '--precheck', precheck,
      ...(agent ? ['--agent', agent] : []),
      ...(model ? ['--model', model] : []),
    ];
    if (parsed.dry) {
      console.log(`dry-run: would create schedule for ${bot.name} at ${parsed.time} (${timezone})`);
      console.log(`  prompt: ${prompt}`);
      console.log(`  precheck: ${precheck}`);
      if (agent) console.log(`  agent: ${agent}`);
      if (model) console.log(`  model: ${model}`);
      return 0;
    }
    const createRes = orcaCall(createArgs);
    if (!createRes.ok) {
      console.error(`bank: group schedule: failed to create schedule for ${bot.name}: ${errMsg(createRes)}`);
      return 1;
    }
    const id = createRes.result?.automation?.id ?? createRes.result?.id;
    if (!id) {
      console.error(`bank: group schedule: orca did not return an automation id for ${bot.name}`);
      return 1;
    }
    state.schedules[stateKey] = { id: String(id), bot: bot.name, botId: bot.id ?? '' };
    writeState(state);
    console.log(`schedule: created ${id} for ${bot.name} (${parsed.time} ${timezone})`);
    return 0;
  }

  const existingId = existing.automation.id;
  const editTimezone = parsed.timezone || existing.automation.timezone || cfg('group_memory.learn_schedule_timezone');
  const editArgs = [
    'automations', 'edit', existingId,
    '--prompt', prompt,
    '--trigger', 'daily',
    '--time', parsed.time,
    '--timezone', editTimezone,
    '--runs-in', 'new',
    '--results-to', 'chat',
    '--precheck', precheck,
    ...(agent ? ['--agent', agent] : []),
    ...(model ? ['--model', model] : []),
  ];
  if (parsed.dry) {
    const tag = existing.source === 'match' ? ' (adopted)' : '';
    console.log(`dry-run: would edit schedule ${existingId} for ${bot.name} at ${parsed.time}${tag}`);
    console.log(`  prompt: ${prompt}`);
    console.log(`  precheck: ${precheck}`);
    console.log(`  timezone: ${editTimezone}`);
    if (agent) console.log(`  agent: ${agent}`);
    if (model) console.log(`  model: ${model}`);
    return 0;
  }
  const editRes = orcaCall(editArgs);
  if (!editRes.ok) {
    console.error(`bank: group schedule: failed to edit ${existingId}: ${errMsg(editRes)}`);
    return 1;
  }
  state.schedules[stateKey] = { id: String(existingId), bot: bot.name, botId: bot.id ?? '' };
  writeState(state);
  console.log(`schedule: updated ${existingId} for ${bot.name} (${parsed.time})`);
  return 0;
}

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cfg } from '../../infra/config.mjs';
import { writeAtomic } from '../../infra/fs.mjs';
import { usageError } from '../../infra/help.mjs';
import { orcaCall } from '../../infra/orca.mjs';
import { CFG, HOME } from '../../infra/roots.mjs';
import { orcaBotsDir } from '../../entity/bot.mjs';

const SCHEDULE_USAGE = 'usage: bank group schedule --bot <name> [--time <HH:MM>] [--timezone <tz>] [--model <id>] [--agent <id>] [--report-dir <path>] [--dry] [--remove]';
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_SCHEDULE_NAME = 'Morning learn (group memory)';
const PROMPT_MARKERS = ['prompts/learn/morning.md', 'bank group learn'];
const STATE_FILE = join(CFG, 'group-schedules.json');

/** @param {string[]} args */
function parseArgs(args) {
  let bot = '';
  let time = '';
  let timezone = '';
  let explicitTimezone = false;
  let model = '';
  let agent = '';
  let reportDir = '';
  let dry = false;
  let remove = false;

  const valueFlags = new Map([
    ['--bot', (/** @type {string} */ v) => { bot = v; }],
    ['--time', (/** @type {string} */ v) => { time = v; }],
    ['--timezone', (/** @type {string} */ v) => { timezone = v; explicitTimezone = true; }],
    ['--model', (/** @type {string} */ v) => { model = v; }],
    ['--agent', (/** @type {string} */ v) => { agent = v; }],
    ['--report-dir', (/** @type {string} */ v) => { reportDir = v; }],
  ]);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry') { dry = true; continue; }
    if (a === '--remove') { remove = true; continue; }
    const setter = valueFlags.get(a);
    if (!setter) return { error: `bank: group schedule: unknown argument ${a}` };
    if (i + 1 >= args.length) return { error: `bank: group schedule: ${a} needs a value` };
    setter(args[++i]);
  }

  if (!bot) return { error: SCHEDULE_USAGE };
  if (!remove) {
    if (!time) return { error: 'bank: group schedule: --time <HH:MM> is required' };
    if (!TIME_RE.test(time)) return { error: `bank: group schedule: invalid --time ${time} (expected HH:MM)` };
  } else if (time && !TIME_RE.test(time)) {
    return { error: `bank: group schedule: invalid --time ${time} (expected HH:MM)` };
  }

  return { bot, time, timezone, explicitTimezone, model, agent, reportDir, dry, remove };
}

function readState() {
  if (!existsSync(STATE_FILE)) return { version: 1, schedules: /** @type {Record<string, { id: string, bot: string, botId: string }>} */ ({}) };
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.schedules && typeof parsed.schedules === 'object' && !Array.isArray(parsed.schedules)) {
      return { version: 1, schedules: /** @type {Record<string, { id: string, bot: string, botId: string }>} */ ({ ...parsed.schedules }) };
    }
  } catch {}
  return { version: 1, schedules: /** @type {Record<string, { id: string, bot: string, botId: string }>} */ ({}) };
}

/** @param {{ version: number, schedules: Record<string, { id: string, bot: string, botId: string }> }} state */
function writeState(state) {
  writeAtomic(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

/** @param {string} s */
function escapeDoubleQuoted(s) {
  return s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('`', '\\`');
}

/** @param {string} reportDir */
function buildPrecheck(reportDir) {
  const pathPart = reportDir.startsWith(`${HOME}/`)
    ? `$HOME/${escapeDoubleQuoted(reportDir.slice(HOME.length + 1))}`
    : escapeDoubleQuoted(reportDir);
  return `test ! -e "${pathPart}/$(date +%F).md"`;
}

/** @param {any} automation @param {{ id?: string, name: string }} bot */
function matchesBot(automation, bot) {
  if (bot.id) return automation.bot?.botId === bot.id;
  return automation.bot?.name === bot.name;
}

/** @param {any} automation */
function isMorningLearnPrompt(automation) {
  const prompt = typeof automation.prompt === 'string' ? automation.prompt : '';
  return PROMPT_MARKERS.some(m => prompt.includes(m));
}

/** @param {string} msg */
function failUsage(msg) {
  console.error(usageError('group', msg));
  return 2;
}

/** @param {ReturnType<typeof orcaCall>} res */
const errMsg = res => res.ok ? '' : /** @type {{ ok: false, missing: boolean, message: string }} */ (res).message;

/** @param {string[]} args */
export function runSchedule(args = []) {
  const parsed = parseArgs(args);
  if (parsed.error) return failUsage(parsed.error);

  const botsRes = orcaCall(['bot', 'list']);
  if (!botsRes.ok) return failUsage(`bank: group schedule: ${errMsg(botsRes)}`);
  const bots = Array.isArray(botsRes.result?.bots) ? botsRes.result.bots : [];
  const bot = bots.find((/** @type {any} */ b) => b?.name === parsed.bot || b?.id === parsed.bot);
  if (!bot) return failUsage(`bank: group schedule: unknown bot ${parsed.bot}`);

  const autosRes = orcaCall(['automations', 'list']);
  if (!autosRes.ok) return failUsage(`bank: group schedule: ${errMsg(autosRes)}`);
  const automations = Array.isArray(autosRes.result?.automations) ? autosRes.result.automations : [];

  const stateKey = String(bot.id || bot.name);
  const state = readState();
  const stored = state.schedules[stateKey];

  /** @type {{ automation: any, source: 'state' | 'match' } | null} */
  let existing = null;
  if (stored?.id) {
    const byId = automations.find((/** @type {any} */ a) => a?.id === stored.id);
    if (byId) existing = { automation: byId, source: 'state' };
  }
  if (!existing) {
    const matched = automations.filter((/** @type {any} */ a) => matchesBot(a, bot) && Boolean(a?.rrule) && isMorningLearnPrompt(a));
    if (matched.length > 1) {
      const ids = matched.map((/** @type {any} */ a) => a.id).join(', ');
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

  const reportDir = parsed.reportDir || cfg('group_memory.learn_schedule_report_dir') || join(orcaBotsDir(HOME), bot.name, 'memory', 'hoc-moi-sang');
  const precheck = buildPrecheck(reportDir);
  const prompt = `Read ~/.config/luna-bank/framework/prompts/learn/morning.md and follow every step. Report folder: ${reportDir}.`;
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
  const includeTimezone = parsed.explicitTimezone || !existing.automation.timezone;
  const editArgs = [
    'automations', 'edit', existingId,
    '--prompt', prompt,
    '--trigger', 'daily',
    '--time', parsed.time,
    '--runs-in', 'new',
    '--results-to', 'chat',
    '--precheck', precheck,
    ...(includeTimezone ? ['--timezone', timezone] : []),
    ...(agent ? ['--agent', agent] : []),
    ...(model ? ['--model', model] : []),
  ];
  if (parsed.dry) {
    const tag = existing.source === 'match' ? ' (adopted)' : '';
    console.log(`dry-run: would edit schedule ${existingId} for ${bot.name} at ${parsed.time}${tag}`);
    console.log(`  prompt: ${prompt}`);
    console.log(`  precheck: ${precheck}`);
    if (includeTimezone) console.log(`  timezone: ${timezone}`);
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

// Backlog sync: closes backlog items whose landing PR has merged and refreshes the sync cache.
import { existsSync } from 'node:fs';
import { BANK } from '../../infra/roots.mjs';
import { today } from '../../infra/time.mjs';
import { prsByHead, defaultBranch, prCi } from '../../infra/gh.mjs';
import { parse, setFm } from '../../infra/frontmatter.mjs';
import { items, linkOf, closeItem, okId, ITEM_KEY_RE, resolveItemFile, isOpen, doneChecker, mutateItem, deriveLane, intentOf } from '../../entity/backlog.mjs';
import { appendAction } from '../../entity/action-ledger.mjs';
import { readSyncCache, writeSyncCache, syncKey } from '../../entity/cache.mjs';

export function syncBacklog(/** @type {string} */ proj) {
  const moved = [], lines = [], cache = /** @type {Record<string, Record<string, unknown>>} */ (readSyncCache(BANK)), now = new Date().toISOString();
  for (const item of items(proj, { states: false })) {
    const id = item.id, key = syncKey(proj, id);
    try {
      const link = linkOf(proj, id);
      if (!link) { delete cache[key]; continue; }
      if (!link.checkout || !existsSync(link.checkout)) continue;
      const def = defaultBranch(link.checkout), res = prsByHead(link.checkout, link.branch);
      if (!def.ok || !res.ok) {
        const prev = cache[key];
        cache[key] = prev ? { ...prev, ghOk: false } : { pr: null, prState: null, base: null, at: now, ghOk: false };
        continue;
      }
      const landing = res.prs.filter(p => p.baseRefName === def.name), open = landing.find(p => p.state === 'OPEN');
      const linked = Date.parse(link.linked);
      const merged = landing.filter(p => p.state === 'MERGED' && Date.parse(p.mergedAt) > linked).sort((x, y) => Date.parse(y.mergedAt) - Date.parse(x.mergedAt))[0];
      if (open) {
        const ciRes = prCi(link.checkout, open.number);
        const ci = ciRes.ok ? { state: ciRes.state, pushAt: ciRes.pushAt, greenAt: ciRes.greenAt, at: now } : undefined;
        cache[key] = { pr: open.number, prState: 'OPEN', base: open.baseRefName, at: now, ghOk: true, ...(ci ? { ci } : {}) };
        continue;
      }
      if (merged) {
        const date = today(new Date(merged.mergedAt));
        const res = closeItem(proj, id, /** @type {Parameters<typeof closeItem>[2]} */ (/** @type {unknown} */ ({
          date: today(),
          evidence: `PR ${merged.number} merged ${date}`,
          branch: link.branch,
          failOpenLockSetup: true,
          refuseOpenTodos: true,
        })));
        if (res.ok) {
          appendAction({ project: proj, action: 'merge', item: id, branch: link.branch, detail: `PR ${merged.number} merged ${date}` });
          moved.push({ id, pr: merged.number, date, branch: link.branch, openTodos: res.openTodos });
          lines.push(`moved ${id}: PR ${merged.number} merged ${date}, ${res.openTodos} open Todo lines left`);
          if (res.warn) lines.push(res.warn);
        } else if (res.reason === 'children') {
          lines.push(`not moved ${id}: PR ${merged.number} merged ${date}; open children: ${(res.children ?? []).join(', ')}`);
        } else if (res.reason === 'todos') {
          lines.push(`not moved ${id}: PR ${merged.number} merged ${date}; ${res.todos} open Todo lines left`);
          cache[key] = { pr: merged.number, prState: 'MERGED', base: merged.baseRefName, at: now, ghOk: true, openTodos: res.todos };
          continue;
        } else {
          lines.push(`not moved ${id}: PR ${merged.number} merged ${date}; close refused: ${res.reason}`);
          continue;
        }
        delete cache[key];
        continue;
      }
      const last = landing.sort((x, y) => y.number - x.number)[0];
      cache[key] = last ? { pr: last.number, prState: last.state, base: last.baseRefName, at: now, ghOk: true }
        : { pr: null, prState: null, base: res.prs[0]?.baseRefName || '', at: now, ghOk: true };
    } catch (e) { const err = /** @type {Error} */ (e); console.error(`bank: backlog sync: ${id}: ${err.message}`); }
  }
  try { writeSyncCache(BANK, cache); } catch (e) { const err = /** @type {Error} */ (e); console.error(`bank: backlog sync: cache: ${err.message}`); }
  const isDone = doneChecker(proj);
  const waitTarget = (/** @type {string} */ waitsOn) => {
    if (!waitsOn) return null;
    if (ITEM_KEY_RE.test(waitsOn)) {
      const r = resolveItemFile(proj, waitsOn);
      return r ? r.id : null;
    }
    return okId(waitsOn) ? waitsOn : null;
  };
  for (const item of items(proj, { states: false })) {
    if (item.status !== 'todo' || !item.waitsOn) continue;
    const waitId = waitTarget(item.waitsOn);
    if (!waitId || isOpen(proj, waitId) || !isDone(waitId)) continue;
    try {
      const res = mutateItem(proj, item.id, content => {
        const { fm, body } = parse(content);
        if (fm?.status !== 'todo') return { ok: true, changed: false };
        const waitsOn = typeof fm['waits-on'] === 'string' ? fm['waits-on'].trim() : '';
        const targetId = waitTarget(waitsOn);
        if (!targetId || isOpen(proj, targetId) || !isDone(targetId)) return { ok: true, changed: false };
        const next = deriveLane(proj, { status: fm.status, intent: intentOf(body), waitsOn: targetId }, isDone);
        if (next === fm.status) return { ok: true, changed: false };
        return { ok: true, changed: true, content: setFm(content, { status: next, 'waits-on': next === 'todo' ? waitsOn : null }), next, waitsOn };
      }, { failOpenSetup: true });
      if (res.ok && res.changed) lines.push(`${item.id}: todo -> ${res.next} (${res.waitsOn} done)`);
    } catch (e) { const err = /** @type {Error} */ (e); console.error(`bank: backlog sync: ${item.id}: ${err.message}`); }
  }
  return { moved, lines };
}

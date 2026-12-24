const LANE_TITLES = { triage: 'Triage', todo: 'Todo', ready: 'Ready', running: 'Running', review: 'Review', blocked: 'Blocked' };
const RETRY_MS = 5000;

const bridge = /** @type {any} */ (window).orca;
const state = { rev: '', scope: '', q: '', pollMs: 0 };

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function metaRow(c) {
  const m = el('div', 'm');
  m.append(el('span', 'key', c.key));
  if (c.kind) m.append(el('span', `kd ${c.kind}`, c.kind));
  if (typeof c.pr === 'number') m.append(el('span', 'pr num', `PR #${c.pr}${c.prState ? ` ${c.prState.toLowerCase()}` : ''}`));
  if (c.todoTotal) m.append(el('span', 'num', `${c.todoDone}/${c.todoTotal}`));
  return m;
}

function card(c) {
  const node = el('article', 'card');
  node.dataset.project = c.project;
  node.dataset.id = c.id;
  node.append(metaRow(c), el('p', 't', c.title));
  if (c.waitsOn) node.append(el('p', 'w', c.waitsOn));
  return node;
}

function doneCards(sections) {
  const out = [];
  for (const s of sections) {
    for (const d of s.items) {
      const row = el('div', 'dcard');
      row.append(el('span', 'num', d.key), el('span', '', d.title));
      out.push(row);
    }
    if (s.total > s.items.length) out.push(el('p', 'more', `+${s.total - s.items.length}`));
  }
  return out;
}

function column(lane, title, nodes, count) {
  const col = el('section', `col ${lane}`);
  col.dataset.lane = lane;
  const head = el('h2', 'colh', title);
  head.append(el('span', 'num', String(count)));
  const body = el('div', 'in');
  body.append(...nodes);
  col.append(head, body);
  return col;
}

function scrollOf(root) {
  const tops = {};
  for (const col of root.querySelectorAll('.col')) tops[col.dataset.lane] = col.querySelector('.in').scrollTop;
  return { left: root.scrollLeft, tops };
}

function restoreScroll(root, saved) {
  root.scrollLeft = saved.left;
  for (const col of root.querySelectorAll('.col')) col.querySelector('.in').scrollTop = saved.tops[col.dataset.lane] || 0;
}

function draw(data) {
  const root = document.getElementById('cols');
  const saved = scrollOf(root);
  const cols = data.lanes.map(lane => {
    const cards = data.cards.filter(c => c.lane === lane);
    return column(lane, LANE_TITLES[lane] || lane, cards.map(card), cards.length);
  });
  const doneTotal = data.done.reduce((n, s) => n + s.total, 0);
  cols.push(column('done', 'Done', doneCards(data.done), doneTotal));
  root.replaceChildren(...cols);
  restoreScroll(root, saved);
}

function say(text) {
  document.getElementById('status').textContent = text;
}

async function refresh() {
  try {
    const out = await bridge.plugin.request('board', { rev: state.rev, scope: state.scope, parent: '', q: state.q, doneMore: 0 });
    if (!out.unchanged) {
      state.rev = out.rev;
      state.pollMs = out.pollMs;
      draw(out);
    }
    say('');
  } catch (e) {
    say(e && e.message ? e.message : String(e));
  }
  setTimeout(refresh, state.pollMs || RETRY_MS);
}

if (bridge.document) bridge.document.get().catch(() => {});
refresh();

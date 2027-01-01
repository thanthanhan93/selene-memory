(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { esc } = B;
  const ME_GROUP_KEY = '__me__';
  const ME_GROUP_LABEL = 'Chung cho mọi repo';
  const ALL_FILTER = '__all__';
  const MORE_LIMIT = 20;
  B.learnMoreLimit = MORE_LIMIT;

  const DAY_TAG = {
    waiting: ['wait', 'Chờ duyệt'],
    partly: ['wait', 'Một phần'],
    done: ['ok', 'Đã xong'],
    empty: ['', 'Trống'],
    failed: ['bad-t', 'Lỗi'],
  };

  const DEC_TAG = {
    waiting: ['wait', 'Chờ duyệt'],
    accepted: ['ok', 'Đã nhận'],
    rejected: ['no', 'Đã bỏ'],
    failed: ['bad-t', 'Lỗi'],
  };

  const QUESTIONS = [
    { short: '1. Bằng chứng', full: 'Lời bạn nói có ủng hộ thay đổi này không?' },
    { short: '2. Lâu dài', full: 'Có áp dụng vượt ra ngoài tác vụ hiện tại không?' },
    { short: '3. Cần sửa', full: 'Có thật sự cần sửa hướng dẫn (chưa trùng/chưa có guard) không?' },
    { short: '4. Hiệu quả', full: 'Thay đổi này có cải thiện hành vi sau này không?' },
  ];

  let filter = ALL_FILTER;
  let filterDay = '';

  /** @param {string} d */
  const dmy = d => (d && d.length >= 10 ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : d || '');
  /** @param {string} n */
  const prettyGroup = n => (n === ME_GROUP_KEY ? ME_GROUP_LABEL : n ? n.replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase()) : 'Khác');
  /** @param {import('../protocol.ts').LearnLine} p */
  const isMeOnly = p => Array.isArray(p.targets) && p.targets.length > 0 && p.targets.every((/** @type {import('../protocol.ts').LearnTarget} */ t) => t && t.target === 'me.md');
  /** @param {import('../protocol.ts').LearnLine} p */
  const groupKeyOf = p => (isMeOnly(p) ? ME_GROUP_KEY : ((p.targets && p.targets[0] && p.targets[0].group) || ''));

  /** @param {import('../protocol.ts').LearnDiffLine[]} lines */
  function diffLinesHtml(lines) {
    if (!Array.isArray(lines) || !lines.length) return '';
    return `<div class="dif">${lines.map(l => `<div class="dl ${l.sign === '+' ? 'a' : 'd'}">${esc(l.sign)} ${esc(l.text)}</div>`).join('')}</div>`;
  }

  /** @param {import('../protocol.ts').LearnLine} p @param {import('../protocol.ts').LearnTarget} t */
  function newFileState(p, t) {
    const path = t && t.target;
    const isNewHowto = Boolean(p.guidePointer) && typeof path === 'string' && path.split('/').includes('howto');
    if (!isNewHowto) return '';
    if (t.exists === true) return 'created';
    const status = (p.decision && p.decision.status) || 'waiting';
    if (status === 'accepted') return t.exists === false ? 'missing' : 'created';
    if (status === 'waiting') return 'pending';
    return 'missing';
  }

  /** @param {import('../protocol.ts').LearnTarget} t @param {string} [newFile] */
  function targetDiffHtml(t, newFile) {
    /** @type {import('../protocol.ts').LearnDiffLine[]} */
    const diffs = [];
    if (t.before) diffs.push({ sign: '-', text: t.before });
    if (t.text) diffs.push({ sign: '+', text: t.text });
    const label = t.target
      ? (newFile === 'pending'
        ? `<button class="ref num" data-learn-newfile="${esc(t.target)}" title="File mới, tạo khi bấm Nhận">${esc(t.target)}</button>`
        : newFile === 'missing'
          ? `<button class="ref num" data-learn-missing-file="${esc(t.target)}" title="File mới, chưa được tạo">${esc(t.target)}</button>`
          : `<button class="ref num" data-f="${esc(t.target)}">${esc(t.target)}</button>`)
      : '';
    const section = typeof t.section === 'string' && t.section ? `<div class="sec">Mục: ${esc(t.section)}</div>` : '';
    return `<div class="tgt">${label}${section}${diffLinesHtml(diffs)}</div>`;
  }

  /** @param {import('../protocol.ts').LearnLine} p */
  function contributingGroups(p) {
    const targets = Array.isArray(p.targets) ? p.targets : [];
    /** @type {string[]} */
    const groups = [];
    for (const t of targets) {
      const g = t && t.group;
      if (typeof g === 'string' && g && !groups.includes(g)) groups.push(g);
    }
    return groups;
  }

  /** @param {string[]} groups */
  function groupLabels(groups) {
    const pretty = groups.map(prettyGroup);
    const counts = new Map();
    for (const label of pretty) counts.set(label, (counts.get(label) || 0) + 1);
    return groups.map((g, i) => ((counts.get(pretty[i]) || 0) > 1 ? g : pretty[i]));
  }

  /** @param {import('../protocol.ts').LearnTarget[]} targets */
  function destinationCount(targets) {
    const paths = new Set();
    for (const t of targets) {
      if (t && t.target) paths.add(t.target);
    }
    return paths.size;
  }

  /** @param {import('../protocol.ts').LearnLine} p */
  function proposalTitle(p) {
    if (p.title) return p.title;
    const first = Array.isArray(p.targets) && p.targets[0];
    return (first && (first.text || first.target)) || `Đề xuất #${p.number}`;
  }

  /** @param {import('../protocol.ts').LearnLine} p */
  function ownerWordsOf(p) {
    if (p.ownerWords) return p.ownerWords;
    /** @type {string[]} */
    const words = [];
    /** @type {(w: string | undefined) => void} */
    const push = w => {
      if (typeof w === 'string' && w && !words.includes(w)) words.push(w);
    };
    for (const t of Array.isArray(p.targets) ? p.targets : []) push(t && t.ownerWords);
    for (const s of Array.isArray(p.sources) ? p.sources : []) push(s && s.ownerWords);
    return words.join(' · ');
  }

  /** @param {unknown} answers */
  function answersHtml(answers) {
    if (!Array.isArray(answers) || answers.length !== 4) return '';
    return `<div class="q-pills">${answers.map((a, i) => {
      const cls = a === 'yes' ? 'yes' : a === 'no' ? 'no' : 'unk';
      const sym = a === 'yes' ? '✓' : a === 'no' ? '✗' : '?';
      return `<span class="qp ${cls}" tabindex="0" title="${esc(QUESTIONS[i].full)}">${sym} ${esc(QUESTIONS[i].short)}<span class="qp-q">${esc(QUESTIONS[i].full)}</span></span>`;
    }).join('')}</div>`;
  }

  /** @param {import('../protocol.ts').LearnLine} p @returns {import('../protocol.ts').LearnTarget[]} */
  function renderedTargets(p) {
    const targets = Array.isArray(p.targets) ? p.targets : [];
    return Array.isArray(p.edits) ? p.edits : targets;
  }

  /** @param {import('../protocol.ts').LearnLine} p */
  function kvHtml(p) {
    const words = ownerWordsOf(p);
    const meOnly = isMeOnly(p);
    const rows = [];
    if (meOnly) {
      const groups = contributingGroups(p);
      if (groups.length) rows.push(`<dt>Nhóm đề xuất</dt><dd>${esc(groupLabels(groups).join(', '))}</dd>`);
    }
    if (p.situation) rows.push(`<dt>Lúc đó</dt><dd class="ctx-text">${esc(p.situation)}</dd>`);
    if (words) rows.push(`<dt>Bạn nói</dt><dd><div class="quote">“${esc(words)}”</div></dd>`);
    if (p.rule) {
      if (rows.length) rows.push('<div class="sep"></div>');
      rows.push(`<dt>Sẽ ghi</dt><dd class="rule-text">${esc(p.rule)}</dd>`);
    }
    if (p.reason) rows.push(`<dt>Vì sao</dt><dd>${esc(p.reason)}</dd>`);
    if (Array.isArray(p.answers) && p.answers.length === 4) {
      rows.push(`<dt>4 câu hỏi</dt><dd>${answersHtml(p.answers)}</dd>`);
    }
    if (Array.isArray(p.notChecked) && p.notChecked.length) {
      rows.push(`<dt>Chưa kiểm</dt><dd>${esc(p.notChecked.join(', '))}</dd>`);
    }
    if (p.priorDecision) {
      const pd = p.priorDecision;
      const text = pd.day && pd.number
        ? `${pd.day} #${pd.number} (${pd.status || ''})`
        : [pd.status || '', dmy(String(pd.at || '').slice(0, 10)), pd.source || ''].filter(Boolean).join(' · ');
      if (text) rows.push(`<dt>Quyết định cũ</dt><dd class="num">${esc(text)}</dd>`);
    }
    if (Array.isArray(p.evidenceIds) && p.evidenceIds.length) {
      rows.push(`<dt>Bằng chứng</dt><dd class="num">${esc(p.evidenceIds.join(', '))}</dd>`);
    }
    if (p.missingEvidence) {
      const refs = Array.isArray(p.missingEvidenceRefs) && p.missingEvidenceRefs.length ? ` (${esc(p.missingEvidenceRefs.join(', '))})` : '';
      rows.push(`<dt>Dữ liệu gốc</dt><dd class="soft">Thiếu dữ liệu gốc cục bộ${refs}</dd>`);
    }
    const shownTargets = renderedTargets(p);
    if (shownTargets.length) rows.push(`<dt>Ghi vào</dt><dd>${shownTargets.map(t => targetDiffHtml(t, newFileState(p, t))).join('')}</dd>`);
    return rows.length ? `<dl class="kv">${rows.join('')}</dl>` : '';
  }

  /** @param {string} status @param {Record<string, string[]>} map */
  function tagHtml(status, map) {
    const [cls, label] = map[status] || ['', status || ''];
    return `<span class="tag${cls ? ` ${cls}` : ''}">${esc(label)}</span>`;
  }

  /** @param {import('../protocol.ts').LearnLine} p @param {string} day @param {boolean} busy */
  function waitingCardHtml(p, day, busy) {
    const rec = p.recommendation === 'accept' ? 'Gợi ý: Nhận' : p.recommendation === 'reject' ? 'Gợi ý: Bỏ' : '';
    const failed = p.decision && p.decision.status === 'failed';
    const errReason = p.decision && p.decision.reason
      ? (failed
        ? `<div class="bad"><b>Ghi thất bại:</b> ${esc(p.decision.reason)}</div>`
        : `<div class="soft">Chưa ghi được: ${esc(p.decision.reason)}</div>`)
      : '';
    return `<article class="wl" data-learn-key="${esc(day)}#${esc(p.number)}">`
      + `<header class="wh">`
      + `<span class="num soft">#${esc(p.number)}</span>`
      + `<b>${esc(proposalTitle(p))}</b>`
      + tagHtml('waiting', DEC_TAG)
      + (rec ? `<span class="tag">${esc(rec)}</span>` : '')
      + `</header>`
      + errReason
      + kvHtml(p)
      + `<div class="act">`
      + `<button class="go p" data-learn-decide="accepted" data-day="${esc(day)}" data-num="${esc(p.number)}"${busy ? ' disabled' : ''}>Nhận</button>`
      + `<button class="go" data-learn-decide="rejected" data-day="${esc(day)}" data-num="${esc(p.number)}"${busy ? ' disabled' : ''}>Bỏ</button>`
      + `</div>`
      + `</article>`;
  }

  /** @param {import('../protocol.ts').LearnLine[]} waiting */
  function groupWaiting(waiting) {
    /** @type {Map<string, import('../protocol.ts').LearnLine[]>} */
    const byGroup = new Map();
    for (const p of waiting) {
      const k = groupKeyOf(p);
      let arr = byGroup.get(k);
      if (!arr) { arr = []; byGroup.set(k, arr); }
      arr.push(p);
    }
    const keys = [...byGroup.keys()].sort((a, b) => {
      if (a === ME_GROUP_KEY) return 1;
      if (b === ME_GROUP_KEY) return -1;
      return a.localeCompare(b);
    });
    return keys.map(k => ({ key: k, label: prettyGroup(k), lines: byGroup.get(k) || [] }));
  }

  /** @param {{ key: string, label: string, lines: import('../protocol.ts').LearnLine[] }} g @param {string} active */
  function filterPillHtml(g, active) {
    return `<button class="jp" data-learn-filter="${esc(g.key)}"${B.hs(g.key)} aria-pressed="${g.key === active ? 'true' : 'false'}"><span class="grp-dot"></span>${esc(g.label)} (${g.lines.length})</button>`;
  }

  /** @param {Array<{ key: string, label: string, lines: import('../protocol.ts').LearnLine[] }>} groups @param {number} total @param {string} active */
  function filterBarHtml(groups, total, active) {
    const all = `<button class="jp" data-learn-filter="${ALL_FILTER}" aria-pressed="${active === ALL_FILTER ? 'true' : 'false'}">Tất cả (${total})</button>`;
    return `<div class="jump-bar">${all}${groups.map(g => filterPillHtml(g, active)).join('')}</div>`;
  }

  /** @param {{ key: string, label: string, lines: import('../protocol.ts').LearnLine[] }} g @param {string} day @param {boolean} busy */
  function groupSectionHtml(g, day, busy) {
    const cards = g.lines.map(p => waitingCardHtml(p, day, busy)).join('');
    return `<section class="grp-3b"${B.hs(g.key)}><div class="grp-3b-h"><span class="grp-dot"></span><h3>${esc(g.label)}</h3><span class="tag wait">${g.lines.length} chờ</span></div>${cards}</section>`;
  }

  /** @param {import('../protocol.ts').LearnLine} p @param {Set<string>} expanded @param {boolean} [showDay] */
  function decidedRowHtml(p, expanded, showDay = false) {
    const status = (p.decision && p.decision.status) || 'waiting';
    const tCount = destinationCount(renderedTargets(p));
    if (showDay && status === 'waiting' && p.day) {
      return `<div class="lr-wrap">`
        + `<button class="lr" data-learn-open-day="${esc(p.day)}" title="Mở ngày ${esc(dmy(p.day))}">`
        + `<span class="num soft">#${esc(p.number)}</span>`
        + `<span class="el">${esc(proposalTitle(p))}</span>`
        + tagHtml(status, DEC_TAG)
        + `<span class="num soft">${esc(tCount)} file</span>`
        + `</button>`
        + `</div>`;
    }
    const key = `${p.day || ''}#${p.number}`;
    const isOpen = expanded && expanded.has(key);
    const reasonHtml = p.decision && p.decision.reason
      ? (status === 'failed'
        ? `<div class="bad"><b>Ghi thất bại:</b> ${esc(p.decision.reason)}</div>`
        : `<div class="soft">${esc(p.decision.reason)}</div>`)
      : '';
    return `<div class="lr-wrap" data-learn-key="${esc(key)}">`
      + `<button class="lr" data-learn-toggle="${esc(key)}" aria-expanded="${isOpen ? 'true' : 'false'}">`
      + `<span class="num soft">#${esc(p.number)}</span>`
      + `<span class="el">${esc(proposalTitle(p))}</span>`
      + tagHtml(status, DEC_TAG)
      + `<span class="num soft">${esc(tCount)} file</span>`
      + `</button>`
      + (isOpen ? `<div class="lr-body">${reasonHtml}${kvHtml(p)}</div>` : '')
      + `</div>`;
  }

  /** @param {import('../protocol.ts').LearnUnapprovedEdit[]} items */
  function unapprovedHtml(items) {
    if (!Array.isArray(items) || !items.length) return '';
    return `<section class="unapp"><h2>Sửa ngoài tab Học</h2>`
      + items.map(u => `<div class="hist-item">`
        + `<div class="hist-h"><code class="num">${esc(u.target || '')}</code><span class="tag wait num">${esc(u.shortSha || '')}</span></div>`
        + diffLinesHtml(u.lines || [])
        + `</div>`).join('')
      + `</section>`;
  }

  /**
   * Waiting recommendations visible under the active group filter of the rendered day.
   * @param {import('../protocol.ts').LearnDayResponse | null} data
   * @returns {{ accept: number, reject: number, numbers: number[] }}
   */
  B.learnVisibleRecs = data => {
    const lines = data && Array.isArray(data.lines) ? data.lines : [];
    const recs = lines.filter(p => p && p.decision && p.decision.status === 'waiting'
      && (filter === ALL_FILTER || groupKeyOf(p) === filter)
      && (p.recommendation === 'accept' || p.recommendation === 'reject'));
    return {
      accept: recs.filter(p => p.recommendation === 'accept').length,
      reject: recs.filter(p => p.recommendation === 'reject').length,
      numbers: recs.map(p => p.number),
    };
  };

  /**
   * @param {import('../protocol.ts').LearnDayResponse | null} data
   * @param {{ expanded?: Set<string>, busy?: boolean, neverRun?: boolean, resetFilter?: boolean }} [opts]
   */
  B.learnDayHtml = (data, opts = {}) => {
    const expanded = opts.expanded && typeof opts.expanded.has === 'function' ? opts.expanded : new Set();
    const busy = !!opts.busy;
    if (opts.neverRun || !data) {
      return '<div class="lin"><div class="big"><b>Chưa có lần học nào</b>Khi có đề xuất học mới, danh sách sẽ hiện ở đây.</div></div>';
    }
    if (opts.resetFilter || data.day !== filterDay) {
      filterDay = data.day;
      filter = ALL_FILTER;
    }
    if (data.state === 'empty') {
      const outside = unapprovedHtml(data.unapproved || []);
      return `<div class="lin"><div class="lh"><h1>Ngày ${esc(dmy(data.day))}</h1>${tagHtml('empty', DAY_TAG)}</div>`
        + (outside || '<div class="big"><b>Ngày này trống</b>Không có đề xuất nào.</div>')
        + `</div>`;
    }
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const waiting = lines.filter(p => p.decision && p.decision.status === 'waiting');
    const decided = lines.filter(p => !p.decision || p.decision.status !== 'waiting');
    const groups = groupWaiting(waiting);
    if (filter !== ALL_FILTER && !groups.some(g => g.key === filter)) filter = ALL_FILTER;
    const visibleGroups = filter === ALL_FILTER ? groups : groups.filter(g => g.key === filter);
    const recs = B.learnVisibleRecs(data);
    const recParts = [];
    if (recs.accept > 0) recParts.push(`${recs.accept} nhận`);
    if (recs.reject > 0) recParts.push(`${recs.reject} bỏ`);
    const recBtn = recParts.length
      ? `<button class="go p" data-learn-recs="${esc(data.day)}"${busy ? ' disabled' : ''}>Làm theo gợi ý (${esc(recParts.join(' · '))})</button>`
      : '';
    const countText = `${data.waiting} / ${data.count} chờ`;

    return `<div class="lin">`
      + `<header class="lh">`
      + `<h1 class="num">Ngày ${esc(dmy(data.day))}</h1>`
      + tagHtml(data.state, DAY_TAG)
      + `<span class="soft num">${esc(countText)}</span>`
      + `<span class="sp"></span>`
      + recBtn
      + `</header>`
      + (waiting.length ? filterBarHtml(groups, waiting.length, filter) + visibleGroups.map(g => groupSectionHtml(g, data.day, busy)).join('') : '')
      + (decided.length ? `<section class="lsec"><h2>Đã xử lý</h2>${decided.map(p => decidedRowHtml(p, expanded)).join('')}</section>` : '')
      + unapprovedHtml(data.unapproved || [])
      + `</div>`;
  };

  const FILE_STATUSES = ['all', 'accepted', 'rejected', 'waiting'];
  const STATUS_CHIPS = [
    ['all', 'Tất cả'],
    ['accepted', 'Đã nhận'],
    ['rejected', 'Đã bỏ'],
    ['waiting', 'Chờ duyệt'],
  ];

  /** @param {string} day */
  const monthOf = day => String(day || '').slice(0, 7);
  /** @param {string} month */
  const monthText = month => `Tháng ${Number(month.slice(5, 7))}/${month.slice(0, 4)}`;
  /** @param {string} month */
  const monthNumber = month => Number(month.slice(5, 7));
  B.learnMonthOf = monthOf;

  /** @param {import('../protocol.ts').LearnFileResponse} data @param {import('../protocol.ts').LearnLine[]} lines */
  function fileStatusCounts(data, lines) {
    const sc = data.statusCounts;
    if (sc && typeof sc === 'object') {
      return { all: Number(sc.all) || 0, accepted: Number(sc.accepted) || 0, rejected: Number(sc.rejected) || 0, waiting: Number(sc.waiting) || 0 };
    }
    const counts = { all: Number(data.total) || lines.length, accepted: 0, rejected: 0, waiting: 0 };
    for (const p of lines) {
      const st = p.decision && p.decision.status;
      if (st === 'accepted' || st === 'rejected' || st === 'waiting') counts[st] += 1;
    }
    return counts;
  }

  /** @param {import('../protocol.ts').LearnLine[]} list @param {Set<string>} expanded */
  function dayGroupsHtml(list, expanded) {
    /** @type {Map<string, import('../protocol.ts').LearnLine[]>} */
    const byDay = new Map();
    for (const p of list) {
      const day = p.day || '';
      const arr = byDay.get(day);
      if (arr) arr.push(p);
      else byDay.set(day, [p]);
    }
    let html = '';
    for (const [day, rows] of byDay) {
      html += `<div class="day-grp num">${esc(dmy(day))}</div>` + rows.map(p => decidedRowHtml(p, expanded, true)).join('');
    }
    return html;
  }

  /** @param {import('../protocol.ts').LearnFileHistoryEntry} c */
  function commitStats(c) {
    const lines = Array.isArray(c.lines) ? c.lines : [];
    const added = typeof c.added === 'number' && Number.isFinite(c.added) ? c.added : lines.filter(l => l.sign === '+').length;
    const removed = typeof c.removed === 'number' && Number.isFinite(c.removed) ? c.removed : lines.filter(l => l.sign === '-').length;
    return { added, removed };
  }

  /**
   * @param {import('../protocol.ts').LearnFileResponse} data
   * @param {import('../protocol.ts').LearnFileHistoryEntry[]} history
   * @param {Set<string>} expandedCommits
   * @param {boolean} busy
   */
  function historyHtml(data, history, expandedCommits, busy) {
    if (!history.length) return '<section class="hist"><h2>Lịch sử git</h2><p class="soft">Chưa có commit nào.</p></section>';
    const items = history.map(c => {
      const { added, removed } = commitStats(c);
      const date = dmy(String(c.at || '').slice(0, 10));
      const sha = `<code class="num">${esc(c.shortSha || '')}</code>`;
      const subject = `<span class="el">${esc(c.subject || '')}</span>`;
      if (c.root) {
        return `<div class="hist-item"><div class="hist-h"><span class="car" aria-hidden="true">·</span>${sha}<span class="soft num">${esc(date)}</span>${subject}<span class="soft num">+${esc(added)} / -${esc(removed)} dòng (khởi tạo bank)</span></div></div>`;
      }
      if (c.countsOnly) {
        return `<div class="hist-item"><div class="hist-h"><span class="car" aria-hidden="true">·</span>${sha}<span class="soft num">${esc(date)}</span>${subject}<span class="soft num">+${esc(added)} / -${esc(removed)} dòng (trước ngày học đầu tiên)</span></div></div>`;
      }
      const badge = c.learn ? '<span class="tag src">Từ tab Học</span>' : c.unapproved ? '<span class="tag wait">Sửa ngoài tab Học</span>' : '';
      const shaKey = String(c.sha || '');
      const open = expandedCommits.has(shaKey);
      return `<div class="hist-item">`
        + `<button class="hist-btn" data-learn-commit="${esc(shaKey)}" aria-expanded="${open ? 'true' : 'false'}">`
        + `${B.car(open)}${sha}<span class="soft num">${esc(date)}</span>${subject}${badge}<span class="stat-add num">+${esc(added)}</span> <span class="stat-del num">-${esc(removed)}</span>`
        + `</button>`
        + (open ? `<div class="hist-diff">${diffLinesHtml(c.lines || [])}</div>` : '')
        + `</div>`;
    }).join('');
    const more = data.historyHasMore
      ? `<button class="more-btn" data-learn-more-commits="${esc(data.target || '')}"${busy ? ' disabled' : ''}>Xem thêm commit</button>`
      : '';
    return `<section class="hist"><h2>Lịch sử git (${history.length} commit)</h2>${items}${more}</section>`;
  }

  /**
   * @param {import('../protocol.ts').LearnFileResponse | null} data
   * @param {{ expanded?: Set<string>, busy?: boolean, q?: string, openMonths?: Set<string> }} [opts]
   */
  B.learnFileResultsHtml = (data, opts = {}) => {
    if (!data) return '';
    const expanded = opts.expanded && typeof opts.expanded.has === 'function' ? opts.expanded : new Set();
    const busy = !!opts.busy;
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const q = typeof opts.q === 'string' ? opts.q : '';
    let listHtml = '';
    if (!lines.length) {
      const fileTotal = Number(data.fileTotal ?? (data.statusCounts && data.statusCounts.all)) || 0;
      listHtml = fileTotal > 0
        ? '<p class="soft">Không có đề xuất nào khớp bộ lọc này.</p>'
        : '<p class="soft">Chưa có đề xuất nào cho file này.</p>';
    } else if (q.trim()) {
      listHtml = dayGroupsHtml(lines, expanded);
    } else {
      /** @type {Map<string, import('../protocol.ts').LearnLine[]>} */
      const byMonth = new Map();
      for (const p of lines) {
        const m = monthOf(p.day);
        const arr = byMonth.get(m);
        if (arr) arr.push(p);
        else byMonth.set(m, [p]);
      }
      const months = [...byMonth.entries()];
      const newest = months.length ? months[0][0] : '';
      const openMonths = opts.openMonths && typeof opts.openMonths.has === 'function' ? opts.openMonths : null;
      listHtml = months.map(([m, rows]) => {
        if (m === newest) {
          return `<div class="month-h num">${esc(monthText(m))} (${rows.length})</div>` + dayGroupsHtml(rows, expanded);
        }
        const open = openMonths ? openMonths.has(m) : false;
        return `<button class="month-btn" data-learn-month="${esc(m)}" aria-expanded="${open ? 'true' : 'false'}">${B.car(open)}<span>${esc(monthText(m))}</span><span class="num">${rows.length} đề xuất</span></button>`
          + (open ? dayGroupsHtml(rows, expanded) : '');
      }).join('');
    }
    let moreBtn = '';
    if (data.hasMore) {
      const total = Number(data.total) || lines.length;
      const consumed = typeof data.nextOffset === 'number' && Number.isFinite(data.nextOffset) ? data.nextOffset : lines.length;
      const remain = Math.max(0, total - consumed);
      const count = Math.max(1, Math.min(MORE_LIMIT, remain));
      const remainPart = remain > count ? ` (còn ${remain})` : '';
      const nextMonth = typeof data.nextMonth === 'string' ? data.nextMonth : '';
      const monthPart = q.trim() || !nextMonth ? '' : ` trong tháng ${monthNumber(nextMonth)}`;
      const label = `Xem thêm ${count}${monthPart}${remainPart}`;
      moreBtn = `<div class="pager"><button class="more-btn" data-learn-more="${esc(data.target)}"${busy ? ' disabled' : ''}>${esc(label)}</button></div>`;
    }
    return listHtml + moreBtn;
  };

  /**
   * @param {import('../protocol.ts').LearnFileResponse | null} data
   * @param {{ expanded?: Set<string>, busy?: boolean, status?: string, q?: string, openMonths?: Set<string>, expandedCommits?: Set<string> }} [opts]
   */
  B.learnFileHtml = (data, opts = {}) => {
    const expanded = opts.expanded && typeof opts.expanded.has === 'function' ? opts.expanded : new Set();
    const busy = !!opts.busy;
    if (!data) return '<div class="lin"><div class="big"><b>Chưa chọn file</b>Chọn một file bên phải để xem.</div></div>';
    const lines = Array.isArray(data.lines) ? data.lines : [];
    const history = Array.isArray(data.history) ? data.history : [];
    const expandedCommits = opts.expandedCommits && typeof opts.expandedCommits.has === 'function' ? opts.expandedCommits : new Set();
    const activeStatus = typeof opts.status === 'string' && FILE_STATUSES.includes(opts.status) ? opts.status : 'accepted';
    const q = typeof opts.q === 'string' ? opts.q : '';
    const counts = fileStatusCounts(data, lines);
    const chips = STATUS_CHIPS.map(([key, label]) => {
      const countKey = /** @type {'all'|'accepted'|'rejected'|'waiting'} */ (key);
      return `<button class="pill" data-learn-status="${key}" aria-pressed="${activeStatus === key ? 'true' : 'false'}">${esc(label)} (${esc(counts[countKey])})</button>`;
    }).join('');
    const toolbar = `<div class="toolbar"><div class="pill-bar">${chips}</div>`
      + `<input id="lq" class="inline-search" type="search" value="${esc(q)}" placeholder="${esc(`Tìm nhanh trong ${data.target || ''} (vd: worktree, PID)`)}" aria-label="Tìm nhanh trong file"></div>`;
    const meNote = data.target === 'me.md'
      ? '<p class="me-note">Chỉ hiện các dòng đề xuất và thay đổi, không hiện phần còn lại của me.md.</p>'
      : '';
    const openSrcBtn = data.target
      ? `<span class="sp"></span><button class="go" data-f="${esc(data.target)}">Mở file gốc</button>`
      : '';
    const resultsHtml = B.learnFileResultsHtml(data, { expanded, busy, q, openMonths: opts.openMonths });

    return `<div class="lin">`
      + `<header class="lh"><h1>${esc(data.target || '')}</h1><span class="soft num" data-learn-total>${esc(data.total || 0)} đề xuất</span>${openSrcBtn}</header>`
      + meNote
      + `<section class="lsec"><h2>Đề xuất</h2>`
      + toolbar
      + `<div id="lq-results">${resultsHtml}</div>`
      + `</section>`
      + historyHtml(data, history, expandedCommits, busy)
      + `</div>`;
  };

  document.addEventListener('click', (/** @type {any} */ e) => {
    const t = e && e.target;
    if (!t || typeof t.closest !== 'function') return;
    const missingFile = t.closest('[data-learn-missing-file]');
    const missingPath = missingFile && missingFile.dataset ? missingFile.dataset.learnMissingFile : '';
    if (typeof missingPath === 'string' && missingPath) {
      if (typeof B.toast === 'function') B.toast(`File mới chưa được tạo: ${missingPath}`);
      return;
    }
    const newFile = t.closest('[data-learn-newfile]');
    const newPath = newFile && newFile.dataset ? newFile.dataset.learnNewfile : '';
    if (typeof newPath === 'string' && newPath) {
      if (typeof B.toast === 'function') B.toast(`File mới, tạo khi bấm Nhận: ${newPath}`);
      return;
    }
    const pill = t.closest('[data-learn-filter]');
    const key = pill && pill.dataset ? pill.dataset.learnFilter : '';
    if (typeof key !== 'string' || !key) return;
    filter = key;
    if (typeof B.render === 'function') B.render();
    if (typeof document.querySelectorAll === 'function') {
      const pills = /** @type {any} */ (document.querySelectorAll('[data-learn-filter]'));
      if (pills && pills.length) {
        for (const el of pills) {
          if (el && el.dataset && el.dataset.learnFilter === key && typeof el.focus === 'function') {
            el.focus();
            break;
          }
        }
      }
    }
  });
})();

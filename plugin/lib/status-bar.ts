const MAX_TOOLTIP = 256;

interface StatusTicket {
  key: string;
  lane: string;
  ownerWait: boolean;
}

interface StatusPart {
  label: string;
  sign: string;
  has: (t: StatusTicket) => boolean;
}

const PARTS: StatusPart[] = [
  { label: 'chờ bạn', sign: '!', has: t => t.ownerWait },
  { label: 'review', sign: '◎', has: t => !t.ownerWait && t.lane === 'review' },
  { label: 'blocked', sign: '⊘', has: t => !t.ownerWait && t.lane === 'blocked' },
];

export function statusBarSummary(tickets: StatusTicket[], waitingLearn: number = 0): { text: string; tone: 'warning' | 'neutral'; tooltip: string } {
  const parts = PARTS.map(p => ({ ...p, list: tickets.filter(p.has) })).filter(p => p.list.length);
  const learnCount = Number(waitingLearn) > 0 ? Math.floor(Number(waitingLearn)) : 0;
  const learnText = learnCount ? [`✎${learnCount}`] : [];
  const text = ['☾ Bank', ...parts.map(p => `${p.sign}${p.list.length}`), ...learnText].join(' ');
  const tips = parts.map(p => `${p.sign} ${p.label}: ${p.list.map(t => t.key).join(', ')}`);
  if (learnCount) tips.push(`✎ ${learnCount} dòng học chờ duyệt`);
  const tip = tips.join('. ');
  const tooltip = (tip ? `${tip}. Bấm để mở Bank.` : 'Không có việc nào chờ bạn. Bấm để mở Bank.').slice(0, MAX_TOOLTIP);
  return { text, tone: parts.some(p => p.sign === '!') ? 'warning' : 'neutral', tooltip };
}

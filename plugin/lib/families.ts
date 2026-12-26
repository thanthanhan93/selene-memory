import { doneRecords } from './done-index.ts';
import type { OpenTicket } from './tickets.ts';

interface Member {
  id: string;
  key: string;
  title: string;
  color: string;
  done: boolean;
}

export function projectFamilies(project: string, openCards: OpenTicket[]) {
  const done = doneRecords(project);
  const members: Member[] = [
    ...openCards.filter(c => c.project === project).map(c => ({ id: c.id, key: c.key, title: c.title, color: c.color, done: false })),
    ...done.map(d => ({ id: d.id, key: d.key, title: d.title, color: d.color, done: true })),
  ];
  const resolve = (ref: string): Member | null => {
    if (!ref) return null;
    return members.find(m => m.id === ref) ?? members.find(m => m.key.toUpperCase() === ref.toUpperCase()) ?? null;
  };
  const kids = new Map<string, Member[]>();
  const link = (parentRef: string | null, member: Member): void => {
    const parent = resolve(parentRef || '');
    if (parent) kids.set(parent.id, [...kids.get(parent.id) ?? [], member]);
  };
  for (const c of openCards.filter(x => x.project === project)) link(c.parent, members.find(m => m.id === c.id && !m.done) as Member);
  for (const d of done) link(d.parent, members.find(m => m.id === d.id && m.done) as Member);
  return {
    resolve,
    kidsOf: (id: string): Member[] => kids.get(id) ?? [],
    familyOf(id: string, parentRef: string, ownColor: string): { family: string; familyColor: string } {
      const parent = resolve(parentRef);
      if (parentRef) return { family: parent?.id ?? parentRef, familyColor: parent?.color ?? '' };
      return kids.has(id) || ownColor ? { family: id, familyColor: ownColor } : { family: '', familyColor: '' };
    },
  };
}

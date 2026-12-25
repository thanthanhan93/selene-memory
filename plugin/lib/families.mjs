import { doneRecords } from './done-index.mjs';

/** @typedef {{ id: string, key: string, title: string, color: string, done: boolean }} Member */

/** Parent and child links of one project, across its open cards and its done tickets. */
export function projectFamilies(/** @type {string} */ project, /** @type {{ id: string, key: string, title: string, parent: string | null, color: string, project: string }[]} */ openCards) {
  const done = doneRecords(project);
  /** @type {Member[]} */
  const members = [
    ...openCards.filter(c => c.project === project).map(c => ({ id: c.id, key: c.key, title: c.title, color: c.color, done: false })),
    ...done.map(d => ({ id: d.id, key: d.key, title: d.title, color: d.color, done: true })),
  ];
  /** @param {string} ref */
  const resolve = ref => {
    if (!ref) return null;
    return members.find(m => m.id === ref) ?? members.find(m => m.key.toUpperCase() === ref.toUpperCase()) ?? null;
  };
  /** @type {Map<string, Member[]>} */
  const kids = new Map();
  /** @param {string | null} parentRef @param {Member} member */
  const link = (parentRef, member) => {
    const parent = resolve(parentRef || '');
    if (parent) kids.set(parent.id, [...kids.get(parent.id) ?? [], member]);
  };
  for (const c of openCards.filter(x => x.project === project)) link(c.parent, /** @type {Member} */ (members.find(m => m.id === c.id && !m.done)));
  for (const d of done) link(d.parent, /** @type {Member} */ (members.find(m => m.id === d.id && m.done)));
  return {
    resolve,
    kidsOf: (/** @type {string} */ id) => kids.get(id) ?? [],
    /** @param {string} id @param {string} parentRef @param {string} ownColor */
    familyOf(id, parentRef, ownColor) {
      const parent = resolve(parentRef);
      if (parentRef) return { family: parent?.id ?? parentRef, familyColor: parent?.color ?? '' };
      return kids.has(id) || ownColor ? { family: id, familyColor: ownColor } : { family: '', familyColor: '' };
    },
  };
}

// Montage d'un clip : { start, end, marks }. marks : [{ t, off }], dans l'ordre ; chaque repère ouvre
// un nouveau bout, retiré si off. Le premier et le dernier bout sont toujours gardés.

/** Tous les bouts, gardés ou non : [{ start, end, off }]. */
export function pieces({ start, end, marks = [] }) {
  const edges = [{ t: start, off: false }, ...marks, { t: end }];
  return edges.slice(0, -1).map(({ t, off }, i) => ({ start: t, end: edges[i + 1].t, off }));
}

/** Passages gardés, d'un seul tenant quand ils se touchent : [[début, fin], ...]. */
export function kept(cut) {
  const out = [];
  for (const { start, end, off } of pieces(cut)) {
    if (off) continue;
    if (out.length && out.at(-1)[1] === start) out.at(-1)[1] = end; else out.push([start, end]);
  }
  return out;
}

export const lengthOf = (cut) => kept(cut).reduce((sum, [a, b]) => sum + b - a, 0);

/** Bout qui contient cet instant. */
export const pieceAt = (cut, t) => pieces(cut).findIndex((p) => t >= p.start - 1e-6 && t < p.end - 1e-6);

/** Remet un montage en ordre : repères dans le passage, espacés de gap, sans bout retiré aux extrémités. */
export function tidy({ start, end, marks = [] }, gap) {
  // Le bord a pu passer des repères : le bout où il se trouve prend l'état du dernier dépassé.
  const passed = marks.filter((m) => m.t <= start + gap / 2).at(-1);
  marks = marks.filter((m) => m.t > start + gap / 2 && m.t < end - gap / 2);
  if (passed?.off && marks.length) { start = marks[0].t; marks = marks.slice(1); }
  while (marks.at(-1)?.off) { end = marks.at(-1).t; marks = marks.slice(0, -1); }
  return { start, end, marks };
}

export function split(cut, t, gap) {
  const i = pieceAt(cut, t), list = pieces(cut);
  if (i < 0 || t - list[i].start < gap || list[i].end - t < gap) return cut;
  const marks = [...cut.marks ?? []];
  marks.splice(i, 0, { t, off: list[i].off });
  return { ...cut, marks };
}

/** Retire un bout, ou le remet. Retirer le premier ou le dernier revient à raccourcir le passage. */
export function toggle(cut, i) {
  const list = pieces(cut), marks = [...cut.marks ?? []];
  if (i < 0 || list.length < 2) return cut;
  if (i === 0) return tidy({ ...cut, start: marks[0].t }, 0);
  if (i === list.length - 1) return tidy({ ...cut, end: marks.at(-1).t }, 0);
  marks[i - 1] = { ...marks[i - 1], off: !marks[i - 1].off };
  return { ...cut, marks };
}

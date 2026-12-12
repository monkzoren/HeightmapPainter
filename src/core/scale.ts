// True size: what a length on the map is in metres, and what that is like. A terrain orbited
// from far off has nothing in it to measure against, so the view says how large things are.

/** The largest of 1, 2, 5 × 10ⁿ that is not more than `m`. */
export function niceLength(m: number): number {
  if (!(m > 0) || !Number.isFinite(m)) return 0;
  const p = 10 ** Math.floor(Math.log10(m)), f = m / p;
  return (f >= 5 ? 5 : f >= 2 ? 2 : 1) * p;
}

export function fmtLength(m: number): string {
  const a = Math.abs(m);
  if (a >= 1000) return `${+(m / 1000).toFixed(a >= 10000 ? 0 : 1)} km`;
  return `${+m.toFixed(a >= 10 ? 0 : 1)} m`;
}

const LIKE: [number, string][] = [
  [1.2, 'knee high'], [3, 'a person'], [8, 'a house'], [18, 'a tall tree'], [45, 'a ten-storey block'], [130, 'a 30-storey tower'],
  [420, 'the Eiffel Tower'], [900, 'the tallest skyscraper'], [2200, 'a mountain face'], [Infinity, 'a great mountain wall'],
];
/** Something of about that height, for a sense of scale. */
export const likeness = (m: number): string => LIKE.find(l => Math.abs(m) < l[0])![1];

/** What the orbit view shows at its centre: metres per screen pixel, for a perspective camera. */
export const orbitMetresPerPx = (dist: number, fovY: number, viewHeightPx: number) => (2 * dist * Math.tan(fovY / 2)) / Math.max(1, viewHeightPx);

// NS-3 builder stand-in (used when Tirion writes nothing). One bug on purpose: a day counts 24 hours, not a working day.
const UNIT = { d: 24 * 60, h: 60, m: 1 };

export function minutes(text) {
  const parts = text.trim().match(/^(\d+[dhm]\s*)+$/) ? [...text.matchAll(/(\d+)([dhm])/g)] : [];
  if (parts.length === 0) return null;
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * UNIT[unit], 0);
}

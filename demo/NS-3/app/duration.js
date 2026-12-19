// NS-3 builder stand-in (used when Tirion writes nothing). One bug on purpose: a day counts 24 hours, not a working day.
const UNIT = { d: 24 * 60, h: 60, m: 1 };

export function minutes(text) {
  let total = 0;
  let digits = '';
  let parts = 0;
  for (const ch of text.trim()) {
    if (ch >= '0' && ch <= '9') digits += ch;
    else if (ch in UNIT && digits) { total += Number(digits) * UNIT[ch]; digits = ''; parts += 1; }
    else if (ch.trim() !== '' || digits) return null;
  }
  return parts > 0 && !digits ? total : null;
}

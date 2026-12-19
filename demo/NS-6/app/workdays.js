// NS-6 builder stand-in (used when Tirion writes nothing). One bug on purpose: Saturday counts as a working day.
export function addWorkdays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  for (let left = n; left > 0;) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0) left--;
  }
  return d.toISOString().slice(0, 10);
}

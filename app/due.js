// NS-1 builder stand-in: what the builder step commits when Tirion is not installed (see README).
// It carries one real bug on purpose, so the night crew has something to find: the end of the window is not included.
const DAY = 86_400_000;

export function dueSoon(tickets, now, days) {
  const start = Date.parse(now.slice(0, 10));
  const end = start + (days + 1) * DAY;
  return tickets
    .filter((t) => t.status !== 'done' && t.due)
    .map((t) => ({ ...t, at: Date.parse(t.due) }))
    .filter((t) => t.at < end)
    .sort((a, b) => a.at - b.at)
    .map(({ at, ...t }) => (at < start ? { ...t, overdue: true } : t));
}

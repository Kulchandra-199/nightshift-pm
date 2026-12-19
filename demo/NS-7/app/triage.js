// NS-7 builder stand-in (used when Tirion writes nothing). One bug on purpose: a missing priority sorts first, not last.
const rank = (t) => (t.priority ? Number(t.priority.slice(1)) : -1);
const due = (t) => t.due ?? '9999-12-31';

export function triage(tickets) {
  return [...tickets].sort((a, b) => rank(a) - rank(b) || due(a).localeCompare(due(b)) || a.id.localeCompare(b.id));
}

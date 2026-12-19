// NS-5 builder stand-in (used when Tirion writes nothing). One bug on purpose: an empty group is not left out.
export function standupLine(name, tickets) {
  const group = (status) => {
    const ids = tickets.filter((t) => t.status === status).map((t) => t.id);
    return `${ids.length} ${status} (${ids.join(', ')})`;
  };
  if (!tickets.some((t) => t.status === 'doing' || t.status === 'blocked')) return `${name}: nothing in progress`;
  return `${name}: ${[group('doing'), group('blocked')].join(', ')}`;
}

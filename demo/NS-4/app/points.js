// NS-4 builder stand-in (used when Tirion writes nothing). One bug on purpose: done tickets are counted too.
export function pointsLeft(tickets) {
  return tickets.filter((t) => t.status).reduce((sum, t) => sum + (t.points ?? 0), 0);
}

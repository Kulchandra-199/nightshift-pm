export function pointsLeft(tickets) {
  return tickets
    .filter(ticket => ticket.status !== 'done')
    .reduce((total, ticket) => {
      return total + (ticket.points || 0);
    }, 0);
}
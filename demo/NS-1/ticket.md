# NS-1: due-soon list for the morning stand-up

Add `app/due.js` exporting `dueSoon(tickets, now, days)`.

- `tickets`: `[{ id, title, status, due }]`, where `due` is an ISO date (`2026-12-24`) or missing.
- Return the tickets that are not `done`, have a `due`, and are due between `now` and `now + days` days,
  both ends included, sorted by `due` (earliest first).
- Overdue tickets (due before `now`) come first, marked `overdue: true`.
- Do not change the input array.

Acceptance tests come with the ticket in `test/due.test.js` (`node:test`). `node --test test/` must pass.

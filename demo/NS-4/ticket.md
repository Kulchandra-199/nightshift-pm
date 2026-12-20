# NS-4: points left in the sprint

Add `app/points.js` exporting `pointsLeft(tickets)`.

- `tickets`: `[{ id, status, points }]`. Add up `points` of every ticket whose status is not `done`.
- A ticket with no `points` counts as 0. An empty list gives 0.

Acceptance tests come with the ticket in `test/points.test.js` (`node:test`). `node --test test/` must pass.

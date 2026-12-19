# NS-7: the triage order

Add `app/triage.js` exporting `triage(tickets)`.

- `tickets`: `[{ id, priority, due }]`, `priority` one of `P0` to `P3` or missing, `due` an ISO date or missing.
- Return a new array: by priority (`P0` first, missing priority last), then by `due` (earliest first, missing last),
  then by `id`. Do not change the input array.

Acceptance tests come with the ticket in `test/triage.test.js` (`node:test`). `node --test test/` must pass.

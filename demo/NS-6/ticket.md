# NS-6: due dates in working days

Add `app/workdays.js` exporting `addWorkdays(date, n)`.

- `date` is an ISO date (`2026-12-18`), `n` a whole number of working days (Monday to Friday), 0 or more.
- Return the ISO date `n` working days later. With `n` 0, return `date` itself.

Acceptance tests come with the ticket in `test/workdays.test.js` (`node:test`). `node --test test/` must pass.

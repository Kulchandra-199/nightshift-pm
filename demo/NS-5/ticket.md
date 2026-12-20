# NS-5: one stand-up line per person

Add `app/standup.js` exporting `standupLine(name, tickets)`.

- `tickets`: `[{ id, status }]`, in the order given. Count the `doing` and the `blocked` ones.
- `standupLine('Asha', ...)` gives `Asha: 2 doing (NS-3, NS-5), 1 blocked (NS-7)`; leave out a group with none.
- With neither, `Asha: nothing in progress`.

Acceptance tests come with the ticket in `test/standup.test.js` (`node:test`). `node --test test/` must pass.

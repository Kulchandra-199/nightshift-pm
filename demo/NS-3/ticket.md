# NS-3: read time estimates like "1d 2h 30m"

Add `app/duration.js` exporting `minutes(text)`.

- `text` is one or more parts `<number><unit>`, separated by spaces or nothing; units `d` (a working day, 8 hours),
  `h` and `m`. Return the total in minutes: `minutes('1d 2h 30m')` is `630`.
- Return `null` for anything else (an empty string, an unknown unit, stray text).

Acceptance tests come with the ticket in `test/duration.test.js` (`node:test`). `node --test test/` must pass.

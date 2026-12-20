# NS-2: short slugs for ticket branch names

Add `app/slug.js` exporting `slug(title)`.

- Lowercase; every run of characters that are not `a-z` or `0-9` becomes one `-`.
- No `-` at the start or the end.
- At most 30 characters; when cut, the slug still does not end in `-`.

Acceptance tests come with the ticket in `test/slug.test.js` (`node:test`). `node --test test/` must pass.

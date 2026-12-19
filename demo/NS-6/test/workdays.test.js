import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../app/workdays.js';

test('inside one week', () => {
  assert.equal(addWorkdays('2026-12-14', 2), '2026-12-16'); // Monday + 2 = Wednesday
});

test('skips the weekend', () => {
  assert.equal(addWorkdays('2026-12-18', 1), '2026-12-21'); // Friday + 1 = Monday
  assert.equal(addWorkdays('2026-12-17', 3), '2026-12-22'); // Thursday + 3 = Tuesday
});

test('zero days is the same date', () => {
  assert.equal(addWorkdays('2026-12-19', 0), '2026-12-19');
});

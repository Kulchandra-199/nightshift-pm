import { test } from 'node:test';
import assert from 'node:assert/strict';
import { minutes } from '../app/duration.js';

test('adds up hours and minutes', () => {
  assert.equal(minutes('2h 30m'), 150);
  assert.equal(minutes('45m'), 45);
  assert.equal(minutes('1h15m'), 75);
});

test('a day is a working day of 8 hours', () => {
  assert.equal(minutes('1d 2h 30m'), 630);
  assert.equal(minutes('2d'), 960);
});

test('null for anything else', () => {
  assert.equal(minutes(''), null);
  assert.equal(minutes('3w'), null);
  assert.equal(minutes('about 2h'), null);
});

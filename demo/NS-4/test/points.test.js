import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pointsLeft } from '../app/points.js';

test('adds the points of tickets not done', () => {
  assert.equal(pointsLeft([{ id: 'A', status: 'open', points: 3 }, { id: 'B', status: 'done', points: 5 }, { id: 'C', status: 'review', points: 2 }]), 5);
});

test('missing points count as zero', () => {
  assert.equal(pointsLeft([{ id: 'A', status: 'open' }, { id: 'B', status: 'open', points: 1 }]), 1);
});

test('an empty list gives zero', () => {
  assert.equal(pointsLeft([]), 0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { triage } from '../app/triage.js';

const tickets = [
  { id: 'NS-4', priority: 'P2', due: '2026-12-20' },
  { id: 'NS-1', due: '2026-12-19' },
  { id: 'NS-3', priority: 'P0' },
  { id: 'NS-2', priority: 'P0', due: '2026-12-22' },
  { id: 'NS-5', priority: 'P2', due: '2026-12-20' },
];

test('priority first, missing priority last', () => {
  assert.deepEqual(triage(tickets).map((t) => t.id), ['NS-2', 'NS-3', 'NS-4', 'NS-5', 'NS-1']);
});

test('does not change the input', () => {
  const before = tickets.map((t) => t.id);
  triage(tickets);
  assert.deepEqual(tickets.map((t) => t.id), before);
});

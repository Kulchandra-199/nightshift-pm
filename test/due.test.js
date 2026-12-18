import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueSoon } from '../app/due.js';

const NOW = '2026-12-21T09:00:00+05:30';
const tickets = [
  { id: 'A', title: 'Ship hub', status: 'open', due: '2026-12-23' },
  { id: 'B', title: 'Old bug', status: 'open', due: '2026-12-19' },
  { id: 'C', title: 'Done thing', status: 'done', due: '2026-12-22' },
  { id: 'D', title: 'No date', status: 'open' },
  { id: 'E', title: 'Far away', status: 'open', due: '2027-01-30' },
  { id: 'F', title: 'Edge of window', status: 'open', due: '2026-12-24' },
];

test('lists open tickets due in the window, overdue first, sorted by due', () => {
  assert.deepEqual(dueSoon(tickets, NOW, 3).map((t) => t.id), ['B', 'A', 'F']);
});

test('marks overdue tickets', () => {
  const [first] = dueSoon(tickets, NOW, 3);
  assert.equal(first.overdue, true);
});

test('includes a ticket due exactly at the end of the window', () => {
  assert.ok(dueSoon(tickets, NOW, 3).some((t) => t.id === 'F'));
});

test('does not change the input', () => {
  const copy = structuredClone(tickets);
  dueSoon(tickets, NOW, 3);
  assert.deepEqual(tickets, copy);
});

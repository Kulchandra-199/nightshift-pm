import { test } from 'node:test';
import assert from 'node:assert/strict';
import { standupLine } from '../app/standup.js';

test('doing and blocked, with ids in order', () => {
  const tickets = [{ id: 'NS-3', status: 'doing' }, { id: 'NS-7', status: 'blocked' }, { id: 'NS-5', status: 'doing' }, { id: 'NS-9', status: 'done' }];
  assert.equal(standupLine('Asha', tickets), 'Asha: 2 doing (NS-3, NS-5), 1 blocked (NS-7)');
});

test('leaves out a group with none', () => {
  assert.equal(standupLine('Ravi', [{ id: 'NS-1', status: 'doing' }]), 'Ravi: 1 doing (NS-1)');
  assert.equal(standupLine('Ravi', [{ id: 'NS-2', status: 'blocked' }]), 'Ravi: 1 blocked (NS-2)');
});

test('nothing in progress', () => {
  assert.equal(standupLine('Mei', [{ id: 'NS-4', status: 'done' }]), 'Mei: nothing in progress');
});

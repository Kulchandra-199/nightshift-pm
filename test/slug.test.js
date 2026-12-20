import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slug } from '../app/slug.js';

test('lowercases and joins words with one dash', () => {
  assert.equal(slug('Fix the  Login page!'), 'fix-the-login-page');
});

test('no dash at either end', () => {
  assert.equal(slug('  --Hello, World--  '), 'hello-world');
});

test('cuts to 30 characters without a trailing dash', () => {
  const s = slug('Make the morning report shorter and friendlier');
  assert.equal(s, 'make-the-morning-report-shorte');
  assert.equal(slug('aaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbb'), 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
});

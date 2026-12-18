import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { build, crewTools, runTests, runCrew, morningReport, recoverToolCalls } from '../night.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const OMEGA_DIR = process.env.OMEGA_DIR ?? path.join(ROOT, 'vendor/omega');
const omegaBuilt = fs.existsSync(path.join(OMEGA_DIR, 'packages/core/dist/index.js'));

// A scratch copy of the builder's NS-1 output (the stand-in, with its one bug).
function scratch() {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-'));
  fs.cpSync(path.join(ROOT, 'demo/NS-1/app'), path.join(wt, 'app'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'demo/NS-1/test'), path.join(wt, 'test'), { recursive: true });
  return wt;
}
const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));

test('the builder stand-in fails its own boundary test (the bug the crew must find)', () => {
  const r = runTests(scratch());
  assert.equal(r.passed, false);
  assert.match(r.summary, /fail [1-9]/);
});

test('crew tools stay inside the worktree and replace exactly one occurrence', async () => {
  const wt = scratch();
  const tools = byName(crewTools((t) => t, { wt, post: async () => {}, openPr: () => ({ opened: true }) }));
  assert.throws(() => tools.read_file.execute({ path: '../../etc/passwd' }), /outside the worktree/);
  assert.throws(() => tools.open_pr.execute({ title: 't', body: 'b' }), /tests fail/);
  assert.equal(tools.replace_in_file.execute({ path: 'app/due.js', find: 'nope', replace: 'x' }).ok, false);
  assert.equal(tools.replace_in_file.execute({ path: 'app/due.js', find: 't.at < end', replace: 't.at <= end' }).ok, true);
  assert.equal(runTests(wt).passed, true);
  assert.deepEqual(tools.open_pr.execute({ title: 't', body: 'b' }), { opened: true });
});

test('the Omega crew finds and fixes the bug, posts, and opens a PR (recorded model replies, real tools)', { skip: !omegaBuilt && 'run npm run setup first' }, async () => {
  const wt = scratch();
  const posts = [];
  const prs = [];
  const ticket = fs.readFileSync(path.join(ROOT, 'demo/NS-1/ticket.md'), 'utf8');
  const crew = await runCrew({
    ticket, wt, model: 'replay',
    post: async (t) => posts.push(t),
    openPr: (title, body) => { prs.push({ title, body }); return { opened: true, url: 'https://example.invalid/pr/1' }; },
  });
  assert.deepEqual(crew.result.toolResults.map((c) => c.name), ['run_tests', 'read_file', 'replace_in_file', 'run_tests', 'post', 'open_pr']);
  assert.ok(crew.result.toolResults.every((c) => c.ok));
  assert.equal(runTests(wt).passed, true);
  assert.match(fs.readFileSync(path.join(wt, 'app/due.js'), 'utf8'), /t\.at <= end/);
  assert.equal(posts.length, 1);
  assert.equal(prs[0].title, 'NS-1: due-soon list for the morning stand-up');

  const report = morningReport({
    ticketId: 'NS-1', date: '2026-12-21', channelId: 'ch_test', built: { who: 'stand-in' }, crew,
    tests: runTests(wt), pr: { url: 'https://example.invalid/pr/1' },
    messages: [{ seq: 1, sender: { label: 'Night crew (Omega)' }, parts: [{ kind: 'text', text: posts[0] }] }],
  });
  assert.match(report, /Decision needed:\*\* review and merge https:\/\/example\.invalid\/pr\/1/);
  assert.match(report, /\| Tests \| pass/);
  assert.match(report, /\| replace_in_file \| ok \|/);
});

// A fake tirion: prints a result-json like the real one and exits with `status`, optionally writing a file first.
function fakeTirion(status, result, write) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-tirion-'));
  const bin = path.join(dir, 'tirion');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const cd = process.argv[process.argv.indexOf('--cd') + 1];
${write ? `require('node:fs').mkdirSync(cd + '/app', { recursive: true }); require('node:fs').writeFileSync(cd + '/app/x.js', 'export const x = 1;\\n');` : ''}
console.log(JSON.stringify(${JSON.stringify(result)}));
process.exit(${status});
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  return bin;
}
function emptyRepo() {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-wt-'));
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']]) spawnSync('git', args, { cwd: wt });
  return wt;
}
async function withBin(bin, fn, model) {
  const keys = ['TIRION_BIN', 'NIGHTSHIFT_MODEL', 'TIRION_BUILD_PROVIDER_PROFILE'];
  const before = keys.map((k) => process.env[k]);
  keys.forEach((k) => delete process.env[k]);
  process.env.TIRION_BIN = bin;
  if (model) process.env.NIGHTSHIFT_MODEL = model;
  try { return await fn(); } finally { keys.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; }); }
}

test('builder: when Tirion has no model provider, it says so and uses the stand-in', async () => {
  const wt = emptyRepo();
  const bin = fakeTirion(1, { outcome: { status: 'failed' }, error: 'Choose primary credentials in this Provider profile\'s Authentication settings' });
  const built = await withBin(bin, () => build('NS-1', wt, 'ticket'));
  assert.match(built.who, /^stand-in demo\/NS-1 \(Tirion exit 1, failed: Choose primary credentials.*, wrote no files\)$/);
  assert.deepEqual(built.files, ['app/due.js']);
});

test('builder: when Tirion succeeds, its output is committed as is', async () => {
  const wt = emptyRepo();
  const bin = fakeTirion(0, { outcome: { status: 'completed' } }, true);
  const built = await withBin(bin, () => build('NS-1', wt, 'ticket'));
  assert.equal(built.who, 'Tirion exit 0, completed');
  assert.deepEqual(built.files, ['app/x.js']); // the acceptance tests went in first, in their own commit
});

test('builder: when Tirion completes on the local model but writes nothing, it says so and uses the stand-in', async () => {
  const wt = emptyRepo();
  const bin = fakeTirion(0, { outcome: { status: 'completed' } });
  const built = await withBin(bin, () => build('NS-1', wt, 'ticket'), 'ollama:qwen2.5-coder:7b');
  assert.equal(built.who, 'stand-in demo/NS-1 (Tirion exit 0, completed on qwen2.5-coder:7b, wrote no files)');
  assert.deepEqual(built.files, ['app/due.js']);
});

test('recoverToolCalls turns bare JSON tool calls from qwen2.5-coder into Ollama tool_calls, and leaves the rest', async () => {
  const reply = (content) => async () => new Response(JSON.stringify({ message: { role: 'assistant', content }, done: true }));
  const body = JSON.stringify({ stream: false, tools: [{ function: { name: 'run_tests' } }, { function: { name: 'read_file' } }] });
  const read = async (f) => (await (await recoverToolCalls(f)('http://x/api/chat', { body })).json()).message;
  assert.deepEqual((await read(reply('{"name": "run_tests", "arguments": {}}\n{"name": "read_file", "arguments": {"path": "app/due.js"}}'))).tool_calls,
    [{ function: { name: 'run_tests', arguments: {} } }, { function: { name: 'read_file', arguments: { path: 'app/due.js' } } }]);
  assert.deepEqual((await read(reply('{\n  "name": "read_file",\n  "arguments": {\n    "path": "x"\n  }\n}'))).tool_calls,
    [{ function: { name: 'read_file', arguments: { path: 'x' } } }]);
  assert.deepEqual((await read(reply('Let me fix it.\n\n```json\n{"name": "run_tests", "arguments": {}}\n```\n\nThen check.'))).tool_calls,
    [{ function: { name: 'run_tests', arguments: {} } }]);
  assert.equal((await read(reply('All tests pass.'))).content, 'All tests pass.');
  assert.equal((await read(reply('{"name": "rm_rf", "arguments": {}}'))).tool_calls, undefined); // not a tool it was offered
  const offersWrite = JSON.stringify({ stream: false, tools: [{ function: { name: 'write_file' } }] });
  const res = await recoverToolCalls(reply('{"name": "create_file", "arguments": {"path": "a.js", "contents": "x"}}'))('http://x/api/chat', { body: offersWrite });
  assert.deepEqual((await res.json()).message.tool_calls, [{ function: { name: 'write_file', arguments: { path: 'a.js', content: 'x' } } }]);
});

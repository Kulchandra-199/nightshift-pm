import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { build, crewTools, runTests, runCrew, morningReport, shiftReport, recoverToolCalls, tirionFix } from '../night.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `nightshift-${name}-`));

// A git repo with the builder's NS-1 output (the stand-in, with its one bug), as the crew finds it.
function scratch() {
  const wt = emptyRepo();
  fs.cpSync(path.join(ROOT, 'demo/NS-1/app'), path.join(wt, 'app'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'demo/NS-1/test'), path.join(wt, 'test'), { recursive: true });
  spawnSync('git', ['add', '-A'], { cwd: wt });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'build'], { cwd: wt });
  return wt;
}
function emptyRepo() {
  const wt = tmp('wt');
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']]) spawnSync('git', args, { cwd: wt });
  return wt;
}
const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));
const applyFix = (wt) => async ({ path: p, find, replace }) => {
  fs.writeFileSync(path.join(wt, p), fs.readFileSync(path.join(wt, p), 'utf8').replace(find, replace));
  return { ok: true, by: 'Tirion', tirion: 'test' };
};

// A fake tirion that prints a result-json like the real one. For a fix prompt it makes the change asked for, like the
// real one does; for a build prompt it writes app/x.js only when `write`. Each run is noted in `calls` if given.
function fakeTirion(status, result, { write = false, calls } = {}) {
  const dir = tmp('fake-tirion');
  const bin = path.join(dir, 'tirion');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const arg = (f) => process.argv[process.argv.indexOf(f) + 1];
const cd = arg('--cd'), prompt = arg('--prompt');
const fix = /In (\\S+), replace this exact text:\\n<<<FIND\\n([\\s\\S]*?)\\nFIND\\nwith this text:\\n<<<REPLACE\\n([\\s\\S]*?)\\nREPLACE\\n/.exec(prompt);
${calls ? `fs.appendFileSync(${JSON.stringify(calls)}, (fix ? 'fix' : 'build') + '\\n');` : ''}
if (fix) { const f = cd + '/' + fix[1]; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(fix[2], fix[3])); }
else if (${write}) { fs.mkdirSync(cd + '/app', { recursive: true }); fs.writeFileSync(cd + '/app/x.js', 'export const x = 1;\\n'); }
console.log(JSON.stringify(${JSON.stringify(result)}));
process.exit(${status});
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  return bin;
}
const KEYS = ['TIRION_BIN', 'NIGHTSHIFT_MODEL', 'NIGHTSHIFT_TIRION_MODEL', 'TIRION_BUILD_PROVIDER_PROFILE', 'NIGHTSHIFT_BUILDER'];
async function withBin(bin, fn, model) {
  const before = KEYS.map((k) => process.env[k]);
  KEYS.forEach((k) => delete process.env[k]);
  process.env.TIRION_BIN = bin;
  if (model) process.env.NIGHTSHIFT_MODEL = model;
  try { return await fn(); } finally { KEYS.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; }); }
}

test('every demo stand-in fails its own acceptance tests (the bug the crew must find)', () => {
  for (const id of fs.readdirSync(path.join(ROOT, 'demo'))) {
    const wt = tmp(id);
    fs.cpSync(path.join(ROOT, 'demo', id), wt, { recursive: true });
    assert.equal(runTests(wt).passed, false, id);
  }
});

test('crew tools: inside the worktree, fixes only under app/ and only through Tirion, at most four, no PR while red', async () => {
  const wt = scratch();
  const asked = [];
  const fix = async (a) => { asked.push(a); return applyFix(wt)(a); };
  const tools = byName(crewTools((t) => t, { wt, post: async () => {}, openPr: () => ({ opened: true }), fix }));
  assert.deepEqual(Object.keys(tools), ['run_tests', 'read_file', 'ask_tirion', 'post', 'open_pr']); // the crew cannot write files itself
  assert.throws(() => tools.read_file.execute({ path: '../../etc/passwd' }), /outside the worktree/);
  assert.throws(() => tools.open_pr.execute({ title: 't', body: 'b' }), /tests fail/);
  assert.equal((await tools.ask_tirion.execute({ path: 'test/due.test.js', find: 'assert', replace: 'x', why: 'w' })).ok, false);
  assert.equal((await tools.ask_tirion.execute({ path: 'app/due.js', find: 'nope', replace: 'x', why: 'w' })).ok, false);
  assert.equal(asked.length, 0); // nothing that cannot apply reaches Tirion
  assert.equal((await tools.ask_tirion.execute({ path: 'app/due.js', find: 't.at < end', replace: 't.at <= end', why: 'w' })).by, 'Tirion');
  assert.equal(runTests(wt).passed, true);
  assert.deepEqual(tools.open_pr.execute({ title: 't', body: 'b' }), { opened: true });
  const capped = byName(crewTools((t) => t, { wt, post: async () => {}, openPr: () => ({}), fix, fixes: 4 }));
  assert.match((await capped.ask_tirion.execute({ path: 'app/due.js', find: 't.at <= end', replace: 'x', why: 'w' })).error, /4 fixes/);
});

test('tirionFix: Tirion makes the change; if it changes nothing, the crew\'s change goes in and says so', async () => {
  const fix = { path: 'app/due.js', find: 't.at < end', replace: 't.at <= end', why: 'end of window' };
  const wt = scratch();
  const byTirion = await withBin(fakeTirion(0, { outcome: { status: 'completed' } }), () => tirionFix(wt, fix));
  assert.equal(byTirion.by, 'Tirion');
  assert.equal(runTests(wt).passed, true);
  const wt2 = scratch();
  const fallback = await withBin(path.join(tmp('none'), 'tirion'), () => tirionFix(wt2, fix));
  assert.equal(fallback.by, 'crew fallback');
  assert.equal(fallback.tirion, 'Tirion not installed, changed nothing');
  assert.equal(runTests(wt2).passed, true);
});

test('the Omega crew diagnoses the bug, Tirion fixes it, the crew posts and opens a PR (recorded model replies, real tools)', async () => {
  const wt = scratch();
  const posts = [];
  const prs = [];
  const ticket = fs.readFileSync(path.join(ROOT, 'demo/NS-1/ticket.md'), 'utf8');
  const crew = await withBin(fakeTirion(0, { outcome: { status: 'completed' } }), () => runCrew({
    ticket, wt, model: 'replay',
    post: async (t) => posts.push(t),
    openPr: (title, body) => { prs.push({ title, body }); return { opened: true, url: 'https://example.invalid/pr/1' }; },
  }));
  assert.deepEqual(crew.result.toolResults.map((c) => c.name), ['run_tests', 'read_file', 'ask_tirion', 'run_tests', 'post', 'open_pr']);
  assert.ok(crew.result.toolResults.every((c) => c.ok));
  assert.equal(crew.result.toolResults[2].content.by, 'Tirion');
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
  assert.match(report, /\| Fixes \| 1 diagnosed by the crew; 1 made by Tirion, 0 applied by the crew/);
  assert.match(report, /What the crew asked Tirion to change\n1\. `app\/due\.js`: a ticket due on the last day/);
});

test('builder: when Tirion has no model provider, it says so and uses the stand-in', async () => {
  const wt = emptyRepo();
  const bin = fakeTirion(1, { outcome: { status: 'failed' }, error: 'Choose primary credentials in this Provider profile\'s Authentication settings' });
  const built = await withBin(bin, () => build('NS-1', wt, 'ticket'));
  assert.match(built.who, /^stand-in demo\/NS-1 \(Tirion exit 1, failed: Choose primary credentials.*, wrote no files\)$/);
  assert.deepEqual(built.files, ['app/due.js']);
});

test('builder: when Tirion succeeds, its output is committed as is', async () => {
  const wt = emptyRepo();
  const built = await withBin(fakeTirion(0, { outcome: { status: 'completed' } }, { write: true }), () => build('NS-1', wt, 'ticket'));
  assert.equal(built.who, 'Tirion exit 0, completed');
  assert.deepEqual(built.files, ['app/x.js']); // the acceptance tests went in first, in their own commit
});

test('builder: when Tirion completes on a local model but writes nothing, it says so and uses the stand-in', async () => {
  const wt = emptyRepo();
  const built = await withBin(fakeTirion(0, { outcome: { status: 'completed' } }), () => build('NS-1', wt, 'ticket'), 'ollama:qwen3:8b');
  assert.equal(built.who, 'stand-in demo/NS-1 (Tirion exit 0, completed on qwen3:8b, wrote no files)');
  assert.deepEqual(built.files, ['app/due.js']);
});

test('recoverToolCalls turns bare JSON tool calls into Ollama tool_calls, and leaves the rest', async () => {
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

test('shift report: the scoreboard, and what went wrong in plain words', () => {
  const report = shiftReport({
    id: '20261220-0100', startedAt: '2026-12-20T01:00:00.000Z', finishedAt: '2026-12-20T07:00:00.000Z', hours: 6, base: 'shift/20261220-0100',
    model: 'ollama:qwen3:8b', channelId: 'ch_x', restarts: 1,
    tickets: { 'NS-1': { status: 'pr', attempts: 1, pr: 'https://example.invalid/pr/9', fixes: '1 / 0', report: 'reports/NS-1-x.md' },
      'NS-2': { status: 'no-pr', attempts: 3, fixes: '4 / 0', note: 'tests still fail after 4 fixes' } },
  }, new Date('2026-12-20T07:00:00Z'));
  assert.match(report, /mostly clear, 1 patch of fog/);
  assert.match(report, /\| Tickets \| 2: 1 with a green PR, 0 green on a dry run, 1 not green/);
  assert.match(report, /\| Restarts \| 1 /);
  assert.match(report, /- \*\*NS-2\*\* \(no-pr\): tests still fail after 4 fixes/);
});

// Pull the plug: a night is killed (SIGKILL, as hard as it gets) right after the build is saved; the restarted night
// resumes from there. The build is not redone (Tirion ran once for it), the crew finishes and the report is written.
test('pull the plug: a killed night resumes from its last saved step without redoing finished work', () => {
  const repo = tmp('plug');
  for (const f of ['night.mjs', 'crew-replay.mjs', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(repo, f));
  fs.cpSync(path.join(ROOT, 'demo/NS-1'), path.join(repo, 'demo/NS-1'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(repo, 'node_modules'));
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n.night/\nruns/\nreports/\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']]) spawnSync('git', args, { cwd: repo });
  const calls = path.join(repo, 'tirion-calls.txt');
  const { NODE_TEST_CONTEXT, ...base } = process.env;
  const env = { ...base, NIGHTSHIFT_CHANNEL: 'local', TIRION_BIN: fakeTirion(0, { outcome: { status: 'completed' } }, { calls }),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  for (const k of ['NIGHTSHIFT_MODEL', 'NIGHTSHIFT_TIRION_MODEL', 'NIGHTSHIFT_BUILDER', 'NIGHTSHIFT_RUNS']) delete env[k];
  const night = (extra) => spawnSync(process.execPath, ['night.mjs', 'NS-1', '--dry'], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });

  const killed = night({ NIGHTSHIFT_CRASH_AFTER: 'build' });
  assert.equal(killed.signal, 'SIGKILL');
  assert.deepEqual(fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean), ['build']);

  const resumed = night({});
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean), ['build', 'fix']); // the build ran once
  const log = fs.readFileSync(path.join(repo, 'runs/night-shift.log'), 'utf8');
  assert.match(log, /resuming after a restart/);
  assert.match(log, /NS-1\/a1 build: finished before the restart, not redone/);
  const [runId] = fs.readdirSync(path.join(repo, 'runs')).filter((d) => d !== 'night-shift.log');
  const state = JSON.parse(fs.readFileSync(path.join(repo, 'runs', runId, 'state.json'), 'utf8'));
  assert.equal(state.restarts, 1);
  assert.ok(state.finishedAt);
  assert.equal(state.tickets['NS-1'].status, 'ready'); // green and handed to open_pr; a dry night opens no PR
  assert.match(fs.readFileSync(path.join(repo, state.tickets['NS-1'].report), 'utf8'), /\| Tests \| pass/);
  assert.match(fs.readFileSync(path.join(repo, 'reports', `shift-${runId}.md`), 'utf8'), /\| Restarts \| 1 /);
});

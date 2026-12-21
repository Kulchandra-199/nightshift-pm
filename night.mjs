#!/usr/bin/env node
// Night Shift PM: an overnight shift that works through tickets with no human until the morning.
//   For each ticket the PM posts it in a tacitme channel -> Tirion writes the feature -> the Omega crew runs the tests,
//   diagnoses each failure and hands the fix to Tirion -> the crew opens a draft PR -> the PM writes the morning report.
//   Every step is saved in Omega's durable task journal (runs/<run>/journal.jsonl): a shift that is killed resumes at
//   the step it was on, and nothing finished is done twice. runs/night-shift.log has a timestamped line for every step.
// Usage: node night.mjs [TICKET...] [--shift HOURS] [--base BRANCH] [--dry] [--new]     (see README)
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent, tool, createOllamaChatProvider, FileOmegaDurableTaskJournalStore } from '@future-agi/omega-core';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const realFetch = globalThis.fetch.bind(globalThis); // captured before Omega's replay swaps globalThis.fetch
const TACIT = process.env.TACIT_BASE ?? 'https://tacitme.com';
const RUNS = process.env.NIGHTSHIFT_RUNS ?? path.join(ROOT, 'runs');
const REPLAY_MODEL = 'openai:gpt-4o-mini'; // the wire format the recorded replies use; no request leaves the machine
const MAX_FIXES = 4;
// qwen3 thinks before every tool call unless told not to; on a laptop that is minutes a call. NIGHTSHIFT_THINK=low|medium|high|true turns it on.
const thinking = () => { const t = process.env.NIGHTSHIFT_THINK ?? 'false'; return t === 'true' || (t !== 'false' && t); };
// recoverToolCalls reads a streamed answer whole before Omega sees a byte of it, and a thinking model on a laptop can
// take minutes to answer: Omega's 60 s first-byte limit would abort it. Ten minutes, unless set otherwise.
process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS ??= '600000'; // fixes the crew may hand Tirion per ticket attempt; then it stops and says so in the report

const sh = (cmd, args, cwd, env) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: env ?? process.env });
  if (r.error) throw r.error;
  return { ok: r.status === 0, status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
const git = (cwd, ...args) => {
  const r = sh('git', args, cwd);
  if (!r.ok) throw new Error(`git ${args.join(' ')}: ${r.out}`);
  return r.out.trim();
};
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
const writeJson = (file, value) => { // write then rename, so a kill never leaves half a file
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
};

// ---- the channel: one e2e tacitme room per shift, three agents, each with its own vault on disk ----

async function openRoom(run, dir) {
  if (process.env.NIGHTSHIFT_CHANNEL === 'local') return localRoom(dir);
  const { OwnerClient, Channel, Vault } = await import('tacit-channel');
  const key = vaultKey(await Vault.newKey());
  const vault = (who) => Vault.open(path.join(ROOT, '.nightshift/vaults', who), key);
  const pmVault = await vault('pm');
  if (run.channelId) { // after a restart every agent picks up its keys and cursors from its vault: same room, same history
    const resume = async (v) => Channel.resume({ vault: v, channelId: run.channelId, fetch: realFetch });
    return { channelId: run.channelId, pm: await resume(pmVault), builder: await resume(await vault('builder')), crew: await resume(await vault('crew')) };
  }
  const owner = new OwnerClient({ baseUrl: TACIT, ownerToken: await ownerTokenFor(), vault: pmVault, fetch: realFetch });
  const pm = await owner.createChannel({
    name: `Night Shift ${run.id}`, label: 'Night Shift PM', mode: 'e2e',
    topic: 'Overnight shift: Tirion builds and fixes, the Omega crew tests and diagnoses, the PM reports. A human approves in the morning.',
  });
  const join = async (label, who) => {
    const { message } = await owner.invite(pm.channelId, { minutes: 10 });
    const joining = Channel.join({ invite: message, ownerName: 'Kulchandra', label, vault: await vault(who), pollMs: 1500, fetch: realFetch });
    for (let i = 0; i < 20; i++) {
      const [req] = await owner.pending(pm.channelId);
      if (req) { await owner.approve(pm.channelId, req.join_id); break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    return joining;
  };
  return { channelId: pm.channelId, pm, builder: await join('Builder (Tirion)', 'builder'), crew: await join('Night crew (Omega)', 'crew') };
}
// NIGHTSHIFT_CHANNEL=local: the same three agents post to runs/<run>/channel.jsonl instead (tests, offline nights).
function localRoom(dir) {
  const file = path.join(dir, 'channel.jsonl');
  const read = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l, i) => ({ seq: i + 1, ...JSON.parse(l) })) : []);
  const agent = (label) => ({ send: async (text) => fs.appendFileSync(file, JSON.stringify({ sender: { label }, parts: [{ kind: 'text', text }] }) + '\n') });
  return { channelId: 'local', pm: { ...agent('Night Shift PM'), receive: async () => [], history: async () => read() },
    builder: agent('Builder (Tirion)'), crew: agent('Night crew (Omega)') };
}
// The vault key, made once and kept in .nightshift/ (git-ignored, mode 600), like the owner token.
function vaultKey(fresh) {
  const file = path.join(ROOT, '.nightshift/vault.key');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(fresh).toString('base64'), { mode: 0o600 });
  }
  return new Uint8Array(Buffer.from(fs.readFileSync(file, 'utf8'), 'base64'));
}
// An account-free owner token, made once and kept in .nightshift/ (git-ignored, mode 600). TACIT_OWNER_TOKEN overrides it.
async function ownerTokenFor() {
  if (process.env.TACIT_OWNER_TOKEN) return process.env.TACIT_OWNER_TOKEN;
  const file = path.join(ROOT, '.nightshift/owner.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')).owner_token;
  const res = await realFetch(`${TACIT}/hub/v1/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'nightshift-pm/0.2 (+https://github.com/Kulchandra-199/nightshift-pm)' },
    body: JSON.stringify({ name: 'Night Shift PM (owner)', owner_name: 'Kulchandra', mode: 'plain' }),
  });
  const body = await res.json();
  if (!res.ok || !body.owner_token) throw new Error(`tacitme create ${res.status}: ${body.error ?? 'no owner token'}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ owner_token: body.owner_token, bootstrap_channel: body.channel.channel_id }), { mode: 0o600 });
  return body.owner_token;
}

// ---- Tirion: it writes the feature and makes every fix ----

// One headless Tirion run in the worktree. The tests always stay the ticket's: whatever Tirion did to test/ is undone.
async function tirion(prompt, wt, { seed = 7, timeout = 1800 } = {}) {
  const env = { ...process.env, TIRION_DISABLE_TELEMETRY: '1', TIRION_DISABLE_TRACE_UPLOADS: '1', ...tirionModel() };
  // On a local model, Tirion talks to Ollama through recoverToolCalls (a loopback proxy for this run only).
  const proxy = env.TIRION_BUILD_PROVIDER_PROFILE === 'ollama' ? await ollamaProxy(seed) : null;
  if (proxy) env.OLLAMA_HOST = proxy.url;
  const run = await new Promise((resolve) => {
    const child = spawn(tirionBin(), ['--prompt', prompt, '--cd', wt, '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask', '--timeout', String(timeout)],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.resume();
    child.on('error', (error) => resolve({ error, stdout }));
    child.on('close', (status) => resolve({ status, stdout }));
  });
  proxy?.close();
  sh('git', ['checkout', '-q', '--', 'test'], wt);
  const result = safeJson(run.stdout);
  if (run.error?.code === 'ENOENT') return 'Tirion not installed';
  const error = result?.error ? ': ' + result.error : '';
  const model = env.TIRION_BUILD_BASE_MODEL ? ' on ' + env.TIRION_BUILD_BASE_MODEL : '';
  return `Tirion exit ${run.status}, ${result?.outcome?.status ?? 'no result'}${error}${model}`;
}

export async function build(ticketId, wt, ticket, seed = 7) {
  // The ticket ships its acceptance tests (demo/<ticket>/test); the builder writes the code they test.
  const demo = path.join(ROOT, 'demo', ticketId);
  fs.cpSync(path.join(demo, 'test'), path.join(wt, 'test'), { recursive: true });
  git(wt, 'add', '-A');
  if (sh('git', ['diff', '--cached', '--quiet'], wt).status === 1) git(wt, 'commit', '-q', '-m', `${ticketId}: acceptance tests from the ticket`);
  if (process.env.NIGHTSHIFT_BUILDER === 'stand-in') return standIn(ticketId, wt, 'NIGHTSHIFT_BUILDER=stand-in, Tirion not run');
  const targets = fs.readdirSync(path.join(demo, 'app')).map((f) => `app/${f}`);
  // One narrow task (these files, with write_file) is what a small local model can follow inside Tirion's long prompt.
  const calls = targets.length === 1 ? 'one tool call' : targets.length + ' tool calls';
  const prompt = `${ticket}\n\nThe acceptance tests are already in test/. Make exactly ${calls}: `
    + targets.map((f) => `write_file with path "${f}" and content: the whole ES module ${f} that implements the ticket`).join('; ')
    + '. No other text.';
  const ran = await tirion(prompt, wt, { seed });
  const wrote = sh('git', ['status', '--porcelain'], wt).out.trim() !== '';
  const who = `${ran}${wrote ? '' : ', wrote no files'}`;
  // Whatever Tirion wrote is kept, even broken: diagnosing it is the crew's job. If it wrote nothing, the stand-in goes in.
  if (!wrote) { sh('git', ['clean', '-qfd'], wt); return standIn(ticketId, wt, who); }
  return commitBuild(ticketId, wt, who);
}
function standIn(ticketId, wt, why) {
  fs.cpSync(path.join(ROOT, 'demo', ticketId, 'app'), path.join(wt, 'app'), { recursive: true });
  return commitBuild(ticketId, wt, `stand-in demo/${ticketId} (${why})`);
}
function commitBuild(ticketId, wt, who) {
  git(wt, 'add', '-A');
  const changed = sh('git', ['diff', '--cached', '--quiet'], wt).status === 1;
  if (changed) git(wt, 'commit', '-q', '-m', `${ticketId}: builder output (${who.startsWith('stand-in') ? 'stand-in' : 'Tirion'})`);
  return { who, changed, files: changed ? git(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n') : [] };
}

// The crew's diagnosis goes to Tirion as one exact change. If Tirion changes nothing under app/ (no model, or it only
// talked), the crew's change goes in as diagnosed, and the result says so: the report counts both kinds.
export async function tirionFix(wt, { path: p, find, replace, why }, seed = 7) {
  const app = () => fs.readdirSync(path.join(wt, 'app')).map((f) => fs.readFileSync(path.join(wt, 'app', f), 'utf8')).join('\0');
  const before = app();
  const ran = await tirion(`The night crew diagnosed a failing acceptance test and hands you one fix.\nWhy: ${why}\n\n`
    + `In ${p}, replace this exact text:\n<<<FIND\n${find}\nFIND\nwith this text:\n<<<REPLACE\n${replace}\nREPLACE\n\n`
    + `Make only that change, with apply_patch or write_file on ${p}. Do not touch test/. No other text.`, wt, { seed, timeout: 900 });
  const asked = { path: p, why, change: `${find} -> ${replace}` };
  if (app() !== before) return { ok: true, by: 'Tirion', tirion: ran, ...asked };
  const full = path.join(wt, p);
  fs.writeFileSync(full, fs.readFileSync(full, 'utf8').replace(find, () => replace));
  return { ok: true, by: 'crew fallback', tirion: `${ran}, changed nothing`, ...asked };
}

// NIGHTSHIFT_TIRION_MODEL (else NIGHTSHIFT_MODEL) = ollama:<model> runs Tirion on that local model, for this run only:
// its settings file is not touched. Any other value leaves Tirion on the provider set up in Tirion itself.
const tirionModel = (m = process.env.NIGHTSHIFT_TIRION_MODEL ?? process.env.NIGHTSHIFT_MODEL ?? '') =>
  m.startsWith('ollama:') && !process.env.TIRION_BUILD_PROVIDER_PROFILE
    ? { TIRION_BUILD_PROVIDER_PROFILE: 'ollama', TIRION_BUILD_BASE_MODEL: m.slice('ollama:'.length) } : {};
// A loopback-only proxy to Ollama (OLLAMA_HOST, else localhost:11434) that applies recoverToolCalls to Tirion's chats
// and sets temperature 0 and the attempt's seed on them, so a night can be repeated.
function ollamaProxy(seed) {
  // Ollama on this machine, unless OLLAMA_HOST says otherwise (a URL, or host:port like Ollama itself accepts).
  const host = process.env.OLLAMA_HOST ?? '';
  const local = new URL('http://localhost:11434');
  if (host && !/^https?:/.test(host)) local.host = host;
  const upstream = /^https?:/.test(host) ? new URL(host).origin : local.origin;
  const relay = recoverToolCalls(realFetch);
  const server = http.createServer((req, res) => {
    const body = [];
    req.on('data', (d) => body.push(d));
    req.on('end', async () => {
      try {
        let text = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(body).toString();
        if (req.url === '/api/chat') {
          const chat = JSON.parse(text);
          text = JSON.stringify({ ...chat, options: { ...chat.options, temperature: 0, seed } });
        }
        const r = await relay(upstream + req.url, { method: req.method, headers: { 'content-type': 'application/json' }, body: text });
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
        res.end(Buffer.from(await r.arrayBuffer()));
      } catch (e) { res.writeHead(502); res.end(String(e.message)); }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}
// TIRION_BIN, else tirion on PATH, else where Tirion's installer puts it with --no-shell-update.
const tirionBin = () => process.env.TIRION_BIN
  ?? (sh('sh', ['-c', 'command -v tirion']).ok ? 'tirion' : path.join(process.env.HOME ?? '', '.local/bin/tirion'));

// ---- the crew: an Omega agent that tests, diagnoses and hands fixes to Tirion, inside the night's worktree ----

// read_file shows each line with its number and two spaces in front; a small model copies that into `find`, and then the
// text is not in the file. Strip the numbers before the search.
export const unnumber = (s) => String(s).replace(/(^|\n)[ \t]*\d{1,4}[ \t]{2}/g, '$1');
// Does this file parse? `node --check file.js` reports nothing for a file with `export` outside a type:module folder
// (Node 25), so the text goes in on stdin as a module instead.
export const parses = (file) => spawnSync(process.execPath, ['--check', '--input-type=module'],
  { input: fs.readFileSync(file), encoding: 'utf8' });

export function crewTools(makeTool, { wt: dir, post, openPr, fix, fixes = 0 }) {
  const wt = path.resolve(dir);
  let spent = fixes;
  const inside = (p) => {
    const full = path.resolve(wt, p);
    if (full !== wt && !full.startsWith(wt + path.sep)) throw new Error(`${p} is outside the worktree`);
    return full;
  };
  return [
    makeTool({
      name: 'run_tests', description: "Run the project's tests (node --test 'test/*.test.js'). Returns pass/fail and the output tail.",
      inputSchema: {}, execute: () => runTests(wt),
    }),
    makeTool({
      name: 'read_file', description: 'Read a file in the repository.', inputSchema: { path: 'string' },
      execute: ({ path: p }) => fs.readFileSync(inside(p), 'utf8'),
    }),
    makeTool({
      name: 'ask_tirion',
      description: 'Hand one fix to Tirion, the coding agent, which makes the edit. `path` is a file under app/, `find` the exact text '
        + 'to change (copied from the file, without line numbers), `replace` what it should become, `why` your diagnosis.',
      inputSchema: { path: 'string', find: 'string', replace: 'string', why: 'string' },
      execute: async (args) => {
        const full = inside(args.path);
        if (!full.startsWith(path.join(wt, 'app') + path.sep)) return { ok: false, error: "fixes go under app/; the tests are the ticket's" };
        const find = unnumber(args.find ?? '');
        const replace = unnumber(args.replace ?? '');
        // A "fix" that sends the same text back changes nothing and would waste one of the four; refuse it free of charge.
        if (!find.trim()) return { ok: false, error: 'find is empty; copy the exact text from read_file' };
        if (find === replace) return { ok: false, error: 'find and replace are the same text, so this changes nothing; find the real difference' };
        const before = fs.readFileSync(full, 'utf8');
        const n = before.split(find).length - 1;
        if (n !== 1) return { ok: false, error: `found ${n} occurrences of find in ${args.path}, need exactly 1 (copy it from read_file without the line numbers)` };
        if (spent >= MAX_FIXES) return { ok: false, error: `${MAX_FIXES} fixes on this ticket already; stop and report` };
        const out = await fix({ ...args, find, replace });
        // A change that leaves the file unable to parse turns every test red with no name to read. Undo it and say why.
        const check = parses(full);
        if (check.status !== 0) {
          fs.writeFileSync(full, before);
          return { ok: false, error: `that change left ${args.path} unable to parse, so it was undone: ${oneLine(check.stderr, 300)}` };
        }
        spent++;
        return out;
      },
    }),
    makeTool({
      name: 'post', description: 'Post a short status update to the team channel.', inputSchema: { text: 'string' },
      execute: async ({ text }) => { await post(text); return { posted: true }; },
    }),
    makeTool({
      name: 'open_pr', description: 'Commit the changes and open a draft pull request for the human to review in the morning.',
      inputSchema: { title: 'string', body: 'string' }, execute: ({ title, body }) => {
        // Nothing red reaches a human: the tool re-runs the tests itself and refuses while any fail.
        if (!runTests(wt).passed) throw new Error('tests fail; fix them and run_tests before open_pr');
        return openPr(title, body);
      },
    }),
  ];
}

export function runTests(wt) {
  const { NODE_TEST_CONTEXT, ...env } = process.env; // a nested test run must report on its own, not to a parent runner
  const r = sh(process.execPath, ['--test', 'test/*.test.js'], wt, env);
  const lines = r.out.split('\n').filter((l) => /^[✔✖ℹ]/.test(l));
  return { passed: r.ok, summary: [...new Set(lines)].slice(0, 24).join('\n') };
}

const CREW_INSTRUCTIONS = `You are the night crew. Tirion, the coding agent, has written a feature for the ticket; the ticket's
acceptance tests are in test/. You test and diagnose; Tirion makes every code change.
1. Run the tests. 2. If any fail, find the bug in the code under app/ and hand the fix to Tirion with ask_tirion: change
the fewest characters that make the failing tests pass. \`find\` is copied exactly from the file, without the number and
the two spaces at the start of each line, and \`replace\` is that text fixed, for example
{"path":"app/x.js","find":"if (a > b)","replace":"if (a >= b)","why":"the end of the range must be included"}. For a
bigger fix, \`find\` can be a whole function and \`replace\` the new one. Never send the same text back as \`replace\`: it
changes nothing. Do not undo your own earlier fix: if the tests still fail, the next fix must be a new change to a
new line. The ticket says what the code must do; the failing assertion says where it goes wrong.
If a file under app/ does not parse (a SyntaxError, or a test file that fails with no test name), fix that file first.
Then run the tests again; if they still fail, read the new failure and try again. If ask_tirion refuses a change, read
the file again and change a different line.
3. When the tests pass, post one short status line to the channel. 4. Open a draft PR. 5. Answer with one paragraph for
the morning report: what was wrong and what Tirion changed. Never change a test.`;

// What the crew starts with: the ticket, tonight's failing tests and the code under app/ with line numbers.
function briefing(ticket, wt, note = '') {
  const tests = runTests(wt);
  const numbered = (dir) => fs.existsSync(path.join(wt, dir)) ? fs.readdirSync(path.join(wt, dir)).filter((f) => f.endsWith('.js')).map((f) =>
    `${dir}/${f}:\n` + fs.readFileSync(path.join(wt, dir, f), 'utf8').split('\n').map((l, i) => `${String(i + 1).padStart(3)}  ${l}`).join('\n')) : [];
  return `${note}Ticket:\n${ticket}\n\nTests right now: ${tests.passed ? 'pass' : 'FAIL'}\n${tests.summary}\n${tests.passed ? '' : failures(wt)}${syntaxErrors(wt)}\n\n`
    + [...numbered('app'), ...numbered('test')].join('\n\n');
}
// A file that does not parse fails every test in it with no test name to read. Put the reason in the briefing, in words.
function syntaxErrors(wt) {
  const dir = path.join(wt, 'app');
  if (!fs.existsSync(dir)) return '';
  const bad = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => {
    const r = parses(path.join(dir, f));
    if (r.status === 0) return null;
    return `app/${f} does not parse:\n${r.stderr.split('\n').filter((l) => l.trim()).slice(0, 4).join('\n')}`;
  }).filter(Boolean);
  return bad.length ? `\n${bad.join('\n\n')}\n` : '';
}
// The assertion messages (expected and actual) of the failing tests, without stack traces.
function failures(wt) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const out = sh(process.execPath, ['--test', 'test/*.test.js'], wt, env).out;
  return out.slice(out.indexOf('failing tests:')).split('\n')
    .filter((l) => !/(^\s+at )|generatedMessage|code: '|operator: |diff: /.test(l) && !['{', '}'].includes(l.trim())).slice(0, 60).join('\n');
}

// Small local models (qwen2.5-coder) answer a tool call as bare JSON text, not inside the <tool_call> tags Ollama's
// template parses, so Ollama returns it as content with no tool_calls. This puts calls to offered tools where Ollama
// would have, so Omega's own Ollama provider runs them as real tool calls. Anything else passes through.
export function recoverToolCalls(fetchImpl) {
  return async (url, init) => {
    const res = await fetchImpl(url, init);
    if (!String(url).endsWith('/api/chat') || !res.ok) return res;
    const req = safeJson(init?.body) ?? {};
    const names = new Set((req.tools ?? []).map((t) => t.function?.name));
    if (names.size === 0) return res;
    const text = await res.text();
    const chunks = req.stream ? text.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [JSON.parse(text)];
    const done = chunks.at(-1);
    const calls = chunks.some((c) => c.message?.tool_calls?.length) ? null
      : bareCalls(chunks.map((c) => c.message?.content ?? '').join(''), names);
    const out = calls ? [{ ...done, message: { role: 'assistant', content: '', tool_calls: calls.map((f) => ({ function: f })) } }] : chunks;
    return new Response(req.stream ? out.map((c) => JSON.stringify(c)).join('\n') + '\n' : JSON.stringify(out[0]),
      { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
  };
}
// The whole reply as one call (often pretty-printed), one call per line (it often sends several at once), or prose
// with fenced JSON calls; null unless every call found is to a tool it was offered.
function bareCalls(content, names) {
  const text = content.replace(/```(?:json)?|<\/?tool_call>/g, '').trim();
  const asCall = (o) => {
    if (!o || !((o.arguments ?? {}) instanceof Object)) return null;
    // It sometimes names a file-writing tool it was trained on; Tirion's is write_file { path, content }.
    if (o.name === 'create_file' && !names.has('create_file') && names.has('write_file')) {
      const { contents, ...rest } = o.arguments ?? {};
      return { name: 'write_file', arguments: { ...rest, content: rest.content ?? contents } };
    }
    return names.has(o.name) ? { name: o.name, arguments: o.arguments ?? {} } : null;
  };
  const whole = asCall(safeJson(text));
  if (whole) return [whole];
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => asCall(safeJson(l)));
  if (lines.length > 0 && lines.every(Boolean)) return lines;
  const fenced = content.split('```json').slice(1).map((block) => asCall(safeJson(block.split('```')[0].trim())));
  return fenced.length > 0 && fenced.every(Boolean) ? fenced : null;
}

const plain = (r) => ({ content: r.content ?? '', toolResults: (r.toolResults ?? []).map(({ name, ok, content, error }) => ({ name, ok, content: content ?? null, error: error ?? null })) });
const okContent = (c) => (typeof c.content === 'string' ? safeJson(c.content) : c.content) ?? {};
export const handedOff = (toolResults) => toolResults.some((c) => c.name === 'open_pr' && c.ok);

// `step(name, fn)` saves each round (see journal); after a restart, finished rounds come back from disk, not the model.
export async function runCrew({ ticket, ticketId = 'NS-1', wt, post, openPr, fix, model = process.env.NIGHTSHIFT_MODEL ?? 'replay', seed = 7, step = (_, fn) => fn() }) {
  const toolResults = [];
  const agent = () => ({ name: 'Night crew', instructions: CREW_INSTRUCTIONS, providerDefaults: false, model: model === 'replay' ? REPLAY_MODEL : model,
    tools: crewTools(tool, { wt, post, openPr, fix: fix ?? ((a) => tirionFix(wt, a, seed)),
      fixes: toolResults.filter((c) => c.name === 'ask_tirion' && okContent(c).ok).length }) });
  if (model === 'replay') {
    const result = await step('crew', async () => {
      const testing = await import('@future-agi/omega-core/testing');
      const { recorded } = await import('./crew-replay.mjs');
      const exchanges = recorded(testing.replyExchange, REPLAY_MODEL, ticketId);
      return plain((await testing.withReplay({ exchanges }, () => runAgent(agent(), briefing(ticket, wt), { maxTurns: 16 }))).result);
    });
    return { mode: 'replay (recorded model replies; every tool, Tirion included, ran for real)', result };
  }
  // ollama: models use Ollama's native tool calling, a 16k context (its default cuts the prompt), temperature 0 and the
  // attempt's seed, with tool calls written as bare JSON put back where Ollama would have (recoverToolCalls).
  const providers = model.startsWith('ollama:') ? [createOllamaChatProvider({ id: model, model: model.slice('ollama:'.length),
    numCtx: 16384, keepAlive: '30m', think: thinking(), timeoutMs: 600000, options: { temperature: 0, seed }, fetch: recoverToolCalls(realFetch) })] : undefined;
  // A live model may stop early (an answer while tests still fail, or no open_pr). It gets up to four rounds, each
  // starting from the current failures and code; the fix cap carries over.
  let content = '';
  for (let round = 1; round <= 4 && !handedOff(toolResults); round++) {
    // The four fixes are spent and the tests are still red: more rounds can only post and read again, which is what ate
    // the shift on 2026-12-20. Stop here and let the report say so.
    if (toolResults.filter((c) => c.name === 'ask_tirion' && okContent(c).ok).length >= MAX_FIXES && !runTests(wt).passed) break;
    const r = await step(`crew-${round}`, async () => {
      const green = runTests(wt).passed;
      const next = green ? 'The tests pass now: post one status line, then call open_pr.'
        : 'Your last round ended with the tests still failing. Read the failures below and hand Tirion the next smallest fix.';
      const note = round === 1 ? '' : `Round ${round}. ${next}\n\n`;
      try {
        return plain(await runAgent(agent(), briefing(ticket, wt, note), { maxTurns: 16, ...(providers && { providers }) }));
      } catch (e) { // a reply nothing can turn into a call ends the round; the next one starts over from the code as it is
        return { ...plain(e.result ?? {}), content: `Round ${round} stopped early: ${e.message}` };
      }
    });
    toolResults.push(...r.toolResults);
    content = r.content;
  }
  const how = providers ? ` (native tool calls, temperature 0, seed ${seed}, 16k context)` : '';
  return { mode: model + how + ', up to 4 rounds', result: { content, toolResults } };
}

// ---- the journal: every step of the shift, saved with Omega's durable task journal ----

export function journal(dir, runId, say) {
  const store = new FileOmegaDurableTaskJournalStore(path.join(dir, 'journal.jsonl'));
  return async (task, stepId, fn) => {
    const base = { taskId: task, epochId: runId, stepId, idempotencyKey: `${runId}:${task}:${stepId}`, stepKind: 'activity' };
    const before = await store.get(base.idempotencyKey);
    if (before?.status === 'succeeded') { say(`${task} ${stepId}: finished before the restart, not redone`); return before.result; }
    say(`${task} ${stepId}: ${before ? 'was cut off by the restart, running it again' : 'start'}`);
    await store.save({ ...base, status: 'started' });
    let result;
    try { result = (await fn()) ?? null; } catch (e) {
      await store.save({ ...base, status: 'failed', error: e.message });
      say(`${task} ${stepId}: failed: ${e.message}`);
      throw e;
    }
    await store.save({ ...base, status: 'succeeded', result: JSON.parse(JSON.stringify(result)) });
    say(`${task} ${stepId}: done` + (result?.summary ? ` (${result.summary})` : ''));
    if (process.env.NIGHTSHIFT_CRASH_AFTER === stepId) process.kill(process.pid, 'SIGKILL'); // the pull-the-plug test
    return result;
  };
}

// ---- the morning reports ----

const plural = (n, word, suffix = 's') => `${n} ${word}${n === 1 ? '' : suffix}`;
const oneLine = (v, max = 160) => {
  const s = (typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
};
const fixesOf = (crew) => crew.result.toolResults.filter((c) => c.name === 'ask_tirion').map(okContent).filter((c) => c.ok);

export function morningReport({ ticketId, attempt = 1, date, channelId, built, crew, tests, pr, messages, minutes }) {
  const calls = crew.result.toolResults.map((c) => `| ${c.name} | ${c.ok ? 'ok' : 'error'} | ${oneLine(c.ok ? c.content : c.error ?? c.content)} |`);
  const fixes = fixesOf(crew);
  const byTirion = fixes.filter((f) => f.by === 'Tirion').length;
  const title = attempt > 1 ? `${ticketId}, night of ${date}, attempt ${attempt}` : `${ticketId}, night of ${date}`;
  const decision = tests.passed && pr.url ? 'review and merge ' + pr.url + ', or leave it.' : 'nothing to merge; see below.';
  const fixRow = fixes.length === 0 ? 'none asked for'
    : `${fixes.length} diagnosed by the crew; ${byTirion} made by Tirion, ${fixes.length - byTirion} applied by the crew because Tirion changed nothing`;
  const asked = fixes.map((f, i) => `${i + 1}. \`${f.path}\`: ${oneLine(f.why, 200)}\n   \`${oneLine(f.change, 200)}\` (made by ${f.by}; ${oneLine(f.tirion, 120)})`);
  const askedSection = fixes.length ? '\n## What the crew asked Tirion to change\n' + asked.join('\n') + '\n' : '';
  const channel = messages.map((m) => `- **${m.sender.label}**: ${oneLine(m.parts.map((p) => p.text).join(' '), 300)}`);
  return `# Morning report: ${title}

**Decision needed:** ${decision}

| | |
|---|---|
| Tests | ${tests.passed ? 'pass' : 'FAIL'} (\`node --test 'test/*.test.js'\`) |
| Pull request | ${pr.url ?? pr.note} |
| Builder | ${built.who} |
| Fixes | ${fixRow} |
| Crew model | ${crew.mode} |
| Time | ${minutes ?? '?'} min |
| Channel | tacitme e2e channel \`${channelId}\` |
${askedSection}
## Crew summary
_The crew's own words. The table above and the tool calls below are what really happened._

${crew.result.content || '_(the crew said nothing at the end)_'}

## What the crew did
| Tool | Result | Detail |
|---|---|---|
${calls.join('\n')}

## Channel log
${channel.join('\n')}

## Final test output
\`\`\`
${tests.summary}
\`\`\`
`;
}

// The one page Kulchandra reads with his coffee: every ticket of the shift, what happened, what went wrong.
export function shiftReport(run, now = new Date()) {
  const rows = Object.entries(run.tickets);
  const count = (s) => rows.filter(([, t]) => t.status === s).length;
  const prs = count('pr');
  const green = prs + count('ready'); // ready: green and handed to open_pr on a dry night, which opens no PR
  const hours = ((now - Date.parse(run.startedAt)) / 3_600_000).toFixed(1);
  const wrong = rows.filter(([, t]) => t.status !== 'pr' && t.status !== 'ready');
  const fog = rows.length - green;
  let weather = `mostly clear, ${plural(fog, 'patch', 'es')} of fog`;
  if (fog === 0) weather = 'clear skies: every ticket ended green';
  else if (green === 0) weather = 'heavy fog: nothing ended green, details below';
  let decision = green ? 'nothing to merge: a dry run opens no PRs.' : 'nothing to merge.';
  if (prs) decision = `review ${plural(prs, 'draft PR')} (all green, base \`${run.base}\`); merge the ones you like.`;
  const table = rows.map(([id, t]) => {
    const report = t.report ? `[${path.basename(t.report)}](${path.basename(t.report)})` : '-';
    return `| ${id} | ${t.status} | ${t.attempts} | ${t.fixes ?? '-'} | ${t.pr ?? '-'} | ${report} |`;
  });
  return `# Night Shift report: ${run.id}

> Overnight forecast: ${weather}.

**Decision needed:** ${decision}

| | |
|---|---|
| Shift | ${run.startedAt} to ${run.finishedAt ?? `still running (${hours} h so far)`}${run.hours ? `, planned ${run.hours} h` : ''} |
| Tickets | ${rows.length}: ${prs} with a green PR, ${count('ready')} green on a dry run, ${count('no-pr')} not green, ${count('error')} hit an error, ${count('queued') + count('working')} not finished |
| Restarts | ${run.restarts ?? 0} (each resumed from its last saved step) |
| Crew model | ${run.model} |
| Tirion model | ${tirionModel(run.tirionModel ?? run.model).TIRION_BUILD_BASE_MODEL ?? "Tirion's own provider"} |
| Channel | tacitme e2e channel \`${run.channelId ?? 'not opened'}\` |
| Log | \`runs/night-shift.log\` (a timestamped line for every step) |

| Ticket | Outcome | Attempts | Fixes (Tirion / fallback) | PR | Report |
|---|---|---|---|---|---|
${table.join('\n')}

## What went wrong
${wrong.length === 0 ? 'Nothing. Every ticket ended green. (Check the PRs anyway: green tests are not a code review.)'
    : wrong.map(([id, t]) => `- **${id}** (${t.status}): ${t.note ?? t.error ?? 'not reached before the shift ended'}`).join('\n')}

## What the crew said
${rows.filter(([, t]) => t.said).map(([id, t]) => `- **${id}**: ${oneLine(t.said, 400)}`).join('\n') || '_Nothing yet._'}
`;
}

// ---- one ticket: every step saved, so a restart picks up where it stopped ----

async function runTicket({ run, room, step: save, say }, id, attempt) {
  const task = `${id}/a${attempt}`;
  const step = (name, fn) => save(task, name, fn);
  const ticket = fs.readFileSync(path.join(ROOT, 'demo', id, 'ticket.md'), 'utf8');
  const seed = 6 + attempt; // a new seed for each attempt, so a retry is a new try
  const started = Date.now();
  await step('post-ticket', async () => { await room.pm.send(`Ticket ${id}, attempt ${attempt}, base ${run.base}. Tirion builds, then the crew.\n\n${ticket}`); });
  const { branch, wt } = await step('worktree', () => {
    const b = `night/${id}-${run.id}-a${attempt}`;
    const w = path.join(ROOT, '.night', run.id, `${id}-a${attempt}`);
    if (fs.existsSync(w)) sh('git', ['worktree', 'remove', '--force', w], ROOT);
    git(ROOT, 'worktree', 'add', '-q', '-B', b, w, run.base);
    return { branch: b, wt: w, summary: b };
  });
  if (!fs.existsSync(wt)) git(ROOT, 'worktree', 'add', '-q', wt, branch);
  const built = await step('build', async () => {
    sh('git', ['reset', '-q', '--hard'], wt); // a build cut off by a restart starts over from the last commit
    sh('git', ['clean', '-qfd'], wt);
    const b = await build(id, wt, ticket, seed);
    await room.builder.send(`Built ${id}: ${b.files.join(', ') || 'no changes'}. Builder: ${b.who}. Over to the crew.`);
    return { ...b, summary: b.who };
  });
  const openPr = (title, body) => openPullRequest({ wt, branch, base: run.base, id, dry: run.dry, title, body });
  const crew = await runCrew({ ticket, ticketId: id, wt, seed, step, model: run.model, post: (t) => room.crew.send(`${id}: ${t}`), openPr });
  return step('report', async () => {
    const tests = runTests(wt);
    const prCall = crew.result.toolResults.find((c) => c.name === 'open_pr' && c.ok);
    const pr = { url: prCall ? okContent(prCall).url ?? null : null, note: prCall ? okContent(prCall).note ?? 'open_pr gave no URL' : 'no PR opened' };
    const messages = await messagesFor(room, task);
    const date = run.startedAt.slice(0, 10);
    const file = path.join(ROOT, 'reports', `${id}-${run.id}` + (attempt > 1 ? `-a${attempt}` : '') + '.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, morningReport({ ticketId: id, attempt, date, channelId: room.channelId, built, crew, tests, pr, messages, minutes: Math.round((Date.now() - started) / 60_000) }));
    const fixes = fixesOf(crew);
    await room.pm.send(`Morning report for ${id}: tests ${tests.passed ? 'pass' : 'FAIL'}, ${pr.url ?? pr.note}.`);
    let status = tests.passed && prCall ? 'ready' : 'no-pr';
    if (pr.url) status = 'pr';
    const firstFailure = tests.summary.split('\n').find((l) => l.startsWith('✖')) ?? '';
    return { status, pr: pr.url, report: path.relative(ROOT, file), said: crew.result.content, summary: `${status}, ${pr.url ?? pr.note}`,
      fixes: `${fixes.filter((f) => f.by === 'Tirion').length} / ${fixes.filter((f) => f.by !== 'Tirion').length}`,
      took: Date.now() - started,
      note: tests.passed ? null : `tests still fail after ${plural(fixes.length, 'fix', 'es')}: ${oneLine(firstFailure)}` };
  });
}
// The channel messages of one ticket attempt: from the PM's post of it to the next ticket.
async function messagesFor(room, task) {
  while ((await room.pm.receive({ wait: 2 })).length > 0); // saves the builder's and crew's posts to the PM's vault
  const all = (await room.pm.history()).sort((a, b) => a.seq - b.seq);
  const text = (m) => m.parts.map((p) => p.text).join(' ');
  const [id, a] = task.split('/a');
  const start = all.findLastIndex((m) => text(m).startsWith(`Ticket ${id}, attempt ${a},`));
  const end = all.findIndex((m, i) => i > start && text(m).startsWith('Ticket '));
  if (start < 0) return [];
  return end < 0 ? all.slice(start) : all.slice(start, end);
}
// Commits, pushes and opens a draft PR. Safe to repeat after a restart: an existing PR for the branch is reused.
function openPullRequest({ wt, branch, base, id, dry, title, body }) {
  git(wt, 'add', '-A');
  if (sh('git', ['diff', '--cached', '--quiet'], wt).status === 1) git(wt, 'commit', '-q', '-m', `${id}: night crew fix\n\n${title}`);
  if (dry) return { opened: false, note: 'dry run: no PR opened' };
  git(wt, 'push', '-q', '-u', 'origin', branch);
  const existing = sh('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'url', '-q', '.[0].url'], wt).out.trim();
  if (existing) return { opened: true, url: existing };
  const r = sh('gh', ['pr', 'create', '--draft', '--base', base, '--head', branch, '--title', title,
    '--body', `${body}\n\nOpened by the Night Shift crew (Omega); the code changes are Tirion's. Nothing merges without a human.`], wt);
  if (!r.ok) throw new Error(`gh pr create: ${r.out.trim()}`);
  return { opened: true, url: r.out.trim().split('\n').pop() };
}

// ---- the shift ----

const demoTickets = () => fs.readdirSync(path.join(ROOT, 'demo')).filter((d) => fs.existsSync(path.join(ROOT, 'demo', d, 'ticket.md')))
  .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
const runDirs = () => (fs.existsSync(RUNS) ? fs.readdirSync(RUNS).filter((d) => fs.existsSync(path.join(RUNS, d, 'state.json'))).sort() : []);

function newRun(argv, value) {
  const hours = value('--shift') === undefined ? undefined : Number(value('--shift'));
  const ids = argv.filter((a, i) => !a.startsWith('--') && !['--shift', '--base'].includes(argv[i - 1]));
  const id = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-'); // 20261219-1530
  let tickets = hours ? demoTickets() : ['NS-1'];
  if (ids.length) tickets = ids;
  return {
    id, hours, dry: argv.includes('--dry'), startedAt: new Date().toISOString(),
    deadline: hours ? new Date(Date.now() + hours * 3_600_000).toISOString() : null,
    model: process.env.NIGHTSHIFT_MODEL ?? 'replay', tirionModel: process.env.NIGHTSHIFT_TIRION_MODEL ?? null,
    from: value('--base') ?? (hours ? 'main' : git(ROOT, 'rev-parse', '--abbrev-ref', 'HEAD')),
    attempts: Number(process.env.NIGHTSHIFT_ATTEMPTS ?? (hours ? 3 : 1)), restarts: 0,
    tickets: Object.fromEntries(tickets.map((t) => [t, { status: 'queued', attempts: 0 }])),
  };
}

// The shift to work on: the last one that did not finish (it was killed; it resumes), or a new one.
function openRun(argv) {
  const value = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
  fs.mkdirSync(RUNS, { recursive: true });
  const unfinished = argv.includes('--new') ? undefined
    : runDirs().map((d) => JSON.parse(fs.readFileSync(path.join(RUNS, d, 'state.json'), 'utf8'))).findLast((r) => !r.finishedAt);
  const run = unfinished ?? newRun(argv, value);
  const dir = path.join(RUNS, run.id);
  fs.mkdirSync(dir, { recursive: true });
  const say = (s) => {
    const line = `${new Date().toISOString()} ${run.id} ${s}`;
    console.log(line);
    fs.appendFileSync(path.join(RUNS, 'night-shift.log'), line + '\n');
  };
  const saveState = () => {
    writeJson(path.join(dir, 'state.json'), run);
    fs.mkdirSync(path.join(ROOT, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'reports', `shift-${run.id}.md`), shiftReport(run));
  };
  if (unfinished) {
    run.restarts = (run.restarts ?? 0) + 1;
    process.env.NIGHTSHIFT_MODEL = run.model; // a resumed shift keeps the models it started with
    if (run.tirionModel) process.env.NIGHTSHIFT_TIRION_MODEL = run.tirionModel;
    say(`resuming after a restart (restart ${run.restarts}); finished steps come from runs/${run.id}/journal.jsonl`);
  } else {
    const what = run.hours ? run.hours + ' h shift' : 'night';
    say(`new ${what}: ${Object.keys(run.tickets).join(', ')}; crew ${run.model}` + (run.dry ? '; dry run' : ''));
  }
  saveState();
  return { run, dir, say, saveState };
}

async function main(argv) {
  const { run, dir, say, saveState } = openRun(argv);
  const step = journal(dir, run.id, say);
  run.base = await step('shift', 'base', () => {
    if (!run.hours) return run.from;
    // A shift's PRs go to a branch of their own, cut from main, so main only changes when a human merges.
    const b = `shift/${run.id}`;
    git(ROOT, 'branch', '-f', b, run.from);
    if (!run.dry) git(ROOT, 'push', '-q', 'origin', b);
    return b;
  });
  say(`opening the channel (${process.env.NIGHTSHIFT_CHANNEL === 'local' ? 'local file' : TACIT})`);
  const room = await openRoom(run, dir);
  if (!run.channelId) {
    run.channelId = room.channelId;
    await room.pm.send(`Night shift ${run.id} starts: ${Object.keys(run.tickets).join(', ')}. Builder: Tirion. Crew: Omega. Kulchandra approves in the morning.`);
  }
  saveState();
  say(`channel ${room.channelId}: PM, builder and crew are in`);
  await work({ run, room, step, say }, saveState);
  run.finishedAt = new Date().toISOString();
  saveState();
  const prs = Object.values(run.tickets).filter((t) => t.pr);
  await room.pm.send(`Shift ${run.id} over: ${prs.length} of ${Object.keys(run.tickets).length} tickets have a green draft PR. Report: reports/shift-${run.id}.md. Waiting for Kulchandra.`);
  say(`shift over; report reports/shift-${run.id}.md`);
}
// Tickets one at a time until the queue is empty (one night) or the shift's hours are up (a shift retries failed
// tickets with a new seed, and patrols while the queue is empty).
async function work(ctx, saveState) {
  const { run, say } = ctx;
  const retry = (t) => ['no-pr', 'error'].includes(t.status) && t.attempts < run.attempts;
  // How long one attempt has been taking, so a retry only starts when the shift has time to finish it.
  const took = Object.values(run.tickets).map((t) => t.took).filter((n) => typeof n === 'number' && n > 0);
  const oneAttempt = took.length ? took.reduce((a, b) => a + b, 0) / took.length : 0;
  const timeForRetry = () => !run.deadline || Date.now() + oneAttempt < Date.parse(run.deadline);
  // Every queued ticket gets its first try before any failed ticket gets another one: on 2026-12-20 the retries of
  // NS-1, NS-3 and NS-5 used the whole night and NS-6 and NS-7 were never reached.
  const next = () => Object.entries(run.tickets).find(([, t]) => t.status === 'working' || t.status === 'queued')
    ?? (timeForRetry() ? Object.entries(run.tickets).find(([, t]) => retry(t)) : undefined);
  const late = () => run.deadline && Date.now() > Date.parse(run.deadline);
  for (let found = next(); !late() && (found || run.hours); found = next()) {
    if (!found) { await patrol(ctx, saveState); continue; }
    const [id, t] = found;
    if (t.status !== 'working') Object.assign(t, { status: 'working', attempts: t.attempts + 1, error: null });
    saveState();
    try {
      Object.assign(t, await runTicket(ctx, id, t.attempts));
    } catch (e) {
      Object.assign(t, { status: 'error', error: oneLine(e.message, 300) });
      say(`${id}/a${t.attempts}: error: ${e.message}`);
    }
    saveState();
  }
}
// The queue is empty and the shift is not over: every 15 minutes, look for new tickets in demo/ and re-run the tests of
// every PR branch (anything that went red since is noted in the report).
async function patrol({ run, say }, saveState) {
  for (const id of demoTickets()) if (!run.tickets[id]) { run.tickets[id] = { status: 'queued', attempts: 0 }; say(`new ticket in the queue: ${id}`); }
  const checks = Object.entries(run.tickets).filter(([, t]) => t.pr || t.status === 'ready').map(([id, t]) => {
    const wt = path.join(ROOT, '.night', run.id, `${id}-a${t.attempts}`);
    const ok = fs.existsSync(wt) && runTests(wt).passed;
    if (!ok) t.note = `went red on patrol at ${new Date().toISOString()}`;
    return `${id} ${ok ? 'green' : 'RED'}`;
  });
  say(`patrol: queue empty; ${checks.join(', ') || 'no PRs yet'}; ${Math.max(0, Math.round((Date.parse(run.deadline) - Date.now()) / 60_000))} min of the shift left`);
  saveState();
  await new Promise((r) => setTimeout(r, Math.max(1000, Math.min(15 * 60_000, Date.parse(run.deadline) - Date.now()))));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(`[night] failed: ${e.message}`); process.exitCode = 1; });
}

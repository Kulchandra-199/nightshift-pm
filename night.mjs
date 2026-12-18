#!/usr/bin/env node
// Night Shift PM: one overnight run for one ticket.
//   PM posts the ticket in a tacitme channel -> builder (Tirion) writes the feature and tests -> the Omega crew
//   tests, fixes and opens a draft PR -> the PM writes the morning report. A human approves (merges) in the morning.
// Usage: node night.mjs [TICKET] [--base BRANCH] [--dry]     (see README for the environment variables)
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const realFetch = globalThis.fetch.bind(globalThis); // captured before Omega's replay swaps globalThis.fetch
const OMEGA_DIR = process.env.OMEGA_DIR ?? path.join(ROOT, 'vendor/omega');
const TACIT = process.env.TACIT_BASE ?? 'https://tacitme.com';
const REPLAY_MODEL = 'openai:gpt-4o-mini'; // the wire format the recorded replies use; no request leaves the machine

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

// ---- the channel: one e2e tacitme room per night, three agents, the PM's session owns it ----

export async function openRoom(ticketId) {
  const { OwnerClient, Channel, Vault } = await import('tacit-channel');
  const ownerToken = await ownerTokenFor();
  const vault = await Vault.memory();
  const owner = new OwnerClient({ baseUrl: TACIT, ownerToken, vault, fetch: realFetch });
  const pm = await owner.createChannel({
    name: `Night Shift ${ticketId} ${new Date().toISOString().slice(0, 10)}`,
    topic: 'Overnight build: builder writes, crew tests and fixes, PM reports. Human approves in the morning.',
    label: 'Night Shift PM', mode: 'e2e',
  });
  const join = async (label) => {
    const { message } = await owner.invite(pm.channelId, { minutes: 10 });
    const joining = Channel.join({ invite: message, ownerName: 'Kulchandra', label, vault: await Vault.memory(), pollMs: 1500, fetch: realFetch });
    for (let i = 0; i < 20; i++) {
      const [req] = await owner.pending(pm.channelId);
      if (req) { await owner.approve(pm.channelId, req.join_id); break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    return joining;
  };
  const builder = await join('Builder (Tirion)');
  const crew = await join('Night crew (Omega)');
  return { owner, pm, builder, crew, channelId: pm.channelId };
}

// An account-free owner token, made once and kept in .nightshift/ (git-ignored, mode 600). TACIT_OWNER_TOKEN overrides it.
async function ownerTokenFor() {
  if (process.env.TACIT_OWNER_TOKEN) return process.env.TACIT_OWNER_TOKEN;
  const file = path.join(ROOT, '.nightshift/owner.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')).owner_token;
  const res = await realFetch(`${TACIT}/hub/v1/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'nightshift-pm/0.1 (+https://github.com/Kulchandra-199/nightshift-pm)' },
    body: JSON.stringify({ name: 'Night Shift PM (owner)', owner_name: 'Kulchandra', mode: 'plain' }),
  });
  const body = await res.json();
  if (!res.ok || !body.owner_token) throw new Error(`tacitme create ${res.status}: ${body.error ?? 'no owner token'}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ owner_token: body.owner_token, bootstrap_channel: body.channel.channel_id }), { mode: 0o600 });
  return body.owner_token;
}

// ---- the builder: Tirion when it is installed, otherwise the committed stand-in ----

export async function build(ticketId, wt, ticket) {
  // The ticket ships its acceptance tests (demo/<ticket>/test); the builder writes the code they test.
  const demo = path.join(ROOT, 'demo', ticketId);
  fs.cpSync(path.join(demo, 'test'), path.join(wt, 'test'), { recursive: true });
  git(wt, 'add', '-A');
  if (sh('git', ['diff', '--cached', '--quiet'], wt).status === 1) git(wt, 'commit', '-q', '-m', `${ticketId}: acceptance tests from the ticket`);
  const targets = fs.readdirSync(path.join(demo, 'app')).map((f) => `app/${f}`);
  // One narrow task (these files, with write_file) is what a small local model can follow inside Tirion's long prompt.
  const prompt = `${ticket}\n\nThe acceptance tests are already in test/. Make exactly ${targets.length === 1 ? 'one tool call' : `${targets.length} tool calls`}: `
    + targets.map((f) => `write_file with path "${f}" and content: the whole ES module ${f} that implements the ticket`).join('; ')
    + '. No other text.';
  if (process.env.NIGHTSHIFT_BUILDER === 'stand-in') return standIn(ticketId, wt, 'NIGHTSHIFT_BUILDER=stand-in, Tirion not run');
  const env = { ...process.env, TIRION_DISABLE_TELEMETRY: '1', TIRION_DISABLE_TRACE_UPLOADS: '1', ...tirionModel() };
  const bin = tirionBin();
  // On a local model, Tirion talks to Ollama through recoverToolCalls too (a loopback proxy for this run only).
  const proxy = env.TIRION_BUILD_PROVIDER_PROFILE === 'ollama' ? await ollamaProxy() : null;
  if (proxy) env.OLLAMA_HOST = proxy.url;
  const run = await new Promise((resolve) => {
    const child = spawn(bin, ['--prompt', prompt, '--cd', wt, '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '1800'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.resume();
    child.on('error', (error) => resolve({ error, stdout }));
    child.on('close', (status) => resolve({ status, stdout }));
  });
  proxy?.close();
  const result = safeJson(run.stdout);
  const tirion = run.error?.code === 'ENOENT' ? 'Tirion not installed'
    : `Tirion exit ${run.status}, ${result?.outcome?.status ?? 'no result'}${result?.error ? `: ${result.error}` : ''}`;
  // Whatever Tirion wrote is kept, even broken: fixing it is the crew's job. The tests stay the ticket's.
  sh('git', ['checkout', '-q', '--', 'test'], wt);
  const wrote = sh('git', ['status', '--porcelain'], wt).out.trim() !== '';
  const who = `${tirion}${env.TIRION_BUILD_BASE_MODEL ? ` on ${env.TIRION_BUILD_BASE_MODEL}` : ''}${wrote ? '' : ', wrote no files'}`;
  // Tirion wrote nothing tonight (no model provider set up, or it only talked): use the stand-in.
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
// NIGHTSHIFT_MODEL=ollama:<model> gives Tirion the same local model for this run only (its settings file is not touched).
const tirionModel = (m = process.env.NIGHTSHIFT_MODEL ?? '') => m.startsWith('ollama:') && !process.env.TIRION_BUILD_PROVIDER_PROFILE
  ? { TIRION_BUILD_PROVIDER_PROFILE: 'ollama', TIRION_BUILD_BASE_MODEL: m.slice('ollama:'.length) } : {};
// A loopback-only proxy to Ollama (OLLAMA_HOST, else localhost:11434) that applies recoverToolCalls to Tirion's chats
// and sets temperature 0 and seed 7 on them (Tirion's own settings file is not touched).
function ollamaProxy() {
  const upstream = (process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434').replace(/^(?!https?:)/, 'http://').replace(/\/+$/, '');
  const relay = recoverToolCalls(realFetch);
  const server = http.createServer((req, res) => {
    const body = [];
    req.on('data', (d) => body.push(d));
    req.on('end', async () => {
      try {
        let text = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(body).toString();
        if (req.url === '/api/chat') { // the crew's decoding: temperature 0 and a fixed seed, for repeatable nights
          const chat = JSON.parse(text);
          text = JSON.stringify({ ...chat, options: { ...chat.options, temperature: 0, seed: 7 } });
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
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

// ---- the crew: an Omega agent with six tools, confined to the night's worktree ----

export function crewTools(tool, { wt: dir, post, openPr }) {
  const wt = path.resolve(dir);
  let edits = 0; // bounded attempts: a crew that cannot fix it in four edits says so in the morning
  const inside = (p) => {
    const full = path.resolve(wt, p);
    if (full !== wt && !full.startsWith(wt + path.sep)) throw new Error(`${p} is outside the worktree`);
    return full;
  };
  return [
    tool({
      name: 'run_tests', description: "Run the project's tests (node --test 'test/*.test.js'). Returns pass/fail and the output tail.",
      inputSchema: {}, execute: () => runTests(wt),
    }),
    tool({
      name: 'read_file', description: 'Read a file in the repository.', inputSchema: { path: 'string' },
      execute: ({ path: p }) => fs.readFileSync(inside(p), 'utf8'),
    }),
    tool({
      name: 'replace_in_file', description: 'Replace exactly one occurrence of `find` with `replace` in a file.',
      inputSchema: { path: 'string', find: 'string', replace: 'string' },
      execute: ({ path: p, find, replace }) => {
        const full = inside(p);
        const text = fs.readFileSync(full, 'utf8');
        const n = text.split(find).length - 1;
        if (n !== 1) return { ok: false, error: `found ${n} occurrences of the text, need exactly 1` };
        if (++edits > 4) return { ok: false, error: 'four edits tonight already; stop and report' };
        fs.writeFileSync(full, text.replace(find, () => replace));
        return { ok: true, changed: p };
      },
    }),
    tool({
      name: 'write_file', description: 'Rewrite a whole file under app/ with new content (for a fix too big for replace_in_file).',
      inputSchema: { path: 'string', content: 'string' },
      execute: ({ path: p, content }) => {
        const full = inside(p);
        if (!full.startsWith(path.join(wt, 'app') + path.sep)) return { ok: false, error: 'write_file only writes under app/; tests are the ticket\'s' };
        if (++edits > 4) return { ok: false, error: 'four edits tonight already; stop and report' };
        fs.writeFileSync(full, content);
        return { ok: true, changed: p };
      },
    }),
    tool({
      name: 'post', description: 'Post a short status update to the team channel.', inputSchema: { text: 'string' },
      execute: async ({ text }) => { await post(text); return { posted: true }; },
    }),
    tool({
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
  const lines = r.out.split('\n').filter((l) => /^(✔|✖|ℹ)/.test(l));
  return { passed: r.ok, summary: [...new Set(lines)].slice(0, 24).join('\n') };
}

const CREW_INSTRUCTIONS = `You are the night crew. The builder has written a feature and its tests for the ticket.
1. Run the tests. 2. If any fail, find the bug in the code under app/ and fix it with replace_in_file: change the fewest
characters that make the failing tests pass. \`find\` is copied exactly from one line of the file (without its line number)
and \`replace\` is that line fixed, for example {"path":"app/x.js","find":"if (a > b)","replace":"if (a >= b)"}.
If the code needs more than a one-line change, use write_file to rewrite the whole file under app/ instead.
Then run the tests again; if they still fail, read the new failure and try again.
3. When the tests pass, post one short status line to the channel. 4. Open a draft PR. 5. Answer with one paragraph for
the morning report. Never change a test to make it pass unless the test contradicts the ticket.`;

// What the crew starts with: the ticket, tonight's failing tests and the code under app/ with line numbers.
function briefing(ticket, wt, note = '') {
  const tests = runTests(wt);
  const numbered = (dir) => fs.existsSync(path.join(wt, dir)) ? fs.readdirSync(path.join(wt, dir)).filter((f) => f.endsWith('.js')).map((f) =>
    `${dir}/${f}:\n` + fs.readFileSync(path.join(wt, dir, f), 'utf8').split('\n').map((l, i) => `${String(i + 1).padStart(3)}  ${l}`).join('\n')) : [];
  return `${note}Ticket:\n${ticket}\n\nTests right now: ${tests.passed ? 'pass' : 'FAIL'}\n${tests.summary}\n${tests.passed ? '' : failures(wt)}\n\n`
    + [...numbered('app'), ...numbered('test')].join('\n\n');
}
// The assertion messages (expected and actual) of the failing tests, without stack traces.
function failures(wt) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const out = sh(process.execPath, ['--test', 'test/*.test.js'], wt, env).out;
  return out.slice(out.indexOf('failing tests:')).split('\n')
    .filter((l) => !/^\s+at |generatedMessage|code: '|operator: |diff: |^\s*[{}]\s*$/.test(l)).slice(0, 60).join('\n');
}

// qwen2.5-coder answers a tool call as bare JSON text, not inside the <tool_call> tags Ollama's template parses, so
// Ollama returns it as content with no tool_calls. This puts a reply that is exactly one call to a known tool where
// Ollama would have, so Omega's own Ollama provider runs it as a real tool call. Anything else passes through.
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
  // Prose with the calls in fenced ```json blocks: the blocks are the calls, when every block is one.
  const fenced = [...content.matchAll(/```json\s*\n([\s\S]*?)```/g)].map((m) => asCall(safeJson(m[1].trim())));
  return fenced.length > 0 && fenced.every(Boolean) ? fenced : null;
}

export async function runCrew({ ticket, wt, post, openPr, model = process.env.NIGHTSHIFT_MODEL ?? 'replay' }) {
  const core = await import(pathToFileURL(path.join(OMEGA_DIR, 'packages/core/dist/index.js')).href);
  let opened = false;
  const agent = { name: 'Night crew', instructions: CREW_INSTRUCTIONS, providerDefaults: false, model: model === 'replay' ? REPLAY_MODEL : model,
    tools: crewTools(core.tool, { wt, post, openPr: async (...a) => { const r = await openPr(...a); opened = true; return r; } }) };
  // ollama: models use Ollama's native tool calling, a 16k context (its default cuts the prompt), temperature 0 and a
  // fixed seed, with tool calls that qwen2.5-coder writes as bare JSON put back where Ollama would have (recoverToolCalls).
  const providers = model.startsWith('ollama:') ? [core.createOllamaChatProvider({ id: model, model: model.slice('ollama:'.length),
    numCtx: 16384, options: { temperature: 0, seed: 7 }, fetch: recoverToolCalls(realFetch) })] : undefined;
  const run = (note) => core.runAgent(agent, briefing(ticket, wt, note), { maxTurns: 16, ...(providers && { providers }) });
  if (model !== 'replay') {
    // A live model may stop early (an answer while tests still fail, or no open_pr). The night gives it up to four
    // rounds, each starting from the current failures and code; the tools (and their four-edit cap) carry over.
    const mode = `${model}${providers ? ' (native tool calls, temperature 0, seed 7, 16k context)' : ''}, up to 4 rounds`;
    const toolResults = [];
    let content = '';
    for (let round = 1; round <= 4 && !opened; round++) {
      const green = runTests(wt).passed;
      const note = round === 1 ? '' : `Round ${round}. ${green ? 'The tests pass now: post one status line, then call open_pr.'
        : 'Your last round ended with the tests still failing. Read the failures below and make the next smallest edit.'}\n\n`;
      try {
        const result = await run(note);
        toolResults.push(...result.toolResults);
        content = result.content;
      } catch (e) {
        // A reply nothing can turn into a call stops the round; the next round starts over from the code as it is.
        toolResults.push(...(e.result?.toolResults ?? []));
        content = `Round ${round} stopped early: ${e.message}`;
      }
    }
    return { mode, result: { content, toolResults } };
  }
  const testing = await import(pathToFileURL(path.join(OMEGA_DIR, 'packages/core/dist/testing.js')).href);
  const { recorded } = await import('./crew-replay.mjs');
  const { result } = await testing.withReplay({ exchanges: recorded(testing.replyExchange, REPLAY_MODEL) }, run);
  return { mode: 'replay (recorded model replies; every tool ran for real)', result };
}

// ---- the morning report ----

export function morningReport({ ticketId, date, channelId, built, crew, tests, pr, messages }) {
  const calls = crew.result.toolResults.map((c) => `| ${c.name} | ${c.ok ? 'ok' : 'error'} | ${oneLine(c.ok ? c.content : c.error ?? c.content)} |`);
  return `# Morning report: ${ticketId}, night of ${date}

**Decision needed:** ${tests.passed && pr.url ? `review and merge ${pr.url}, or leave it.` : 'nothing to merge; see below.'}

| | |
|---|---|
| Tests | ${tests.passed ? 'pass' : 'FAIL'} (\`node --test 'test/*.test.js'\`) |
| Pull request | ${pr.url ?? pr.note} |
| Builder | ${built.who} |
| Crew model | ${crew.mode} |
| Channel | tacitme e2e channel \`${channelId}\` |

## Crew summary
_The crew's own words. The table above and the tool calls below are what really happened._

${crew.result.content}

## What the crew did
| Tool | Result | Detail |
|---|---|---|
${calls.join('\n')}

## Channel log
${messages.map((m) => `- **${m.sender.label}**: ${oneLine(m.parts.map((p) => p.text).join(' '), 300)}`).join('\n')}

## Final test output
\`\`\`
${tests.summary}
\`\`\`
`;
}
const oneLine = (v, max = 160) => {
  const s = (typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
};

// ---- one night ----

async function main(argv) {
  const ticketId = argv.find((a) => !a.startsWith('--')) ?? 'NS-1';
  const dry = argv.includes('--dry');
  const base = argv.includes('--base') ? argv[argv.indexOf('--base') + 1] : git(ROOT, 'rev-parse', '--abbrev-ref', 'HEAD');
  const ticket = fs.readFileSync(path.join(ROOT, 'demo', ticketId, 'ticket.md'), 'utf8');
  const date = new Date().toISOString().slice(0, 10);
  // A branch already on the remote belongs to an earlier night (maybe an open PR): never reuse or force-push it.
  const taken = (b) => sh('git', ['ls-remote', '--exit-code', '--heads', 'origin', b], ROOT).ok;
  let branch = `night/${ticketId}-${date}`;
  for (let n = 2; !dry && taken(branch); n++) branch = `night/${ticketId}-${date}-${n}`;
  const log = (s) => console.log(`[night] ${s}`);

  log(`opening the tacitme channel (${TACIT})`);
  const room = await openRoom(ticketId);
  log(`channel ${room.channelId}: PM, builder and crew joined (e2e)`);
  await room.pm.send(`Tonight's ticket ${ticketId}, base ${base}. Builder first, then crew.\n\n${ticket}`);

  const wt = path.join(ROOT, '.night', `${ticketId}-${date}`);
  if (fs.existsSync(wt)) sh('git', ['worktree', 'remove', '--force', wt], ROOT);
  git(ROOT, 'worktree', 'add', '-q', '-B', branch, wt, base);
  log(`worktree ${path.relative(ROOT, wt)} on ${branch}`);

  const built = await build(ticketId, wt, ticket);
  log(`builder: ${built.who}; files ${built.files.join(', ') || 'none'}`);
  await room.builder.send(`Built ${ticketId}: ${built.files.join(', ') || 'no changes'}. Builder: ${built.who}. Over to the crew.`);

  const pr = { url: null, note: dry ? 'dry run: no PR opened' : 'no PR opened' };
  const openPr = (title, body) => {
    git(wt, 'add', '-A');
    if (sh('git', ['diff', '--cached', '--quiet'], wt).status === 1) git(wt, 'commit', '-q', '-m', `${ticketId}: night crew fix\n\n${title}`);
    if (dry) return { opened: false, note: pr.note };
    git(wt, 'push', '-q', '-u', 'origin', branch);
    const r = sh('gh', ['pr', 'create', '--draft', '--base', base, '--head', branch, '--title', title,
      '--body', `${body}\n\nOpened by the Night Shift crew (Omega). Nothing merges without a human.`], wt);
    if (!r.ok) return { opened: false, error: r.out.trim() };
    pr.url = r.out.trim().split('\n').pop();
    return { opened: true, url: pr.url };
  };
  log(`crew: Omega (${process.env.NIGHTSHIFT_MODEL ?? 'replay'})`);
  const crew = await runCrew({ ticket, wt, post: (t) => room.crew.send(t), openPr });
  const tests = runTests(wt);
  log(`crew done; tests ${tests.passed ? 'pass' : 'FAIL'}; ${pr.url ?? pr.note}`);

  while ((await room.pm.receive({ wait: 2 })).length > 0); // saves the builder's and crew's posts to the PM's vault
  const messages = (await room.pm.history()).sort((a, b) => a.seq - b.seq);
  const report = morningReport({ ticketId, date, channelId: room.channelId, built, crew, tests, pr, messages });
  const live = ((process.env.NIGHTSHIFT_MODEL ?? 'replay') === 'replay' ? '' : `-${process.env.NIGHTSHIFT_MODEL.split(':')[0]}`)
    + (process.env.NIGHTSHIFT_BUILDER === 'stand-in' ? '-standin' : '');
  const file = path.join(ROOT, 'reports', `${ticketId}-${date}${live}${dry ? '-dry' : ''}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, report);
  await room.pm.send(`Morning report for ${ticketId}: tests ${tests.passed ? 'pass' : 'FAIL'}, ${pr.url ?? pr.note}. Waiting for Kulchandra to approve.`);
  log(`morning report: ${path.relative(ROOT, file)}`);
  log(pr.url ? `human step: review ${pr.url}, then: gh pr ready ${pr.url} && gh pr merge ${pr.url}` : 'human step: read the report');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(`[night] failed: ${e.message}`); process.exitCode = 1; });
}

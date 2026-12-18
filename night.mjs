#!/usr/bin/env node
// Night Shift PM: one overnight run for one ticket.
//   PM posts the ticket in a tacitme channel -> builder (Tirion) writes the feature and tests -> the Omega crew
//   tests, fixes and opens a draft PR -> the PM writes the morning report. A human approves (merges) in the morning.
// Usage: node night.mjs [TICKET] [--base BRANCH] [--dry]     (see README for the environment variables)
import { spawnSync } from 'node:child_process';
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

export function build(ticketId, wt, ticket) {
  const prompt = `${ticket}\n\nImplement this ticket in this repository with tests. Run node --test 'test/*.test.js' before you finish.`;
  const env = { ...process.env, TIRION_DISABLE_TELEMETRY: '1', TIRION_DISABLE_TRACE_UPLOADS: '1', ...tirionModel() };
  const run = spawnSync(tirionBin(), ['--prompt', prompt, '--cd', wt, '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '1800'],
    { encoding: 'utf8', env });
  const result = safeJson(run.stdout);
  const tirion = run.error?.code === 'ENOENT' ? 'Tirion not installed'
    : `Tirion exit ${run.status}, ${result?.outcome?.status ?? 'no result'}${result?.error ? `: ${result.error}` : ''}`;
  const wrote = run.status === 0 && sh('git', ['status', '--porcelain'], wt).out.trim() !== '';
  let who = `${tirion}${env.TIRION_BUILD_BASE_MODEL ? ` on ${env.TIRION_BUILD_BASE_MODEL}` : ''}${run.status === 0 && !wrote ? ', wrote no files' : ''}`;
  if (!wrote) {
    // Tirion wrote nothing usable tonight (no model provider set up, or it failed): drop any partial output, use the stand-in.
    sh('git', ['reset', '-q', '--hard'], wt); sh('git', ['clean', '-qfd'], wt);
    fs.cpSync(path.join(ROOT, 'demo', ticketId, 'app'), path.join(wt, 'app'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'demo', ticketId, 'test'), path.join(wt, 'test'), { recursive: true });
    who = `stand-in demo/${ticketId} (${who})`;
  }
  git(wt, 'add', '-A');
  const changed = sh('git', ['diff', '--cached', '--quiet'], wt).status === 1;
  if (changed) git(wt, 'commit', '-q', '-m', `${ticketId}: builder output (${who.startsWith('stand-in') ? 'stand-in' : 'Tirion'})`);
  return { who, changed, files: changed ? git(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n') : [] };
}
// NIGHTSHIFT_MODEL=ollama:<model> gives Tirion the same local model for this run only (its settings file is not touched).
const tirionModel = (m = process.env.NIGHTSHIFT_MODEL ?? '') => m.startsWith('ollama:') && !process.env.TIRION_BUILD_PROVIDER_PROFILE
  ? { TIRION_BUILD_PROVIDER_PROFILE: 'ollama', TIRION_BUILD_BASE_MODEL: m.slice('ollama:'.length) } : {};
// TIRION_BIN, else tirion on PATH, else where Tirion's installer puts it with --no-shell-update.
const tirionBin = () => process.env.TIRION_BIN
  ?? (sh('sh', ['-c', 'command -v tirion']).ok ? 'tirion' : path.join(process.env.HOME ?? '', '.local/bin/tirion'));
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

// ---- the crew: an Omega agent with five tools, confined to the night's worktree ----

export function crewTools(tool, { wt: dir, post, openPr }) {
  const wt = path.resolve(dir);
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
        fs.writeFileSync(full, text.replace(find, replace));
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
1. Run the tests. 2. If any fail, read_file the code under app/ (paths are relative, such as app/due.js), make the smallest fix
with replace_in_file, copying \`find\` exactly from what read_file returned, and run the tests again until they pass.
3. Post one short status line to the channel. 4. Open a draft PR. 5. Answer with one paragraph for the morning report.
Never change a test to make it pass unless the test contradicts the ticket.`;

export async function runCrew({ ticket, wt, post, openPr, model = process.env.NIGHTSHIFT_MODEL ?? 'replay' }) {
  const core = await import(pathToFileURL(path.join(OMEGA_DIR, 'packages/core/dist/index.js')).href);
  const agent = { name: 'Night crew', instructions: CREW_INSTRUCTIONS, providerDefaults: false,
    model: model === 'replay' ? REPLAY_MODEL : model, tools: crewTools(core.tool, { wt, post, openPr }) };
  // A small local model often writes its tool call as text (qwen2.5-coder:7b does), so ollama: models go through
  // Omega's own ReAct text-tool wrapper, which turns "Action / Action Input" lines into real tool calls.
  const providers = model.startsWith('ollama:') ? [core.withTextToolCalling(
    core.createOllamaChatProvider({ id: model, model: model.slice('ollama:'.length), numCtx: 16384 }),
    { onlyWhenNoNativeTools: false, maxParseRetries: 3 })] : undefined;
  const run = () => core.runAgent(agent, `Ticket:\n${ticket}`, { maxTurns: 16, ...(providers && { providers }) });
  if (model !== 'replay') {
    const mode = providers ? `${model} (Omega's ReAct text-tool wrapper)` : model;
    try { return { mode, result: await run() }; } catch (e) {
      // A live model can stop the run (a reply the wrapper cannot parse): the night still ends with a report that says so.
      return { mode, result: { content: `The crew stopped early: ${e.message}`, toolResults: e.result?.toolResults ?? [] } };
    }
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
  const branch = `night/${ticketId}-${date}`;
  const log = (s) => console.log(`[night] ${s}`);

  log(`opening the tacitme channel (${TACIT})`);
  const room = await openRoom(ticketId);
  log(`channel ${room.channelId}: PM, builder and crew joined (e2e)`);
  await room.pm.send(`Tonight's ticket ${ticketId}, base ${base}. Builder first, then crew.\n\n${ticket}`);

  const wt = path.join(ROOT, '.night', `${ticketId}-${date}`);
  if (fs.existsSync(wt)) sh('git', ['worktree', 'remove', '--force', wt], ROOT);
  git(ROOT, 'worktree', 'add', '-q', '-B', branch, wt, base);
  log(`worktree ${path.relative(ROOT, wt)} on ${branch}`);

  const built = build(ticketId, wt, ticket);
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
  const live = (process.env.NIGHTSHIFT_MODEL ?? 'replay') === 'replay' ? '' : `-${process.env.NIGHTSHIFT_MODEL.split(':')[0]}`;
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

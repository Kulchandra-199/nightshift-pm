# nightshift-pm

Night Shift PM: Tirion writes, an Omega crew runs overnight, a tacitme channel coordinates, a human approves in the morning.

Built for the Night Shift hackathon (deadline 23 Dec 2026, 23:59 IST).

## What one night does

```
PM ──ticket──▶ tacitme channel (e2e) ◀──status── Builder (Tirion) ◀──status── Night crew (Omega)
                     │
                     ▼
            reports/<ticket>-<date>.md  ──▶  human reviews the draft PR and merges, or not
```

1. **PM** (`night.mjs`) opens a fresh end-to-end encrypted [tacitme](https://tacitme.com/channels) channel, invites the
   builder and the crew, approves them, and posts the ticket (`demo/<ticket>/ticket.md`).
2. **Builder**: on a new branch `night/<ticket>-<date>` in its own git worktree (`.night/`; a name already on the remote
   gets `-2`, `-3`, so an earlier night's PR is never touched), the ticket's acceptance tests (`demo/<ticket>/test`) go
   in first. Then [Tirion](https://tirioncode.com/docs) runs headless (`tirion --prompt … --cd <worktree> --format
   result-json --prompt-permission-mode fail-on-ask`), with telemetry and trace uploads off, to write the code. The
   builder posts what it changed.
3. **Night crew**: an [Omega](https://github.com/future-agi/omega) agent with six tools (`run_tests`, `read_file`,
   `replace_in_file`, `write_file` under `app/` only, `post`, `open_pr`), all confined to the worktree, and at most four
   edits a night. It runs the tests, fixes what fails, posts a status line in the channel and opens a **draft** PR.
   `open_pr` re-runs the tests itself and refuses while any fail.
4. **Morning report**: the PM reads the channel and writes `reports/<ticket>-<date>.md`. It holds the decision needed,
   the tests, the PR, every crew tool call, the channel log and the final test output. The PM then posts "waiting for
   approval" in the channel.
5. **Human**: reviews the draft PR in the morning and merges it, or doesn't. Nothing merges on its own.

## Run it

Needs Node 22.20+ and git. `gh` (signed in) only to open PRs.

```bash
npm install          # tacit-channel, from github:Kulchandra-199/tacit-core
npm run setup        # clones and builds Omega into vendor/omega (or set OMEGA_DIR to a built checkout)
npm test             # offline: no network, no key
node night.mjs NS-1 --dry      # a whole night against the live tacitme relay, no push, no PR
node night.mjs NS-1            # the same, then pushes night/NS-1-<date> and opens a draft PR into the current branch
ollama pull qwen2.5-coder:7b && NIGHTSHIFT_MODEL=ollama:qwen2.5-coder:7b node night.mjs NS-1   # Tirion and the crew on a local model
NIGHTSHIFT_BUILDER=stand-in NIGHTSHIFT_MODEL=ollama:qwen2.5-coder:7b node night.mjs NS-1       # the stand-in builds, the local model fixes
```

| Variable | Default | What it does |
|---|---|---|
| `NIGHTSHIFT_MODEL` | `replay` | The crew's model. `replay` serves recorded model replies (below). Any Omega `vendor:model` runs it live. With `ollama:<model>`, Tirion builds on the same local model too (for that run only, through `TIRION_BUILD_PROVIDER_PROFILE=ollama` and `TIRION_BUILD_BASE_MODEL`; Tirion's settings file is not touched), and the report goes to `<ticket>-<date>-ollama.md`. |
| `NIGHTSHIFT_BUILDER` | Tirion | `stand-in` skips Tirion and uses the builder stand-in (below); the report gets `-standin`. |
| `TIRION_BIN` | `tirion` on `PATH`, else `~/.local/bin/tirion` | The Tirion CLI. If it is missing, fails or writes nothing, the builder uses the stand-in (below). |
| `OMEGA_DIR` | `vendor/omega` | A built Omega checkout. |
| `TACIT_BASE` | `https://tacitme.com` | The channel relay. tacit-core's channel server can be self-hosted. |
| `TACIT_OWNER_TOKEN` | `.nightshift/owner.json` | The channel owner token. Without one, the first run creates an account-free one and keeps it in `.nightshift/` (git-ignored, mode 600). |

## What is real and what is recorded

- **Crew model, `replay`**: no API key, and no network for the model. The crew's model decisions are recorded in
  `crew-replay.mjs` and served to Omega's real OpenAI provider code by Omega's own replay (`@omega/core/testing`,
  as in its keyless quickstart). Every tool runs for real: the tests, the file edit, the channel post, git and `gh`.
  Each recorded reply also checks that the model was shown the real tool result it answers (failing tests before
  the fix, passing after), so the replay breaks if the code doesn't behave. This is the offline test path, and the
  one that shows the whole loop end to end.
- **Local model** (`NIGHTSHIFT_MODEL=ollama:qwen2.5-coder:7b`, no key, no account). What it took to make a 7B model
  work here:
  - **Tool calls.** qwen2.5-coder answers a tool call as bare JSON text (pretty-printed, one per line, or in a ```json
    block inside prose), not in the `<tool_call>` tags Ollama's template parses, so Ollama returns no `tool_calls`.
    `recoverToolCalls` puts such a reply back where Ollama would have, when every call in it names a tool it was
    offered (it also maps `create_file` to Tirion's `write_file`). The crew then uses Omega's own Ollama provider and
    native tool calling. Tirion talks to Ollama through a loopback-only proxy that does the same, via `OLLAMA_HOST`.
  - **Decoding and context.** Temperature 0, seed 7, and a 16k context for the crew (Ollama's default cuts the prompt);
    the proxy sets the same temperature and seed on Tirion's requests. Tirion's settings file is not touched.
  - **Crew loop.** The crew starts with the failing assertions (expected and actual) and the code and tests with line
    numbers, and an example edit. A small model often stops early with a prose answer, so the night gives it up to
    four rounds, each from the current failures, with at most four edits in all.
  - **Tirion.** Its full prompt is about 9k tokens, and on an open-ended task the 7B model only talked. One narrow task
    works: the acceptance tests are in place, write `app/due.js` with one `write_file` call.
- **What the local model did on 18 Dec** (live nights, real channel, real tools):
  - **Stand-in builds, local crew fixes** (`reports/NS-1-2026-12-18-ollama-standin.md`, channel `ch_m9AsvPFw-GR8lRj7`):
    the crew ran the tests, made a one-line fix, posted, and opened draft PR #4 with 4/4 tests passing. Its fix
    (`end = start + (days + 1) * DAY`) differs from the recorded one (`<` to `<=`) but is the same for ISO dates, which
    the ticket specifies.
  - **Tirion builds, local crew** (`reports/NS-1-2026-12-18-ollama.md`, channel `ch_tlGv7F-8On_jdTSt`): Tirion wrote
    `app/due.js` itself (it exits 1, `incomplete`, after writing). Its code missed the overdue marking and ordering, so
    two tests failed. That fix needs several lines, and the 7B crew could not make it: it made one wrong edit, then
    answered in prose. Tests stayed red, so `open_pr` was never reached and no PR was opened. In separate builds,
    Tirion's code passed 2 or 3 of the 4 tests.
  - So on this machine the local model can repair a small bug overnight, but not write the feature well enough on its
    own. A stronger model is a one-variable change (`NIGHTSHIFT_MODEL`, and Tirion's provider).
- **Builder, Tirion**: every night runs the real Tirion CLI headless (0.5.0.983 is installed here). With no model it
  exits 1 with `no provider is configured`. Whatever it writes is kept, even broken: fixing it is the crew's job.
- **Builder stand-in**: when Tirion is missing, fails, writes nothing, or `NIGHTSHIFT_BUILDER=stand-in`, the builder
  copies `demo/NS-1/app` and says why, with Tirion's own error, in the channel and in the report. The stand-in has one
  real bug on purpose, so the crew has something to find: it leaves out tickets due on the last day of the window.
- **Channel**: always live. Messages are end-to-end encrypted with the tacit-channel library, so the relay sees only
  ciphertext and metadata. Every message is marked untrusted data. The relay deletes each message once everyone has
  read it, or after 24 hours.

## Files

| File | What |
|---|---|
| `night.mjs` | The whole night: channel, builder, crew, report |
| `crew-replay.mjs` | The crew's recorded model replies for NS-1 |
| `demo/NS-1/` | The ticket, its acceptance tests, and the builder stand-in |
| `test/night.test.mjs` | Offline tests: the stand-in's bug, the tool sandbox and the `open_pr` guard, a full crew run, the report, the builder with a failing, a working and an empty-handed (fake) Tirion, and `recoverToolCalls` |
| `scripts/setup-omega.sh` | Builds Omega (pinned commit) following its quickstart |
| `reports/` | Morning reports (`--dry` runs add `-dry`, local-model runs `-ollama`, stand-in builder `-standin`) |

Omega is Apache-2.0, tacit-channel is MIT, and Tirion is Sonar's free beta. This repo has no licence chosen yet.

## License

Apache-2.0, see [LICENSE](LICENSE).

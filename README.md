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
2. **Builder**: on a new branch `night/<ticket>-<date>` in its own git worktree (`.night/`), [Tirion](https://tirioncode.com/docs)
   runs headless (`tirion --prompt … --cd <worktree> --format result-json --prompt-permission-mode fail-on-ask`) to
   write the feature and its tests, with telemetry and trace uploads off. The builder posts what it changed.
3. **Night crew**: an [Omega](https://github.com/future-agi/omega) agent with five tools (`run_tests`, `read_file`,
   `replace_in_file`, `post`, `open_pr`), all confined to the worktree. It runs the tests, fixes what fails, posts a
   status line in the channel and opens a **draft** PR.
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
```

| Variable | Default | What it does |
|---|---|---|
| `NIGHTSHIFT_MODEL` | `replay` | The crew's model. `replay` serves recorded model replies (below). Any Omega `vendor:model`, such as `ollama:qwen2.5-coder:7b`, runs it live. |
| `TIRION_BIN` | `tirion` on `PATH`, else `~/.local/bin/tirion` | The Tirion CLI. If it is missing, fails or writes nothing, the builder uses the stand-in (below). |
| `OMEGA_DIR` | `vendor/omega` | A built Omega checkout. |
| `TACIT_BASE` | `https://tacitme.com` | The channel relay. tacit-core's channel server can be self-hosted. |
| `TACIT_OWNER_TOKEN` | `.nightshift/owner.json` | The channel owner token. Without one, the first run creates an account-free one and keeps it in `.nightshift/` (git-ignored, mode 600). |

## What is real and what is recorded

- **Crew model, `replay`**: no API key, and no network for the model. The crew's model decisions are recorded in
  `crew-replay.mjs` and served to Omega's real OpenAI provider code by Omega's own replay (`@omega/core/testing`,
  as in its keyless quickstart). Every tool runs for real: the tests, the file edit, the channel post, git and `gh`.
  Each recorded reply also checks that the model was shown the real tool result it answers (failing tests before
  the fix, passing after), so the replay breaks if the code doesn't behave. With `NIGHTSHIFT_MODEL` set, a real
  model decides.
- **Builder, Tirion**: every night runs the real Tirion CLI headless (0.5.0.983 is installed here). Its runs from this
  script turn off Tirion's usage telemetry and trace uploads. Tirion needs a model provider to write code, and none is
  set up on this machine yet: there is no local model pulled and no plan signed in. So tonight Tirion exits 1 with
  `no provider is configured` (`Choose primary credentials in this Provider profile's Authentication settings`).
- **Builder stand-in**: when Tirion is missing, fails or writes nothing, the builder drops any partial output and
  copies `demo/NS-1/app` and `demo/NS-1/test`. It says so, with Tirion's own error, in the channel and in the report
  (`reports/NS-1-2026-12-18-dry.md`). The stand-in has one real bug on purpose, so the crew has something to find:
  it leaves out tickets due on the last day of the window. Once Tirion has a provider (for example local Ollama:
  `[provider_profiles.ollama]` with `authentication = { primary = { source = "none" } }` in
  `~/.tirion/config/user-settings.toml`, see https://tirioncode.com/docs/local-models/), its output is used as is.
- **Channel**: always live. Messages are end-to-end encrypted with the tacit-channel library, so the relay sees only
  ciphertext and metadata. Every message is marked untrusted data. The relay deletes each message once everyone has
  read it, or after 24 hours.

## Files

| File | What |
|---|---|
| `night.mjs` | The whole night: channel, builder, crew, report |
| `crew-replay.mjs` | The crew's recorded model replies for NS-1 |
| `demo/NS-1/` | The ticket, and the builder stand-in |
| `test/night.test.mjs` | Offline tests: the stand-in's bug, the tool sandbox, a full crew run, the report, the builder with a failing and a working (fake) Tirion |
| `scripts/setup-omega.sh` | Builds Omega (pinned commit) following its quickstart |
| `reports/` | Morning reports (`--dry` runs write `<ticket>-<date>-dry.md`) |

Omega is Apache-2.0, tacit-channel is MIT, and Tirion is Sonar's free beta. This repo has no licence chosen yet.

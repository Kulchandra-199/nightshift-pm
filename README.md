# nightshift-pm

Night Shift PM: an overnight shift for a software team. You leave tickets in the queue. Through the night,
[Tirion](https://tirioncode.com/docs) writes each feature, an [Omega](https://github.com/future-agi/omega) crew runs
the tests, diagnoses what fails and hands every fix back to Tirion, a [tacitme](https://tacitme.com/channels) channel
carries their messages, and in the morning a human reads one report and merges the green draft PRs, or not.

Built for the WeMakeDevs Night Shift hackathon (deadline 23 Dec 2026, 23:59 IST). Licence: Apache-2.0.

[![Night Shift PM](media/cover.png)](media/demo.mp4)

Demo video (2:38, captions, no audio): [media/demo.mp4](media/demo.mp4). Every scene is labelled live, replay or real, with its run id and time.

## What the agents do

```
                         tacitme channel (end-to-end encrypted)
     PM ──ticket──▶  ◀──"built"── Builder (Tirion)  ◀──"tests pass, PR open"── Night crew (Omega)
      │                               ▲    │                                     │
      │                               │    └── writes app/ ───▶ worktree ◀── runs tests, reads code
      │                               └──────── ask_tirion(fix) ◀───────────────┘
      ▼
 reports/shift-<run>.md + reports/<ticket>-<run>.md  ──▶  human merges the draft PRs, or not
```

For each ticket (`demo/<ticket>/ticket.md`, with its acceptance tests in `demo/<ticket>/test`):

1. **PM** (`night.mjs`) posts the ticket in the shift's channel and makes a git worktree on a new branch
   `night/<ticket>-<run>-a<attempt>`. The ticket's acceptance tests go in first, in their own commit.
2. **Builder, Tirion** runs headless (`tirion --prompt … --cd <worktree> --format result-json
   --prompt-permission-mode fail-on-ask`, telemetry and trace uploads off) and writes the code. Whatever it writes is
   kept, even broken. If it writes nothing at all, the ticket's stand-in goes in instead (below) and the report says so.
3. **Night crew, an Omega agent**, has five tools, all confined to the worktree: `run_tests`, `read_file`,
   `ask_tirion`, `post`, `open_pr`. **It cannot edit files.** It runs the tests, reads the failures and the code,
   and hands each fix to Tirion with `ask_tirion({path, find, replace, why})`: Tirion runs again, headless, and makes
   the change. If Tirion changes nothing, the crew's exact change goes in and the report counts it as a fallback, not
   as Tirion's. At most four fixes per ticket. When the tests pass, the crew posts in the channel and calls `open_pr`,
   which re-runs the tests itself and refuses while any fail, then opens a **draft** PR.
4. **Morning report**: one per ticket (the decision needed, the tests, the PR, what the crew asked Tirion and who made
   each change, every tool call, the channel log), and one for the whole shift: a forecast line, a scoreboard, and a
   plain "What went wrong" section.
5. **Human**: reviews the draft PRs and merges them, or doesn't. Nothing merges on its own.

## Run it

Needs Node 22.20+, git, and Tirion (`~/.local/bin/tirion`). `gh` (signed in) only to open PRs. Omega comes from npm
(`@future-agi/omega-core`), the way the event asks.

```bash
npm install
npm test                                   # offline: no network, no model, no key (14 tests, the pull-the-plug test too)
node night.mjs NS-1 --dry                  # one ticket, recorded crew replies, live channel, no push
NIGHTSHIFT_MODEL=ollama:qwen3:8b node night.mjs NS-3        # one ticket on a local model; opens a draft PR
NIGHTSHIFT_MODEL=ollama:qwen3:8b caffeinate -is node night.mjs --shift 6   # the 6-hour shift (below)
```

| Variable | Default | What it does |
|---|---|---|
| `NIGHTSHIFT_MODEL` | `replay` | The crew's model: any Omega `vendor:model`. `replay` serves recorded replies (NS-1 only). With `ollama:<model>`, Tirion runs on the same local model too, for that run only (`TIRION_BUILD_PROVIDER_PROFILE=ollama`, `TIRION_BUILD_BASE_MODEL`); Tirion's settings file is not touched. |
| `NIGHTSHIFT_TIRION_MODEL` | `NIGHTSHIFT_MODEL` | A different `ollama:<model>` for Tirion. Anything else leaves Tirion on the provider set up in Tirion. |
| `NIGHTSHIFT_ATTEMPTS` | 3 on a shift, else 1 | Tries per ticket. Each retry starts over on a new branch with a new seed. |
| `NIGHTSHIFT_BUILDER` | Tirion | `stand-in` skips Tirion's build (fixes still go to Tirion). |
| `NIGHTSHIFT_CHANNEL` | tacitme | `local` writes the channel to `runs/<run>/channel.jsonl` instead (tests, offline). |
| `NIGHTSHIFT_RUNS` | `runs/` | Where the journal, state and log go. |
| `TIRION_BIN` | `tirion` on `PATH`, else `~/.local/bin/tirion` | The Tirion CLI. |
| `TACIT_BASE` | `https://tacitme.com` | The channel relay (tacit-core's server can be self-hosted). |
| `TACIT_OWNER_TOKEN` | `.nightshift/owner.json` | The channel owner token. Without one, the first run makes an account-free one and keeps it in `.nightshift/` (git-ignored, mode 600), with the agents' vault key. |

## The 6-hour shift

`node night.mjs --shift 6` takes every ticket in `demo/` and works on them with no human touch until the hours are up:

- One ticket at a time. A ticket that ends without a green PR goes back in the queue, up to three attempts, each on
  a new branch with a new seed.
- The shift's PRs go to a branch of its own, `shift/<run>`, cut from `main`, so `main` only changes when a human merges.
- When the queue is empty, it patrols every 15 minutes: it picks up any new ticket dropped into `demo/`, and re-runs
  the tests of every PR branch (one that went red is flagged in the report).
- `runs/night-shift.log` gets a timestamped line for every step of every ticket, and `reports/shift-<run>.md` is
  rewritten after every ticket, so a shift that dies still leaves a report.

On a Mac, plug in and use `caffeinate -is`: it keeps the machine awake on AC power (closing the lid, or a battery near empty, still sleeps it).

## Pull the plug

Every step of the shift (post the ticket, make the worktree, build, each crew round, the report) is saved in
**Omega's durable task journal** (`FileOmegaDurableTaskJournalStore`, `runs/<run>/journal.jsonl`) before the next
one starts, and the shift's state (queue, attempts, PRs) is in `runs/<run>/state.json`, written atomically.

Kill it any way you like (close the terminal, `kill -9`, pull the power), then run the same command again. It finds
the unfinished shift and resumes it: finished steps come back from the journal and are not redone (the log says
`finished before the restart, not redone`), a step that was cut off runs again from the worktree as it is on disk,
the agents rejoin the same channel from their vaults, and the deadline stays where it was. Opening a PR is safe to
repeat: an existing PR for the branch is reused. `--new` starts a new shift instead.

`npm test` checks this: the pull-the-plug test starts a night, kills it with `SIGKILL` right after the build is
saved, restarts it, and checks that Tirion built once, the crew finished, and the report and state are right.

## Which model works

The crew and Tirion take any model; the model is one environment variable.

- **qwen2.5-coder:7b** (Ollama, tested 18 Dec): too weak. It writes tool calls as bare JSON, so this repo has
  `recoverToolCalls` to turn them back into real ones. With that, temperature 0, a fixed seed, a 16k context and a
  tight briefing (the failing assertions and the code with line numbers), it fixed a one-line bug and opened a PR,
  but it could not write a feature well or fix a bug that needs several lines.
- **qwen3:8b** (Ollama, 5.2 GB, the default now): works, with its thinking turned off for the crew
  (`NIGHTSHIFT_THINK=false`, the default). With thinking on, every crew round ran past the model-call limit before a
  single tool call; with it off a tool call takes seconds. Dry night 19-20 Dec over all seven demo tickets, one attempt
  each ([shift report](reports/shift-20261219-1902.md), [log](runs/night-shift.log)): **5 of 7 green**. Tirion
  (also qwen3:8b) built every ticket. NS-3: the crew misread the failing test and had Tirion make the same wrong
  fix four times. NS-7: the crew diagnosed the sort right but kept quoting code that wasn't in the file. The night
  also slept 10 hours mid-ticket when the laptop's battery hit 1% and carried on where it stopped on wake: run the
  shift on AC power with `caffeinate -is`.

## What is real and what is recorded

- **Everything the tools do is real**: tests, Tirion's runs and edits, git, `gh`, the channel.
- **Crew model, `replay`**: the crew's model replies for NS-1 are recorded in `crew-replay.mjs` and served to Omega's
  real provider code by Omega's own replay (`@future-agi/omega-core/testing`). Each recorded reply checks that the
  model was shown the real tool result it answers, so the replay breaks if the code doesn't behave. This is the
  offline test path. With a live model none of it is used.
- **Builder stand-ins** (`demo/<ticket>/app`): each has one bug planted on purpose. They go in only when Tirion writes
  nothing, and the report says so, with Tirion's own error.
- **Channel**: end-to-end encrypted with the tacit-channel library (the relay sees only ciphertext and metadata).
  The relay deletes each message once everyone has read it, or after 24 hours.

## AI tools used

- **Tirion** (Sonar's coding agent, free beta, 0.5.x): the main tool. It writes every feature and makes every fix.
- **Omega** (`@future-agi/omega-core` 1.5.0, Apache-2.0): the night crew's agent runtime, its tool calling, its
  Ollama provider, its replay for offline tests, and its durable task journal for pull-the-plug resume.
- **Ollama** with an open model (qwen3:8b, earlier qwen2.5-coder:7b): runs both on this machine, no key, no account.
- **Claude Code** (Anthropic) helped write this repository.

## Code quality

SonarQube Cloud analyses the repo with automatic analysis (`.sonarcloud.properties`), on the default quality gate,
unchanged. Only generated output (`reports/`, `runs/`, worktrees) is left out. The demo stand-ins in `demo/*/app` are
analysed like everything else; the one carve-out is duplicate-code detection (`sonar.cpd.exclusions`), because each
stand-in is by design a near-copy of the real `app/` file the crew turns it into. Their planted bugs are logic bugs
that the tests catch, not anything Sonar's rules would flag. The code is also checked locally with
`eslint-plugin-sonarjs`'s recommended rules, demo stand-ins included (clean).

## Files

| File | What |
|---|---|
| `night.mjs` | The whole shift: channel, Tirion, the crew, the journal, the reports |
| `crew-replay.mjs` | The crew's recorded model replies for NS-1 |
| `demo/NS-*/` | Seven tickets: the ticket, its acceptance tests, and a builder stand-in with one planted bug |
| `test/night.test.mjs` | Offline tests, the pull-the-plug test among them |
| `runs/` | Shift logs, journals and state |
| `reports/` | Morning reports: `shift-<run>.md` for the whole shift, `<ticket>-<run>.md` per ticket |

Omega is Apache-2.0, tacit-channel is MIT, and Tirion is Sonar's free beta.

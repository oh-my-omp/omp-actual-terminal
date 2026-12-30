# Development

Onboarding guide for hacking on this extension. For end-user install
and tool reference, see [../README.md](../README.md).

## Prerequisites

- **Bun 1.4+**, providing native TypeScript imports, the package manager
  (`bun.lock`), the `bun test` runner and `Bun.Terminal` (see `package.json`
  `engines`).
- **Node** for ordinary `node` children in `tests/bun-pty-runtime.mjs` and the
  unsupported-host rejection regression in `scripts/manual-e2e/`, which loads
  `src/omomp-shared/host-stub.ts` in Node, so that Node must run TypeScript
  files directly. Node is not a supported plugin host.
- **Linux, macOS, or Windows.** A terminal's default shell is the session's
  shell, omp's own shell process (see
  [Shell selection](../README.md#shell-selection)). The stub host of the test
  suite is not omp, so it runs that shell as the `bash` on `PATH` — on Windows
  Git for Windows, which the CI job provides by running every step under bash.
  Every PTY uses Bun's native `Bun.Terminal`.
- **omp** installed and runnable (`omp --version`). Only omp is supported;
  non-omp hosts fail at the extension factory before tool registration.

## First-time setup

Clone the repo and install dev dependencies:

```bash
git clone https://github.com/oh-my-omp/omp-actual-terminal
cd omp-actual-terminal
bun install
```

Load the working copy directly for interactive testing:

```bash
omp --no-extensions -e "$PWD/src/index.ts" --no-session
```

The package declares its extension under `omp.extensions`. To exercise package
installation rather than a checkout, use `omp plugin install` with a Git URL.

Every session needs Bun's native PTY. The extension factory checks for
`Bun.spawn` and `Bun.Terminal` after identifying omp, before loading omp
modules or registering tools. A non-Bun host or a Bun build lacking those
capabilities fails immediately with the runtime reason.

Verify the install:

```bash
bun run check                       # Biome lint and strict typecheck
OMOMP_LANG=en bun run test          # default suite
```

The tests assert English UI text, so run them with `OMOMP_LANG=en` when the
locale environment selects another language.

Expect zero failures on Linux, macOS and Windows; CI runs the default suite on
all three. Platform-specific cases and the explicit omp install gate may skip;
PTY availability never does.

## Repo layout

See [Layout](../README.md#layout) for the `src/` layout. A sibling view,
indexed by concern:

| Concern | File(s) |
|---|---|
| Tool schemas and orchestration | `src/index.ts` (`bash`, `terminal_steps`, `set_on_exit`, `monitor`, `kill_session`, `list_sessions`) |
| `bash` schema and the split between omp's own bash (`ctx.invokeTool`) and a terminal | `src/bash-tool.ts` (`parseBashCall`); registration and `runTerminal` in `src/index.ts` |
| The session-shell seed, shell process, URL mounts and terminal environment | `src/terminal-host.ts` (`loadTerminalHost`) |
| Tool-owned topics (`read help://<tool>/<topic>`), short descriptions and topic indexes for all six PTY tools | `src/tool-docs.ts`, `src/topics/*.md`; typed definitions in `src/index.ts` |
| Session lifecycle (spawn, write, kill, session-log wiring) | `src/session.ts` |
| The open terminals and their limit | `src/session-store.ts`; the refusal at the limit in `openTerminalSession` (`src/index.ts`) |
| Terminals as omp jobs: registration before spawn, the protocol status lines and screen as the job's progress, the job's status and last screen at the end, cancels from omp's jobs page | `src/terminal-job.ts`; `openTerminalSession`, `terminateSession` and `endRuntime` in `src/index.ts`; `jobsOf` in `src/session-binding.ts` |
| Per-call observation (`CollectResult`: screen, final screen or none) | `src/collect.ts`; produced by `ExecSession.collect` in `src/session.ts` |
| Event-driven, monotonic waits: collection, shutdown and kill confirmation | `src/long-wait.ts` |
| Human duration labels, the bash card's wall time and host UTC time | `src/format-time.ts` |
| `on_exit: "wake"` completion scheduling (exactly-once) and monitor ownership | `src/completion.ts` (`setOnExit`, flush) |
| Terminal notices: ADT, formatter, the dispatcher that holds notices during a run and merges them at its stop (`omp-actual-terminal-notice`), and its message renderer (`renderNoticeMessage`: one section, a row per notice with label, `job_id` and reason) | `src/terminal-notice.ts`; run events (`agent_start`, `agent_end`, `session_stop`) in `src/index.ts`; `tests/terminal-notice-render.test.ts` |
| Finished-work stop gate: `omp.settings` stop configuration, judge / `@smol` / todo detectors; a finished agent woken only by a terminal problem (`isTerminalProblem` over the notice body: `abnormal_return` or a `program_status` error; the `done` stop state) | `src/stop-config.ts`, `src/stop-gate.ts` (omp modules loaded by `loadStopHost`), `NoticeDispatcher.flush` in `src/terminal-notice.ts`; withheld settlement in `src/completion.ts` (`submitWake`) and `src/monitor-subscription.ts`; `tests/stop-gate.test.ts` |
| Compaction handoff PTY terminal table & notice barrier; the one path of notices to omp (`createCompactNoticeSender`): no two notice messages in one millisecond, where omp draws only the first, and the notices held meanwhile sent as one | `src/compact-handoff-wiring.ts`, `src/omomp-shared/compact-handoff.ts`, `src/omomp-shared/context-delta.ts`; `tests/compact-handoff.test.ts`, `one terminal's exit notices` in `tests/completion.test.ts` |
| Structured stop/config diagnostics and boundary-only English/Chinese rendering | `src/stop-reasons.ts`; producers in `stop-config.ts`, `stop-gate.ts` and `terminal-notice.ts`, human notifications in `src/index.ts` |
| How a terminal ended (normal or abnormal return) and the abnormal-return notice | `src/terminal-lifecycle.ts` |
| The end of a terminal at its main process's exit, with every process left in it | `src/pty.ts`; which processes belong to a terminal in `src/session-processes.ts`; `tests/pty-exit.test.ts` |
| Which agent has terminals: the main agent only, where `session_start` registers the five terminal tools and the plugin's `bash` and provides the opener; a subagent keeps omp's own `bash` and only reads `term://` | the `session_start` handler in `src/index.ts`; `tests/subagent-tools.test.ts` runs omp's real subagent executor and a main session |
| The end of the conversation, which ends its terminals | `createRuntime`, `endRuntime` and the `session_start`, `session_switch`, `session_branch` and `session_shutdown` handlers in `src/index.ts` |
| Who may operate a terminal: the errors for unknown and closed terminals, for the tools and `term://` writes alike, and for a write from an agent that does not own the terminal | `src/terminal-resource.ts` |
| omp's stored plugin settings (`getPluginSettings`, loaded by `loadPluginSettingsReader`) | `src/plugin-settings.ts` |
| Rendered terminal screen: emulator, history + screen observations, snapshots, query replies, protocol events | `src/terminal-screen.ts` (owned by `ExecSession`); the libghostty-vt binding in `src/ghostty-vt.ts` over `vendor/ghostty-vt-small.wasm`; the event ADT and OSC 99 assembly in `src/terminal-protocol.ts` |
| On-disk session log: sanitizing, alternate-screen markers, 8 MiB bounded writer, raw-log switch | `src/session-log.ts` (`SessionLog`); wired in `ExecSession.spawn` in `src/session.ts`; `tests/session-log.test.ts` |
| Terminal-inert result/partial text; the one-line clamp (`oneLine`, whitespace only) and its terminal-inert form (`outputLine`) for titles, commands and metadata; each caller adds the sanitizer its model text has always used | `src/output-safety.ts`; `safeMeta` in `src/tool-result.ts` |
| Bounded process/kill details + LLM-visible text | `src/tool-result.ts` (host-compatible `truncateTail`) |
| The operations of `terminal_steps`: line syntax and input bytes | `src/steps.ts` (`parseSteps`); reading `steps` or `file` in `readSteps` (`src/index.ts`); `tests/terminal-steps.test.ts` |
| Key names and the bytes they send, the names and encodings of Tern's `send keys` | `src/keys.ts`; `tests/terminal-steps.test.ts` |
| Running operations: the wait after a final input, the foreground limit, background runs, the refusal of everything but `key Ctrl+c` while they run (`steps_running`) and the reminder | `src/step-run.ts` (`StepRun`, `StepRuns`); `runSteps` in `src/index.ts` |
| How operations ended, for results, cards and the `steps_end` / `steps_silent` notices | `src/step-report.ts`; notice bodies in `src/terminal-notice.ts` |
| Bun.Terminal backend, runtime admission, spawn preflight, signals to a terminal's processes, Windows tree-kill | `src/pty.ts` |
| The `backend: tern` setting: a Tern panel beside omp's pane that closes when its command ends, the runner in it, the socket between them; on failure the Bun.Terminal backend | `src/tern-panel.ts`, `src/tern-runner.ts` (started with omp's own Bun, `BUN_BE_BUN=1`), `src/tern-link.ts`; `ChildPanel` in `src/pty.ts`; `tryTernPanel` and `launchTerminal` in `src/index.ts`; `parseBackend` in `src/plugin-settings.ts`; `tests/tern-panel.test.ts` |
| Shell selection & argv construction; omp's cmd.exe test loaded at factory time | `src/shell.ts`; `src/shell-host.ts` |
| What a terminal starts: its command, with the seed script and the init file | `src/terminal-launch.ts`; `tests/terminal-launch.test.ts` |
| Terminals other plugins open: the opener the main agent's session provides, found by its agent id through a process-wide symbol because the plugins load separate copies of this module | `src/terminal-opener.ts`; `openerFor` in `src/index.ts`, over the `launchTerminal` and `observeOpened` that `bash` uses; `tests/terminal-opener.test.ts` |
| `exec.initFile` plugin setting: parse, path resolution, the source-then-`eval` script for POSIX shells | `src/exec-init.ts`; omp's POSIX-shell test in `src/shell.ts` (`isPosixShell`); read per call in `runTerminal` (`src/index.ts`); `tests/exec-init.test.ts` |
| omp-only host admission, top-level `loadMode`, bash delegation, argument/result display adapters, the bash/steps/kill cards (in the terminal led by a head row) | `src/omp-presentation.ts` |
| Node construction (`element`) and external text made safe for nodes (`nodeText`) | `src/nodes.ts` |
| Every omp-internal module and instance the plugin reaches for agents, jobs and the Console: `AgentRegistry`, AgentSession's `asyncJobManager`, `ui/overlays/panels/pty-console.tsx` | `src/host-internals.ts`; `tests/host-internals.test.ts` |
| The Console over one terminal (`openTerminalConsole(terminals, id, ui)`), the `/terminals` command that lists a session's terminals and opens one, one Console per UI, the terminal's size while it is open | `src/tern-terminal-hud.ts`; `resize` in `src/session.ts`, `src/terminal-screen.ts` and `src/pty.ts` (`SpawnedChild`) |
| Removal of the `omp-unified-exec` Tern plugin that versions up to 0.14.7 installed | `src/tern-plugin-removal.ts` |
| The package's own Tern plugin — its manifest, the palette entry `omp: Open terminal Console` (action `plugin.omp-actual-terminal.console`) that asks the focused omp pane to run `/terminals`, its language resolution — and its factory-time install/update | `tern-plugin/plugin.toml`, `tern-plugin/window.luau`; `src/tern-plugin-install.ts`; `tests/tern-plugin-install.test.ts`; `tests/tern-plugin-package.test.ts` checks the manifest against Tern's schema 1 rules and runs `window.luau` in `luau-web` against a strict stub of the Tern API it uses, which it checks against the installed Tern's `tern.d.luau` when `tern` is on `PATH` |
| Terminal ids and records: a conversation's `terminal.d/`, or the main thread's memory without a session file, saved screens, endings | `src/terminal-record.ts`; written by `ExecSession` (`closeRecord`) in `src/session.ts`; `encodeProjection` in `src/terminal-screen.ts`; `tests/terminal-record.test.ts` |
| `term://` reads, listing, writes and screenshots; the pages and closing notes `read` shows | `src/terminal-resource.ts`, `src/terminal-url.ts`, `src/line-page.ts`, `src/terminal-image.ts`; `tests/line-page.test.ts` |
| Questions from a subagent's thread to omp's main thread over a `BroadcastChannel`: the screens of open terminals and the records kept in memory | `src/thread-exchange.ts`; `tests/terminal-record.test.ts` |
| Monitors: conditions, judge monitors, batching, End/match/judgment/reminder notices | `src/monitor-subscription.ts`; screen judgment through omp's judge chain in `src/screen-judge.ts`, reached per judgment through `CompletionCoordinatorOptions.judge`, set by `createRuntime` in `src/index.ts`; subscriptions owned by `src/completion.ts` (`startMonitor`) |
| Input-wait alerts: prompt detection, quiet watcher (silent while the terminal reports a blocked status), notice | `src/input-wait.ts`; `ExecSession.watchInputWait` in `src/session.ts`; `alertNotice` in `src/completion.ts` |
| Protocol notices: per-terminal program status, progress, working directory, the wake rules (blocked/done/error statuses, notifications), the notification rate limit and the attachment gate (no wake and no rate-limit bookkeeping while the starting call or a `terminal_steps` call holds the terminal; a fold whose window closes then is sent when the call releases the terminal); the passive state in `list_sessions` and the job's progress | `src/terminal-protocol-state.ts` (`TerminalProtocolState`, `protocolSummaryLines`); the protocol wiring of `ExecSession` in `src/session.ts` (`protocolSummary`, `onProtocolAlert`, `attach`), held by `observeOpened` in `src/index.ts` from spawn until the call returns, by `runSteps` until the call returns and by `writeToSession` for a `term://` write; the `program_status` and `terminal_notification` bodies in `src/terminal-notice.ts`; status lines in `src/terminal-job.ts`; `list_sessions` in `src/index.ts`; `tests/terminal-protocol-state.test.ts`, `tests/protocol-notice.test.ts`, `scripts/manual-e2e/protocol-wake-e2e.test.ts` |
| Host session binding: the session whose own `bash` the plugin's is built on, and the settings its schema reads | `src/session-binding.ts`; `registerBash` and `sessionSettings` in `src/index.ts` |
| Copies of oh-my-omp/shared code and the shared Biome base, declared in `omomp-shared.json` | `src/omomp-shared/`; never edit a copy, shared main owns them and its sync workflow opens PRs that refresh them |
| `monitor` result details type | `src/script-result.ts` |
| Terminal yield and PTY size limits | top of `src/bash-tool.ts` |
| `terminal_steps` time limits; its size limit, the wait of a `term://` write and session limits | top of `src/step-run.ts`; top of `src/index.ts` |

## Dev loop

1. Edit files under `src/`.
2. `bun run check` (catch lint and type errors early).
3. `bun test ./tests/<relevant>.test.ts` (fast inner loop).
4. `bun run check` and `OMOMP_LANG=en bun run test` before committing.
5. In a running omp: `/reload` to pick up changes.

### Important gotchas for the dev loop

- **`/reload` does NOT affect tool calls already in flight.** Finish or
  kill the call (`kill_session` tool, or Esc on the omp prompt) before
  reloading, otherwise you'll mix old and new code.
- **If you're driving this extension's own tools from the omp session
  you're editing,** you're working against a snapshot: your edits take
  effect *after* `/reload` (or after full omp restart). Symptom: you
  change `src/keys.ts`, save, call `terminal_steps` with `key Ctrl+c` —
  still see the old behavior. Run `/reload` and retry.
- **`omp -p` (print mode) loads extensions fresh per invocation.** No
  `/reload` needed, but each run is a new process.

### Live testing on omp

```bash
omp --no-extensions -e "$PWD/src/index.ts" --no-session
```

Ask the model to start a long-running command through `bash` with
`pty: true`, drive it with `terminal_steps`, and terminate it with
`kill_session`. Bash/steps/kill must draw bash cards whose state matches the
call's exit and, once a call has returned with the terminal open, the
terminal's job in the tray (a non-zero exit fails both); a call that returned
the exit leaves no job in the tray or on the jobs page;
in the ANSI TUI the card's first row is a head row with that state, `Bash` and
the command. A `terminal_steps` call with an `idle` that takes longer than 10 s
must return with its background note and be followed by one `steps_end` notice.
In Tern a `bash` call without `pty` must look exactly as without
the plugin; monitor/set-on-exit/list use omp's default cards. Running
terminals appear in the tray, the jobs page and one status-line entry, never
as a widget above the input.
A terminal must start without a Console; `/terminals` must list it — terminal id
and label — and open its Console, which takes
typed keys and keeps the terminal running after Esc; `/terminals <job_id>`
must open one directly, and the command's notices (no interactive UI, an
unknown id, no terminals, a Console already showing) must appear where they
apply. For Tern, also check the `omp: Open terminal Console` palette entry, a
terminal's tray card and the jobs page's output pane in a real window as
[Tern Console](#tern-console) describes.

Ask the model to start a subagent that lists its tools and runs a command: it
must have omp's own `bash`, without the terminal fields, and none of
`terminal_steps`, `monitor`, `set_on_exit`, `list_sessions` and `kill_session`.

For a fresh non-interactive tool execution:

```bash
omp --no-extensions -e "$PWD/src/index.ts" --mode json --no-session \
  -p 'Call bash with {"command":"echo omp-only-ok","pty":true}. Reply done.'
```

## Running specific test files

`bun run test` runs only `tests/` (`bunfig.toml` sets the test root): pure
units, the tool-parameter refusals, the host-internals probes, the tools of a
subagent and of the main agent in real omp sessions, and the trace-invariant
suite.

```bash
# Pure units (fast, no subprocesses)
bun test ./tests/notify.test.ts \
         ./tests/session-store.test.ts

# terminal_steps: key names, then its operations over real PTY terminals
OMOMP_LANG=en bun test ./tests/terminal-steps.test.ts

# Sanitizing, bounded session-log writer on real temp files
bun test ./tests/session-log.test.ts

# Tool-parameter refusals that never start a terminal
bun test ./tests/tool-validation.test.ts

# Core invariants over real PTY terminals: no orphaned children after
# kill_session or session_shutdown, one wake per exit, stop-gate withholding
# that still delivers a terminal problem, non-consuming term:// reads, the
# compaction barrier; each oracle has a tamper case that proves it catches a fault
bun test ./tests/trace-invariants.test.ts

# The tools a subagent and the main agent have, through omp's real subagent
# executor and session, with a scripted model
OMOMP_LANG=en bun test ./tests/subagent-tools.test.ts

# omp-internal modules and instances, and every dynamic omp import,
# loaded from the installed omp
bun test ./tests/host-internals.test.ts

# The Tern plugin's manifest against Tern's schema 1 rules; window.luau in
# luau-web against a strict stub of the Tern API: the Console command and the
# language test vectors; with tern on PATH, the stub against its tern.d.luau
bun test ./tests/tern-plugin-package.test.ts

# The package's Tern plugin installer and removal against an in-process Tern CLI double
bun test ./tests/tern-plugin-install.test.ts ./tests/tern-plugin-removal.test.ts

# Bun PTY backend, directly and from a compiled executable
bun tests/bun-pty-runtime.mjs
bun build --compile tests/bun-pty-runtime.mjs --outfile /tmp/bun-pty-runtime
/tmp/bun-pty-runtime
```

### Upstream drift the trace invariants cannot see

`tests/trace-invariants.test.ts` runs omp's own extension loader,
`SessionManager`, `AsyncJobManager`, stop-gate modules and internal-URL router
from the installed omp, over real PTY children. Its remaining inputs are
stand-ins, and a change in the upstream behaviour each one replaces passes
every oracle unseen. `tsc` against upgraded host types catches only renamed or
retyped fields of these inputs. The table names what each stand-in hides and
the step that requalifies it on an omp upgrade:

| Stand-in | Upstream behaviour it hides | Requalified by |
|---|---|---|
| `stubTerminalHost` (`tests/stub-shell.ts`): the terminal runs `bash -c COMMAND` with the process environment as its seed and no mounts | How omp's shell process (`shellProcessCommand`, pi-shell) starts the command, which process group its children join and how they take SIGTERM and SIGHUP; the orphan oracle proves the group kill only for what `bash -c` starts | [Session shell](#session-shell) for what a terminal sees; [Main agent only](#main-agent-only) is the only real-omp check that no terminal process survives |
| `runtime.sendMessage` appends each notice to `sent` at once (`createHarness` in `tests/harness.ts`) | omp's message queue: when a notice reaches the model, whether an idle notice starts a turn, whether repeats merge; "one wake per exit" and the withheld wake count notices the plugin sent, not turns omp ran | [Notice delivery, monitors, input waits and lifecycle](#notice-delivery-monitors-input-waits-and-lifecycle) |
| Run events the test emits: `session_start`, `agent_start`, `session_stop` then `agent_end` with no messages, and a `tool_execution_end` after each call | Whether omp still emits them, in that order, and the values it fills in (`willContinue`, `awaitingAsyncWork`, `last_assistant_message`) | [Stop gate](#stop-gate) |
| `auto_compaction_start` and `auto_compaction_end` emitted on the compacting session's context | Whether omp emits both around every compaction, on that session's context | None |
| The `TODO_READ_EVENT` handler answering with no open items | omp-todo-ng's answer; only the request and reply shape is held to oh-my-omp/shared, through the `src/omomp-shared/todo-read.ts` copy that `verify.ts` compares | [Stop gate](#stop-gate)'s explicit `todo` decision |
| `pluginSettings` returning `{ stop: "todo" }` or `{ stop: "off" }` | How omp's `getPluginSettings` merges stored values | The `getPluginSettings` check in [Notice delivery, monitors, input waits and lifecycle](#notice-delivery-monitors-input-waits-and-lifecycle) |
| Windows: every trace describe skips on `win32`, and `tests/bun-pty-runtime.mjs` skips its descendant case there | Whether `taskkill /T /F` in `src/pty.ts` still ends a terminal's whole process tree | None |

### Manual end-to-end suites

`scripts/manual-e2e/` holds the real-process scenarios that stay out of
`bun run test` and CI: the full tool pipeline over real bash, cat and Python
REPL terminals, wake delivery and the terminal lifecycle, the Console and
`/terminals` over real PTY sessions, the session-log write failure under
`ulimit -f`, and the unsupported-host regression, which compiles the actual
entry and runs it in Node against stub host packages. Run them by hand before
committing a change to process, wake, lifecycle or presentation behaviour;
they need `python3` and `node` on `PATH`:

```bash
OMOMP_LANG=en bun test ./scripts/manual-e2e/                      # every manual suite
OMOMP_LANG=en bun test ./scripts/manual-e2e/e2e-pty.test.ts       # one suite
```

### Dual-backend UI E2E

`tests/ui-e2e.suite.ts` drives a real `omp` with this plugin against a scripted
model, once in a pseudo-terminal and once in a headless `tern serve`, through
oh-my-omp/shared's `e2e.ts` (its SDK is the `src/omomp-shared/ui-e2e.ts` copy).
It covers every UI surface the shared gate finds in `src/`: the `bash` (with and
without `pty`), `terminal_steps` and `kill_session` cards, the
`omp-actual-terminal.sessions` status entry, the `omp-actual-terminal-notice`
rows of a terminal that exits non-zero with `on_exit: "wake"`, and `/terminals`
with the Console it opens. It stays out of `bun run test` and CI; run it before
committing a change to those surfaces, from an oh-my-omp/shared checkout beside
this one, with `omp` and `tern` on `PATH`:

```bash
bun ../shared/e2e.ts . --require-tern                             # gate + both backends
bun ../shared/e2e.ts . --backend tui --filter terminal-tool-cards # one scenario, one backend
```

## Writing new tests

We use Bun's native `bun test` runner with its supported `node:test` API
(no jest, no vitest). Pattern:

```ts
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { myFunction } from "../src/my-module.ts";

describe("my-module", () => {
  it("does the thing", () => {
    assert.equal(myFunction("in"), "out");
  });
});
```

For tests that need the full tool pipeline, use `createHarness()` from
`tests/harness.ts`: it loads the named `activate` export through omp's own
extension loader with a stub terminal host and exposes typed
`call(toolName, params)`, `emit(event)` and the notices the plugin sent, so you
can drive tools directly without a running LLM. A scenario that starts real
terminals belongs in `scripts/manual-e2e/` unless it checks a core invariant in
`tests/trace-invariants.test.ts`. The default factory is the omp admission
boundary; never use a fake host there to test generic tool behavior.

## Common tasks

### Add an operation or a key to `terminal_steps`

1. An operation: add its variant to `StepAction` and its name to `STEP_NAMES`
   in `src/steps.ts`, parse it in `parseAction`, and run it in
   `StepRun.perform` in `src/step-run.ts`. If it sends input, `isInput` there
   must say so.
2. A key: add its name to `src/keys.ts`, with the encoding Tern gives it.
3. Add a case to `tests/terminal-steps.test.ts`.
4. Update the `steps` parameter description in `src/index.ts`,
   `src/topics/terminal-steps-operations.md` and the
   [operations table](../README.md#operations) in both READMEs.

### Change a documented constant

The constants in the README's `## Constants` section live in the module that
owns them: `MIN_YIELD_TIME_MS`, `MAX_YIELD_TIME_MS` and
`DEFAULT_TERMINAL_YIELD_MS` at the top of `src/bash-tool.ts`;
`STEP_FOREGROUND_MS` and `SETTLE_QUIET_MS` at the top of `src/step-run.ts`;
`MAX_STEPS_BYTES`, `TERMINAL_WRITE_YIELD_MS`, session limits and
`INPUT_WAIT_QUIET_MS` at the top of `src/index.ts`; `TERMINAL_HISTORY_CELLS`
in `src/terminal-screen.ts`, `DEFAULT_REMIND_AFTER_MS` and
`DEFAULT_JUDGE_INTERVAL_MS` in `src/monitor-subscription.ts`,
`JUDGE_DEADLINE_MS` in `src/screen-judge.ts`, `MAX_SESSION_LOG_BYTES` and
`SESSION_LOG_TAIL_BYTES` in `src/session-log.ts`, the output caps in the host's
`DEFAULT_MAX_BYTES` / `DEFAULT_MAX_LINES` (`@oh-my-pi/pi-coding-agent/tools/streaming-output`). When you touch one:

1. Update the value in its owning module.
2. Update `## Constants` (and any prose quoting the value) in `README.md` and
   `README.zh-CN.md`.
3. Check whether any test depends on the old value (search for the number
   literal).

### Add a new output-result field

1. Add it to `ProcessResultDetails`, `KillResultDetails`, or their shared
   envelope in `src/tool-result.ts`.
2. Populate it in `finalizeProcessResult()` / `finalizeKillResult()`.
3. Add it to `renderProcessResultText()` / `renderKillResultText()` only when
   the model needs the field in textual content (details are TUI/session data).
4. If the TUI should show it, update the display adapter in
   `src/omp-presentation.ts`.
5. Add a pure assertion in `tests/tool-result.test.ts` and an end-to-end
   assertion in `scripts/manual-e2e/` when process lifecycle matters; update
   the response example and API tables in both READMEs.

Never put an unbounded value in `content` or details and expect
`renderResult` to hide it: model bounds must hold independently of display.
Child bytes go through the session's `TerminalScreen` first; pass its rendered
text through `sanitizeOutputText()` before model/session/TUI use. Only the
on-disk log with `OMP_ACTUAL_TERMINAL_RAW_LOG=1` holds the raw stream, capped
at 8 MiB. Keep renderer-side sanitization as defense for legacy results and
fallback content.

### Tune TUI rendering

Tool result cards: `src/omp-presentation.ts` draws `bash`, `terminal_steps` and `kill_session`.
Other tools use omp's default cards. Keep model content and persisted details unchanged by
display adapters. Update `tests/omp-presentation.test.ts`, then exercise the
actual omp ANSI TUI and Tern path. A missing or reshaped required omp module
must fail factory loading before tools register, not fall back to another
rendering.

The Console and `/terminals`: `src/tern-terminal-hud.ts`, covered by
`tests/tern-terminal-hud.test.ts` and, over real PTY sessions,
`scripts/manual-e2e/tern-terminal-hud.test.ts`.

## Debugging aids

- **Terminal records** in `terminal.d/` of the conversation's artifacts
  directory: `<job_id>.json` (owner, command, times, ending),
  `<job_id>.screen.json` (history and final screen) and
  `<job_id>.log`, the child's readable, sanitized output with
  alternate-screen markers, capped at 8 MiB (newest ~4 MiB kept under
  `[log truncated: earlier <N> bytes omitted]`). Run omp with
  `OMP_ACTUAL_TERMINAL_RAW_LOG=1` to capture the
  raw byte stream (still capped) and inspect it with a non-executing viewer to
  diagnose ANSI / control-sequence issues.
- **`details.output` vs `content[0].text`**: the LLM reads
  `content[0].text` (structured); the TUI renderer reads
  `details.output` (clean body). If the TUI shows a header like
  `[still running]\njob_id: …` verbatim, the renderer is failing
  and falling back to omp's default. Check `src/omp-presentation.ts`.
- **`read term://`** (from the LLM side) is the quickest way to audit every
  terminal of the conversation, open and closed, with its agent and ending;
  `list_sessions` shows the open ones.
- **omp's `/reload` output** echoes the extensions it loaded — check
  that this extension is among them.

## Checking omp compatibility

Review [oh-my-pi](https://github.com/can1357/oh-my-pi) release notes and the
extension API, bash renderer, theme, native rendering and internal-URL seams
listed under [omp upgrade requalification](#omp-upgrade-requalification).
The host must continue to identify itself through `ExtensionAPI.arktype`.

The host packages are the `@oh-my-pi/*` devDependencies and peerDependencies
at `latest` / `*`; every type that describes the host, including the host
modules the factory loads, comes from their exports, and TypeBox comes from
`@oh-my-pi/omptype/typebox`. Two workflows check every PR and every push to
`main`, both from the locked `bun.lock`. `omomp-check` is this repository's own
job: it checks out oh-my-omp/shared (the branch named like this one when it
exists, else main) and runs its `check.ts`, which runs the dependency
convention, `bun install --frozen-lockfile`, `bun run typecheck`, the omomp gate
(`deps.ts gate`), `bun run lint`, `bun run test` and the comparison of
`src/omomp-shared/` with shared. A manual dispatch can first upgrade every
`@oh-my-pi/*` package to its newest release (`upgrade_host`) and maintain this
repository's tracking issue (`report_issue`); the daily upgrade run is
oh-my-omp/shared's `upstream-watch` workflow. `ci.yml` runs the install,
`bun run typecheck`, `bun run lint` and `bun run test` on Linux, macOS and
Windows, plus the Bun PTY runtime fixture from source and from a compiled
executable. A host type change therefore fails `bun run typecheck` in the
daily upgrade run before an omp release reaches users; refresh `bun.lock` with
`bun update` when it does. Reproduce the check locally with
`bun ../shared/check.ts --root . --skip-install` from a sibling checkout of
oh-my-omp/shared.

Run `bun run check` and `OMOMP_LANG=en bun run test`, then validate the actual
installed omp runtime. Stub-host tests alone do not qualify host
compatibility. Confirm checkout loading, `omp plugin install` loading through
`omp.extensions`, bash/steps/kill cards, and Tern terminal interactions;
required host modules must fail loading rather than silently degrade. Record
observed qualification in `CHANGELOG.md` with environment and evidence.

## omp upgrade requalification

Each seam below is a host contract the plugin depends on. On an omp upgrade,
check the named exports and run the listed real-omp scenario. The agent
registry, AgentSession's `asyncJobManager` and the Console's
`pty-console.tsx` are reached only through `src/host-internals.ts`;
`tests/host-internals.test.ts` imports them from the installed omp and fails
when one is renamed or moved.

### Tool text and topics

On omp upgrades, read every installed tool's topic index (`help://<tool>`), all
advertised `help://<tool>/<topic>` addresses, and an unknown topic per tool
through real `read`; known topics must return body-only Markdown and unknown
ones an error. Stop/config diagnostic changes must retain structured reasons
until human notification generation and preserve environment-only language
selection; requalify a malformed section warning in both English and Chinese.

### Top-level mount

In a real `omp --mode rpc` session, `get_state` `dumpTools` (top-level
definitions only) must list all six tools before the first prompt, none of them
may be mounted as tool
commands, and omp must still read no `promptSnippet`/`promptGuidelines`.

### `exec.initFile`

Through real omp: with a user value whose file defines an alias and an
export, a terminal in the session's shell, under zsh and under bash must show
both, a `bash` call without `pty` must show neither, and a project
`.omp/plugin-overrides.json` value must replace the user one.

### Session shell

`loadTerminalHost` imports `config/settings`'s
`settings`, `registry/agent-registry`'s `AgentRegistry`,
`exec/bash-executor`'s `executeBash`, `exec/settings`'s
`cfgBashGitGuard`, `exec/non-interactive-env`'s `buildNonInteractiveEnv`,
`exec/shell-process`'s `shellProcessCommand` and `shellMounts`,
`internal-urls/router`'s `InternalUrlRouter`, `internal-urls/url-filesystem`'s
`InternalUrlFilesystem` and `UrlFsError`, `task/settings`'s `ovnfsCommand`,
`tools/settings`'s `cfgLaunchEnabled` and `config/registry`'s `lookup`, which
must still find `spotlight.experiment.enabled`; `@oh-my-pi/pi-utils` must still export
`procmgr.isCmdShell`. A missing export fails loading. The seed repeats
`BashTool`'s private session seed (`tools/bash.ts`): compare its session key,
seed key, minimizer, git guard and overlay options with the current one on
every upgrade, and check that the session's tool session still carries the
Spotlight experiment exactly when `spotlight.experiment.enabled` is on
(`sdk.ts`, `startSpotlightExperiment`). The mounts call `shellMounts` without a
tool session and add the attachment lines themselves from the bound session's
`getImageAttachments()`: compare them with `shellMounts`' own attachment loop.

Through real omp, interactive and `omp -p`: after
a `bash` call exports a variable, defines a function and an alias, a terminal
without `shell` must see all three, read `local://`, `skill://` and an
attached image's `attachment://1` (`omp -p @image.png …`), see them again with
`PI_SPOTLIGHT_EXPERIMENT=1`, and start in a URL `cwd`; one with
`shell: "/bin/sh"` must see the export only and
refuse a URL `cwd`; an explicit `shell: "C:\\Windows\\System32\\cmd.exe"` must
fail with one notice and no cmd process; an explicit `shell` that does not
exist must return `spawn … ENOENT` and no output rather than another shell;
later input writes, kills and listings must repeat the session's shell; and
the default `cwd` must still follow omp's cwd.
`OMP_ACTUAL_TERMINAL_BASH` names the bash a bash selection resolves to.

### GitHub view cache

The factory imports omp's
`tools/gh-cache-invalidation.invalidateGithubCacheForBashCommand` and calls it
with the raw `command` before spawning a terminal, as `BashTool.execute` does.
Requalify that this export still exists and that a `gh issue close` in a
terminal makes the next `issue://` read refetch.

### Tool registration

At the main agent's `session_start` the plugin registers its five terminal tools,
then takes the session's own `bash` and registers it
again with its increments (`nativeToolIncrement`, the
`src/omomp-shared/tool-entry.ts` copy): the schema, the description and topics,
the cards and the execution. Approval and approval details stay the native
tool's, and `help://bash/shell` carries its description. A session the plugin
cannot bind, or one without `bash`, keeps omp's own tools. A call without
`pty: true`, or with `name`, goes through `ctx.invokeTool`, which must still run
the built-in tool unwrapped (not approved again) with the call's signal and
update callback. Tools registered in `session_start` must still be active at the
first model request, and at the first one after `/new`, `/resume`, a branch and
`/reload`, in the order omp gives tools registered by a factory: built-ins, then
the others by name (`presentationOrder`). omp's tool proxy must still read
`description`, `parameters` and `formatApprovalDetails` from the definition on
every access.

On omp upgrades compare `BashTool`'s schema (`tools/bash.ts`) with
`src/bash-tool.ts`. Then, in real omp: `/dump` in an interactive session and
`omp -p` must show the same `bash` fields, `pty` and the terminal fields
included; a `bash` call without `pty` must keep omp's own approval, execution
and result, and in Tern its card, named services included; a terminal call with an allowed
leading `NAME=value` (`bash.allowedEnvVars`) must pass approval while
`--approval-mode always-ask` still prompts, a denied call must spawn nothing,
and the confirmation must show omp's own details. Requalify the session
binding too: registry registration before `session_start`, `ctx.agent.id`,
the exact `sessionManager` identity and live `session.settings`;
switches/branches must keep the same session without a registry lookup.

### `term://` resources and screenshots

`@oh-my-pi/pi-coding-agent/internal-urls`: `InternalUrlRouter.instance()` must
share the production `read` router; after `registerInternalScheme` (the
`src/omomp-shared/internal-url.ts` copy) reports `registered`,
`getHandler("term")` must return the handler object just registered, whose
spec and methods the router consults per request. The handler uses
`{backing: "file", selectors: "lines", immutable: false}`: `locate()` returns
a path only for `/screen.png`, null for text. Its context must still carry the
caller's `session` with `getArtifactsDir()`, equal to
`ctx.sessionManager.getArtifactsDir()` in the main agent and every subagent,
and `localProtocolOptions.getSessionId()`. `read` must pass `linePage` and,
for a resource that returns one, show its `notes` after the content; other
readers get the notes at the end of the content. Read all retained rows,
`/screen`, the bare read inside `tmux` (it must equal `/screen`),
positive/negative pages, head/tail and unknown-key/page errors through real
`read`; confirm a subagent, on the main thread and in a worker thread, reads the
main agent's address and the `term://` list while the terminal is open and after
it closed, and gets `not_terminal_owner` for a write to an open one. Confirm that
post-exit/kill access and two reloads preserve URLs
without consuming observations or re-registering, and after quitting with a
terminal running the resumed conversation reads its last screen.
Requalify root `@oh-my-pi/pi-natives.rasterizeSvg`: PNG bytes, system-font
CJK, palette/RGB and attributes, the 16,777,216-pixel limit, and real `read`
image blocks. Check one live session across dark/light themes, frozen
appearance, Live outline cursor versus Frozen no cursor, and concurrent
private PNG paths. Successful screenshots rely on OS temporary-file cleanup
because the path-only host API supplies no read-complete callback.
Upgrading an already running text-only handler requires one omp restart;
reloads of the same version do not.

### Terminal jobs

`@oh-my-pi/pi-coding-agent/async/job-manager` must still export
`AsyncJobManagerApi` whose `register(type, label, run, {ownerId, process, foreground, queued, holdsRun})`
returns the job id (named from `process.command`, e.g. `npm-test`), calls
`run` with an abort `signal` and a `reportProgress(text)` that sets the job's
`progressText`, and throws its own
error at the running-job limit; `run`'s returned text must become the job's
`resultText` and its thrown message its `errorText`; `backgroundJob(id)` must
promote a foreground job and `releaseForegroundJob(id)` must drop one whose
result returned inline; `watchJobs(ids)` / `unwatchJobs(ids)` and
`acknowledgeDeliveries(ids)` must keep a job's result out of delivery and out
of the run's awaited work, and `cancel(id)` must abort `run` and keep the job
`cancelled` whatever `run` returns, and
change nothing for a job that is no longer running. The bound
AgentSession must still expose `asyncJobManager`, and a job owned by
`MAIN_AGENT_ID` must be listed and cancellable on
the session's jobs page. Through real omp:
the jobs page and `/jobs` must list the terminal under its label
(its `title`, else the command); an exit 0 must show the job
completed, a non-zero exit failed and `kill_session` cancelled, each with the
  last screen above how it ended on the jobs page and the tray card, whose
`progressText` takes that text too; cancelling the job from the jobs page must
end the terminal as the Console's End does; a call that returned the
terminal's exit must leave no job on the jobs page, in `read proc://` or in
`wait`'s `Finished earlier:` list; and a running terminal alone must not keep
the run awaiting background work.

### Notice delivery, monitors, input waits and lifecycle

Through real RPC and interactive hosts: an `omp-actual-terminal-notice` sent
during a run must reach the model as a `developer` message at the next step
boundary (`/dump`) and start no turn after the final answer, and one sent
while idle must start a model turn without an additional user prompt. Verify
monitor default/custom limits, batching, advisory, last partial output,
human/model termination, End/wake merging, rendered prompts and redraws, and
the notice drawn in ANSI and Tern as one section with a row per notice (label,
`job_id`, reason) in the omomp language. With a short
`remind_after_ms`, a silent monitor must send exactly one `monitor_silent`
notice on its own, and a delivered match must restart its clock. Without any
monitor, a real whiptail/debconf dialog (`ucf --debconf-ok` on a modified file
in a Debian container through a `bash` terminal) and an apt `[Y/n]` prompt must
each enqueue one `input_wait` notice that triggers a turn, and none while an
attached call shows the prompt. A terminal that prints OSC 7501 `blocked`
must wake the agent with one `program_status` notice and no `input_wait`, and
an OSC 9 notification with one `terminal_notification`, while `working`,
OSC 9;4 progress and OSC 7 only change the status lines and `protocol` details
in `list_sessions` and the job's progress text; neither wakes for a report
printed while the `bash` call that started the terminal or a `terminal_steps`
call (including a report printed in reaction to its input) holds the
terminal, before or after that call returns.
For the end of a terminal, an interactive shell that started a background job
and exits must leave `list_sessions` at once with that job gone, and its
`term://` address must read as closed.
`@oh-my-pi/pi-coding-agent/extensibility/plugins/loader` must still export
`getPluginSettings(plugin, cwd)` returning the merged stored values without
defaults.

### Stop gate

`agent_end` must still carry `willContinue` and `awaitingAsyncWork`, and
`session_stop` must still fire for main-agent final stops with
`last_assistant_message`; the functions `loadStopHost` loads must exist with
the shapes `stop-gate.ts` parses, and the bound AgentSession must still expose
`settings`, `modelRegistry.resolver`, `sessionId`, `sessionManager` and
`agent.metadataForProvider`/`telemetry`. Through real omp with an open
background terminal: after a final answer that finishes the task, a
terminal's `on_exit: "wake"` exit must start no turn while a
non-zero exit starts one with `abnormal_return`; an answer that leaves work
open must deliver one merged notice; a notice raised during a long tool call
must reach the model right after that call's result, in the same run;
`stop: off` must drop `abnormal_return` notices and keep monitor and protocol ones; and `judge`,
`llm` and `todo` must each decide when chosen explicitly.

### Judge monitors

`@oh-my-pi/pi-coding-agent/judgment` must still resolve a chain whose
`judge({state, questions}, {signal})` accepts a `choice` question and answers
`answers.<name>.choice`, rejecting on failure. Through real omp with a session
whose screen changes from an unready to a ready state worded differently from
the intent: a judge monitor with a short `judge_interval_ms` must stay silent
on the unready screen, deliver one `monitor_judge_match` notice quoting the
ready screen that triggers a turn, and appear in `list_sessions` as
`judge=… every=…`; with no judge model bound, starting must fail with
`judge_unavailable`.

### Main agent only

`@oh-my-pi/pi-coding-agent/registry/agent-registry` must still export
`MAIN_AGENT_ID` and `AgentRegistry` with `global()` and `get(id)`, and the
`session_start` context must still carry `ctx.agent.kind`, `sub` in every
subagent and `main` in the main agent, `omp -p` included.

Through real omp, a subagent on its first run, an isolated one, one in a worker
thread, one woken after it was parked and one whose agent file names the
terminal tools must run without an error, have omp's own `bash` and none of the
five terminal tools, and get `undefined` from `terminalOpener`. With a terminal
open each time, `/new`, `/resume`, `/fork`, a branch and quitting must leave no
process of the terminals.

### Presentation

Package installation validation must still await the extension factory and
propagate its rejection.

### Tern Console

omp's
tray (`@oh-my-pi/pi-coding-agent/modes/tray`) must still draw a job card's
output from the job's `progressText` and open the jobs page on the card's job
from its Open, and the jobs page's output pane must still read `progressText`
while the job runs and `resultText`/`errorText` once it settles
(`inspectAsyncJob` in `session/async-job-views`). Tern must still draw
`omp.overlay.console` as a card at the pane's top, with
`omp.console.head` and `omp.console.command` in its title line, and omp's own
Console (`ui/overlays/panels/pty-console.tsx`) must still use the same sheet,
title line and grid. Tern's `plugin install --force`
must still install the package's `tern-plugin/` into Tern's plugin directory
with its manifest's `id`, `version` and `window`, and `plugin list --json`
must report the installed copy so the factory can compare its content; a copy
linked with `tern plugin link` must stay untouched.
Tern's `plugin list --json` (`plugins[].id`),
`remove ID --json`, its exact `is linked; use unlink` answer and
`unlink ID --json` must retain their contract for the removal of the old
`omp-unified-exec` Tern plugin, with a 75-second timeout covering Tern's
60-second reload wait.

Check it in a real Tern window (`tern --control`; Luau plugins and their
palette entries load only in windows, not in `tern serve`), with the owner's
settings, isolated `TERN_CONFIG_DIR` and `TERN_DAEMON_SOCKET`, a running turn,
a background agent and a background bash job, at 1100×850 and 700px width,
with a light and a dark appearance (`palette "Dark appearance"`; `theme dark
NAME` only picks the dark theme), both with no Tern plugin and with
omp-todo-ng's extension and Tern plugin. A terminal's tray card, its closer
look and the jobs page's output pane must show its current screen and follow a
change within a second; the
card's Open must show the jobs page with the terminal selected, and every job
must keep the page's list, detail, Cancel job and Close unchanged. The palette
must offer `omp: Open terminal Console`; running it with an omp agent pane
focused must list that session's terminals and open the picked one's Console,
and with no omp pane focused it must only show the `No omp pane is focused`
toast. `/terminals` typed into omp in Tern must do the same, and a Console
already showing must make both entries notify instead of opening a second
one. The Console of a terminal whose history outgrows it must show the newest
line and End and Leave, with the earlier lines folded under their count, in Tern
and in the ANSI TUI. A Tern config holding the old `omp-unified-exec`
plugin must list no `omp-unified-exec` after loading.

## Recording README demos

A README demo is a real omp turn in a headless Tern session, filmed by Tern's
own `record` scenario command and stored as `docs/assets/OUT.mp4` and
`OUT.gif`. Record it again when the Console, the tool cards or the tray change visibly.

1. Start a headless Tern with your normal configuration:
   `tern serve --control $D/ctl.sock --out $D/out`, `$D` under `/tmp`. Its
   session lives in that process, apart from your windows. Pass
   `--control $D/ctl.sock` to every `tern ctl`: inside a Tern pane a call
   without it drives your own window. omp's native rendering and the
   tool cards need no Tern plugin, so `serve` shows them.
2. Drive it with `tern ctl --control $D/ctl.sock --file SCENARIO`:
   `size 1120 760 2`, `appearance dark`, `ready`, then `run` a launcher script.
   A pane of `serve` has a temporary `HOME`, where omp finds no login, so the
   script gives omp yours; `TMPDIR` makes session logs show `/tmp` rather than
   the per-user temp directory:

   ```bash
   export HOME=YOUR_HOME TMPDIR=/tmp OMOMP_LANG=en
   cd DIR
   exec omp --no-extensions -e REPO/src/index.ts --no-session --no-title \
     --hide-thinking --model MODEL
   ```

   Loading the extension this way updates the Tern plugin installed for you when
   it differs from `REPO/tern-plugin`. `--no-extensions` also drops
   extension-provided model providers; pick a model your own login or
   `models.yml` provides. Send `/new` before `record start NAME fps 30`:
   it clears omp's startup notices, which can name the signed-in account.
   For lazygit, `DIR` is a throwaway repository with a local `Demo` author,
   and `LG_CONFIG_FILE` points at a config with `disableStartupPopups: true`
   and `gui.showRandomTip: false`.
   Reset that repository by emptying it, not removing it: omp crashes on
   `process.cwd` when its working directory disappears.
3. Type prompts one character per `type` with `wait 28` between them (a
   prompt cannot contain `"`, which ends the scenario string), and switch to
   `record speed 3` while a model turn runs. A turn has ended when
   `tern ctl tree` shows `Worked for …` and no `Working`; a terminal notice
   may still start a short one after it.
4. `record stop`, then `mkdir -p docs/assets` and encode
   `$D/out/serve/NAME.mp4` into `docs/assets/OUT.mp4` and `OUT.gif`:

```bash
ffmpeg -i NAME.mp4 -vf "scale=1680:-2:flags=lanczos,fps=30" -c:v libx264 \
  -preset slow -crf 24 -pix_fmt yuv420p -movflags +faststart -an docs/assets/OUT.mp4
ffmpeg -i NAME.mp4 -vf "fps=12,scale=960:-1:flags=lanczos,palettegen=max_colors=128:stats_mode=diff" palette.png
ffmpeg -i NAME.mp4 -i palette.png -lavfi \
  "fps=12,scale=960:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=none:diff_mode=rectangle" docs/assets/OUT.gif
```

Check every frame for account names, home-directory paths and tokens before
committing. GitHub does not play a repository-relative MP4 inline, so a README
shows a demo's GIF and links its MP4.

## Package delivery

Nothing is published to npm. The `release` branch is the published channel,
moved daily at 02:00 GMT+9 by the `omomp-release` workflow, while `main` is
development. A run promotes `## [Unreleased]` of `CHANGELOG.md` to a version
section, bumps `package.json` and `tern-plugin/plugin.toml` to the same
version (it fails when the two disagree), and moves `main`, the tag and the
`release` branch together; a run with no top-level item under `## [Unreleased]` pushes
nothing. Users install the Git source with:

```bash
omp plugin install https://github.com/oh-my-omp/omp-actual-terminal#release --force
```

`files` in `package.json` includes `src` (with `src/topics/*.md`),
`tern-plugin/` (the Tern plugin the factory installs), `vendor/` (the
libghostty-vt Wasm module the terminal screen loads), `README.md`, `LICENSE`
and `CHANGELOG.md` (the `omomp.changelog` declaration). Keep required runtime
files inside that package set.

## Commit conventions

Match the existing history: Conventional Commit types (`feat`, `fix`, `docs`,
`test`, `refactor`, `ci`, `chore`; `!` marks a breaking change) with a terse
present-tense summary and the issue number:

```
fix: sample alternate rows before cursor-moving CSIs too (#84)
```

Keep each commit focused (one feature / fix). `git log --oneline` for
prior commits gives a sense of scope.

## Sources to read before changing core behavior

- The plugin's behavior is defined by the READMEs, the implementation and its
  tests.
- Codex's `unified_exec`
  ([`codex-rs/core/src/unified_exec/`](https://github.com/openai/codex/tree/main/codex-rs/core/src/unified_exec))
  is useful for comparing shared session semantics and candidate fixes.
- omp's built-in `bash` renderer and extension APIs:
  [oh-my-pi source](https://github.com/can1357/oh-my-pi), especially
  `packages/tui/src/tools` and `packages/coding-agent/src/extensibility`.

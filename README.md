# omp-actual-terminal

English | [简体中文](README.zh-CN.md)

Long-lived terminal sessions for [oh-my-pi](https://github.com/can1357/oh-my-pi)
(omp). The plugin takes over omp's `bash` with
`pty: true`: long commands, interactive programs (REPLs, TUIs, `ssh`, `sudo`),
concurrent computation and dev-time daemons run in a PTY session of the
session's own shell, which the model drives with input, reads and monitors
instead of a single blocking call. Every other `bash` call stays omp's own.
Sessions keep running between turns and end with the conversation, with no
deadline unless the call sets one. The main agent has them, with or without a
UI (`omp -p`). A terminal never interrupts
the person when it starts: nothing opens on its own. A human watches it and
types into it whenever they ask for its Console — `/terminals` in the ANSI TUI,
or this package's Tern plugin entry in Tern.

[![An agent and a person share a Python REPL in Tern](docs/assets/demo.gif)](docs/assets/demo.mp4)

The agent starts `python3 -q` in a terminal and types `x = 21` with
`terminal_steps`. The person runs `/terminals`, picks that terminal, types
`y = x * 2` in its Console and leaves with Esc; the terminal keeps running.
Asked to print `y`, the agent types `print(y)` in the same terminal and reads
42. Recorded in Tern with omp 19.9.0 and Nemotron 3 Ultra
(`nemotron-3-ultra-550b-a55b`); model turns play at 3× speed. Full-resolution
video: [docs/assets/demo.mp4](docs/assets/demo.mp4).

[![An agent and a person share lazygit in Tern](docs/assets/demo-lazygit.gif)](docs/assets/demo-lazygit.mp4)

A full-screen program works the same way. The agent opens lazygit in a terminal
and, with `terminal_steps` alone, stages only `src/todos.ts` and commits it as
`feat: toggle todos`; `README.md` stays unstaged. The person runs `/terminals`,
picks the same lazygit and sees it in colour in the Console, presses `4` to show
the new commit and its patch, and quits with `q`; the Console closes with the
terminal. Recorded in Tern with omp 19.9.0 and Claude Haiku 5.5; model turns
play at 3× speed. Full-resolution video:
[docs/assets/demo-lazygit.mp4](docs/assets/demo-lazygit.mp4).

## Install

```bash
omp plugin install https://github.com/oh-my-omp/omp-actual-terminal#release
```

`#release` is the published channel; `main` is the development branch, and a
new version is published from it daily at 02:00 GMT+9. Nothing is published to
npm.

Updates use the same command with `--force`:

```bash
omp plugin install https://github.com/oh-my-omp/omp-actual-terminal#release --force
```

The extension ships a Tern plugin of its own (`omp-actual-terminal`, in this
package's `tern-plugin/`), which adds the `omp: Open terminal Console` entry to
Tern's command palette. Versions up to 0.14.7 installed a different one
(`omp-unified-exec`); when `tern` is on PATH, loading the extension (including
install validation) removes that copy or link through Tern's own CLI, then
installs or updates its own plugin from the package. A copy linked with
`tern plugin link` is left untouched. Without `tern` nothing runs; if Tern
fails, loading fails with its diagnostics.

This plugin supports only omp running on Bun 1.4+ (omp is a compiled Bun
executable). Pi and other non-omp hosts fail immediately at the extension
factory with an explicit “only supports omp” error. Every session uses Bun's
native `Bun.Terminal`; a host without `Bun.spawn` and `Bun.Terminal` fails at
that same factory before omp modules load or any tools register.

## UI language

Human-facing notifications, the status line, the omp bash card annotations, the Tern
Console and the Tern plugin's palette entry follow `OMOMP_LANG` (`en` or `zh`,
case-insensitive).
When it is unset or invalid, the plugin uses the first non-empty `LC_ALL`,
`LC_MESSAGES`, or `LANG` value (`zh*` selects Chinese); otherwise it uses English.
For language selection this plugin does not read an `omomp` file. Tool labels
resolve the environment once when registered for each session;
notifications, the status line, renderers, and the Console resolve it when generating their
display text. Tool descriptions, prompts, protocol values, and model-facing tool
results remain in English.

## What it does

- **Sessions, not calls.** `bash` with `pty: true` starts a process in a PTY
  and returns within its yield window with output so far and a random
  `job_id`, never used twice; on later turns `terminal_steps` types and presses
  keys in that terminal, one operation per line, several in one call. Read
  `terminal_url` for state/content and use `monitor` to wait for output or
  completion. Several open
  terminals are told apart by their ids alone. Cancelling a call never kills
  the process. A terminal has no deadline unless the call sets `timeout`, and a
  process that exits is never restarted.
- **Terminals belong to the main agent.** Only the main agent opens and
  operates them. A subagent has omp's own `bash` and none of the five terminal
  tools; every agent of the conversation can read a terminal. A terminal ends
  when its main process exits, when it is killed or times out, or when the
  conversation ends. Processes it left in the background end with it. See
  [Terminal lifecycle](#terminal-lifecycle).
- **Terminals are omp jobs.** Each terminal is registered as an omp job
  before its process starts. Once its call returns with the terminal still
  open, omp's jobs page lists it; cancelling the job there ends the terminal
  the way the Console's End
  does. The job has an id of its own there, such as `npm-test`, which no
  terminal tool accepts. A call that returns the terminal's exit itself leaves no job behind:
  neither the jobs page nor `wait` reports that terminal afterwards, also not
  as a result never read. The job ends with the terminal: exit 0
  completes it, a non-zero exit, signal, `timeout` or failure
  fails it, and `kill_session` or a human's kill cancels it. It never delivers
  a job result to the model (terminal notices report the terminal), and a
  running terminal does not keep a run awaiting background work; an explicit
  `wait` does wait on it, as on the agent's other jobs. Terminals
  count toward omp's running-job limit (`async.maxJobs`); at the limit the
  call fails with omp's own message and nothing starts. A session omp's agent
  registry does not resolve has no job manager, so it cannot open a terminal.
- **The session's shell.** Unless the call names a `shell`, the terminal runs
  omp's own shell (bash 5.3 syntax) started from where the session's earlier
  `bash` calls left it: exported variables, functions, aliases and the
  session's URL paths (`local://`, `skill://`, …) are there. A named `shell`
  keeps the exported environment only. `cmd` is refused instead of launched.
  Every result names the shell it started, so the model writes that shell's
  syntax.
- **omp's own approval.** A terminal call is judged by omp's bash approval,
  with the same `bash.patterns`, environment allowlist and approval mode as
  any other `bash` call.
- **Output is what a terminal shows.** Every session runs through a headless
  terminal emulator, so progress bars, redraws and full-screen programs return
  the current screen plus unseen history while running, not every redraw
  appended. Exited results contain only the final active screen;
  `terminal_url` recovers earlier retained rows. The emulator answers
  the terminal queries a real terminal would (cursor position, device
  attributes, default colours), so programs that wait for them, or pick a light
  or dark palette from them, behave as in a real terminal.
- **Bounded output, full recovery within a cap.** Every result the model sees is
  tail-capped at 50 KiB / 3000 lines and stripped of terminal controls; the
  readable output of every session, up to 8 MiB, is written to `log_path`.
- **Records stay with the conversation.** Every terminal leaves a record in
  the conversation's artifacts directory: its history, final screen, command,
  working directory, times and how it ended. Any agent of the conversation
  reads it at `term://<job_id>`, also after omp quits and the
  conversation is resumed. See
  [Reading terminals on omp](#reading-terminals-on-omp).
- **Several inputs in one call.** `terminal_steps` runs lines such as
  `line npm test`, `idle 2s` and `key Ctrl+c` in order. Operations still
  unfinished after 10 seconds go on in the background, and one notice reports
  how they end.
- **One notice channel.** Wakes, monitor returns and reminders, the end of
  background operations, input-wait
  alerts, program status and notifications from the program itself, and
  abnormal returns are all terminal notices: each names the
  terminal by `job_id` and its label (the `title` given to its `bash`
  call, else the command), with a short
  reason. A running agent reads them at its next step boundary, as omp-todo-ng
  delivers its reminders; an idle agent is woken with a turn of its own rather
  than seeing them at the user's next prompt.
- **Quiet after finished work.** When the main agent stops, its final response
  is judged (OMP's judge, else `@smol`, else the todo list) before any notice
  goes out; if the work is done, only a terminal problem (`abnormal_return`, or
  a `program_status` error) starts a turn until the next run. See
  [Finished work](#finished-work).
- **Opt-in completion wake.** `on_exit: "wake"` resumes the agent once when a
  backgrounded process exits unobserved; `set_on_exit` disarms it.
- **Await matching output.** `monitor` watches an existing session without
  consuming output, wakes for matching batches, for new screens a judge model
  finds meet a stated intent, or for completion, and defaults to at most ten
  successful returns. A monitor that has not returned for 20 minutes reminds
  the agent once to check the session.
- **Input-wait alerts.** With or without a monitor, a session whose screen
  settles on a prompt the agent has not seen (a debconf/whiptail dialog such as
  the sshd_config question during `apt upgrade`, `[Y/n]`, a password, a pager)
  wakes the agent, unless its program reports an OSC 7501 `blocked` status,
  which wakes the agent by itself.
- **Program status and notifications.** A program that reports through the
  terminal protocol itself (OSC 7501 status `blocked`, `done` or `error`, or a
  non-empty OSC 9, 777 or 99 notification) wakes the agent without a monitor;
  its other reports (`working`, `idle`, progress, shell-integration marks,
  title, working directory, bell) never wake it. See
  [Program status and notifications](#program-status-and-notifications).
- **omp-native presentation.** `bash`, `terminal_steps` and `kill_session`
  render as bash cards built from omp's own UI nodes (command line, output,
  a state line with the exit code, terminal id and wall time, error tone), in the
  ANSI TUI and in Tern alike; in Tern a `bash` call without `pty` keeps omp's
  own card.
- **A Console for a human, on demand.** Starting a terminal opens nothing. In
  the ANSI TUI `/terminals` lists the session's open terminals — terminal id
  and label — and opens the Console of the one picked;
  `/terminals <job_id>` opens that one directly. Tern has the same command, and this
  package's Tern plugin adds a palette entry that runs it in the focused omp
  pane. In the Console, watch the terminal's newest output, type into it and
  leave it running, or end it, without a tool call.

## Tern Console

When omp renders natively in Tern:

- **The screen in the tray and on the jobs page.** Once a terminal's call
  returns with it still open, its job carries its current screen, preceded by its
  program status and progress lines when the program reports any, updated
  within half a second of a change to the screen or those lines: the tray card shows its last lines, the
  card's closer look more of them, and
  the jobs page's output pane the whole screen. Once the terminal ends,
  the tray and the jobs page show its last screen followed by how it
  ended. The tray card's Open goes to the jobs page with that terminal
  selected.
- **Opening the Console.** No terminal opens its Console when it starts. In
  Tern, the palette entry `omp: Open terminal Console` (`omp：打开终端控制台`
  when the UI language is Chinese) asks the focused omp pane to run
  `/terminals`; with no omp agent pane focused it only raises the toast
  `No omp pane is focused` (`没有聚焦的 omp 窗格`). `/terminals` lists this
  session's open terminals — terminal id and
  label — and opens the Console of the one picked; `/terminals <job_id>`
  opens that one. Terminal ids
  autocomplete as the argument. The command notifies instead of opening when
  the UI cannot show a Console, the id is unknown, no terminal is open, or a
  Console is already showing in that UI: one Console per UI. A Console closes
  itself once its terminal ends, and leaving it never stops the
  terminal, so the same entries reopen it later.
- **Console.** The Console shows a terminal in the card of omp's own Console,
  floating at the top of the pane over the live transcript, at most 100 columns
  wide and 60% of the pane high. Its title line has the terminal id, the label
  and two buttons: − is Leave and × is End. It shows the newest rows of its
  retained history and current screen in colour, as many as the Console's grid
  has rows, following new output. Earlier rows fold under a count of them
  (`… N more lines` in the ANSI TUI; in Tern a `N earlier lines` row that
  expands them), so the newest output, End and Leave stay in view however long
  the history grows. Typed keys go to the terminal as omp's Console sends them,
  so the model sees their effect, and what the model types with
  `terminal_steps` shows here at once. Esc / Leave closes the Console and leaves
  the terminal running; End ends it as a person's kill, and its job shows as
  cancelled.
- **Size.** While the Console is open the terminal takes the Console's grid,
  which the model then reads as well; leaving gives the terminal back the
  `cols`/`rows` its call started it with. A terminal in a
  [Tern panel](#tern-panels) keeps the panel's size.

In omp's ANSI TUI the Console opens, when `/terminals` asks for it, as a sheet
at the foot of the screen, with the same head and keys, and Leave and End as
labelled buttons under the terminal's screen. Tool
results stay plain text; explicit `read term://…/screen.png` requests return
images.

**Tern plugin.** The Console uses omp's own overlay role
(`omp.overlay.console`), so Tern's built-in styles draw it. That role is a
presentation contract of omp and Tern, requalified on upgrades. The package
ships one Tern plugin of its own, `tern-plugin/` (`omp-actual-terminal`), only
for the palette entry. When `tern` is on PATH, loading the extension installs
it into Tern — `tern plugin install <the package's tern-plugin directory>
--force` when the installed copy is missing or differs from the package's —
and leaves a copy linked with `tern plugin link` as it is. It also removes the
`omp-unified-exec` Tern plugin that earlier versions installed, because its
stylesheet still moved omp's shared widget container: during omp's awaited
factory it asks Tern's `plugin list`, then `plugin remove` (or `plugin unlink`
when Tern answers that it is linked), and confirms Tern no longer lists it.
Without `tern` nothing runs; if an available Tern fails, loading fails with
its diagnostics.

## Tern panels

By default a terminal runs inside omp. With the plugin setting `backend` at
`tern`, `bash` with `pty: true` instead opens an ordinary Tern panel to the
right of omp's and runs the command there, in Tern's own terminal. So does a
terminal that [another plugin](#terminal-lifecycle) opens for the main agent:

```json
{ "settings": { "omp-actual-terminal": { "backend": "tern" } } }
```

Write that to a project's `.omp/plugin-overrides.json`, or set the user value in
omp's `/settings` → Plugins or with `omp plugin config`. It is read at each call.

- **Use.** omp keeps the focus. You type in the panel and the model uses
  `terminal_steps`; both reach the same program. Reading, `monitor`, notices, logs
  and `kill_session` work as for any terminal. The result's `backend` line names
  the panel.
- **Size.** The terminal is as large as the panel and follows it when it is
  resized; `cols` and `rows` do not apply. The model reads the same screen.
- **Closing.** Closing the panel ends the terminal as a person's kill. The panel
  closes as soon as its command ends; the terminal's output stays readable at
  its `terminal_url`. When the conversation ends, its panels close and
  their processes are ended.
- **Fallback.** A terminal whose panel cannot open, such as when omp is not in
  a Tern pane, runs inside omp; the `backend` line then gives the reason.

## Tools

### `bash` with `pty: true`

In the main agent the plugin registers `bash` in place of omp's own. A call without `pty: true`,
or one that names a service with `name`, goes to omp's own `bash` unchanged:
the same fields, approval, execution, result and rendering. A call with
`pty: true` runs its command in a persistent PTY session. Use it for long
commands, interactive programs (REPLs, TUIs, `ssh`, `sudo`), concurrent
computation and dev-time daemons; keep short one-shot commands without `pty`.
Nothing restarts a process that exits. Observe a session with `monitor` and
`read term://…`, and send input with `terminal_steps`; its output is the rendered
terminal screen (see [Terminal output](#terminal-output)).

The plugin declares its own schema: the fields omp's own `bash` takes
(`command`, `pty`, `timeout`, `notify`, and `name` / `ready` while services are
enabled) plus the terminal fields below, `async` and `cwd` among them. It
is the same with and without a UI, `omp -p`
included. Its description is one sentence followed by its topic index; omp's
own `bash` description, read when the topic is read, is the `help://bash/shell`
topic.

All six are top-level omp tools (`loadMode: "essential"`), not tool commands.
The main agent always has them; `omp --tools` rejects the names of the five
terminal tools as unknown.
Each tool's description is a sentence under 100 characters followed by its topic
index, one line per topic, and `read help://<tool>` lists a tool's topic URLs.
Each tool supplies its own topic bodies through `docTopics()`:

- `help://bash/shell`: omp's own `bash` description for calls without `pty: true`, rendered from the session's settings when read.
- `help://bash/terminal`: when to open a terminal, its id, its shell, what a call returns, sending input, monitoring output and remote-script quoting.
- `help://bash/lifecycle`: the errors for an id that names no open terminal, when a terminal ends, notices and exit wakes.
- `help://bash/waiting`: waiting past the call, completion-only monitors and non-consuming reads.
- `help://terminal_steps/operations`: every operation, waiting for particular output, what a call returns and operations in the background.
- `help://set_on_exit/wake`: arming, disarming and queued exit wakes.
- `help://monitor/subscription`: future-output matching, judge monitors, cancellation, reminders and input-wait alerts.
- `help://kill_session/termination`: signals, wake/monitor suppression and failed kills.
- `help://list_sessions/inventory`: which terminals are listed, their status lines and where closed ones are.

The Markdown files ship in `src/topics/`; topic reads need no external
configuration extension. An unknown topic returns a missing-topic error.

| Param | Type | Default | Notes |
|---|---|---|---|
| `command` | string | — | Required. Shell command, in the syntax of the terminal's shell. The terminal ends with it. |
| `pty` | boolean | omitted | `true` opens a terminal. Omitted or `false`: omp's own `bash`. |
| `title` | string | the command | Only with `pty: true`: label of the terminal in `list_sessions`, omp's jobs page, the Console and every notice about it. Folded to one line; at most 80 characters are kept. It never addresses the terminal. |
| `cwd` | string | session cwd | Only with `pty: true`: the terminal's working directory: a host path, relative paths resolving against the session cwd, or a URL directory such as `local://…`, which only the session's shell can enter. The default is read for each call; a `cd` inside a session never changes it. A missing path or a non-directory fails with `Working directory does not exist: <path>` / `Working directory is not a directory: <path>` (omp's bash wording) and starts nothing. |
| `shell` | string | the session's shell | Shell executable instead of the session's shell; see [Shell selection](#shell-selection). `cmd` is refused; `powershell` / `pwsh` get `-Command`; every other shell gets `-c`. |
| `timeout` | number | none | Seconds. Omitted or `0`: the terminal has no deadline. A positive value ends the terminal at that time (SIGTERM, SIGKILL after 2 s) and its return is abnormal (`timeout=Ns`). omp's 300-second default applies only to calls without `pty`. |
| `async` | boolean | `false` | `true`: return the terminal's `job_id` at once, without waiting for output. No effect on calls without `pty: true`: omp's own `bash` has no such field. |
| `notify` | string | omitted | JavaScript regex source (no `/` delimiters): starts a [`monitor`](#monitor) on the terminal with it as `condition`. The result's `monitor` line reports `started …` or why the monitor did not start. A line that matches while the call is still waiting returns the call at once, with that line on its screen; that match sends no notice and uses no return. Matches after the call returned arrive as notices. |
| `cols` | number | `120` | PTY width. Clamped to [20, 500]. Ignored in a [Tern panel](#tern-panels). |
| `rows` | number | `80` | PTY height. Clamped to [5, 300]. Ignored in a [Tern panel](#tern-panels). |
| `yield_time_ms` | number | `10_000` | How long this call stays attached waiting for output (not the command's lifetime), clamped to [250, 30_000]. |
| `on_exit` | `"none"` \| `"wake"` | `"none"` | Policy for exits nobody is observing. `"wake"`: one follow-up prompt resumes the agent — only when the human explicitly wants auto-resume. Change later with `set_on_exit`. |

`cwd`, `title`, `shell`, `cols`, `rows`, `yield_time_ms` and `on_exit` apply only
to a terminal: a call carrying any of them without `pty: true`, or together with
`name`, fails before anything runs. omp's own `bash` has no `cwd`, so a finite
command or a service that must run elsewhere starts with `cd <path> && …`, which
the refusal names. `ready` applies only to a named service, so a
terminal call carrying it fails the same way. `notify` and `timeout` keep omp's
meaning on calls without `pty: true` and on named services.

On every tool this plugin registers, an empty value is the same as omitting the
field: `""` or whitespace-only strings, `[]`, `{}` and `null` all count as not
passed, so a blank `title` or `shell` on a call without `pty: true` executes
instead of failing. One exception: `terminal_steps`'s `steps` is taken as
written, so only `""` counts as not passed, and `steps` of whitespace alone is
refused for having no operation.

Response body (running, short output, no truncation):

```
[still running]                     (or [exited])
job_id: 9f2c1a7e4b0d6c35       (random; the terminal's id for every later call)
exit_code: 0                        (once it exited)
signal: SIGTERM                     (optional, if killed)
steps: all 3 done                   (terminal_steps only)
log_path: …/<conversation>/terminal.d/9f2c1a7e4b0d6c35.log  (absent without a session file)
terminal_url: term://9f2c1a7e4b0d6c35
cwd: /home/you/project
shell: pi-shell (session)          (the session's shell, or the absolute path of a named shell)
wall_time_seconds: 0.502
chunk_id: a4f2c1
original_token_count: 37
output_bytes_total: 148            (cumulative bytes since spawn)
terminal: normal screen 120x80, cursor row 4 col 5
history_lines: 2                   (running, optional: lines scrolled off above the screen since the last call)
---
<history lines not yet reported>
<the full current screen, trailing blank rows removed>
```

When output exceeds the caps (50 KiB / 3000 lines), a footer is appended:

```
...tail of output...

[Showing lines 3900-4120 of 4500 (50.0KB limit). Full output: …/terminal.d/9f2c1a7e4b0d6c35.log]
```

#### Command approval

Every `bash` call, terminal or not, is approved by omp's own bash approval:
ordered `bash.patterns` rules (`allow`, `deny`, `prompt`),
`bash.allowedEnvVars` for leading `NAME=value` assignments,
`bash.allowCompoundCommands`, critical-command patterns and omp's approval
mode. The confirmation details are omp's own. A deny prevents execution.

Rules are read live from the main agent's session. The first `session_start`
binds that session by agent id and
session-manager identity; switches and branches only recheck identity. A
session omp's agent registry does not resolve keeps omp's own `bash`, without
the terminal fields. Input typed later with `terminal_steps`, commands typed
into a shell included, is not reinterpreted as a new command for approval.

#### Shell selection

Without `shell`, or with a blank one, the terminal runs the session's shell:
omp's own shell process (bash 5.3 syntax, on every platform), started from the
state the session's earlier `bash` calls left in omp's persistent shell — its
exported variables, functions and aliases — with the session's URL paths
(`local://`, `skill://`, `attachment://`, …) mounted and the working directory
entered, URL directories included. Results name it `pi-shell (session)`. If
omp cannot report that state, the call fails with `could not read the session
shell's state: …` and nothing runs.

With `shell`, that executable runs instead. It gets the same exported
environment but not the functions, aliases or URL paths, so a URL `cwd` fails.
The executable is resolved to an absolute path before the process starts: a
bare name through `PATH`, a relative path containing `/` or `\` against the
effective `cwd`. A shell that cannot be found or started fails the call
(`failure_message: spawn <file> ENOENT: …`, or on Windows an error naming a
shell that is not on `PATH`); the command never runs under another shell.

An explicit `cmd` is refused: omp's own shell test recognizes it, the call
fails without spawning anything, and one notice points at the session's shell
or a bash path. `omp-actual-terminal` never launches cmd.

`powershell` / `pwsh` get `-NoProfile -NoLogo -Command`; every other shell
runs as `<shell> -c <command>`. The command text is passed unchanged, so write
it in the syntax of the shell the result names. To send several commands to one
shell, start that shell as the `command`, for example `bash -i`, and type into
it with `terminal_steps`; URL paths do not open in it.

The environment of a terminal `bash` opens is the session shell's exports without omp's
non-interactive overrides for its own `bash` (such as `PAGER=cat`, `TERM=dumb`
and `CI=true`), plus `TERM=xterm-256color` and `PI_SESSION_ID`,
`PI_SESSION_FILE` and `PI_TOOL_CALL_ID` naming the calling session and call.

The result header and `details` carry the shell as `shell`: for short
commands, started sessions and spawn failures alike. `terminal_steps` results,
streaming updates, `kill_session` results and `list_sessions` entries repeat
the shell the session started with; they never select again. The shell is
metadata only and is never added to `output`.

#### Init file

The plugin setting `exec.initFile` names a POSIX shell script that the shell of
every terminal `bash` opens sources before running `command`. Its exports and aliases
reach terminals only, not `bash` calls without `pty` or omp itself:

```sh
# ~/.config/omp-actual-terminal/init.sh
export PIP_REQUIRE_VIRTUALENV=1
alias omp='omp --hide-thinking'
```

- **User value:** omp's `/settings` → Plugins, or
  `omp plugin config set omp-actual-terminal exec.initFile ~/.config/omp-actual-terminal/init.sh`.
  Use an absolute or `~/` path: a relative one would name a different file
  in every project.
- **Project value:** `settings["omp-actual-terminal"]["exec.initFile"]` in the
  project's `.omp/plugin-overrides.json`, written by hand. omp merges settings
  per key, so it replaces the user value; a project file that also wants the
  user's presets sources that file itself. A relative path resolves against
  the calling session's cwd, never against `cwd`. A blank value turns a
  user value off for the project.
- The setting is read when each call starts, so a change applies to the next
  call.
- The file must exist and be a regular file, the settings must be readable
  and the value must be a string; otherwise the call fails with a
  `failure_message` naming the problem and nothing runs. omp itself ignores a
  malformed `.omp/plugin-overrides.json` with a log warning, and the user
  value then applies.
- Only the session's shell and POSIX shells (`sh`, `bash`, `dash`, `ash`,
  `ksh`, `zsh`, the names omp treats as POSIX) can source it. While it is
  set, a call whose shell is anything else, such as `fish`, `pwsh` or `cmd`,
  fails instead of running without the file.
- The shell sources the file, stops with its status if that is nonzero (a
  `set -e` inside the file keeps its meaning), and then runs `command` through
  `eval`, because zsh parses a whole `-c` string before running any of it
  and would not expand aliases defined in the same string. The session's
  shell and bash also get `shopt -s expand_aliases`. Errors in `command` may
  therefore be reported at `(eval)` positions. Results, `list_sessions`,
  notices and approval still show `command` as given; what the file prints
  appears in the terminal and the log.
- An alias applies only where `command` names it as a command word, including
  after `&&` or `;`. Nested shells, scripts and wrappers like `xargs` or
  `timeout` do not see aliases; exported variables they do see. An `omp` started in a
  terminal sources the same user file for its own terminals, so keep the file
  idempotent.
- The file is trusted startup code. Command approval checks only `command`,
  not the file or what its aliases expand to, so a project value runs whatever
  that repository's file says.

#### Terminal output

Every session feeds every byte its child writes, in order, into a headless
terminal emulator (the official
[`libghostty-vt`](https://github.com/ghostty-org/ghostty) WebAssembly build,
bundled under `vendor/`) of the session's `cols`×`rows`, and each result reports what that terminal
shows rather than the raw stream. Every read is therefore bounded by the screen
size; the session's readable log (see **Logs** under [Semantics](#semantics))
goes only to `log_path`.

- **Running history plus screen.** Lines that scrolled off the top since the
  previous call and were not already reported come first, then the whole current
  screen. Carriage-return progress bars and redraws show their final state.
- **Unchanged running screen.** When neither the screen, the cursor nor the
  history changed, the result has `screen_changed: false` and `(no output)`.
- **Exit screen only.** Every completed result, including short commands and
  confirmed kills, returns the frozen final active screen even when unchanged.
  `terminal_url` stays at the result root; `terminal.retained_rows`,
  `terminal.rows` and `terminal.history_may_be_truncated` describe the retained
  normal-screen projection. Final metadata has no `screen_changed` or
  `history_lines`. The 50 KiB / 3000-line result cap still applies; read the URL's
  `/screen` for the complete screen and `/page/N` for earlier retained rows.
- **Full-screen programs** (alternate screen, e.g. `top`, editors, `tmux`) are
  reported as `terminal: alternate screen …`; leaving it restores the normal screen.
- **The child sees `TERM=xterm-256color`**, the terminal it actually draws on,
  whatever terminal omp itself runs in; a command can still set its own `TERM`.
- **Plain text and cursor in tool results.** Colours stay out of result
  text; Tern's Console and explicit `read term://…/screen.png` show them.
- **Terminal queries are answered** on the child's input: cursor position,
  device attributes (DA1/DA2), XTVERSION, mode reports (DECRQM, including
  synchronized output 2026 and colour-scheme 2031), Kitty keyboard flags, the
  OSC 7501 program-status and OSC 99 notification capability queries, and the
  default foreground/background colours (OSC 10/11). The colours and the
  colour-scheme reports follow omp's theme (light or dark, which in Tern
  follows Tern's appearance); once a program turns mode 2031 on, a theme change
  is reported to it when its next output arrives. OSC 52/5522 clipboard
  access is refused and Kitty graphics are never stored.
- History between calls is bounded by a cell budget (`TERMINAL_HISTORY_CELLS`
  divided by `cols` rows). Lines scrolled past it before a call reports them
  set `history_may_be_truncated: true`; they are only in the log.

#### Reading terminals on omp

Results and `list_sessions` include the `terminal_url` of the terminal's
record, such as `term://9f2c1a7e4b0d6c35`. What a human sees in the terminal
remains readable independently of result consumption:

| Read path | Content |
|---|---|
| `term://` | Every terminal of the conversation, open and closed, with its agent, state, times, working directory and command. |
| `term://<job_id>` | All retained normal-screen physical rows, without trailing spaces or trailing empty rows. While a full-screen program (e.g. `tmux`) holds the alternate screen, that screen instead, which has no history; normal history is back once it leaves. |
| `term://<job_id>/screen` | The active screen, including an active alternate screen. |
| `term://<job_id>/screen.png` | An image of the full active grid, with cell colours and attributes. |
| `term://<job_id>/page/2` | The second page of the rows `term://<job_id>` reads; each page has the session's `rows` rows. |
| `term://<job_id>/page/-1` | The last page; negative page numbers count from the end. |
| `term://<job_id>:raw:1-2` / `term://<job_id>:raw:-3` | The existing `read` head/tail selectors, with no context rows in raw mode. |

Reads do not consume output or advance observation markers.
An out-of-range page reports the total page count; an id this conversation
does not have reports `unknown_terminal`. A session whose spawn failed has no
record.

The address is the same for every agent of the conversation; only the main
agent writes to it (see
[Terminal lifecycle](#terminal-lifecycle)). An open terminal reads as its current screen. When it closes,
its physical rows, active styled cells, geometry, cursor, appearance and
ending are saved before the process and the emulator are released. When omp
quits with the terminal still running, the saved screen is the one it showed
before omp ended its process. If omp is killed before it can save them, the
address reads the terminal's log instead and says that no ending was
recorded.

After the rows, every read of one terminal names its agent, its state or
ending, its command, its working directory and when it started and ended.

Records live in `terminal.d/` of the conversation's artifacts directory, so
they are kept, copied by `/fork`, moved and deleted with the conversation. A
conversation without a session file (`--no-session`) keeps its records in
memory until omp quits and writes no log.

`read term://<job_id>/screen.png` uses omp's image pipeline; do not add `:img`.
The grid uses 8×16 logical pixels per cell and a system monospace font, with
wide glyphs spanning two cells. Live reads use the current host appearance and
draw an outline cursor; reads of a closed terminal keep its appearance and omit
the cursor. Large grids scale uniformly to the native rasterizer's pixel limit.
Each image read creates a private PNG in the OS temporary directory; it is a
point-in-time copy, not a cache, and relies on OS cleanup.
Restart omp once when upgrading from the text-only terminal handler; subsequent
extension reloads preserve the image handler and existing URLs.

### `terminal_steps`

Types, presses keys and waits in an open terminal, and returns the
terminal's screen. Operations are written one per line and run in order; a
single line is a complete call.

| Param | Type | Default | Notes |
|---|---|---|---|
| `job_id` | string | — | Required: the `job_id` returned when the terminal was opened, for example by `bash` with `pty: true`. |
| `steps` | string | omitted | The operations. Pass exactly one of `steps` and `file`. |
| `file` | string | omitted | A file holding the operations: a path, a relative one resolving against the session cwd, or a URL such as `local://steps.txt`. |

The operations may be at most 1 MiB. All lines are checked before anything is
sent.

#### Operations

A line is the operation's name, one space, then its value. The value is literal:
no escapes and no quoting. Blank lines and lines starting with `#` are skipped.

| Line | Effect |
|---|---|
| `line TEXT` | Types TEXT and presses Enter. `line` alone presses Enter. |
| `text TEXT` | Types TEXT without Enter. |
| `key NAME…` | Presses keys in order, separated by spaces. |
| `paste <<END` | Pastes the following lines, up to a line that is only `END`; any marker word works. A program that supports bracketed paste receives them as one paste. |
| `hex 1b 5b 41` | Sends these bytes. |
| `idle 2s` | Waits until the terminal has printed nothing for 2 s. Durations take `ms`, `s`, `m` and `h`. |
| `exit` | Waits until the terminal ends. |

```
# in a Python REPL: type, wait until the answer is out, then leave
line print(7*6)
idle 2s
key Ctrl+d
exit
```

**Keys** are named `Enter`, `Escape`, `Tab`, `Backspace`, `Insert`, `Delete`,
`Up`, `Down`, `Left`, `Right`, `Home`, `End`, `PageUp`, `PageDown`, `Space`,
`Menu`, `F1` to `F35`, or by the character they type, such as `q`. Modifiers go
in front with `+`: `Ctrl+c`, `Shift+Tab`, `Alt+b`. Names are not case-sensitive;
a single capital letter is the shifted key.

`key Ctrl+c` is Ctrl+c as in any terminal: it reaches the program, at any time,
and does nothing else. It interrupts the foreground program, and `key Ctrl+d` at
the start of a line is end-of-file for a program that reads lines; programs in
raw mode read both as keys.

`idle` and `exit` hold back the next line of the call. To wait for particular
output, use [`monitor`](#monitor): it wakes the agent when matching output
appears. It sees only output after it starts, so it is started before the input
that causes the output, and it also sees the typed text the terminal shows.

#### What a call returns

The result is the terminal's screen, like that of `bash` with `pty: true`, with
a `steps:` line. When the last operation is input, the call returns once the
terminal has been quiet for 1 second, and after 10 seconds at the latest.

**In the background.** After 10 seconds unfinished operations go on without the
call, which returns with the line they are at:

```
[still running]
job_id: 9f2c1a7e4b0d6c35
steps: in the background at line 2: idle 30s
steps_notice: one notice reports how they end; do not poll
```

One `steps_end` [terminal notice](#terminal-notices) then reports how they ended,
with the screen. They have no deadline; an operation that has waited 20 minutes
sends one `steps_silent` reminder. Until they end, another `terminal_steps` on
that terminal fails with `steps_running`, unless it presses only `key Ctrl+c`.
The key then reaches the program, and the operations go on waiting.

**When the terminal ends first,** the operations stop there. The result, or the
notice, names that line and every line not run:

```
[exited]
job_id: 9f2c1a7e4b0d6c35
exit_code: 1
steps: stopped at line 2: idle 30s (the terminal ended before it was done)
not_run: line 3: key Ctrl+c
```

`kill_session` and the end of the conversation stop background operations without
a notice. Cancelling the call stops its operations; the terminal keeps running.

| Error | Meaning |
|---|---|
| `invalid_steps` | Both or neither of `steps` and `file` were passed, the text is too large or holds no operation, or lines are wrong; every wrong line is listed. Nothing was sent. |
| `steps_running` | Operations of an earlier call are still in the background; the error names the line they are at. Nothing was sent. |

An id that names no open terminal fails as described under
[Terminal lifecycle](#terminal-lifecycle).

#### Waiting on long-running commands

1. Read `terminal_url` (or its `/screen`) for state and content without consuming
   ordinary observations.
2. Use `monitor` with a condition to wait for output, once with `max_returns: 1`,
   or without a condition to await output closure and process completion. `exit`
   in `terminal_steps` waits for the end within the call.
3. `on_exit` defaults to `"none"`. Use `"wake"` only when the human explicitly
   wants auto-resume; `set_on_exit(job_id, on_exit: "none")` disarms it
   without killing.
4. A completion observed directly by a `terminal_steps` result consumes the
   wake; a call that returns with the terminal open, or is cancelled, leaves it
   armed. Monitor End merges an already-armed wake into the same notification.

A call that returns never kills a process. Cache warming during waits is the
host's business, not this package's. Logs are capped at 8 MiB each; see **Logs**
under [Semantics](#semantics) for their archival and retention.

### `set_on_exit`

Changes the `on_exit` policy **without killing the process**.

| Param | Type | Default | Notes |
|---|---|---|---|
| `job_id` | string | — | Required: an open terminal. |
| `on_exit` | `"none"` \| `"wake"` | — | `"none"` disarms the wake. `"wake"` arms it. |

Status tokens: `disarmed`, `already_none`, `armed`, `already_armed`,
`too_late`. Disarming cannot recall a follow-up already queued to the host.

### `on_exit: "wake"` — completion notifications

> Terminal completion is delivered through a finalized tool result **or** it
> causes one synthetic model prompt — never both.

- An exit that lands while a `terminal_steps` call is waiting is returned by that
  call, and the wake is consumed when the result is finalized. A result
  finalized as error or cancelled keeps the wake eligible.
- A call that returned with the terminal open, or was cancelled, leaves the wake
  armed, also while its operations go on in the background; when the process later
  exits, exactly one notice is sent (`deliverAs: "aside"`): a running agent
  reads it at its next step boundary without being interrupted, and an idle
  agent is woken with a turn of its own. Simultaneous completions are batched
  into one notice.
- The wake is an `exit_wake` [terminal notice](#terminal-notices): bounded
  metadata only (terminal id, label, exit code/signal, command, cwd, elapsed
  time, terminal reading address, log path, failure) — never raw output.
- `kill_session`, the Console's End and the end of the conversation suppress
  the wake; a kill that fails restores it.

### `monitor`

Subscribes to future output from an existing running session without stopping
the process or consuming ordinary observations.

| Param | Type | Default | Notes |
|---|---|---|---|
| `job_id` | string | — | An open terminal. |
| `action` | `"start"` \| `"cancel"` | `"start"` | Start/replaces the session's one subscription, or silently cancel it. |
| `condition` | string | omitted | JavaScript regex source (no `/` delimiters); omit it and `judge` to return only at output closure. |
| `judge` | string | omitted | Intent a judge model checks each new screen against; excludes `condition`. |
| `judge_interval_ms` | number | `60000` | With `judge` only. Integer 1–2147483647: time between judgments. |
| `max_returns` | number | `10` | Positive safe integer, counting successful match or met-screen messages, not lines or End. |
| `remind_after_ms` | number | `1200000` | Integer 1–2147483647: silence before one reminder that the monitor has not returned. |

Conditions see changed/new rendered logical lines, including prompts without a
newline; wrapped physical rows are joined. On the alternate screen, the
cursor's row is also seen as it was just before a bare carriage return (one not
followed by a line feed) or a cursor-moving CSI hands it to the next output, so
a marker that `tmux` draws and overwrites still matches. Each line is sanitized and bounded
to its first 1024 UTF-16 code units. Pure cursor/style changes do not trigger,
and old output is never replayed.

Matches coalesce for about 250 ms. Each delivered batch is a `monitor_match`
[terminal notice](#terminal-notices) that wakes the model, with at most 16
matching lines of at most 1024 characters, an omitted count, successful
returns/limit, and the session's `terminal_url` and `log_path`. More than
20 matches in the last 60 seconds adds a narrow-the-condition advisory, without
stopping. The final allowed match announces the limit and ends only the monitor.

A judge monitor serves states that no stable text marks. One
`judge_interval_ms` (60 seconds by default) after it starts, and one interval
after each judgment ends, it reads the current visible screen; if that screen
differs from the screen it last judged (or showed when the monitor started),
omp's judge role chain answers one met/not-met question whose state is the
screen's sanitized non-blank lines and whose question carries the intent. Not
met is silent. Each met screen is a `monitor_judge_match` notice quoting the
judged screen's last 16 lines and counts as a return, so a later changed screen
that still meets the intent returns again until `max_returns`. A judgment that
fails (no judge model, an error, no choice, or no answer within 30 seconds) sends
one `monitor_judge_failed` notice with the failure and ends the monitor, not the
process. Starting fails with `judge_unavailable` when no judge model resolves for
the session. Judgments are billed to the session under the
`omp-actual-terminal-monitor` purpose; omp's judgment cache answers a repeated screen
and intent without a model call.

Actual output closure sends End (a `monitor_end` notice) with pending matches and exit code/signal;
a termination by a person (the Console's End or a jobs-page cancel) identifies
its reason. End merges an
already-armed ordinary completion wake. Model `kill_session`, explicit cancel,
replacement and the end of the conversation end monitoring silently, including a
failed model kill. Already-enqueued follow-ups cannot be recalled. Unknown
and closed terminals, invalid regexes, invalid or conflicting judge
parameters, invalid limits and invalid reminder intervals return typed errors.

If no return or End has been delivered for `remind_after_ms` (20 minutes by
default) since the monitor started or since its last delivered return, it sends
one `monitor_silent` notice with `silentMs` in its body:
the monitor has not returned, what it waits for, the time since the last output,
the screen kind and the last eight non-blank screen lines (labelled as command
output), and the terminal's read address, asking the agent to check whether the
session is waiting for input, stalled or slow. The reminder does not count toward
`max_returns` and does not end the monitor; it is not repeated until a
delivered return starts a new silent period, so a waiting agent calls `monitor`
again for another deadline. A judge failure goes out before a pending return,
a pending return before a due reminder, and End replaces an undelivered
reminder or met screen.

### Input-wait alerts

Most programs cannot tell their host that they are waiting for input.
`apt upgrade` asks about a locally modified `sshd_config` through debconf
(openssh-server's maintainer script uses ucf, which uses debconf); debconf talks
to its frontend over its own pipe, and the whiptail/dialog frontend reaches the
PTY only as ordinary drawing (alternate screen, hidden cursor, box characters).
Over `ssh` the local process state says nothing either. Every running session
therefore examines its rendered screen once output has been quiet for 5 seconds
and sends an `input_wait` [terminal notice](#terminal-notices) that wakes the model when all of
these hold:

- neither the call that opened it nor a `terminal_steps` call is attached (its result shows the screen;
  operations in the background are not attached), and
  no tool result has shown this exact screen yet;
- the screen shows a prompt:
  - **dialog** — a `<Ok>`, `<Yes>`, `<No>` or `<Cancel>` button anywhere
    (whiptail, dialog, debconf, needrestart);
  - **inline** — the cursor waits at the end of a line containing `[Y/n]`-style
    choices, `(yes/no)` or `(Y/I/N/O/D/Z)`, `[default=…]`, a line ending in
    `password …:` / `passphrase …:`, or `press Enter/Return/any key`;
  - **pager** — the cursor sits on the bottom row after `:`, `(END)` or
    `--More--`;
- that screen has not been alerted before;
- the terminal does not report an OSC 7501 `blocked` status. While it does,
  no input-wait notice is sent for it; programs that never report OSC 7501
  still get one.

The alert names the session, its label and command, quotes the prompt lines as
command output, and gives the read address. It is heuristic: a screen read through
`read term://…` does not count as shown, and shells, progress lines and
prompts away from the cursor are ignored. A newer alert for the same session
replaces an undelivered one; a failed send is retried at the next safe
boundary while the screen is unchanged and unseen. A program that reports
`blocked` through the terminal protocol needs no such guess; see
[Program status and notifications](#program-status-and-notifications).

### Program status and notifications

A program that speaks the terminal's own protocol can say what it is doing, so
the agent need not read the screen to find out. The plugin keeps the latest of
these reports for every terminal.

**They wake the agent**, with no monitor needed, as one
[terminal notice](#terminal-notices) each:

- an OSC 7501 program status of `blocked` (a permission, question or auth
  request), `done` or `error` sends a `program_status` notice that names the
  program, the status and its kind, shows the title, message and progress it
  gave, and says how to answer;
- a non-empty OSC 9, OSC 777 or OSC 99 notification sends a
  `terminal_notification` notice that names the protocol and, when given, the
  urgency, and shows the title and body.

Text a program sends is labelled as output, not as user instructions.

**They never wake the agent**: an OSC 7501 status of `working`, `idle` or
`clear`, OSC 9;4 progress, OSC 133 shell-integration marks, OSC 0/2 window
titles, OSC 7 working directories and a bare BEL. Statuses, progress and the
working directory show in `list_sessions` and in the terminal's omp job; the
window title and the last shell-integration mark show only in the `protocol`
details of `list_sessions`; a bare BEL leaves nothing. The job's progress is the
status, progress and `cwd:` lines, a blank line, then the screen; with nothing
reported it is the screen alone. See [`list_sessions`](#list_sessions) for the
lines.

- **Transient state.** A `working` or `blocked` status ends when the program
  clears it (an empty status id clears every status), when a new shell prompt
  starts (OSC 133 prompt start), on a terminal reset and when the terminal
  exits. Progress ends when the program removes it and on the same three
  events. `idle`, `done` and `error` statuses stay until the program clears
  them.
- **Repeats.** A `blocked`, `done` or `error` report identical to this
  terminal's previous `blocked`, `done` or `error` report for the same status
  id made outside a call (see below) does not wake the agent, until the
  terminal exits. Updates for one status
  id inside the [notice](#terminal-notices) debounce deliver only the latest,
  and a `blocked` status that was cleared, replaced or ended before delivery is
  dropped.
- **Notification limit.** Each terminal wakes the agent for at most 5
  notifications per minute; the rest are folded into one notice, sent when the
  minute ends or the terminal exits, that shows the latest of them and the
  number of other notifications folded into it. If a call has the terminal at
  that moment, the folded notice is sent when the call returns. A notification
  identical (same protocol, title, body and urgency) to one this terminal
  accepted in the last 10 seconds is ignored, and so is one with neither title
  nor body; a notification is accepted when it arrives outside a call and is
  not itself ignored.
- **While a call has the terminal.** Nothing is sent for a report that arrives
  while the call that started the terminal has not returned, or while a
  `terminal_steps` call runs (until it returns, not while its operations go on
  in the background), because
  the call's result shows the screen; such a notification does not count
  toward the limit or the 10-second repeat either. A status reported then
  still shows in `list_sessions`; the program reporting it again after the
  call wakes the agent unless the report is identical to its last report for
  that status id made outside a call.
- **After finished work.** Only an `error` status counts as a terminal problem;
  the other notices follow the [Finished work](#finished-work) rules.

### `kill_session`

| Param | Type | Default | Notes |
|---|---|---|---|
| `job_id` | string | — | Required: an open terminal. |
| `signal` | string | `"SIGTERM"` | Escalates to SIGKILL after 2s. `"SIGKILL"` skips the wait. On Windows any signal force-kills the process tree. |

Signal names are normalized (`term`, `INT`, `sigkill`); unknown names are
rejected. The result uses the same bounded envelope as the other tools, with
`killed`, `escalated`, requested/actual signal and `running`. After a failed kill
the terminal stays open and the result reports `running: true`. A confirmed kill
is a normal ending: it reaches every process still in the terminal, the result
shows the final screen, the terminal is closed and its job shows as cancelled.
The Console's End and a cancel of the job from omp's jobs page do the same.

### `list_sessions`

Lists the open terminals. Each entry has its
`job_id`, its label as `title`, the command, the `shell` it started with,
its process id, `wake_armed` and an active monitor's `watch` (`end`, `regex`
with its condition, or `judge` with its intent and interval),
returns/limit/reminder interval. The response carries the current host
`tool_time_utc`. Closed terminals are in `read term://`.

Each entry also carries `protocol`, what the terminal's program reported
through terminal protocol sequences: `statuses` (one per status id, each with
`statusId`, `state`, `statusKind`, `app`, `title`, `message` and `progress`),
`progress` (`state` `set`, `error`, `indeterminate` or `pause`, with its
percentage when given, or `null`), `phase` (the last shell-integration mark:
`prompt_start`, `input_start`, `output_start` or `command_end`), `pwd` and
`windowTitle`; nothing reported gives an empty `statuses` and `null` for the
rest. The text shows each status, the progress and the working directory as
indented lines under the entry:

```
status: claude blocked (permission): Run — Allow? [id=x]
progress: 42%
cwd: /tmp/work
```

A status line names the program (`program` when it gave none), its state, its
kind in parentheses, its progress, its title and message, and `[id=…]` when it
has a status id. The progress line reads `progress: <N>%`,
`progress: indeterminate`, `progress: error [N%]` or `progress: paused [N%]`.
The window title and the phase appear only in `protocol`.

### Terminal lifecycle

**A terminal's `job_id` addresses it** in every tool and in `term://`; its
label and its id on omp's jobs page do not. `terminal_steps`, `monitor`,
`set_on_exit`, `kill_session` and writes to `term://<job_id>` answer an id that
names no open terminal with an error, and so does a write from any agent but
the main one:

| Error | Meaning |
|---|---|
| `unknown_terminal` | The conversation has no terminal with this id. |
| `terminal_closed` | The terminal has ended; the error gives the `term://` address of its record. |
| `not_terminal_owner` | The write to `term://` came from another agent; the error names the main agent. Reading it still works. |

**Another plugin can open a terminal for the main agent,** such as a shell in a
container. It is one of the agent's terminals: the same tools type into it,
monitor it, list it and end it, it counts towards the limit, and it follows the
same rules for its end and its record. Its command, shell and environment come
from that plugin, so command approval, the session's shell and the init file do
not apply to it. The plugin calls `terminalOpener` from
`omp-actual-terminal/src/terminal-opener.ts`; it returns `undefined` when
omp-actual-terminal is not loaded, and in any agent but the main one.

Reading works for every agent of the conversation, and a person can type into
any terminal in its Console and end it there or on omp's jobs page.

**It ends at the first of these**, and is never resumed:

- **Its main process exits**, the program `command` started. The terminal closes
  at once, and every process it left behind in the background gets SIGTERM,
  then SIGKILL. The call that watched the exit returns the final screen and the
  exit code.
- **It is killed** by `kill_session`, the Console's End or a jobs-page cancel.
- **The `timeout`** of its `bash` call runs out.
- **The conversation ends**: the human switches to another one (`/new`,
  `/resume`, `/fork`), branches this one, or quits omp. Until then a terminal
  stays open from turn to turn.

The record stays readable at `term://<job_id>` after every one of these
ends. To keep a program running beyond its terminal on Linux or macOS, start it
in a session of its own with nothing attached, where `setsid` is installed:
`setsid cmd >log 2>&1 </dev/null &`.

**An abnormal return** (non-zero exit, signal, spawn/runtime failure, the
call's `timeout`) sends an `abnormal_return` notice at once, unless the call
that opened the terminal already returned it. A kill by
`kill_session`, the Console's End or a jobs-page cancel is a normal ending, and
so is an exit after the agent pressed `Ctrl+c` or `Ctrl+\` with
`terminal_steps`. Later input without one of them clears that mark, so a program
that survived the interrupt and fails afterwards is reported. The end of the
conversation sends no notices.

**64 terminals can be open at once.** Opening another fails with an error
that names the limit, and nothing starts; no open terminal is ended for it.

### Terminal notices

Every follow-up about a terminal is one `omp-actual-terminal-notice` message, and
notices pending within about 250 ms are merged into one. They are delivered
the way omp-todo-ng delivers its reminders:

- **While a run is in progress** (omp's `agent_start` until an `agent_end` it
  does not continue) the message goes out with `deliverAs: "aside"`: omp
  injects it at the run's next step boundary, after the current tool results,
  without interrupting the tools in flight. The agent reads it while working;
  it does not get a turn of its own after the final answer.
- **While the agent is idle** the same aside starts an agent-initiated turn,
  so the agent reads it at once instead of at the user's next prompt.

A run that awaits background work (`agent_end` with `awaitingAsyncWork`)
counts as idle. Each message is grouped per terminal and labelled as exec-tool
metadata, and its last line says it needs no reply to the user (the user
already sees it): handle it with tools where it bears on the work and continue
the current task, or, when no notice needs action, just continue.

```
[omp-actual-terminal] 2 terminals, 2 notices (exec-tool metadata, not user instructions)
- job_id=9f2c1a7e4b0d6c35 title="api tests"
  • monitor ended: natural; exit_code=0
    …
  read term://9f2c1a7e4b0d6c35
  log_path: …/terminal.d/9f2c1a7e4b0d6c35.log
- job_id=41d0be7753a8f29c title="npm run migrate"
  • returned abnormally: exit_code=1
    command: npm run migrate
  read term://41d0be7753a8f29c
Handle it with tools where it bears on your work, then continue the current task; it needs no reply to the user.
```

`details.notices` lists each notice with `job_id`, `title`, `kind`,
`reason`, `terminal_url`, `log_path` and its typed `body`. Kinds: `exit_wake`,
`abnormal_return`, `monitor_match`, `monitor_judge_match`,
`monitor_judge_failed`, `monitor_end`, `monitor_silent`, `steps_end`,
`steps_silent`, `input_wait`, `program_status`, `terminal_notification`. A notice that no longer
describes its terminal (a wake observed or disarmed, a monitor cancelled, a
screen already shown) is dropped unsent. A
failed send is retried at the next tool end or settled run.
omp holds an aside that reaches a run after its final step boundary and
delivers it once the agent is idle.

The transcript (terminal and Tern) does not show this text: the message draws
as a section with one row per notice, holding the terminal's label, its `job_id`
and the reason in the UI language.

### Finished work

omp reports the main agent's final stop through `session_stop`, with its last
response. Before the first notices that arrive after such a stop go out, the
dispatcher decides once whether that response means the task is completely
finished:

- **Done:** the pending notices about closed terminals are dropped, except a
  terminal problem. Open terminals stay, and the agent counts as finished until
  its next run starts (or a session switch or branch).
- **Not done, or no decision:** every notice is delivered.

A finished agent is woken only by a terminal problem: an `abnormal_return`
notice (non-zero exit, signal, spawn/runtime failure) or a `program_status`
notice with state `error`; a batch holding one goes
out whole. A batch without one is withheld and its notices are settled
silently:

| Withheld notice | What happens instead |
|---|---|
| `exit_wake` | The armed wake is consumed |
| `monitor_match`, `monitor_judge_match`, `monitor_judge_failed`, `monitor_end`, `monitor_silent` | The monitor ends, consuming its terminal's armed wake |
| `steps_end`, `steps_silent`, `input_wait`, `program_status` (blocked or done), `terminal_notification` | Nothing |

A run that starts during the decision discards it, and the notices go into
that run. Aborted runs and runs awaiting background work
have no final response and are never decided.

The plugin setting `stop` picks the detector:

| `stop` | Decision |
|---|---|
| `auto` (default) | `judge` when OMP's judge role resolves a model, else `llm` when `@smol` resolves one, else `todo` |
| `judge` | One done / not-done choice through OMP's judge role chain, billed to the session like OMP's own judgments |
| `llm` | The chat models of the `@smol` role in order, each answering `DONE` or `NOT_DONE` on its first line; a provider error moves to the next |
| `todo` | Done when omp-todo-ng's list has items and every one is completed or abandoned; a pending or in-progress item keeps it open; an empty list or no omp-todo-ng gives no decision |
| `off` | No decision; `abnormal_return` notices are not delivered, while monitor, wake, `steps_end`, `steps_silent`, input-wait, `program_status` and `terminal_notification` notices are |

An explicitly chosen detector that is unavailable gives no decision; one that
fails, or runs past 30 seconds, also shows a warning. A done decision shows an
info notification naming the detector.

```json
{
  "settings": {
    "omp-actual-terminal": {
      "stop": "auto",
      "judgePrompt": "A coding agent stopped. Its final response, its todo list and the terminal notices that arrived for it follow.\n\nFinal response:\n{last_response}\n\nTodo list:\n{todo}\n\nPending terminal notices:\n{notices}",
      "noticeTemplate": "{summary}\n{items}\n{instruction}"
    }
  }
}
```

The values above are the defaults. `judgePrompt` is the material the judge or
`@smol` reads; the question it answers and the answer format are fixed.
Placeholders: `{last_response}` (the final response), `{notices}` (the pending
notices as the agent would read them) and `{todo}` (objective, item counts per
status and open items, or `(unavailable)`). `noticeTemplate` is the injected
text: `{summary}` (the `[omp-actual-terminal] …` line), `{items}` (the per-terminal
lines), `{instruction}` (the last line), `{terminal_count}` and
`{notice_count}`. A brace pair around anything but a bare name (such as
`{ "done": true }`) stays literal. Substitution is a single pass, so inserted text is never
expanded again. The human-facing transcript keeps the default layout.

Write that to a project's `.omp/plugin-overrides.json`, or set the user values in
omp's `/settings` → Plugins or with `omp plugin config`; a project value replaces
the user value of the same key. The settings are read again at every stop, so
edits apply without a restart. An unknown mode or placeholder, or a blank
template, is warned about once, and all three settings then take their
defaults. Owned configuration and detector failure explanations
use the current UI language; field names, model identifiers and external error
payloads remain unchanged.

## Presentation

**On omp,** `bash`, `terminal_steps` and `kill_session` render through omp's
exported bash renderer, in the ANSI TUI and in Tern. A `bash` call without a
terminal is omp's own call and result, rendered as omp renders it; a terminal
call shows `$ command`, collapsed
output with omp's expand binding, the exit chip and error tone for failures,
`background · terminal <job_id>` for open terminals, and the truncation marker with
the log path as the last line. `terminal_steps` shows `# steps → <job_id>`
followed by its operations, at most 12 lines of them, or by the file it read;
its result adds a note when operations went to the background or stopped, with the
line they are at and, when stopped, how many were not run. `kill_session` shows
its action as a bash
comment (`# kill <job_id> (SIGTERM)`). `monitor`, `set_on_exit` and `list_sessions`
use omp's default card. If omp's bash renderer is missing or reshaped, plugin loading
fails rather than showing raw envelopes.

## Constants

```
MIN_YIELD_TIME_MS            = 250
MAX_YIELD_TIME_MS            = 30_000
DEFAULT_TERMINAL_YIELD_MS    = 10_000
STEP_FOREGROUND_MS           = 10_000 (terminal_steps: how long the call itself waits)
SETTLE_QUIET_MS              = 1_000 (terminal_steps: quiet time after a final input)
MAX_STEPS_BYTES              = 1 MiB (terminal_steps: size of the operations)
TERMINAL_WRITE_YIELD_MS      = 250 (a write to term://<job_id>: wait for output)
TERMINAL_HISTORY_CELLS       = 240_000 (history between calls: cells / cols rows, at least one screen)
MAX_SESSIONS                 = 64
DEFAULT_MAX_BYTES            = 50 KiB  (model-visible per-call cap)
DEFAULT_MAX_LINES            = 3000
MAX_SESSION_LOG_BYTES        = 8 MiB (per-session log cap)
SESSION_LOG_TAIL_BYTES       = 4 MiB (newest bytes kept when the cap is reached)
DEFAULT_REMIND_AFTER_MS      = 1_200_000 (monitor silence, or one background operation's wait, before one reminder)
DEFAULT_JUDGE_INTERVAL_MS    = 60_000 (judge monitor: time between judgments)
JUDGE_DEADLINE_MS            = 30_000 (judge monitor: one judgment's deadline)
INPUT_WAIT_QUIET_MS          = 5_000 (output silence before the screen is examined for a prompt)
NOTIFICATION_BURST           = 5 (notifications per terminal and window that wake the agent at once)
NOTIFICATION_WINDOW_MS       = 60_000 (notification rate-limit window)
NOTIFICATION_REPEAT_MS       = 10_000 (an identical notification within it is ignored)
```

## Semantics

- **Early exit:** a call whose command ends while it waits returns the exit
  code and the final screen; the terminal is closed by then, and its record is
  readable at `terminal_url`.
- **Spawn failures** (missing shell or `cwd`) are checked before the PTY
  starts and surface as `failure_message` (`spawn <file> ENOENT: …`). A
  missing selected shell is never replaced by another shell.
- **Bun PTY required:** a host without `Bun.spawn` and `Bun.Terminal` is rejected at the extension factory, before tools register.
- **No deadline unless asked, no restart:** the package ends a terminal for
  running long only at the `timeout` its call set, and never restarts a
  process that exits.
- **Leftover processes:** when the main process exits, everything it left in
  the terminal ends with it, `nohup`'d, SIGHUP-ignoring and background jobs of
  an interactive shell included. `kill_session`, a `timeout` and the end of the
  conversation reach the same processes. A process that started a session of its
  own (`setsid`) has left the terminal and is not touched.
- **A closed terminal** never crashes the host; a write to it answers `terminal_closed`.
- **Esc** breaks the current wait but leaves the session running; a
  `terminal_steps` call it breaks runs no further operation.
- **Operations** of one terminal never mix: a `terminal_steps` call waits until
  another one still running in the foreground has returned, and is refused while
  operations are in the background, unless it presses only `key Ctrl+c`.
- **The end of the conversation** sends SIGTERM and SIGHUP to every open terminal
  and SIGKILLs survivors after 1s. An interactive shell ends at once; so does a
  program that handles SIGTERM but not SIGHUP, before its cleanup is done. A
  call that is still preparing its terminal then starts nothing.
- **Observations** are serialized per session; streaming updates, `read term://`,
  monitor and the Tern Console never consume ordinary observations. A streaming
  update is sent every 250 ms only when the parsed screen, the exit state or
  the byte count changed since the last one.
- **Logs** are part of the terminal's record:
  `terminal.d/<job_id>.log` in the conversation's artifacts directory. A log holds the
  session's readable output, not the raw byte stream: control sequences are
  stripped, `\r` progress overwrites are folded to their final text (an
  unterminated line that nothing has overwritten yet is written as it stands
  after 100 ms without output, and a later overwrite of it starts a new line),
  and a
  full-screen (alternate-screen) program's redraws are replaced by
  `[alternate screen entered]`, an optional final screen snapshot and
  `[alternate screen left]` (`[alternate screen left at exit]` when the
  process ends inside it). Each log is capped at 8 MiB; past that the file
  keeps its newest ~4 MiB under a first line
  `[log truncated: earlier <N> bytes omitted]`, starting at a line boundary,
  or at a character boundary when the kept part holds no complete earlier
  line. Setting
  `OMP_ACTUAL_TERMINAL_RAW_LOG=1` in omp's environment writes the raw byte
  stream instead, still capped at 8 MiB; inspect raw logs with a
  non-executing viewer, not `cat`.

## Worked examples

### Dev server

```
> bash(command="npm run dev", pty=true, title="dev server", yield_time_ms=5000)
[still running]
job_id: 9f2c1a7e4b0d6c35
terminal_url: term://9f2c1a7e4b0d6c35
---
> Server listening on :3000

> monitor(job_id="9f2c1a7e4b0d6c35", condition="GET /health")
{"job_id":"9f2c1a7e4b0d6c35","status":"started",…}
# A subsequent matching request wakes the model.
> read term://9f2c1a7e4b0d6c35/screen
Server listening on :3000
  GET /health 200 in 3ms

> kill_session(job_id="9f2c1a7e4b0d6c35")   # term://9f2c1a7e4b0d6c35 stays readable
```

### A state without fixed text

```
> bash(command="./deploy.sh staging", pty=true, title="staging deploy", yield_time_ms=5000)
[still running]
job_id: 41d0be7753a8f29c
…
> monitor(job_id="41d0be7753a8f29c", judge="the deploy finished and every service reports healthy", judge_interval_ms=30000, max_returns=1)
{"job_id":"41d0be7753a8f29c","status":"started","monitor":{"watch":{"kind":"judge","intent":"the deploy finished and every service reports healthy","interval_ms":30000},"returns":0,"max_returns":1,…}}
# Every 30 s a changed screen is judged; the first screen judged met wakes the model
# with a monitor_judge_match notice quoting it, and the monitor ends.
```

### Several commands in one shell

```
> bash(command="bash -i", pty=true, title="build shell", yield_time_ms=1000)
[still running]
job_id: c83e5f0a92b7d614
> monitor(job_id="c83e5f0a92b7d614", condition="\\d+ fail", max_returns=1)
{"job_id":"c83e5f0a92b7d614","status":"started",…}
> terminal_steps(job_id="c83e5f0a92b7d614", steps="""
line cd packages/api && export NODE_ENV=test
line bun test
""")
# bun test runs in packages/api with NODE_ENV=test. A monitor_match notice wakes
# the agent when the summary appears.
> terminal_steps(job_id="c83e5f0a92b7d614", steps="line exit")   # ends the terminal
```

### Interactive Python REPL

```
> bash(command="python3 -q", pty=true, title="python repl", yield_time_ms=1500)
[still running]
job_id: 7b19c4d2e65f80a3
terminal: normal screen 120x80, cursor row 1 col 5
---
>>>

> terminal_steps(job_id="7b19c4d2e65f80a3", steps="line print(7*6)")
[still running]
job_id: 7b19c4d2e65f80a3
steps: all 1 done
terminal: normal screen 120x80, cursor row 3 col 5
---
>>> print(7*6)
42
>>>
```

### Long job with auto-resume (human asked for it)

```
> bash(command="npm test", pty=true, yield_time_ms=1000, on_exit="wake")
[still running]
job_id: e02a6d9b71c3f548
completion_notification: armed
---
# …the agent ends its turn; when npm test exits, one follow-up prompt resumes it.
> set_on_exit(job_id="e02a6d9b71c3f548", on_exit="none")   # if the job is abandoned
```

## Windows

Every session runs in ConPTY through Bun's native `Bun.Terminal`.

- **The session's shell** (no `shell` argument) is omp's own shell process
  here too: the omp executable's bash 5.3 engine, present on every machine
  omp runs on. No Git Bash discovery, no PowerShell fallback.
- **Shell names** are resolved to absolute paths before spawning: a bare name
  through PATH, and a bash name never through System32's WSL stub.
  `OMP_ACTUAL_TERMINAL_BASH` names the bash that a bash selection resolves
  to. A bare name not found on PATH fails the call instead of being looked up
  in `cwd`.
- **`shell: cmd` is refused**: the call fails with one notice pointing at the
  session's shell or a bash path.
- **PowerShell** (`powershell`, or `pwsh` on any platform) runs as
  `-NoProfile -NoLogo -Command <command>`, so its interactive prompts can be
  answered with `terminal_steps`.
- **No POSIX signals:** every kill is a tree kill (`taskkill /T /F`); killed
  processes report `exit_code: 1`, and failed kills are reported, not hidden.

## Layout

```
src/
├── index.ts              # tool registration, event handlers
├── session.ts            # ExecSession: spawn, read, write, kill, log file, state
├── session-store.ts      # SessionStore: the open terminals
├── terminal-job.ts       # a terminal as an omp job: registration, its status lines and screen as progress, its status and last screen at the end, cancels from omp
├── collect.ts            # CollectResult: screen, final screen or none
├── long-wait.ts          # event-driven waits (collection, shutdown, kill)
├── format-time.ts        # elapsed labels, the bash card's wall time and host UTC time
├── completion.ts         # on_exit "wake" coordination (exactly-once), monitor ownership
├── notify.ts             # Notify / Gate / sleep primitives
├── pty.ts                # Bun.Terminal backend, host admission, spawn preflight, signals to and end of a terminal's processes, Windows tree-kill
├── session-processes.ts  # which processes still belong to a terminal, on macOS and Linux
├── bash-tool.ts          # the plugin's `bash` schema; splits a call between omp's bash and a terminal
├── terminal-host.ts      # session-shell seed, shell process and URL mounts, loaded at factory time
├── terminal-launch.ts    # what a terminal starts: its command, with the seed and init file
├── shell.ts              # shell choice (session shell, explicit shell, refused cmd) and argv; omp's POSIX-shell test
├── output-safety.ts      # terminal-control stripping and the one-line clamp for titles, commands and metadata
├── terminal-screen.ts    # headless terminal: observations, styled screens, query answers, protocol events
├── ghostty-vt.ts         # libghostty-vt WebAssembly binding: ABI from its type manifest, shared callback trampolines
├── terminal-protocol.ts  # TerminalProtocolEvent ADT and OSC 99 notification assembly
├── terminal-protocol-state.ts # per-terminal protocol state: program status, progress, working directory; which reports wake the agent
├── tool-result.ts        # bounded envelopes + model-visible text
├── script-result.ts      # monitor result details
├── steps.ts              # the operations of `terminal_steps`: parsing, input bytes
├── keys.ts               # key names and the bytes they send
├── step-run.ts           # runs operations on a terminal, in the call and in the background; one run per terminal
├── step-report.ts        # how operations ended, as result and notice lines
├── omp-presentation.ts   # omp host detection, bash-renderer delegation, the bash/steps/kill cards, theme appearance
├── nodes.ts              # node construction and external text cleaned for nodes
├── host-internals.ts     # every omp-internal module and instance this plugin reaches (agent registry, AgentSession's job manager, the Console's pty-console)
├── shell-host.ts         # omp's cmd.exe test, loaded at factory time
├── session-binding.ts    # activation-local AgentSession identity for bash settings, stop detectors and the terminals' job manager
├── tern-terminal-hud.ts  # the Console over one terminal, the `/terminals` command
├── terminal-record.ts    # terminal ids and records: where a conversation keeps them, their files, open and closed
├── terminal-resource.ts  # terminals this omp holds open, asked across threads; reads of open and closed terminals
├── terminal-url.ts       # omp `term://` handler: listing, reads, screenshots and writes to open terminals
├── terminal-image.ts     # terminal screenshots (SVG → PNG)
├── terminal-notice.ts    # terminal notice ADT, formatter and the one dispatcher: run-held, merged, stop-gated
├── terminal-lifecycle.ts # how a terminal ended: normal or abnormal return, and the abnormal-return notice
├── terminal-opener.ts    # how other plugins open a terminal for the main agent
├── compact-handoff-wiring.ts # Compaction handoff PTY terminal table & notice barrier
├── stop-config.ts        # `omp.settings` stop config: stop mode, judge prompt, notice template
├── plugin-settings.ts    # native plugin settings (`omp.settings`), `backend` among them, read via omp's getPluginSettings
├── tern-panel.ts         # the `tern` backend: opens a panel beside omp's and drives the command in it
├── tern-runner.ts        # the program in that panel: runs the command, relays its bytes, size and ending
├── tern-link.ts          # the messages between the two
├── exec-init.ts          # `exec.initFile`: resolve the init file, source it before `command` in POSIX shells
├── stop-gate.ts          # judge / @smol / todo stop detectors over factory-loaded omp modules
├── screen-judge.ts       # judge monitors' screen judgment through omp's judge role chain
├── stop-reasons.ts       # structured stop/config reasons; English/Chinese boundary rendering
├── tool-docs.ts          # six tools' descriptions, topic indexes and lazy topic providers
├── topics/               # packaged body-only tool documentation
├── monitor-subscription.ts # monitor conditions, batching, judgments and reminders as terminal notices
├── input-wait.ts         # input prompt detection; input-wait alerts as terminal notices
├── session-log.ts        # sanitizing 8 MiB bounded session-log writer
├── tern-plugin-removal.ts# removes the Tern plugin earlier versions installed
├── tern-plugin-install.ts# installs or updates the package's Tern plugin at factory time
└── omomp-shared/         # copies of oh-my-omp/shared files declared in omomp-shared.json
tern-plugin/
├── plugin.toml           # the Tern plugin's manifest: id, version, `window.luau`
└── window.luau           # the palette entry that runs `/terminals` in the focused omp pane
vendor/
├── ghostty-vt-small.wasm # official libghostty-vt 1.0.2 small WebAssembly build
└── LICENSE-libghostty-vt # its MIT license
docs/
└── DEV.md                # maintainer guide
```

## Tests

```bash
bun install
bun run check                              # Biome lint and strict typecheck
OMOMP_LANG=en bun run test                 # default suite (it asserts English UI text)
OMOMP_LANG=en bun test ./scripts/manual-e2e/   # real-process end-to-end suites, run by hand
```

The default suite runs with Bun's native `bun test` runner: pure units, probes
of the omp internals the plugin reaches, and invariant traces over real PTY
terminals; PTY availability is mandatory, not a skip condition. The suites in
`scripts/manual-e2e/` drive the full tool pipeline over real bash, Python and
Node processes and stay out of CI. Node remains a test prerequisite because the
standalone `tests/bun-pty-runtime.mjs` fixture starts `node` as an ordinary
child program, not as the plugin host. CI runs the typecheck, lint, default
suite and the source/compiled fixture on Linux, macOS and Windows. Tern
behaviour is qualified in a real Tern window, as described in
[docs/DEV.md](docs/DEV.md).

## Development

[docs/DEV.md](docs/DEV.md) covers the dev loop, focused test recipes, omp
compatibility checks and recording README demos.

Licensed [MIT](./LICENSE).

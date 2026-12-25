# Terminals opened with `bash` and `pty: true`

- Use `pty: true` for long-running, interactive (REPL, TUI, ssh, sudo), concurrent or daemon work; keep short one-shot commands without it. The call returns the terminal's screen and its `job_id`, and the exit code if the program has already ended.
- `job_id` is random and names this one terminal. Pass it to `terminal_steps`, `monitor`, `set_on_exit` and `kill_session`, and read the terminal at `terminal_url` (`term://<job_id>`). With several terminals open, each id reaches only its own. A title, a command or a job name from omp's jobs page is not an id.
- `title` is an optional label for `list_sessions`, notices and the human's jobs page; without it the command is the label.
- `pty: true` runs `command` in a terminal of its own. Without `shell` the terminal runs this session's shell, started from where your earlier `bash` calls left it: exported variables, functions and aliases are there, and `local://`, `skill://` and `attachment://` paths open in `command`. With `shell` it runs that shell with the same environment, but without the functions, aliases and URL paths.
- The terminal ends with `command` and reports its exit code. To send several commands to one shell, start that shell as the `command`, for example `bash -i`, and type one line after another with `terminal_steps`; variables and the directory stay, but `local://`, `skill://` and `attachment://` paths do not open in it.
- The call waits up to `yield_time_ms` for output. A program still running then returns its current screen; one that ended returns its exit code and final screen. With `async: true` the call returns at once.
- The terminal outlives the call and the turn, but not the conversation. Cancelling the call never stops it; `kill_session` does. Send input with `terminal_steps`, wait for output with `monitor`, and read `terminal_url` for state.
- Without `timeout` the terminal has no deadline. With one, the terminal is ended at that time and reported as an abnormal return.
- No overlay opens and the call does not block other tools, so one turn can open several terminals. You can have 64 open at once; opening another then fails until you end one.
- A result whose `backend` line names a `tern panel` runs in a panel beside omp that the person also sees and types in. It has the panel's size, not `cols` and `rows`. Closing the panel ends the terminal, and the panel closes when the terminal ends.

## Sending input and monitoring output

- `terminal_steps` runs operations in order, one per line: `line make test` types and presses Enter, `key Ctrl+c` presses keys, `idle 2s` waits until the terminal is quiet. To wait for particular output, start a `monitor` before you type. `help://terminal_steps/operations` lists every operation.
- To read without typing, read `terminal_url`.
- `monitor` with a `condition` (JavaScript regex source, no `/` delimiters) wakes you for each batch matching it, up to `max_returns` (default 10); `notify` on the `bash` call starts the same monitor; a line matching it while the call still waits returns the call with that line instead of waking you later. With `judge` instead, a judge model checks each new screen against your stated intent every `judge_interval_ms` (default 60 s) and each met screen wakes you; see `help://monitor/subscription`. With neither it wakes once when the terminal ends.
- It observes without consuming: only output produced after the call counts, and matches coalesce for about 250 ms. `kill_session` or the end of the conversation ends it silently, and delivered follow-ups cannot be recalled.
- `remind_after_ms` (default 20 minutes) sends one reminder quoting the current screen; it neither counts toward `max_returns` nor ends the monitor, and a return restarts it. On that reminder, read the terminal, answer the prompt with `terminal_steps`, call `monitor` again, or `action: "cancel"`.
- A terminal that settles on an unseen input prompt raises an input-wait alert with or without a monitor.
- Results show rendered terminal state, not raw bytes: a running result shows unseen history plus the current screen (`screen_changed:false` when unchanged), a finished one its final screen. `terminal_url` gives retained history or a full-screen program's screen, then the terminal's command, directory, times and ending, `/screen` the active text, `/screen.png` colours and styles; `log_path` holds the output as readable text (escape sequences stripped, `\r` overwrites folded, a full-screen program's frames replaced by enter/leave markers and its last screen), at most 8 MiB, keeping the newest part; omp started with `OMP_ACTUAL_TERMINAL_RAW_LOG=1` stores the raw bytes there instead. Without a session file there is no `log_path`.

## Remote or container scripts

For a remote or container script, write `ssh host bash -s <<'EOF'` in `command` with the script as the quoted here-document body: moving the same quoted string into `command` keeps the extra quote layer. `command` is passed unchanged to the terminal's shell; use that shell's syntax.

See `help://bash/lifecycle` for the errors of closed terminals, when a terminal ends and exit wakes, and `help://bash/waiting` for completion-only waits.

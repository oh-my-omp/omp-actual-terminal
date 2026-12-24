# Interpreting the terminal inventory

- `list_sessions` lists the terminals you opened that are still open, each with its `terminal_id`, label, command, shell, process, armed wake and monitor.
- A closed terminal is not listed. `read term://` lists every terminal of the conversation, open and closed, with the agent that opened it; read `term://<terminal_id>` for output instead of starting the command again.
- A terminal whose program reports an OSC 7501 status, OSC 9;4 progress or an OSC 7 directory also lists the matching `status:`, `progress:` and `cwd:` lines; every entry's details carry `protocol`. `blocked`, `done` and `error` statuses and non-empty notifications arrive as notices without a monitor; the other reports never wake and show only here and in the terminal's omp job.

See `help://bash/lifecycle` for when a terminal ends and `help://set_on_exit/wake` for exit-wake policy.

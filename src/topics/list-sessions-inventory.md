# Interpreting the terminal inventory

- `list_sessions` lists this omp run's running terminals and returned terminals not yet reclaimed, with titles, command, shell, process and lifecycle state.
- Reporting an exit here directly observes completion and suppresses a wake not yet sent. It does not read terminal output or reset the output-read lifecycle.
- A returned terminal stays listed until reclaim; a listed terminal need not still have a running command. Read `terminal_url` for retained output instead of starting the command again.
- A terminal whose program reports an OSC 7501 status, OSC 9;4 progress or an OSC 7 directory also lists `status:`, `progress:` and `cwd:` lines (and `protocol` in details). `blocked`, `done` and `error` statuses and notifications arrive as notices without a monitor; the rest only show here.

See `help://bash/lifecycle` for return, read and reclaim phases and `help://set_on_exit/wake` for exit-wake policy.

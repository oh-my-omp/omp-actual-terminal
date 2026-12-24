# Terminating a terminal

- `kill_session` ends a terminal you opened, with every process still in it. It sends the initial signal (default `SIGTERM`), then escalates to `SIGKILL` after 2 seconds. On Windows any signal force-kills the process tree.
- A kill is a normal ending, and the terminal's job shows as cancelled. The result shows the final screen; the terminal is then closed, and its record stays readable at `term://<terminal_id>`.
- Before signalling, `kill_session` suppresses an armed `on_exit` wake and cancels the monitor. Delivered follow-ups cannot be recalled.
- After a failed kill the terminal stays open and listed, and its `on_exit` wake is armed again; the monitor stays cancelled. Call `kill_session` again, or `monitor` to keep watching.

See `help://bash/lifecycle` for the other ways a terminal ends and `help://list_sessions/inventory` for interpreting listed terminals.

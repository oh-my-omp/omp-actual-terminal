# Sending input to a terminal

- `terminal_id` is the id the `bash` call returned. Only the agent that opened the terminal can write to it, and only while it is open; `help://bash/lifecycle` explains the errors.
- Bytes go verbatim with nothing appended: end each line with `\r` (Windows console programs ignore `\n`); send ESC or arrows alone.
- In a shell opened without `command`, each line you send is a command; the next one sees its variables and directory.
- Empty input is rejected with `empty_poll_removed`. To read without writing use `terminal_url`; to wait use `monitor`.
- An exit observed here consumes an armed wake, and the terminal is closed from then on. Cancellation leaves the process alive.
- Results are rendered terminal state like a `bash` call with `pty: true`, not raw bytes. A running result shows unseen history plus the current screen (`screen_changed:false` when unchanged); a finished one shows its final screen. `log_path` holds the output as readable text, or raw bytes when omp runs with `OMP_ACTUAL_TERMINAL_RAW_LOG=1`, at most 8 MiB.

See `help://bash/terminal` for rendered terminal addresses and input encodings, `help://monitor/subscription` for waits, and `help://set_on_exit/wake` for exit wakes.

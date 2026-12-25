# Who uses a terminal, when it ends, and exit wakes

## Use and errors

- You operate the terminals you open. The human can also type into one in the Console and end it there or on omp's jobs page.
- A terminal can be read at `term://<job_id>` while it is open, after it closed and after omp restarts. `read term://` lists every terminal of the conversation.
- Operating a terminal fails with one of two errors, from the tools and from writes to `term://` alike:
  - `unknown_terminal`: the conversation has no terminal with this id. Take the `job_id` a result returned; a title or job name is not one.
  - `terminal_closed`: the terminal has ended. Read the `term://` address in the error, or open a new terminal.
- A terminal that another plugin's tool opened for you, such as a container shell, is one of your terminals: the same tools type into it, monitor it, list it and end it.

## When it ends

A terminal ends at the first of these, and never comes back; open a new one instead.

- **Its main process exits**: the program `command` started. The terminal closes at once, and whatever it left in the background ends with it.
- **You end it** with `kill_session`, or the human ends it.
- **Its `timeout` runs out.**
- **The conversation ends**: the human switches to another one, forks or branches it, or quits omp. Until then a terminal stays open between turns.

To leave a process running on its own, detach it completely where `setsid` is installed (Linux, some macOS setups; Windows has none): `setsid cmd >log 2>&1 </dev/null &`.

## Notices

- Notices name a terminal by `job_id` and its label. While you work they arrive between your steps, after the current tool results; when you are idle, a notice wakes you. They are not addressed to the user and need no reply.
- An abnormal return (non-zero exit, signal, failure, or `timeout`) is reported at once; a normal one is not. An end after your own `kill_session`, or after you pressed `Ctrl+c` or `Ctrl+\` with `terminal_steps`, is normal; input you write after the interrupt makes a later failure abnormal again.
- When your final response shows the task finished, only an abnormal return or an error a terminal's program reports wakes you until your next run; armed wakes, monitors and input prompts are settled without a notice.
- `wait` counts running terminals among your jobs, so it blocks while a server or watcher runs; to wait for a terminal's output or end, use `monitor`.

## Exit wakes

- `on_exit: wake` resumes you once when the process exits unobserved. Set it only when the human asked for that; never for servers or watchers. A tool result that observes the exit consumes the wake.
- `set_on_exit` changes the policy of an open terminal without stopping the process: `none` disarms, `wake` re-arms. A queued follow-up cannot be recalled.
- `kill_session` ends the terminal and suppresses the wake, and so does the end of the conversation.

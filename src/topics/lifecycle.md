# Who owns a terminal, when it ends, and exit wakes

## Ownership and errors

- A terminal belongs to the agent that opened it. Only that agent writes to it, monitors it, changes its `on_exit` or kills it. The human can always type into it in the Console and end it there or on omp's jobs page.
- Every agent of the conversation can read it at `term://<job_id>`, while it is open, after it closed and after omp restarts. `read term://` lists the terminals of all agents.
- Operating a terminal fails with one of three errors, from the tools and from writes to `term://` alike:
  - `unknown_terminal`: the conversation has no terminal with this id. Take the `job_id` a result returned; a title or job name is not one.
  - `terminal_closed`: the terminal has ended. Read the `term://` address in the error, or open a new terminal.
  - `not_terminal_owner`: another agent opened it. Read it, message the agent the error names, or open your own.
- The tools here operate only terminals opened with `bash`. For an open terminal of yours that another tool opened, such as a container session, they say it is open and name the `term://` address to write to.

## When it ends

A terminal ends at the first of these, and never comes back; open a new one instead.

- **Its main process exits**: the program `command` started. The terminal closes at once, and whatever it left in the background ends with it.
- **You end it** with `kill_session`, or the human ends it.
- **Its `timeout` runs out.**
- **Your run ends.** A subagent's run ends when it hands in its result, fails, is cancelled or is killed; when a later message wakes it, that run can open new terminals, and they end with that run. The main agent's terminals stay open between turns and end when the human switches to another conversation, forks or branches it, or quits omp.

So a subagent must not hand in its result while something it started in a terminal is still needed: wait for it first, or let the agent that needs the server open it. To leave a process running on its own, detach it completely where `setsid` is installed (Linux, some macOS setups; Windows has none): `setsid cmd >log 2>&1 </dev/null &`.

## Notices

- Notices name a terminal by `job_id` and its label. While you work they arrive between your steps, after the current tool results; when you are idle, a notice wakes you. They are not addressed to the user and need no reply.
- An abnormal return (non-zero exit, signal, failure, or `timeout`) is reported at once; a normal one is not. An end after your own `kill_session`, or after you wrote Ctrl-C (`\x03`) or Ctrl-\ (`\x1c`) with `write_stdin`, is normal; input you write after the interrupt makes a later failure abnormal again.
- When the main agent's final response shows the task finished, only an abnormal return or an error its program reports wakes it until its next run; armed wakes, monitors and input prompts are settled without a notice.
- In the main agent, `wait` counts running terminals among your jobs, so it blocks while a server or watcher runs; to wait for a terminal's output or end, use `monitor`.

## Exit wakes

- `on_exit: wake` resumes you once when the process exits unobserved. Set it only when the human asked for that; never for servers or watchers. A tool result that observes the exit consumes the wake.
- `set_on_exit` changes the policy of an open terminal without stopping the process: `none` disarms, `wake` re-arms. A queued follow-up cannot be recalled.
- `kill_session` ends the terminal and suppresses the wake, and so does the end of your run.

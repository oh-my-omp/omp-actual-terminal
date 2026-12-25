# Operating a terminal with `terminal_steps`

Pass `job_id` and either `steps` (the text itself) or `file` (a path, or a URL such as `local://steps.txt`), never both. One line is a complete call:

```
line make test
```

Several lines run in order, in one call:

```
line print(7*6)
idle 2s
key Ctrl+d
exit
```

## Operations

Each line is one operation: its name, one space, then its value. The value is literal: no escapes and no quoting. Blank lines and lines starting with `#` are skipped.

| Line | Effect |
|---|---|
| `line TEXT` | Types TEXT and presses Enter. `line` alone presses Enter. |
| `text TEXT` | Types TEXT without Enter. |
| `key NAME…` | Presses keys in order: `Enter`, `Escape`, `Tab`, `Up`, `PageDown`, `Space`, `F5`, `q`, `Ctrl+c`, `Shift+Tab`, `Alt+b`. |
| `paste <<END` | Pastes the following lines, up to a line that is only `END`. Any marker word works. The program receives them as one paste if it supports that. |
| `hex 1b 5b 41` | Sends these bytes. |
| `idle 2s` | Waits until the terminal has printed nothing for 2 s. Durations take `ms`, `s`, `m`, `h`. |
| `exit` | Waits until the terminal ends. |

All lines are checked first. If one is wrong, nothing is sent and the error lists every wrong line.

`key Ctrl+c` is Ctrl+c as in any terminal: it reaches the program, at any time, and does nothing else.

## Waiting for particular output

- Use `monitor` with a `condition`: it wakes you when matching output appears. Then type the next input with another call.
- A monitor sees only output after it starts, so start it before the `terminal_steps` call that causes the output.
- The terminal also shows what you type, and the monitor sees that too. Match something only the program prints: for `line sleep 3; echo token`, use the condition `^token$`, not `token`.

## What a call returns

- The screen, like a `bash` call with `pty: true`, and a `steps:` line. When the last operation is input, the call returns after the terminal has been quiet for 1 s.
- After 10 s the unfinished operations go on in the background and the call returns with the line they are at. One notice reports how they end, with the screen. Do other work or end your turn; do not poll. There is no deadline, and one reminder is sent when an operation has waited 20 minutes.
- While operations are in the background, another `terminal_steps` on that terminal fails with `steps_running`. Only `key Ctrl+c` is accepted: it reaches the program, and the operations go on waiting until they are done or the terminal ends.
- If the terminal ends first, the operations stop there. The result or notice names the line and the lines not run. An exit seen in a result consumes an armed wake.
- `idle` and `exit` hold back the next line of this call. A `monitor` on the terminal keeps working meanwhile.

Only the agent that opened the terminal can operate it, and only while it is open; `help://bash/lifecycle` explains the errors.

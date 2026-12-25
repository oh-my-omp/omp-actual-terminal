# Operating a terminal with `terminal_steps`

Pass `job_id` and either `steps` (the text itself) or `file` (a path, or a URL such as `local://steps.txt`), never both. One line is a complete call:

```
line make test
```

Several lines run in order, in one call:

```
line npm run dev
expect ready on
key Ctrl+c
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
| `expect TEXT` | Waits until a new line contains TEXT. `expect /REGEX/` waits for a JavaScript regex; flags may follow, as in `/REGEX/i`. |
| `idle 2s` | Waits until the terminal has printed nothing for 2 s. Durations take `ms`, `s`, `m`, `h`. |
| `exit` | Waits until the terminal ends. |

All lines are checked first. If one is wrong, nothing is sent and the error lists every wrong line.

`key Ctrl+c` is Ctrl+c as in any terminal: it reaches the program, at any time, and does nothing else.

## What `expect` accepts

- Only new output counts: output after the latest input before the `expect`. Text that was already on the screen never matches.
- The terminal also shows what you type, so an `expect` that would match the text typed before it is refused and nothing is sent. Wait for something only the program prints: after `line sleep 3; echo token`, use `expect /^token$/`, not `expect token`. A match that spans a prompt and the text typed after it is not refused and is satisfied as soon as you type.
- Spaces at the end of a line count only on the line the cursor is on, so `expect >>> ` finds a prompt.
- An `expect` with no input before it also accepts what appeared since your last result from this terminal, so you can start with the thing you are waiting for.
- Two `expect` lines in a row look at the same output, in any order.

## What a call returns

- The screen, like a `bash` call with `pty: true`, and a `steps:` line. When the last operation is input, the call returns after the terminal has been quiet for 1 s.
- After 10 s the unfinished operations go on in the background and the call returns with the line they are at. One notice reports how they end, with the screen. Do other work or end your turn; do not poll. There is no deadline, and one reminder is sent when an operation has waited 20 minutes.
- While operations are in the background, another `terminal_steps` on that terminal fails with `steps_running`. Only `key Ctrl+c` is accepted: it reaches the program, and the operations go on waiting until they are done or the terminal ends.
- If the terminal ends first, the operations stop there. The result or notice names the line and the lines not run. An exit seen in a result consumes an armed wake.
- `monitor` is a different wait and keeps working: `expect`, `idle` and `exit` hold back the next line of this call, while a monitor wakes you while you do other work. Use it for repeated matches, for a judge, or to watch without typing.

Only the agent that opened the terminal can operate it, and only while it is open; `help://bash/lifecycle` explains the errors.

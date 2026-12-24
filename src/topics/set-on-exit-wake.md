# Changing an exit wake

- `set_on_exit` changes the `on_exit` policy of a terminal you opened and that is still open, without stopping the process. Use `kill_session` to end it and suppress its wake.
- `none` disarms as soon as auto-resume is unwanted. `wake` arms auto-resume, only when the human explicitly asked; never use it for servers or watchers.
- An exit observed by a tool result consumes an armed wake. Once the process has exited, the wake is on its way and cannot be recalled.

See `help://bash/lifecycle` for when a terminal ends and `help://kill_session/termination` for termination effects.

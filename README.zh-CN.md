# omp-actual-terminal

[English](README.md) | 简体中文

为 [oh-my-pi](https://github.com/can1357/oh-my-pi)（omp）提供长时间运行的终端
会话。插件接管 omp 的 `bash` 中带 `pty: true` 的调用：长命令、交互程序（REPL、TUI、`ssh`、`sudo`）、并发计算和开发期 daemon 在本会话自己 shell 的 PTY 会话里运行，由模型通过写入、读取和 monitor 来驱动，而不是一次阻塞到底的调用。其余 `bash` 调用仍是 omp 自己的。会话在多轮对话之间持续运行，调用不设 `timeout` 就没有截止时间；主 agent、子 agent 和 `omp -p` 里都一样。终端启动时不会打断人：不会有任何东西自动打开。人需要它的 Console 时，在 ANSI TUI 里执行 `/terminals`，或在 Tern 里用本包的 Tern 插件入口，就能查看它、向它输入。

## 安装

```bash
omp plugin install https://github.com/oh-my-omp/omp-actual-terminal#release
```

`#release` 是发布通道，`main` 是开发分支，每天 GMT+9 02:00 从 `main` 发布一个新版本。不向 npm 发布任何内容。

更新时执行同一安装命令并加上 `--force`：

```bash
omp plugin install https://github.com/oh-my-omp/omp-actual-terminal#release --force
```

本扩展自带一个 Tern 插件（`omp-actual-terminal`，位于本包的 `tern-plugin/`），它在 Tern 的命令面板里加入 `omp：打开终端控制台`。0.14.7 及以前的版本会安装另一个 Tern 插件（`omp-unified-exec`）；PATH 中存在 `tern` 时，加载本扩展（包括安装校验）会通过 Tern 自己的 CLI 移除那份副本或链接，然后从本包安装或更新自己的插件。用 `tern plugin link` 链接的副本保持原样。没有 `tern` 时什么也不做；Tern 失败时，加载失败并给出它的诊断信息。

本插件只支持运行于 Bun 1.4+ 的 omp（omp 是编译后的 Bun 可执行文件）。Pi 等非 omp 宿主会在扩展 factory 阶段立即收到明确的“only supports omp”错误。每个会话都使用 Bun 原生的 `Bun.Terminal`；宿主缺少 `Bun.spawn` 或 `Bun.Terminal` 时，也在同一 factory 阶段被拒绝，早于 omp 模块加载和任何工具注册。

## 界面语言

面向人的通知、状态栏、omp bash 卡片中的附加说明、Tern Console 以及 Tern
插件的命令面板条目都遵循 `OMOMP_LANG`（不区分大小写的 `en` 或 `zh`）。未设置或无效时，
插件使用第一个非空的 `LC_ALL`、`LC_MESSAGES` 或 `LANG`（以 `zh` 开头则使用中文）；
否则使用英文。选择界面语言时，本插件不读取 `omomp` 文件。工具标签在每个会话
注册时解析一次环境变量；通知、状态栏、渲染器和 Console 在生成显示文字时解析。
工具说明、提示词、协议值和面向模型的工具结果保持英文。

## 功能

- **会话，而不是调用。** 带 `pty: true` 的 `bash` 在 PTY 中启动进程，在等待窗口内返回已有输出和一个 `job_id`；之后的轮次里，`write_stdin` 把字节原样写给它（文本、`\x03` Ctrl-C、方向键）。状态与内容用 `read terminal_url` 读取，事件与完成用 `monitor` 等待。取消调用永远不会杀掉进程。调用不设 `timeout` 时终端没有截止时间，退出的进程也不会被重启。
- **终端就是 omp 的 job。** 每个终端在其进程启动之前登记为一个 omp job，omp 按其命令起的 job id（`npm test` 起作 `npm-test`，第二个是 `npm-test-2`）是它唯一的 id，所有工具、结果、通知、日志文件名和 `term://` 地址都用它。调用返回这个 `job_id` 之后，omp 的 jobs 页面列出它，子 agent 的终端列在其主 agent 名下；在那里取消这个 job，结束终端的方式与 Console 的「结束」相同。调用直接返回终端退出结果时不留下 job：此后 jobs 页面和 `wait` 都不再报告这个终端，也不会把它报告为结果从未读取。终端返回时 job 结束：退出码 0 记为完成，非零退出、信号、`timeout` 或失败记为失败，`kill_session` 或人工结束记为取消。它从不向模型投递 job 结果（终端由终端通知报告），运行中的终端也不会让一次运行停在等待后台工作上；但主 agent 显式调用 `wait` 时，会像等它的其他 job 一样等这个终端。`/new` 或切换会话会取消主 agent 的 job，它和它的子 agent 的终端随之结束。终端计入 omp 的运行中 job 上限（`async.maxJobs`）；达到上限时调用以 omp 自己的消息失败，什么都不启动。omp 的 agent 注册表解析不到的会话没有 job 管理器，因此打不开终端。
- **本会话的 shell。** 调用没有指定 `shell` 时，终端运行 omp 自己的 shell（bash 5.3 语法），从本会话之前的 `bash` 调用留下的状态启动：export 的变量、函数、别名以及本会话的 URL 路径（`local://`、`skill://` 等）都在。指定的 `shell` 只保留 export 的环境。`cmd` 会被拒绝，不会被启动。每个结果都写明启动所用的 shell，模型据此按该 shell 的语法写命令。
- **omp 自己的审批。** 终端调用由 omp 的 bash 审批判定，`bash.patterns`、环境变量白名单和审批模式与其他 `bash` 调用相同。
- **输出就是终端上看到的内容。** 每个会话都经过无头终端模拟器。运行中的结果返回当前屏幕、自上次调用以来滚出的未见历史与光标位置，而不是叠加每次重绘；退出结果只返回最终活动屏，其余保留行通过 `terminal_url` 读取。模拟器会像真实终端一样回应光标位置、设备属性与默认颜色查询，因此等待回应或选择配色的程序表现与真实终端一致。
- **输出有上限，上限内可完整找回。** 模型看到的每个结果都从尾部截取，最多 50 KiB / 3000 行，并去掉终端控制序列；每个会话的可读输出（最多 8 MiB）都写入 `log_path`。
- **终端生命周期。** 后台终端的命令返回后，终端仍保留在列表里，直到被回收。正常返回且已没有任何进程的终端，保留 5 分钟后静默回收，读没读过都一样；其 `term://` 和日志仍可读。异常返回立即提醒；对异常返回的终端、或正常返回但仍有进程的终端，返回或最近一次读取 30 分钟后，从未读过的收到一条读取提醒，读过的收到一条即将回收提醒，并有 5 分钟反悔期，期满仍未再读就结束其剩余进程并回收；除非打开插件设置 `notice.graceReclaim`，回收不另发通知。见[终端生命周期](#terminal-lifecycle)。
- **统一的通知通道。** 完成唤醒、monitor 的返回与提醒、等待输入提醒、程序自己上报的状态与通知和生命周期通知都是终端通知：每条用 `job_id` 和传给其 `bash` 调用的标题指明终端，并附一句简短原因。运行中的 agent 在下一个步骤边界读到通知，与 omp-todo-ng 投递提醒的方式相同；空闲的 agent 被唤醒、开始一轮，而不是等到用户下一次发言才看到。
- **工作完成后保持安静。** 主 agent 停下时，任何通知发出之前先判定它的最终回复（OMP 的 judge，否则 `@smol`，否则 Todo 列表）；工作已完成时，已返回的终端被回收，并且直到下一次运行开始，只有终端出问题（`abnormal_return`，或 `program_status` 的 error）才触发新的轮次。已完成的子 agent 遵循同一规则。见[完成的工作](#finished-work)。
- **可选的完成唤醒。** `on_exit: "wake"` 让后台进程在无人观察时退出后唤醒一次 agent；`set_on_exit` 可以取消。
- **等待匹配输出。** `monitor` 不消费输出地观察已有会话，在匹配批次、judge 模型判定满足所述意图的新屏幕或结束时唤醒模型；默认最多成功返回十次。monitor 20 分钟没有返回时，会提醒 agent 一次去检查会话。
- **等待输入提醒。** 无论有没有 monitor，会话屏幕停在 agent 还没看过的提示上（`apt upgrade` 询问 sshd_config 这类 debconf/whiptail 对话框、`[Y/n]`、密码、分页器）时，都会唤醒 agent；程序上报了 OSC 7501 `blocked` 状态时除外，这条上报本身会唤醒 agent。
- **程序状态与通知。** 程序自己通过终端协议上报（OSC 7501 状态 `blocked`、`done` 或 `error`，或非空的 OSC 9、777、99 通知）时，不需要 monitor 就会唤醒 agent；它的其余上报（`working`、`idle`、进度、shell 集成标记、标题、工作目录、响铃）从不唤醒 agent。见[程序状态与通知](#program-status-and-notifications)。
- **omp 原生呈现。** `bash`、`write_stdin` 和 `kill_session` 渲染为用 omp 自己的 UI 节点搭成的 bash 卡片（命令行、输出、带退出码、job id 和耗时的状态行、错误配色），在 ANSI TUI 和 Tern 里都是如此；在 Tern 里，不带 `pty` 的 `bash` 调用保留 omp 自己的卡片。
- **按需打开、给人用的 Console。** 启动终端不会打开任何东西。在 ANSI TUI 里，`/terminals` 列出本会话的终端——job id、标题和状态，子 agent 的也在内——并打开所选终端的 Console；`/terminals npm-test` 直接打开该 id。Tern 里同样有这条命令，本包的 Tern 插件还提供一个命令面板入口，让聚焦的 omp 窗格执行它。在 Console 里可以看到终端最新的输出、向终端输入、离开后让它继续运行，或结束它，都不需要调用工具。

<a id="tern-console"></a>

## Tern Console

当 omp 在 Tern 里原生渲染时：

- **tray 与 jobs 页面上的屏幕。** 终端的调用返回 `job_id` 之后，它的 job 带着它的当前屏幕（程序上报了状态或进度时，屏幕前还有对应的状态行），屏幕或这些行变化后半秒内更新：tray 卡片显示最后几行，卡片的展开预览显示更多行，jobs 页面的输出区显示整屏。终端返回后，tray 和 jobs 页面显示它的最后一屏，后接它的返回方式。tray 卡片的 Open 进入 jobs 页面并选中这个终端。
- **打开 Console。** 终端启动时不打开任何 Console。在 Tern 里，命令面板中的 `omp：打开终端控制台`（界面语言为英文时显示 `omp: Open terminal Console`）让聚焦的 omp 窗格执行 `/terminals`；没有聚焦的 omp agent 窗格时只弹出提示 `没有聚焦的 omp 窗格`（`No omp pane is focused`）。`/terminals` 列出本会话的终端——job id、标题和状态，子 agent 的也在内——并打开所选终端的 Console；`/terminals npm-test` 打开该 id。job id 可作为参数补全。界面无法显示 Console、id 不存在、没有终端，或该界面已有 Console 在显示时，命令只发出通知而不打开：每个界面同时只有一个 Console。终端不再出现在列表里时，它的 Console 自动关闭；离开 Console 从不停止终端，所以之后还能用同样的入口再次打开。
- **Console。** Console 用 omp 自己的 Console 卡片显示终端：浮在窗格顶部，盖在实时对话上面，最宽 100 列，最高为窗格的 60%。标题行有 job id、标题和两个按钮：− 是「离开」，× 是「结束」；终端结束后标题行显示退出状态，只剩一个 ×，用来离开。卡片显示保留的历史和当前屏幕中最新的若干行（行数与 Console 网格相同），带颜色，跟随新输出。更早的行收起为一行计数（ANSI TUI 里是 `… N more lines`，Tern 里是可展开的 `N earlier lines`），所以无论历史多长，最新输出和「结束」「离开」都留在视野里。键入的按键按 omp 的 Console 的方式发给终端，模型能看到效果；模型用 `write_stdin` 写入的内容也立即显示在这里。Esc /「离开」关闭 Console，终端继续运行；「结束」按人工结束处理这个终端，它的 job 显示为已取消。
- **尺寸。** Console 打开期间，终端采用 Console 的网格，模型此时读到的也是这个网格；离开后，终端恢复为其调用启动它时的 `cols`/`rows`。[Tern panel](#tern-panels) 里的终端始终保持 panel 的尺寸。

在 omp 的 ANSI TUI 里，`/terminals` 打开 Console 时，它显示为屏幕底部的 sheet，题头和按键相同，「离开」和「结束」是终端屏幕下方带文字的按钮。工具结果仍是纯文本；显式 `read term://…/screen.png` 请求返回图像。

**Tern 插件。** Console 使用 omp 自己的 overlay role（`omp.overlay.console`），所以由 Tern 的自带样式绘制。这个 role 是 omp 与 Tern 的展示层契约，升级时需重新验证。本包自带一个 Tern 插件（`tern-plugin/`，id 为 `omp-actual-terminal`），只为提供这个命令面板入口。PATH 中存在 `tern` 时，加载本扩展会把它安装进 Tern：已安装的副本缺失或与包内不一致时执行 `tern plugin install <包内的 tern-plugin 目录> --force`。用 `tern plugin link` 链接的副本保持原样。本扩展还会移除早期版本安装的 `omp-unified-exec` Tern 插件，因为它的样式表仍会移动 omp 共享的 widget 容器：在 omp 等待的扩展 factory 中，先执行 Tern 的 `plugin list`，再执行 `plugin remove`（Tern 回答它是链接时改用 `plugin unlink`），然后确认 Tern 不再列出它。没有 `tern` 时什么也不做；Tern 可用但失败时，加载失败并给出它的诊断信息。

<a id="tern-panels"></a>

## Tern panel

终端默认运行在 omp 内部。把插件设置 `backend` 设为 `tern` 后，带 `pty: true` 的 `bash` 会在 omp 所在 panel 的右侧打开一个普通 Tern panel，命令就在其中由 Tern 自己的终端运行：

```json
{ "settings": { "omp-actual-terminal": { "backend": "tern" } } }
```

把它写进项目的 `.omp/plugin-overrides.json`，或在 omp 的 `/settings` → Plugins 或用 `omp plugin config` 设置用户值。每次调用都会重新读取。

- **使用。** 焦点留在 omp。你在 panel 里打字，模型用 `write_stdin`，两者到达同一个程序。读屏、`monitor`、通知、日志和 `kill_session` 与其他终端一样。结果的 `backend` 行写明是哪个 panel。
- **尺寸。** panel 多大终端就多大，并随它缩放；`cols` 和 `rows` 不起作用。模型读到的是同一个屏幕。
- **关闭。** 关闭 panel 等同于人结束该终端。命令返回后，panel 保留到终端被回收；命令刚启动就返回的，panel 随该次调用关闭。omp 结束时，它的 panel 全部关闭，其中的进程也被结束。
- **回退。** 子 agent 的终端仍在 omp 内部运行。panel 打不开时也是如此，例如 omp 不在 Tern pane 里；此时 `backend` 行给出原因。

## 工具

### 带 `pty: true` 的 `bash`

插件用自己的 `bash` 取代 omp 的 `bash`。不带 `pty: true` 的调用，或用 `name` 指定服务的调用，原样交给 omp 自己的 `bash`：字段、审批、执行、结果和渲染都不变。带 `pty: true` 的调用在一个持久的 PTY 会话里运行命令。用于长命令、交互程序（REPL、TUI、`ssh`、`sudo`）、并发计算和开发期 daemon；短的一次性命令不带 `pty`。退出的进程不会被重启。用 `monitor` 和 `read term://…` 观察会话，用 `write_stdin` 发送输入；输出是渲染后的终端屏幕（见[终端输出](#terminal-output)）。

schema 由本插件自己声明：omp 自己的 `bash` 接受的字段（`command`、`pty`、`timeout`、`async`、`notify`，开启服务时还有 `name` / `ready`），加上下表中只用于终端的字段，`cwd` 也在其中。它在每个会话里都一样：主 agent、子 agent 和 `omp -p`，有没有界面都是如此。说明文字是一句话加上 topic 索引；omp 自己的 `bash` 说明在读取时生成，放在 `help://bash/shell` topic 里。

六个工具都是 omp 的顶层工具（`loadMode: "essential"`），不挂成工具命令。
每个工具的说明是一句不到 100 个字符的正文，后接 topic 索引，每个 topic 一行；`read help://<tool>` 可以列出该工具的全部 topic 地址。
每个工具通过自己的 `docTopics()` 提供正文：

- `help://bash/shell`：不带 `pty: true` 的调用所用的 omp 自己的 `bash` 说明，读取时按会话设置生成。
- `help://bash/terminal`：何时打开终端、终端的 shell、调用的返回、输入字节、输出监控与远程脚本引用。
- `help://bash/lifecycle`：终端回收与退出唤醒。
- `help://bash/waiting`：终端生命期、仅等待完成的 monitor 与不消费输出的读取。
- `help://write_stdin/input`：原样输入、空输入拒绝、取消与观察到退出。
- `help://set_on_exit/wake`：启用、解除与已排队的退出唤醒。
- `help://monitor/subscription`：后续输出匹配、judge monitor、取消、提醒与等待输入通知。
- `help://kill_session/termination`：信号、唤醒/monitor 取消与终端保留。
- `help://list_sessions/inventory`：列表状态、输出读取与退出唤醒的影响。

Markdown 文件随包放在 `src/topics/`；读取 topic 不依赖外部配置扩展。
不存在的 topic 返回缺失 topic 错误。

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `command` | string | — | Shell 命令，按终端所用 shell 的语法书写。必填。 |
| `pty` | boolean | 不传 | `true` 打开终端。不传或 `false`：omp 自己的 `bash`。 |
| `title` | string | — | 带 `pty: true` 时必填：在 `list_sessions`、omp 的 jobs 页面、Console 和每条有关通知里指明这个终端。折成一行，最多保留 80 个字符。缺失或全空白时调用在启动任何进程之前失败。 |
| `cwd` | string | 会话 cwd | 仅带 `pty: true` 时有效：终端的工作目录：宿主路径（相对路径按会话 cwd 解析），或 `local://…` 这类 URL 目录，后者只有本会话的 shell 能进入。默认值在每次调用时读取；会话里的 `cd` 不会改变它。路径不存在或不是目录时，以 `Working directory does not exist: <路径>` / `Working directory is not a directory: <路径>`（与 omp bash 相同的文案）失败，不启动任何进程。 |
| `shell` | string | 本会话的 shell | 代替本会话 shell 的 shell 可执行文件，见 [Shell 选择](#shell-selection)。`cmd` 会被拒绝；`powershell` / `pwsh` 带 `-Command`；其他 shell 一律使用 `-c`。 |
| `timeout` | number | 无 | 秒。不传或 `0`：终端没有截止时间。正值让终端在到时结束（SIGTERM，2 秒后 SIGKILL），并算作异常返回（`timeout=Ns`）。omp 的 300 秒默认值只适用于不带 `pty` 的调用。 |
| `async` | boolean | `false` | `true`：立即返回终端的 `job_id`，不等待输出。 |
| `notify` | string | 不传 | JavaScript 正则源码（不带 `/` 分隔符）：在终端上启动一个以它为 `condition` 的 [`monitor`](#monitor)。结果的 `monitor` 行写明 `started …` 或 monitor 没有启动的原因。调用还在等待时就出现匹配的行，调用立即返回，屏幕上带着这一行；这次匹配不发通知，也不占 return。调用返回之后的匹配才以通知送达。 |
| `cols` | number | `120` | PTY 宽度。限制在 [20, 500]。在 [Tern panel](#tern-panels) 里不起作用。 |
| `rows` | number | `80` | PTY 高度。限制在 [5, 300]。在 [Tern panel](#tern-panels) 里不起作用。 |
| `yield_time_ms` | number | `10_000` | 本次调用保持连接、等待输出的时长（不是命令的生命期），限制在 [250, 30_000]。 |
| `on_exit` | `"none"` \| `"wake"` | `"none"` | 无人观察时进程退出的处理策略。`"wake"`：发一条后续提示唤醒 agent——仅在人明确希望自动恢复时使用。之后可用 `set_on_exit` 修改。 |

`cwd`、`title`、`shell`、`cols`、`rows`、`yield_time_ms` 和 `on_exit` 只适用于终端：不带 `pty: true`、或同时带 `name` 的调用带了其中任何一个，都在运行任何内容之前失败。omp 自己的 `bash` 没有 `cwd`，有限命令或服务要在别的目录运行时以 `cd <路径> && …` 开头，拒绝信息里会指出这一点。`ready` 只适用于命名服务，终端调用带了它同样失败。`async`、`notify` 和 `timeout` 在不带 `pty: true` 的调用和命名服务里保持 omp 的含义。

本插件注册的每个工具里，空值与不传该字段相同：`""` 或全空白字符串、`[]`、`{}` 和 `null` 都算没传，所以不带 `pty: true` 的调用里写空白 `title` 或 `shell` 时照常执行，不再失败。一个例外：`write_stdin` 的 `chars` 逐字写入，空白原样到达终端，只有 `""` 算没传。

响应体（运行中、输出较短、未截断时）：

```
[still running]                     (or [exited])
job_id: npm-test                    (mutually exclusive with exit_code)
exit_code: 0                        (mutually exclusive with job_id)
signal: SIGTERM                     (optional, if killed)
log_path: /tmp/omp-actual-terminal-41237-npm-test-5cc5e104.log  (omp pid, job id, random)
terminal_url: term://npm-test-9f2c1a7e-…
cwd: /home/you/project
shell: pi-shell (session)          (the session's shell, or the absolute path of a named shell)
wall_time_seconds: 0.502
chunk_id: a4f2c1
original_token_count: 37
output_bytes_total: 148            (cumulative bytes since spawn)
terminal: normal screen 120x80, cursor row 4 col 5
history_lines: 2                   (running, optional: lines scrolled off above the screen since the last call)
---
<history lines not yet reported>
<the full current screen, trailing blank rows removed>
```

输出超过上限（50 KiB / 3000 行）时，末尾会附上一行说明：

```
...tail of output...

[Showing lines 3900-4120 of 4500 (50.0KB limit). Full output: /tmp/omp-actual-terminal-41237-npm-test-5cc5e104.log]
```

#### 命令审批

每个 `bash` 调用，无论是否打开终端，都由 omp 自己的 bash 审批判定：有序的
`bash.patterns`（`allow`、`deny`、`prompt`）、针对开头 `NAME=value` 赋值的
`bash.allowedEnvVars`、`bash.allowCompoundCommands`、危险命令模式以及 omp 的审批模式。
确认详情是 omp 自己的。deny 阻止执行。

每次审批实时读取调用方会话的规则，包括子 agent 自己的 settings overlay。
第一次 `session_start` 按 agent id 和 session-manager 身份绑定会话；
switch 与 branch 只复核身份。omp 的 agent 注册表解析不到的会话保留 omp 自己的
`bash`，没有终端字段。之后经 `write_stdin` 写入的输入不会被重新解释为待审批的新命令。

<a id="shell-selection"></a>

#### Shell 选择

不传 `shell` 或传空白值时，终端运行本会话的 shell：omp 自己的 shell 进程（bash 5.3 语法，各平台相同），从本会话之前的 `bash` 调用在 omp 持久 shell 里留下的状态启动——export 的变量、函数和别名——并挂载本会话的 URL 路径（`local://`、`skill://`、`attachment://` 等）、进入工作目录（URL 目录也可以）。结果把它写作 `pi-shell (session)`。omp 报告不出这个状态时，调用以 `could not read the session shell's state: …` 失败，什么都不运行。

传了 `shell` 时改为运行该可执行文件。它得到同样的 export 环境，但没有函数、别名和 URL 路径，因此 URL `cwd` 会失败。进程启动前，该可执行文件会被解析成绝对路径：裸名称经 `PATH` 查找，包含 `/` 或 `\` 的相对路径相对于实际生效的 `cwd` 解析。找不到或无法启动时，调用失败（`failure_message: spawn <file> ENOENT: …`；Windows 上若 `PATH` 中找不到该 shell，则报错并给出其名称）；命令绝不会改用其他 shell 执行。

显式指定的 `cmd` 会被拒绝：由 omp 自己的 shell 判定识别，调用不启动任何进程即失败，并给出一条通知，指向本会话的 shell 或 bash 路径。`omp-actual-terminal` 从不启动 cmd。

`powershell` / `pwsh` 使用 `-NoProfile -NoLogo -Command`；其他 shell 都以 `<shell> -c <command>` 运行。命令文本原样传入，所以要按结果中写明的 shell 的语法来写。

每个终端的环境是本会话 shell export 的变量，去掉 omp 为自己的 `bash` 设置的非交互覆盖值（如 `PAGER=cat`、`TERM=dumb`、`CI=true`），再加上 `TERM=xterm-256color`，以及指明调用方会话和调用的 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_TOOL_CALL_ID`。

结果头和 `details` 都以 `shell` 字段给出 shell：短命令、已启动的会话和启动失败都一样。`write_stdin` 结果、流式更新、`kill_session` 结果和 `list_sessions` 条目沿用会话启动时的 shell，不会重新选择。shell 只是元数据，从不加入 `output`。

<a id="init-file"></a>

#### 初始化文件

插件设置 `exec.initFile` 指定一个 POSIX shell 脚本，每个终端的 shell 在运行 `command` 之前先 source 它。脚本里的 export 和别名只作用于终端，不影响不带 `pty` 的 `bash` 调用和 omp 本身：

```sh
# ~/.config/omp-actual-terminal/init.sh
export PIP_REQUIRE_VIRTUALENV=1
alias omp='omp --hide-thinking'
```

- **用户级值：** 在 omp 的 `/settings` → Plugins 中设置，或执行 `omp plugin config set omp-actual-terminal exec.initFile ~/.config/omp-actual-terminal/init.sh`。请使用绝对路径或 `~/` 路径：相对路径在每个项目里会指向不同的文件。
- **项目级值：** 手写在项目 `.omp/plugin-overrides.json` 的 `settings["omp-actual-terminal"]["exec.initFile"]` 中。omp 按键合并设置，所以项目值会取代用户值；项目脚本若也需要用户的预设，自己 source 用户文件即可。相对路径相对于发起调用的会话 cwd 解析，从不相对于 `cwd`。空白值让该项目关闭用户值。
- 每次调用开始时读取设置，改动从下一次调用起生效。
- 文件必须存在且是普通文件，设置必须可读，值必须是字符串；否则调用失败，`failure_message` 写明问题，什么都不运行。omp 自身遇到格式错误的 `.omp/plugin-overrides.json` 时只记日志警告并忽略它，此时用户值生效。
- 只有本会话的 shell 和 POSIX shell（`sh`、`bash`、`dash`、`ash`、`ksh`、`zsh`，即 omp 视为 POSIX 的名称）能 source 它。设置存在时，shell 为其他程序（如 `fish`、`pwsh`、`cmd`）的调用会失败，而不是不带该文件运行。
- shell 先 source 文件，状态非零就以该状态退出（文件里的 `set -e` 保持原义），然后经 `eval` 运行 `command`：zsh 会先解析完整个 `-c` 字符串再运行，同一字符串里定义的别名不会展开。本会话的 shell 和 bash 另外启用 `shopt -s expand_aliases`。因此 `command` 的错误位置可能显示为 `(eval)`。结果、`list_sessions`、通知和审批仍显示原样的 `command`；文件打印的内容出现在终端和日志里。
- 别名只在 `command` 把它当作命令词时生效，包括 `&&` 或 `;` 之后。嵌套 shell、脚本以及 `xargs`、`timeout` 这类包装命令看不到别名，但能看到 export 的变量。在终端里启动的 `omp` 会为它自己的终端再次 source 同一个用户文件，所以文件要保持幂等。
- 该文件是受信任的启动代码。命令审批只检查 `command`，不检查文件内容，也不检查别名展开的结果，因此项目值会运行该仓库文件写的任何内容。

<a id="terminal-output"></a>

#### 终端输出

每个会话把子进程写出的每个字节按顺序送进一个尺寸为会话 `cols`×`rows` 的无头终端模拟器（官方 [`libghostty-vt`](https://github.com/ghostty-org/ghostty) WebAssembly 构建，随包放在 `vendor/` 下），每次结果报告的是这个终端显示的内容，而不是原始输出流。因此每次读取都受屏幕尺寸约束；会话的可读日志（见[语义](#语义)中的**日志**）只写入 `log_path`。

- **运行中历史加屏幕。** 先给出自上次调用以来从顶部滚出、且尚未报告过的行，再给出完整的当前屏幕。回车刷新的进度条和重绘只显示最终状态。
- **运行中屏幕未变。** 屏幕、光标和历史都没变化时，结果带 `screen_changed: false` 和 `(no output)`。
- **退出只返回一屏。** 每一种退出结果（包括短命令和确认终止）都返回冻结的最终活动屏，即使屏幕没有变化。`terminal_url` 保留在结果根层；`terminal.retained_rows`、`terminal.rows` 与 `terminal.history_may_be_truncated` 描述正常屏的保留投影，最终元数据不含 `screen_changed` 或 `history_lines`。结果仍受 50 KiB / 3000 行上限约束；通过 URL 的 `/screen` 读取完整屏幕，通过 `/page/N` 读取更早的保留行。
- **全屏程序**（备用屏幕，比如 `top`、编辑器、`tmux`）报告为 `terminal: alternate screen …`；退出后恢复普通屏幕。
- **子进程看到的是 `TERM=xterm-256color`**，即它实际绘制所在的终端，与 omp 自身运行在哪个终端里无关；命令仍可自行设置 `TERM`。
- **工具结果只有纯文本和光标。** exec/write/kill 文本里没有颜色；Tern 的 Console 和显式 `read term://…/screen.png` 会显示颜色。
- **终端查询会被回应**，回应写到子进程的输入上：光标位置、设备属性（DA1/DA2）、XTVERSION、模式报告（DECRQM，包括同步输出 2026 和配色方案 2031）、Kitty 键盘标志、OSC 7501 程序状态与 OSC 99 通知能力查询，以及默认前景色/背景色（OSC 10/11）。颜色和配色方案报告跟随 omp 的主题（浅色或深色，在 Tern 里跟随 Tern 的外观）；程序打开模式 2031 后，主题变化会在它下一次有输出时报告给它。OSC 52/5522 剪贴板访问一律拒绝，Kitty 图像从不存储。
- 两次调用之间的历史受单元格预算限制（`TERMINAL_HISTORY_CELLS` 除以 `cols` 得到行数）。在被报告之前就超出预算的行会使结果带上 `history_may_be_truncated: true`；这些行只存在于日志中。

#### 在 omp 中读取保留终端

结果与 `list_sessions` 带有进程内唯一的 `terminal_url`，例如
`term://npm-test-9f2c1a7e-…`。人在终端里看到的内容可以独立于结果消费来读取：

| 读取路径 | 内容 |
|---|---|
| `term://<key>` | 全部保留的正常屏物理行，去掉行尾空格与末尾空行。全屏程序（比如 `tmux`）占用备用屏期间，改为返回备用屏（备用屏没有历史）；程序离开备用屏后恢复正常屏历史。 |
| `term://<key>/screen` | 当前活动屏，包括正在使用的备用屏。 |
| `term://<key>/screen.png` | 完整活动网格的图像，带单元格颜色与属性。 |
| `term://<key>/page/2` | `term://<key>` 所读行的第二页，每页是会话的 `rows` 行。 |
| `term://<key>/page/-1` | 最后一页；负页码从末尾计数。 |
| `term://<key>:raw:1-2` / `term://<key>:raw:-3` | 使用 `read` 现有的 head/tail 选择器，raw 模式不附上下文行。 |

读取不会消费输出、推进观察标记或移除会话。对命令已返回的终端的一次完整读取，计入它的[生命周期](#terminal-lifecycle)。
页码越界时报告总页数；未知键返回 `unknown_terminal`。启动失败的会话没有终端资源。

输出关闭且全部已接收字节解析完毕后，会话冻结物理行、活动屏的样式单元格、
尺寸、光标与当时的外观。样式单元格以紧凑形式保留，每格三个 32 位字加上字符；
截图绘制时才从中逐格构建单元格。同一 URL 在短命令结束、自然退出、确认终止、LRU
移除或回收之后仍可读取，直到 omp 进程结束。冻结资源不会删除；插件关闭时不保证
保留尚未冻结的活动投影。子 agent 与扩展重载后的键互不混淆。

`read term://<key>/screen.png` 使用 omp 的图像管线，不要加 `:img`。
网格每格为 8×16 逻辑像素，使用系统等宽字体，宽字符跨两格。
Live 读取使用宿主当前外观并画出描边光标；Frozen 读取保留冻结时的外观，
不画光标。大型网格按同一比例缩小到原生栅格器的像素上限。
每次图像读取都在系统临时目录创建一个私有 PNG；它只是该时刻的副本，
不是缓存，由系统清理。
从仅支持文本的终端处理器升级时需要重启一次 omp；之后扩展重载会保留
图像处理器与已有 URL。

### `write_stdin`

向已有会话发送解码后非空的输入。省略输入或输入为零字节时，返回类型化错误 `empty_poll_removed`，不消费观察状态，也不影响进程。错误会指向该会话的 `read term://…` 地址与 `monitor`。

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `job_id` | string | — | 必填：带 `pty: true` 的 `bash` 调用返回的 `job_id`。 |
| `chars` | string | 不传 | 经 C 风格转义解码后原样写入，不追加任何内容。与 `chars_b64` 互斥；解码后的输入必须非空。 |
| `chars_b64` | string | 不传 | Base64 编码的输入字节，二进制安全；解码后的输入必须非空。与 `chars` 互斥。 |
| `yield_time_ms` | number | `250` | 写入后的连接等待窗口，不是进程超时。限制在 [250, 30_000]；毫秒小数部分向下取整。 |

#### 等待长时间运行的命令

1. 用 `read terminal_url` 或其 `/screen` 读取状态与内容，不消费普通观察。
2. 用带条件的 `monitor` 等待后续输出事件；不带条件则等待输出关闭与进程完成。只有发送输入才用 `write_stdin`。
3. `on_exit` 默认 `"none"`。只有人明确希望自动恢复时才用 `"wake"`；`set_on_exit(job_id, on_exit: "none")` 可在不杀进程的情况下取消。
4. 被带输入工具结果直接观察到的退出会消耗掉唤醒；连接窗口到期或取消则保留唤醒。Monitor End 会把已启用的普通唤醒合并进同一条通知。

连接等待窗口到期永远不会杀掉进程。等待期间的缓存预热由宿主负责，与本包无关。每个日志最大 8 MiB；其归档与保留见[语义](#语义)中的**日志**。

#### `chars` 里的控制字节和转义

`chars` 在写入前按 C 风格转义字符串解码。

| 转义 | 结果 |
|---|---|
| `\\n` `\\r` `\\t` `\\b` `\\f` `\\v` | LF CR TAB BS FF VT |
| `\\0` | NUL (0x00) |
| `\\a` | BEL (0x07) |
| `\\e` | ESC (0x1B) |
| `\\xHH`（2 位十六进制） | 单个字节 |
| `\\uHHHH`（4 位十六进制） | Unicode 字符 |
| `\\u{H…H}`（1–6 位十六进制） | Unicode 码点 |
| `\\\\` `\\"` `\\'` | 字面量 `\` `"` `'` |
| 不在上表中的 `\\X` | 原样保留（两个字符） |
| 字符串里的原始字节 | 原样通过 |

```
write_stdin chars="\x03"          → Ctrl-C   (0x03)
write_stdin chars="\x04"          → Ctrl-D   (0x04)
write_stdin chars="\x1b:wq\n"     → ESC + ":wq" + LF     (vim save+quit)
write_stdin chars="\x1b[A"        → ESC + "[A"           (up arrow)
write_stdin chars="C:\\\\temp"    → "C:\\temp"           (must escape \)
write_stdin chars_b64="G3s6wgo="  → exact 5 decoded bytes
```

同时传 `chars` 和 `chars_b64`，或 base64 格式错误，都会拒绝调用。字节原样到达 PTY：不追加任何内容（没有 `\r` 或 `\n`），所以 ESC 和方向键单独发送。终端的行规程把 `\x03`（Ctrl-C）变成发给前台进程组的 SIGINT，把行首的 `\x04`（Ctrl-D）变成规范模式读取程序的文件结束；raw 模式的程序把两者都当作按键读取。提交一行请用 `\r`（回车）：它在所有平台都有效，而 `\n` 在旧版 Windows 控制台里不会执行这一行。

### `set_on_exit`

修改 `on_exit` 策略，**不杀进程**。

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `job_id` | string | — | 必填。 |
| `on_exit` | `"none"` \| `"wake"` | — | `"none"` 取消待发的唤醒（会话被淘汰后留下的协调器墓碑记录同样适用）。`"wake"` 在会话仍在存储中运行时启用唤醒。 |

状态标记：`disarmed`、`already_none`、`armed`、`already_armed`、`too_late`；未知 id 返回 `found: false`。取消无法撤回已经排队交给宿主的后续提示。

### `on_exit: "wake"`——完成通知

> 终端的完成要么通过一个已定稿的工具结果送达，**要么**触发一条合成的模型提示——绝不会两者都有。

- 在 `write_stdin` 观察期间发生的退出由该调用返回，结果定稿时消耗唤醒。结果以错误或取消定稿时，唤醒仍然有效。
- 到期或被取消的调用保留唤醒；进程之后退出时，恰好发送一条通知（`deliverAs: "aside"`）：运行中的 agent 在下一个步骤边界读到它，不被打断；空闲的 agent 被唤醒，开始一轮。同时发生的多个完成会合并成一条通知。
- 唤醒是一条 `exit_wake` [终端通知](#terminal-notices)，只包含有限的元数据（job id、标题、退出码/信号、命令、cwd、耗时、终端读取地址、日志路径、失败信息）——绝不包含原始输出。
- `kill_session`、Console 的「结束」、对存活进程的 LRU 淘汰以及 `session_shutdown` 都会取消唤醒；kill 失败则恢复唤醒。自然退出、尚未通知就被淘汰的唤醒会话会保留一条有上限的墓碑记录，唤醒仍会送达。

### `monitor`

订阅已有运行中会话的后续输出，不停止进程，也不消费普通观察。

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `job_id` | string | — | 已有的运行中终端。 |
| `action` | `"start"` \| `"cancel"` | `"start"` | 建立/替换该会话唯一的订阅，或静默取消。 |
| `condition` | string | 不传 | JavaScript 正则源码（不带 `/` 分隔符）；它和 `judge` 都不传则只在输出关闭时返回。 |
| `judge` | string | 不传 | judge 模型用来检查每个新屏幕的意图；与 `condition` 互斥。 |
| `judge_interval_ms` | number | `60000` | 仅与 `judge` 一起使用。1–2147483647 的整数：两次判定之间的间隔。 |
| `max_returns` | number | `10` | 正安全整数，计成功的匹配消息或满足屏幕消息数，不是行数，也不含 End。 |
| `remind_after_ms` | number | `1200000` | 1–2147483647 的整数：monitor 多久没有返回就提醒一次。 |

条件接收新增或改变的渲染逻辑行，包括没有换行的提示符；wrapped 物理行会合并。
在备用屏上，单独的回车（后面不跟换行）或移动光标的 CSI 把光标所在行交给后续输出之前，这一行当时的内容也会参与匹配，
因此 `tmux` 画出又覆盖掉的标记仍能命中。
每行经过清洗，并截取前 1024 个 UTF-16 code unit。纯光标/样式变化不触发，
也不会重放建立前的输出。

约 250 ms 内的匹配合并成一条 `monitor_match` [终端通知](#terminal-notices)并唤醒模型。
每条最多展示 16 行、每行最多 1024 字符，带省略数、成功次数/上限及
会话的 `terminal_url` 与 `log_path`。60 秒内匹配超过 20 个时提示收窄条件，
但继续观察；最后一次允许的匹配注明上限，只结束 monitor，不结束进程。

judge monitor 用于没有稳定文本标记的状态。启动后经过一个 `judge_interval_ms`（默认 60 秒），以及每次判定结束后再经过一个间隔，
它读取当前可见屏幕；若该屏幕与上次判定的屏幕（或 monitor 启动时显示的屏幕）不同，就由 omp 的 judge 角色链回答一个
满足/不满足的问题：状态是屏幕清洗后的非空行，问题里带着意图。不满足时保持安静。每个满足的屏幕是一条
`monitor_judge_match` 通知，引用被判定屏幕的最后 16 行并计为一次返回，所以之后变化了但仍满足意图的屏幕会再次返回，
直到 `max_returns`。判定失败（没有 judge 模型、出错、没有给出选择或 30 秒内没有回答）时发送一条带失败原因的
`monitor_judge_failed` 通知并结束 monitor，不结束进程。会话解析不到 judge 模型时，启动返回 `judge_unavailable`。
判定以 `omp-actual-terminal-monitor` 用途计入会话费用；同样的屏幕和意图由 omp 的判定缓存直接回答，不调用模型。
omp 停放 agent 期间，判定等到它被唤醒后再进行。

实际输出关闭时发送 End（一条 `monitor_end` 通知），附尚未返回的匹配和退出码/信号；人的终止（Console 的「结束」或 jobs 页面取消）
与 LRU 淘汰造成的终止写明原因。End 合并已启用的普通完成唤醒。模型 `kill_session`、
显式取消、替换、reset 与关闭都静默结束，即使模型 kill 失败也是如此。
已排队交给宿主的后续消息无法撤回。未知/已结束会话、非法正则、非法或冲突的 judge 参数、非法上限及非法
提醒间隔返回类型化错误。

monitor 建立后或上一次返回送达后，若 `remind_after_ms`（默认 20 分钟）内没有送达任何返回或 End，
就发送一条正文带 `silentMs` 的 `monitor_silent` 通知：说明 monitor
没有返回、在等待什么，给出距上次输出的时间、屏幕类型、最后八行非空屏幕内容（标明是命令输出）和终端读取地址，
请 agent 检查会话是在等输入、卡住了还是只是慢。提醒不计入 `max_returns`，也不结束 monitor；
在下一次返回送达开启新的静默期之前不会重复，所以 agent 要继续等就再调用一次 `monitor` 取得新的期限。
judge 失败先于待发送的返回，待发送的返回先于到期的提醒，End 会取代尚未送达的提醒或满足屏幕。

### 等待输入提醒

大多数程序无法告诉宿主“程序正在等输入”。`apt upgrade` 询问本地改过的 `sshd_config` 时走的是
debconf（openssh-server 的维护脚本通过 ucf 调用 debconf）；debconf 经自己的管道与前端通信，
whiptail/dialog 前端到了 PTY 上只是普通的绘制（备用屏、隐藏光标、框线字符）。经过 `ssh` 时，
本机的进程状态也说明不了什么。因此每个运行中的会话在输出安静 5 秒后检查一次渲染后的屏幕，
以下条件全部成立时发送一条唤醒模型的 `input_wait` [终端通知](#terminal-notices)：

- 没有挂着的 `bash`/`write_stdin` 调用（它的结果会展示屏幕），也没有工具结果展示过这一屏；
- 屏幕上是一个提示：
  - **dialog**——任意位置出现 `<Ok>`、`<Yes>`、`<No>` 或 `<Cancel>` 按钮（whiptail、dialog、debconf、needrestart）；
  - **inline**——光标停在一行末尾，该行含有 `[Y/n]` 这类选项、`(yes/no)` 或 `(Y/I/N/O/D/Z)`、`[default=…]`，
    或以 `password …:` / `passphrase …:` 结尾，或含 `press Enter/Return/any key`；
  - **pager**——光标在最底行，前面是 `:`、`(END)` 或 `--More--`；
- 这一屏之前没有提醒过；
- 终端没有上报 OSC 7501 的 `blocked` 状态。上报期间不会为它发送等待输入通知；从不上报 OSC 7501 的程序仍会收到。

提醒写明会话、标题和命令，把提示行作为命令输出引用，并给出读取地址。它是启发式的：用 `read term://…`
读过的屏幕不算展示过；shell 提示符、进度行以及不在光标处的提示都会被忽略。同一会话较新的提醒会替换尚未送达的旧提醒；
发送失败时，只要屏幕没变、也没被展示过，就在下一个安全边界重试。通过终端协议上报 `blocked` 的程序不需要这种猜测，见[程序状态与通知](#program-status-and-notifications)。

<a id="program-status-and-notifications"></a>

### 程序状态与通知

能说终端自己协议的程序可以直接说明它在做什么，agent 不必读屏幕去判断。插件为每个终端记住这些上报的最新状态。

**以下上报会唤醒 agent**，不需要 monitor，各发送一条[终端通知](#terminal-notices)：

- OSC 7501 的程序状态 `blocked`（权限、提问或认证请求）、`done` 或 `error`，发送一条 `program_status` 通知：写明程序名、状态及其种类，显示它给出的标题、消息和进度，并说明如何回应；
- 非空的 OSC 9、OSC 777 或 OSC 99 通知，发送一条 `terminal_notification` 通知：写明协议和（给出时的）紧急程度，并显示标题和正文。

程序发来的文字被标注为输出，而不是用户指令。

**以下上报从不唤醒 agent**：OSC 7501 状态 `working`、`idle` 或 `clear`，OSC 9;4 进度，OSC 133 shell 集成标记，OSC 0/2 窗口标题，OSC 7 工作目录，以及单独的 BEL。状态、进度和工作目录显示在 `list_sessions` 和该终端的 omp job 里；窗口标题和最近一次 shell 集成标记只出现在 `list_sessions` 的 `protocol` 详情里；单独的 BEL 不留下任何状态。job 的进度文字是状态行、进度行和 `cwd:` 行，一个空行，然后是屏幕；什么都没上报时只有屏幕。各行的写法见 [`list_sessions`](#list_sessions)。

- **临时状态。**`working` 或 `blocked` 状态在程序清除它（空状态 id 清除所有状态）、新的 shell 提示符开始（OSC 133 prompt start）、终端重置和终端退出时结束。进度在程序移除它，以及同样这三种情况下结束。`idle`、`done` 和 `error` 状态保留到程序清除它们为止。
- **重复上报。**`blocked`、`done` 或 `error` 上报与该终端同一状态 id 在调用之外（见下文）的上一次 `blocked`、`done` 或 `error` 上报完全相同时，不会唤醒 agent，直到终端退出。同一状态 id 的更新在[通知](#terminal-notices)的合并等待内只送达最新一条；`blocked` 状态在送达前被清除、被替换或已结束的，直接丢弃。
- **通知限流。**每个终端每分钟最多有 5 条通知唤醒 agent；其余的折成一条通知，在这一分钟结束或终端退出时发送，显示其中最新的一条和折进去的其他通知条数；这时若有调用正占用该终端，这条通知在调用返回时发送。与该终端最近 10 秒内接受的某条通知完全相同（协议、标题、正文和紧急程度都相同）的通知会被忽略，标题和正文都为空的通知也一样；通知在调用之外到达且本身没有被忽略时才算接受。
- **调用占用终端期间。**启动该终端的 `bash` 调用尚未返回、或 `write_stdin` 调用运行期间（从写入输入到返回）到达的上报不发送任何通知，因为调用结果已展示屏幕；这期间的通知也不计入限流和 10 秒去重。期间上报的状态仍显示在 `list_sessions` 中；调用结束后程序再次上报时会唤醒 agent，除非这次上报与它在调用之外对该状态 id 的上一次上报完全相同。
- **工作完成之后。**只有 `error` 状态算终端问题；其余通知遵循[完成的工作](#finished-work)的规则。

### `kill_session`

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `job_id` | string | — | 必填。 |
| `signal` | string | `"SIGTERM"` | 2 秒后升级为 SIGKILL。`"SIGKILL"` 跳过等待。Windows 上任何信号都会强制结束进程树。 |

信号名会被规范化（`term`、`INT`、`sigkill` 都可以）；未知名称会被拒绝。结果使用与其他工具相同的有上限包装，带 `killed`、`escalated`、请求的/实际的信号和 `running`。kill 失败的会话保留在存储中，并报告 `running: true`。确认的 kill 是正常结束：终端仍留在列表里（`running: false`），由其[生命周期](#terminal-lifecycle)回收，进程全部结束后先保留 5 分钟；kill 结果展示了最终屏幕，算作读过，它的 job 显示为已取消。Console 的「结束」和在 omp jobs 页面取消该 job 走同一条路径，同样算作读过。

### `list_sessions`

列出存储中的全部终端：运行中的，以及命令已返回、尚未被[生命周期](#terminal-lifecycle)回收的。每条记录带 `title`、启动时的 `shell`、`running`、终端关闭后的 `exit_code`/`signal`、`wake_armed`、活动 monitor 的 `watch`（`end`、带条件的 `regex`，或带意图与间隔的 `judge`）/成功次数/上限/提醒间隔，以及命令返回后的 `lifecycle`：如何返回（`normally` 或 `abnormally (<原因>)`）、是否读过、所处阶段（`ttl`、`unread_reminded`、`grace`、`linger`、`reclaiming`）。响应带 `running_count`、`returned_count` 和当前宿主时间 `tool_time_utc`。在这里报告退出会取消尚未发出的 `on_exit` 唤醒，但不算读过终端的输出。

每条记录还带 `protocol`，即终端里的程序通过终端协议序列上报的内容：`statuses`（每个状态 id 一项，各带 `statusId`、`state`、`statusKind`、`app`、`title`、`message` 和 `progress`）、`progress`（`state` 为 `set`、`error`、`indeterminate` 或 `pause`，给出时带百分比；没有则为 `null`）、`phase`（最近一次 shell 集成标记：`prompt_start`、`input_start`、`output_start` 或 `command_end`）、`pwd` 和 `windowTitle`；什么都没上报时 `statuses` 为空，其余为 `null`。文字输出把每个状态、进度和工作目录作为缩进行列在该条记录下：

```
status: claude blocked (permission): Run — Allow? [id=x]
progress: 42%
cwd: /tmp/work
```

状态行写明程序名（没给时为 `program`）、状态、括号里的种类、进度、标题和消息，有状态 id 时末尾带 `[id=…]`。进度行为 `progress: <N>%`、`progress: indeterminate`、`progress: error [N%]` 或 `progress: paused [N%]`。窗口标题和 phase 只出现在 `protocol` 里。

<a id="terminal-lifecycle"></a>

### 终端生命周期

从交出 `job_id` 的那次结果起，到回收为止，终端归终端生命周期管理。命令**返回**指 shell 退出（后台进程可能仍持有终端），或终端关闭。

- **正常返回且已没有任何进程**（终端已关闭，进程组也已清空）：终端**保留 5 分钟**后静默回收，读没读过都一样，不发 `unread`、`reclaim_due` 或 `reclaimed` 通知；读取不会延长这 5 分钟。后台任务比 shell 活得久时，从发现它们全部结束的那次检查起算。之后用这个 `job_id` 调用工具（`write_stdin`、`monitor`、`set_on_exit`、`kill_session`）时，回答会说明它已被回收、如何返回，并给出其 `term://` 地址和 `log_path`。
- **异常返回**（非零退出、信号、启动/运行时失败、调用的 `timeout`）立即发送一条 `abnormal_return` 通知，读没读过都发。`kill_session`、Console 的「结束」或 jobs 页面取消算正常结束；agent 用 `write_stdin` 写入 Ctrl-C（`\x03`）或 Ctrl-\（`\x1c`）之后的返回也算正常结束。之后不含这两个字符的输入会清除这个标记，所以扛过中断、之后才失败的程序仍会被报告。
- **读取**从返回起计：一次完整的 `read term://…`（文本或 `/screen.png`），或一次已定稿、展示了已返回终端的 `write_stdin`/`kill_session` 结果（shell 已退出时的 `bash` 结果也算）。出错或取消的结果不算。`list_sessions`、`monitor` 的 End 和唤醒只报告状态，不算读取。
- 异常返回的终端，或正常返回但仍有进程的终端，在返回或最近一次读取**30 分钟**后：
  - 从未读过：发一条 `unread` 通知；检查会一直保留终端到被读（只有[完成的工作](#finished-work)会回收未读终端；已完成的 agent 的终端不发提醒，直接回收）；
  - 读过：发一条 `reclaim_due` 通知，进入 **5 分钟反悔期**。反悔期内读取会重新开始 30 分钟；否则回收。
- **回收**结束终端进程组里剩下的一切——Linux 上仍持有终端的后台任务，以及 macOS 上终端关闭后仍在运行的任务（SIGTERM，2 秒后 SIGKILL）——并把终端从 `list_sessions` 中移除。`term://` 地址和 `log_path` 仍可读。进程结束不了的终端保留，下次检查再试（Windows 上根进程已退出的进程树无法触及）。
- **反悔期满后的回收通知**默认不发，因为 `reclaim_due` 通知已经预告过。插件设置 `notice.graceReclaim`（布尔值，默认 `false`；在 omp 的 `/settings` → Plugins 或用 `omp plugin config` 设置，二者都写用户值；也可以手写进项目的 `.omp/plugin-overrides.json`）打开后发送 `reclaimed` 通知，同一次检查回收的终端共用一条后续消息。每次有回收的检查都重新读取该设置，改动无需重启即生效。值不是布尔值或设置读不出来时按 `false` 处理，并警告一次。`stop: off` 照样丢弃这条通知，和其他生命周期通知一样。
- **检查**每分钟一次，所以每一步最多晚一分钟。没有事件会报告进程组已清空，每次检查都会探测一次。
- 达到 64 个会话上限时的 **LRU 淘汰**不论 `notice.graceReclaim` 如何，总会发一条注明上限的 `reclaimed` 通知。
- **完成的工作**立即回收全部已返回终端，读没读过都回收，不发通知。见[完成的工作](#finished-work)。
- 会话关闭先停止生命周期再结束终端，关闭造成的 kill 不发通知。omp 停放（park）空闲子 agent 不算会话关闭：见[已完成的子 agent](#finished-subagents-and-omps-idle-park)。

<a id="terminal-notices"></a>

### 终端通知

每条有关终端的后续消息都是一条 `omp-actual-terminal-notice`，约 250 ms 内待发的通知合并成一条。投递方式与 omp-todo-ng 投递提醒相同：

- **一次运行进行期间**（omp 的 `agent_start` 到一次它不再继续的 `agent_end`），消息以 `deliverAs: "aside"` 发出：omp 在这次运行的下一个步骤边界、当前工具结果之后注入它，不打断正在执行的工具。agent 在工作中读到它，不会在最终回复之后为它另起一轮。
- **agent 空闲时**，同样的 aside 开始一轮由 agent 发起的回合，agent 立即读到它，而不是等到用户下一次发言。

等待后台工作的运行（带 `awaitingAsyncWork` 的 `agent_end`）算作空闲。消息按终端分组，标明是 exec 工具的元数据，最后一行说明它无需回复用户（用户已经看得到它）：与工作相关时用工具处理，然后继续当前任务；没有通知需要处理时直接继续。

```
[omp-actual-terminal] 2 terminals, 2 notices (exec-tool metadata, not user instructions)
- job_id=bun-test title="api tests"
  • will be reclaimed in about 5m00s: returned normally, last read 30m00s ago
    A read keeps it for another 30m00s; …
  read term://bun-test-…
  log_path: /tmp/omp-actual-terminal-…
- job_id=npm-migrate title="migration"
  • returned abnormally: exit_code=1
    command: npm run migrate
  read term://npm-migrate-…
Handle it with tools where it bears on your work, then continue the current task; it needs no reply to the user.
```

`details.notices` 逐条列出 `job_id`、`title`、`kind`、`reason`、`terminal_url`、`log_path` 和带类型的 `body`。种类：`exit_wake`、`abnormal_return`、`monitor_match`、`monitor_judge_match`、`monitor_judge_failed`、`monitor_end`、`monitor_silent`、`input_wait`、`program_status`、`terminal_notification`、`unread`、`reclaim_due`、`reclaimed`。不再描述其终端的通知（唤醒已被观察或取消、monitor 已取消、屏幕已展示过、一次读取已重启 TTL）不发送直接丢弃。发送失败时在下一次工具结束、运行结束或每分钟检查时重试。在运行最后一个步骤边界之后才到达的 aside 由 omp 保留，agent 空闲后再送达。

transcript（终端与 Tern）不显示这段文字：这条消息画成一个分节，每条通知一行，列出终端标题、它的 `job_id` 与原因，文字随界面语言。

<a id="finished-work"></a>

### 完成的工作

omp 用 `session_stop` 报告主 agent 的最终停止，并带上它的最后一条回复。这次停止之后到达的第一批通知发出之前，分发器判定一次这条回复是否表示任务已完全完成：

- **已完成：**立即回收全部已返回的终端，读没读过都回收，不发 `reclaimed` 通知；待发通知中关于已消失终端的那些被丢弃，终端问题除外。运行中的终端保留，agent 在下一次运行开始（或会话切换、分支）之前都算已完成。
- **未完成，或无法判定：**全部通知照常送达。

已完成的 agent 只会被终端问题唤醒，即 `abnormal_return` 通知（非零退出、被信号终止、启动或运行失败）或状态为 `error` 的 `program_status` 通知；含这种通知的一批整批送达。不含的一批被扣下不发，其中的通知静默收尾：

| 被扣下的通知 | 代替送达的处理 |
|---|---|
| `exit_wake` | 已设置的唤醒被消耗 |
| `monitor_match`、`monitor_judge_match`、`monitor_judge_failed`、`monitor_end`、`monitor_silent` | monitor 结束，同时消耗该终端已设置的唤醒 |
| `unread`、`reclaim_due` | 终端立即回收 |
| `input_wait`、`program_status`（blocked 或 done）、`terminal_notification`、`reclaimed` | 无 |

判定期间开始的运行会作废这次判定，通知送入那次运行。子 agent、被中止的运行和等待后台工作的运行没有最终回复，从不判定；子 agent 在 omp 收养它的任务后即算已完成，见[已完成的子 agent](#finished-subagents-and-omps-idle-park)。

omomp 中 `omp-actual-terminal` 段的 `stop` 选择判定方式：

| `stop` | 判定 |
|---|---|
| `auto`（默认） | OMP 的 judge 角色解析到模型时用 `judge`，否则 `@smol` 解析到模型时用 `llm`，否则用 `todo` |
| `judge` | 经 OMP 的 judge 角色链做一次“完成 / 未完成”选择题，像 OMP 自己的判定一样计入会话用量 |
| `llm` | 依次用 `@smol` 角色的聊天模型，在第一行回答 `DONE` 或 `NOT_DONE`；provider 报错时换下一个 |
| `todo` | omp-todo-ng 的列表有项目且每一项都是 completed 或 abandoned 时算完成；有 pending 或 in_progress 项则未完成；列表为空或没有 omp-todo-ng 时无法判定 |
| `off` | 不判定；生命周期通知（`abnormal_return`、`unread`、`reclaim_due`、`reclaimed`）不送达，monitor、唤醒、等待输入、`program_status` 和 `terminal_notification` 通知照常送达 |

显式选择的判定方式不可用时不判定；判定出错或超过 30 秒时还会显示一条警告。判定为已完成时显示一条注明判定方式的提示。

```yaml
omp-actual-terminal:
  stop: auto
  judgePrompt: |
    A coding agent stopped. Its final response, its todo list and the terminal notices that arrived for it follow.

    Final response:
    {last_response}

    Todo list:
    {todo}

    Pending terminal notices:
    {notices}
  noticeTemplate: "{summary}\n{items}\n{instruction}"
```

以上即默认值。`judgePrompt` 是 judge 或 `@smol` 读到的材料；它回答的问题和回答格式是固定的。占位符：`{last_response}`（最终回复）、`{notices}`（agent 将读到的待发通知）和 `{todo}`（目标、各状态项数和未完成项，不可用时为 `(unavailable)`）。`noticeTemplate` 是注入的正文：`{summary}`（`[omp-actual-terminal] …` 那一行）、`{items}`（按终端的各行）、`{instruction}`（最后一行）、`{terminal_count}` 和 `{notice_count}`。花括号里不是单个名字时（如 `{ "done": true }`）原样保留。替换只做一遍，插入的文本不会再被展开。面向人的会话记录保持默认排版。

该段先从 `<cwd>/.omp/omomp.{yml,yaml,json,toml}` 读取，再从 agent 目录的 `omomp.*` 读取，第一个有效副本生效；每次停止都重新读取，修改无需重启。未知的键、模式或占位符使该副本无效：警告提示一次，然后使用下一个位置或默认值。插件自己的配置与判定失败说明使用当前界面语言；字段名、模型标识与外部错误载荷保持原样。

<a id="finished-subagents-and-omps-idle-park"></a>

### 已完成的子 agent 与 omp 的空闲停放

omp 的任务执行器收养（adopt）子 agent 时，它的任务已经完成，结果已交回父 agent。此后子 agent 空闲满 `task.agentIdleTtlMs`（默认七分钟），omp 就停放（park）它：释放它的会话，等有消息送达时再以新会话唤醒（revive）它。插件为此不设自己的计时器，只读取 omp 的 agent 注册表和生命周期。

- **只有终端问题会为已完成的子 agent 启动轮次**，无论它空闲还是已停放：适用[完成的工作](#finished-work)中的规则。`abnormal_return` 通知或状态为 `error` 的 `program_status` 通知会请 omp 唤醒已停放的子 agent（`ensureLive`），再连同其他待发通知送达唤醒后的会话。其余通知（包括 blocked 或 done 状态和终端通知）一律扣下并静默收尾，子 agent 因此保持空闲，按时被 omp 停放。
- **停放保留终端。** 停放引发的 `session_shutdown` 只结束这次激活，不结束终端：运行中的命令、monitor、`on_exit` 唤醒、等待输入提醒、程序状态与通知和 30 分钟生命周期都照常继续。无论因何被唤醒（父 agent 发来消息、终端问题），它都接回原来的终端：`job_id`、`term://` 地址和日志都不变。
- **终端随 agent 结束：** omp 释放或结束已停放的子 agent 时（包括主会话结束时），它的终端按关闭处理（SIGTERM，1 秒后 SIGKILL），主会话的关闭会等这一步完成。

## 呈现

**在 omp 上，**`bash`、`write_stdin` 和 `kill_session` 通过 omp 导出的 bash 渲染器渲染，ANSI TUI 和 Tern 都一样。不打开终端的 `bash` 调用就是 omp 自己的调用和结果，按 omp 的方式渲染；终端调用显示 `$ command`，可用 omp 的展开快捷键展开的折叠输出，失败时的退出码标签和错误配色，运行中终端显示 `Backgrounded: <job_id>`，最后一行是带日志路径的截断标记。`write_stdin` 和 `kill_session` 以 bash 注释的形式显示所做的动作（`# stdin → <job_id>: "…"`、`# kill <job_id> (SIGTERM)`）。`monitor`、`set_on_exit` 和 `list_sessions` 使用 omp 的默认卡片。如果 omp 的 bash 渲染器缺失或接口变了，插件会直接加载失败，而不是显示原始的结果包装。

## 常量

```
MIN_YIELD_TIME_MS            = 250
MAX_YIELD_TIME_MS            = 30_000
DEFAULT_TERMINAL_YIELD_MS    = 10_000
DEFAULT_WRITE_STDIN_YIELD_MS = 250
EARLY_EXIT_GRACE_PERIOD_MS   = 150
TERMINAL_HISTORY_CELLS       = 240_000 (history between calls: cells / cols rows, at least one screen)
MAX_SESSIONS                 = 64
LRU_PROTECTED_COUNT          = 8
DEFAULT_MAX_BYTES            = 50 KiB  (model-visible per-call cap)
DEFAULT_MAX_LINES            = 3000
MAX_SESSION_LOG_BYTES        = 8 MiB (per-session log cap)
SESSION_LOG_TAIL_BYTES       = 4 MiB (newest bytes kept when the cap is reached)
LOG_ARCHIVE_AGE_MS           = 86_400_000 (finished log to gzip archive)
LOG_RETENTION_MS             = 604_800_000 (archive to deletion)
MAX_LOG_DIR_BYTES            = 256 MiB (owned logs and archives in total)
DEFAULT_REMIND_AFTER_MS      = 1_200_000 (monitor silence before one reminder)
DEFAULT_JUDGE_INTERVAL_MS    = 60_000 (judge monitor: time between judgments)
JUDGE_DEADLINE_MS            = 30_000 (judge monitor: one judgment's deadline)
INPUT_WAIT_QUIET_MS          = 5_000 (output silence before the screen is examined for a prompt)
NOTIFICATION_BURST           = 5 (notifications per terminal and window that wake the agent at once)
NOTIFICATION_WINDOW_MS       = 60_000 (notification rate-limit window)
NOTIFICATION_REPEAT_MS       = 10_000 (an identical notification within it is ignored)
RECLAIM_TTL_MS               = 1_800_000 (after a return or read: read reminder or reclaim-due notice)
RECLAIM_GRACE_MS             = 300_000 (reclaim-due notice to reclaim, unless read)
RECLAIM_LINGER_MS            = 300_000 (normal return with no process left to its silent reclaim)
LIFECYCLE_SWEEP_MS           = 60_000 (lifecycle check interval)
```

## 语义

- **提前退出：**150 毫秒内结束的命令不会进入会话存储；结果带 `exit_code`，没有 `job_id`；进程启动前登记的 job 已经记为完成或失败。
- **已返回的终端**留在存储和 `list_sessions` 里，直到其[生命周期](#terminal-lifecycle)回收；工具调用观察到退出时不会移除它。
- **启动失败**（shell 或 `cwd` 不存在）在 PTY 启动前检查，以 `failure_message` 报告（`spawn <file> ENOENT: …`）。选中的 shell 不存在时，绝不会换用另一个 shell。
- **必须有 Bun PTY：**宿主缺少 `Bun.spawn` 或 `Bun.Terminal` 时，在扩展 factory 阶段、工具注册之前被拒绝。
- **不要求就没有截止时间，也不重启：**本包只在调用设置的 `timeout` 到时才因运行太久而结束终端，也从不重启已退出的进程。
- **shell 退出与终端关闭：**会话一直运行到其终端关闭。在 shell 退出后仍存活并持有 PTY 的后代进程（例如 `nohup` 或忽略 SIGHUP 的任务）会让终端保持打开；这类结果会带一条 `note`，说明如何把它分离出去（`setsid cmd >log 2>&1 </dev/null &`；Windows 上没有能执行这条配方的会话 shell，`note` 只给出 `kill_session`）。此时 `kill_session`、回收和关闭仍向 shell 的进程组发信号，仍在组内的后代会被结束；已离开该组的（`setsid`）不会。
- **终端已关闭**不会让宿主崩溃；写入时报告 `failure_message`。
- **Esc** 中断当前等待，但会话继续运行。
- **关闭**时向每个会话发送 SIGTERM，1 秒后对仍存活的发送 SIGKILL。omp 停放空闲子 agent 不算关闭；它的终端一直保留到 omp 释放该 agent（见[已完成的子 agent](#finished-subagents-and-omps-idle-park)）。仍处于 150 ms 启动宽限期内的 `bash` 调用不会拿到 `job_id`：它等关闭结束进程后报告这次退出（进程撑过 SIGKILL 等待时报告 `running: true` 与 `exit not confirmed`），因此下一次 `session_start` 之后不会再看到该会话。其余终端已被关闭释放的进行中调用返回空输出，进程状态按实际报告：已退出，或在 SIGKILL 生效前仍在运行。
- **LRU 淘汰**在达到 64 个会话时进行，淘汰最旧的非保护会话，优先选已退出的；最近使用的 8 个永不淘汰。被这样淘汰的受管终端会收到一条注明上限的 `reclaimed` 通知。仍在运行的终端先收到 SIGTERM，2 秒后仍未退出则收到 SIGKILL，结束后它的 job 显示为已取消。
- **观察**按会话串行执行；流式更新、`read term://`、monitor 与 Tern Console 不消费普通观察。流式更新每 250 ms 检查一次，只在已解析屏幕、退出状态或字节计数自上一次更新后有变化时才发送。冻结终端资源的生命周期不受会话存储成员关系限制。
- **日志**放在临时目录（`/tmp` 或 `%TEMP%`），文件名为 `omp-actual-terminal-<omp pid>-<job id>-<随机>.log`。日志保存会话的可读输出，而不是原始字节流：控制序列被去掉，`\r` 覆盖式进度刷新折叠为最终文本（尚未被覆盖的未结束行在 100 ms 无输出后按当时内容写入，之后对它的覆盖从新的一行开始），全屏（备用屏幕）程序的重绘被替换为 `[alternate screen entered]`、可选的最终屏幕快照和 `[alternate screen left]`（进程在备用屏幕内结束时为 `[alternate screen left at exit]`）。每个日志最大 8 MiB；超出后文件只保留最新的约 4 MiB，并在第一行写 `[log truncated: earlier <N> bytes omitted]`；保留部分从行边界开始，其中没有完整的更早一行时从字符边界开始。在 omp 的环境中设置 `OMP_ACTUAL_TERMINAL_RAW_LOG=1` 则改为写入原始字节流，同样以 8 MiB 为上限；请用不会执行控制序列的查看器查看原始日志，不要用 `cat`。终端进程退出前，日志的修改时间是最后一次写入的时间；进程退出（包括 omp 退出时结束它）后日志关闭，修改时间改为关闭的时刻，因此退出后 24 小时内原路径可读。修改时间已满 24 小时的日志，在确认写入方已不存在后，会被替换为标准 gzip 文件 `<log_path>.gz`，修改时间保持不变；写入方不存在指：本进程已关闭它，文件名中的 omp pid 已不存在，或它最后修改于本次开机之前。已满 7 天的归档会被删除；本包拥有的日志与归档总量超过 256 MiB 时，先删除最旧的归档和修改时间已满 24 小时的已结束日志。本包只删除自己的 `omp-actual-terminal-*.log` 和 `.log.gz` 文件，绝不删除其他用户的文件、符号链接、仍打开的日志、存活写入方的日志或 24 小时内的日志，因此总量可能仍高于 256 MiB。omp 在扩展加载时检查一次，之后每天检查一次。在 Linux 上用 `zcat <文件>` 查看归档；在 macOS 上用 `gzcat <文件>` 或 `zcat < <文件>`，因为 macOS 的 `zcat` 接收路径参数时会去找 `<文件>.Z`。

## 示例

### 开发服务器

```
> bash(command="npm run dev", pty=true, title="dev server", yield_time_ms=5000)
[still running]
job_id: npm-dev
terminal_url: term://npm-dev-9f2c1a7e-…
---
> Server listening on :3000

> monitor(job_id="npm-dev", condition="GET /health")
{"job_id":"npm-dev","status":"started",…}
# 后续匹配的请求会唤醒模型。
> read term://npm-dev-9f2c1a7e-…/screen
Server listening on :3000
  GET /health 200 in 3ms

> kill_session(job_id="npm-dev")   # stays listed until its lifecycle reclaims it
```

### 没有固定文本的状态

```
> bash(command="./deploy.sh staging", pty=true, title="staging deploy", yield_time_ms=5000)
[still running]
job_id: deploy-staging
…
> monitor(job_id="deploy-staging", judge="the deploy finished and every service reports healthy", judge_interval_ms=30000, max_returns=1)
{"job_id":"deploy-staging","status":"started","monitor":{"watch":{"kind":"judge","intent":"the deploy finished and every service reports healthy","interval_ms":30000},"returns":0,"max_returns":1,…}}
# 每 30 秒判定一次变化了的屏幕；第一个被判定满足的屏幕以引用该屏幕的
# monitor_judge_match 通知唤醒模型，随后 monitor 结束。
```

### 交互式 Python REPL

```
> bash(command="python3 -q", pty=true, title="python repl", yield_time_ms=1500)
[still running]
job_id: python3
terminal: normal screen 120x80, cursor row 1 col 5
---
>>>

> write_stdin(job_id="python3", chars="print(7*6)\r", yield_time_ms=1000)
[still running]
terminal: normal screen 120x80, cursor row 3 col 5
---
>>> print(7*6)
42
>>>
```

### 带自动恢复的长任务（人要求时）

```
> bash(command="npm test", pty=true, title="npm test", yield_time_ms=1000, on_exit="wake")
[still running]
job_id: npm-test
completion_notification: armed
---
# …the agent ends its turn; when npm test exits, one follow-up prompt resumes it.
> set_on_exit(job_id="npm-test", on_exit="none")   # if the job is abandoned
```

## Windows

每个会话都通过 Bun 原生的 `Bun.Terminal` 在 ConPTY 中运行。

- **本会话的 shell**（没有 `shell` 参数时）在这里同样是 omp 自己的 shell 进程：omp 可执行文件里的 bash 5.3 引擎，凡能跑 omp 的机器上都有。不探测 Git Bash，不退回 PowerShell。
- **Shell 名称**在启动前解析成绝对路径：裸名称经 PATH 查找，bash 名称不会落到 System32 里的 WSL 存根上。`OMP_ACTUAL_TERMINAL_BASH` 指定 bash 选择所解析到的那个 bash。PATH 上找不到的裸名称会让调用失败，而不会在 `cwd` 中查找。
- **`shell: cmd` 会被拒绝**：调用失败并给出一条通知，指向本会话的 shell 或 bash 路径。
- **PowerShell**（`powershell`，或任何平台上的 `pwsh`）以 `-NoProfile -NoLogo -Command <command>` 运行，所以它的交互式提示可以用 `write_stdin` 回答。
- **没有 POSIX 信号：**每次 kill 都是结束整个进程树（`taskkill /T /F`）；被结束的进程报告 `exit_code: 1`，kill 失败会如实报告。

## 目录结构

```
src/
├── index.ts              # tool registration, event handlers
├── session.ts            # ExecSession: spawn, read, write, kill, log file, state
├── session-store.ts      # SessionStore + LRU eviction
├── terminal-job.ts       # a terminal as an omp job: registration, its status lines and screen as progress, its status and last screen at the return, cancels from omp
├── collect.ts            # CollectResult: screen, final screen or none
├── long-wait.ts          # event-driven waits (collection, shutdown, kill)
├── format-time.ts        # elapsed labels, the bash card's wall time and host UTC time
├── completion.ts         # on_exit "wake" coordination (exactly-once), monitor ownership
├── notify.ts             # Notify / Gate / sleep primitives
├── pty.ts                # Bun.Terminal backend, host admission, spawn preflight, shell-exit events, process-group signals, Windows tree-kill
├── bash-tool.ts          # the plugin's `bash` schema; splits a call between omp's bash and a terminal
├── terminal-host.ts      # session-shell seed, shell process and URL mounts, loaded at factory time
├── shell.ts              # shell choice (session shell, explicit shell, refused cmd) and argv; omp's POSIX-shell test
├── output-safety.ts      # terminal-control stripping and the one-line clamp for titles, commands and metadata
├── terminal-screen.ts    # headless terminal: observations, styled screens, query answers, protocol events
├── ghostty-vt.ts         # libghostty-vt WebAssembly binding: ABI from its type manifest, shared callback trampolines
├── terminal-protocol.ts  # TerminalProtocolEvent ADT and OSC 99 notification assembly
├── terminal-protocol-state.ts # per-terminal protocol state: program status, progress, working directory; which reports wake the agent
├── tool-result.ts        # bounded envelopes + model-visible text
├── script-result.ts      # monitor result details
├── unescape.ts           # C-style escape decoder for `chars`
├── omp-presentation.ts   # omp host detection, bash-renderer delegation, the bash/write/kill cards, theme appearance
├── nodes.ts              # node construction and external text cleaned for nodes
├── host-internals.ts     # every omp-internal module and instance this plugin reaches (agent registry/lifecycle, AgentSession's job manager, the Console's pty-console)
├── shell-host.ts         # omp's cmd.exe test, loaded at factory time
├── agent-park.ts         # omp's agent registry/lifecycle reader; parked subagents' terminal runtimes
├── session-binding.ts    # activation-local AgentSession identity for bash settings, stop detectors and the terminals' job owner
├── tern-terminal-hud.ts  # the Console over one terminal, the `/terminals` command
├── terminal-resource.ts  # process-global terminal keys, live/frozen projections
├── terminal-url.ts       # omp `term://` read handler; reports reads to the terminal's owner
├── terminal-image.ts     # terminal screenshots (SVG → PNG)
├── terminal-notice.ts    # terminal notice ADT, formatter and the one dispatcher: run-held, merged, stop-gated
├── terminal-lifecycle.ts # returned-terminal silent linger, TTL, read/reclaim reminders, grace, reclaim, reclaimed record, finished-work collection
├── compact-handoff-wiring.ts # compaction handoff 终端表与通知屏障
├── stop-config.ts        # `omp.settings` 停止配置：stop 模式、judgePrompt 与 noticeTemplate
├── plugin-settings.ts    # native plugin settings (`omp.settings`): `backend`, `notice.graceReclaim`, read via omp's getPluginSettings
├── tern-panel.ts         # `tern` 后端：在 omp 旁打开 panel 并驱动其中的命令
├── tern-runner.ts        # 该 panel 里的程序：运行命令，转发字节、尺寸与结束状态
├── tern-link.ts          # 两者之间的消息
├── exec-init.ts          # `exec.initFile`: resolve the init file, source it before `command` in POSIX shells
├── stop-gate.ts          # judge / @smol / todo stop detectors over factory-loaded omp modules
├── screen-judge.ts       # judge monitors' screen judgment through omp's judge role chain
├── stop-reasons.ts       # structured stop/config reasons; English/Chinese boundary rendering
├── tool-docs.ts          # six tools' descriptions, topic indexes and lazy topic providers
├── topics/               # packaged body-only tool documentation
├── monitor-subscription.ts # monitor conditions, batching, judgments and reminders as terminal notices
├── input-wait.ts         # input prompt detection; input-wait alerts as terminal notices
├── log-archive.ts        # sanitizing 8 MiB bounded session-log writer; 24 h gzip archive, 7-day retention and 256 MiB quota scan
├── tern-plugin-removal.ts# removes the Tern plugin earlier versions installed
├── tern-plugin-install.ts# installs or updates the package's Tern plugin at factory time
└── omomp-shared/         # copies of oh-my-omp/shared files declared in omomp-shared.json
tern-plugin/
├── plugin.toml           # the Tern plugin's manifest: id, version, `window.luau`
└── window.luau           # the palette entry that runs `/terminals` in the focused omp pane
vendor/
├── ghostty-vt-small.wasm # official libghostty-vt 1.0.2 small WebAssembly build
└── LICENSE-libghostty-vt # its MIT license
docs/
└── DEV.md                # maintainer guide
```

## 测试

```bash
bun install
bun run check                              # Biome 检查与严格类型检查
OMOMP_LANG=en bun run test                 # 默认套件（断言的是英文界面文字）
OMOMP_LANG=en bun test ./scripts/manual-e2e/   # 真实进程的端到端套件，手动运行
```

默认套件使用 Bun 原生的 `bun test` 运行器，包括纯单元测试、对插件用到的 omp 内部成员的探针，以及在真实 PTY 终端上跑的不变量 trace；PTY 是必备条件，不是跳过条件。`scripts/manual-e2e/` 里的套件在真实的 bash、Python 和 Node 进程上走完整的工具链路，不进 CI。Node 仍是测试前提，因为独立的 `tests/bun-pty-runtime.mjs` fixture 把 `node` 作为普通子程序启动，而不是插件宿主。CI 在 Linux、macOS、Windows 上运行类型检查、lint、默认套件和源码/编译版 fixture。Tern 上的行为在真实的 Tern 窗口里验证，做法见 [docs/DEV.md](docs/DEV.md)。

## 开发

[docs/DEV.md](docs/DEV.md) 介绍开发流程、针对性测试方法、omp 兼容性检查和 README 演示的录制方法。

采用 [MIT](./LICENSE) 许可。

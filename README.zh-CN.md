# omp-actual-terminal

[English](README.md) | 简体中文

为 [oh-my-pi](https://github.com/can1357/oh-my-pi)（omp）提供长时间运行的终端
会话。插件接管 omp 的 `bash` 中带 `pty: true` 的调用：长命令、交互程序（REPL、TUI、`ssh`、`sudo`）、并发计算和开发期 daemon 在本会话自己 shell 的 PTY 会话里运行，由模型通过写入、读取和 monitor 来驱动，而不是一次阻塞到底的调用。其余 `bash` 调用仍是 omp 自己的。会话在多轮对话之间持续运行，随对话结束；调用不设 `timeout` 就没有截止时间。终端归主 agent 使用，有没有界面（`omp -p`）都一样。终端启动时不会打断人：不会有任何东西自动打开。人需要它的 Console 时，在 ANSI TUI 里执行 `/terminals`，或在 Tern 里用本包的 Tern 插件入口，就能查看它、向它输入。

[![agent 与人在 Tern 中共用一个 Python REPL](docs/assets/demo.gif)](docs/assets/demo.mp4)

agent 在终端里启动 `python3 -q`，用 `terminal_steps` 输入 `x = 21`。人执行 `/terminals`，选中这个终端，在它的 Console 里输入 `y = x * 2`，再按 Esc 离开，终端继续运行。人让 agent 打印 `y`，agent 在同一个终端里输入 `print(y)`，读到 42。录制环境为 Tern、omp 19.9.0 与 Nemotron 3 Ultra（`nemotron-3-ultra-550b-a55b`），模型轮次以 3 倍速播放。原分辨率视频：[docs/assets/demo.mp4](docs/assets/demo.mp4)。

[![agent 与人在 Tern 中共用 lazygit](docs/assets/demo-lazygit.gif)](docs/assets/demo-lazygit.mp4)

全屏程序也一样。agent 在终端里打开 lazygit，只用 `terminal_steps` 操作它：只暂存 `src/todos.ts`，以 `feat: toggle todos` 提交，`README.md` 保持未暂存。人执行 `/terminals`，选中同一个 lazygit，在 Console 里看到它的彩色画面，按 `4` 查看新提交和它的补丁，再按 `q` 退出；终端结束，Console 随之关闭。录制环境为 Tern、omp 19.9.0 与 Claude Haiku 5.5，模型轮次以 3 倍速播放。原分辨率视频：[docs/assets/demo-lazygit.mp4](docs/assets/demo-lazygit.mp4)。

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

- **会话，而不是调用。** 带 `pty: true` 的 `bash` 在 PTY 中启动进程，在等待窗口内返回已有输出和一个随机生成、从不重用的 `job_id`；之后的轮次里，`terminal_steps` 在这个终端里输入文字和按键，每行一个操作，一次调用可以写多行。状态与内容用 `read terminal_url` 读取，输出与完成用 `monitor` 等待。同时打开的多个终端只靠 id 区分。取消调用永远不会杀掉进程。调用不设 `timeout` 时终端没有截止时间，退出的进程也不会被重启。
- **终端归主 agent 所有。** 只有主 agent 能打开和操作终端。子 agent 使用 omp 自己的 `bash`，没有那五个终端工具；同一对话的每个 agent 都能读终端。终端的主进程退出、它被结束或到时、或对话结束时，它就结束，留在后台的进程一并结束。见[终端生命周期](#terminal-lifecycle)。
- **终端就是 omp 的 job。** 每个终端在其进程启动之前登记为一个 omp job。调用返回而终端仍打开时，omp 的 jobs 页面列出它；在那里取消这个 job，结束终端的方式与 Console 的「结束」相同。job 在那里有自己的 id（例如 `npm-test`），终端工具都不接受它。调用直接返回终端退出结果时不留下 job：此后 jobs 页面和 `wait` 都不再报告这个终端，也不会把它报告为结果从未读取。job 随终端结束：退出码 0 记为完成，非零退出、信号、`timeout` 或失败记为失败，`kill_session` 或人工结束记为取消。它从不向模型投递 job 结果（终端由终端通知报告），运行中的终端也不会让一次运行停在等待后台工作上；但显式调用 `wait` 时，会像等 agent 的其他 job 一样等这个终端。终端计入 omp 的运行中 job 上限（`async.maxJobs`）；达到上限时调用以 omp 自己的消息失败，什么都不启动。omp 的 agent 注册表解析不到的会话没有 job 管理器，因此打不开终端。
- **本会话的 shell。** 调用没有指定 `shell` 时，终端运行 omp 自己的 shell（bash 5.3 语法），从本会话之前的 `bash` 调用留下的状态启动：export 的变量、函数、别名以及本会话的 URL 路径（`local://`、`skill://` 等）都在。指定的 `shell` 只保留 export 的环境。`cmd` 会被拒绝，不会被启动。每个结果都写明启动所用的 shell，模型据此按该 shell 的语法写命令。
- **omp 自己的审批。** 终端调用由 omp 的 bash 审批判定，`bash.patterns`、环境变量白名单和审批模式与其他 `bash` 调用相同。
- **输出就是终端上看到的内容。** 每个会话都经过无头终端模拟器。运行中的结果返回当前屏幕、自上次调用以来滚出的未见历史与光标位置，而不是叠加每次重绘；退出结果只返回最终活动屏，其余保留行通过 `terminal_url` 读取。模拟器会像真实终端一样回应光标位置、设备属性与默认颜色查询，因此等待回应或选择配色的程序表现与真实终端一致。
- **输出有上限，上限内可完整找回。** 模型看到的每个结果都从尾部截取，最多 50 KiB / 3000 行，并去掉终端控制序列；每个会话的可读输出（最多 8 MiB）都写入 `log_path`。
- **记录跟着对话走。** 每个终端都在对话的产物目录里留下一份记录：历史、最终画面、命令、工作目录、起止时间和结束方式。同一对话的任何 agent 都用 `term://<job_id>` 读取它，omp 退出并恢复对话之后也一样。见[在 omp 中读取终端](#在-omp-中读取终端)。
- **一次调用里连续输入。** `terminal_steps` 按顺序执行 `line npm test`、`idle 2s`、`key Ctrl+c` 这样的行。10 秒后仍未完成的操作转到后台继续，由一条通知报告它们如何结束。
- **统一的通知通道。** 完成唤醒、monitor 的返回与提醒、后台操作的结束、等待输入提醒、程序自己上报的状态与通知和异常返回都是终端通知：每条用 `job_id` 和标签（传给其 `bash` 调用的 `title`，没有则为命令）指明终端，并附一句简短原因。运行中的 agent 在下一个步骤边界读到通知，与 omp-todo-ng 投递提醒的方式相同；空闲的 agent 被唤醒、开始一轮，而不是等到用户下一次发言才看到。
- **工作完成后保持安静。** 主 agent 停下时，任何通知发出之前先判定它的最终回复（OMP 的 judge，否则 `@smol`，否则 Todo 列表）；工作已完成时，直到下一次运行开始，只有终端出问题（`abnormal_return`，或 `program_status` 的 error）才触发新的轮次。见[完成的工作](#finished-work)。
- **可选的完成唤醒。** `on_exit: "wake"` 让后台进程在无人观察时退出后唤醒一次 agent；`set_on_exit` 可以取消。
- **等待匹配输出。** `monitor` 不消费输出地观察已有会话，在匹配批次、judge 模型判定满足所述意图的新屏幕或结束时唤醒模型；默认最多成功返回十次。monitor 20 分钟没有返回时，会提醒 agent 一次去检查会话。
- **等待输入提醒。** 无论有没有 monitor，会话屏幕停在 agent 还没看过的提示上（`apt upgrade` 询问 sshd_config 这类 debconf/whiptail 对话框、`[Y/n]`、密码、分页器）时，都会唤醒 agent；程序上报了 OSC 7501 `blocked` 状态时除外，这条上报本身会唤醒 agent。
- **程序状态与通知。** 程序自己通过终端协议上报（OSC 7501 状态 `blocked`、`done` 或 `error`，或非空的 OSC 9、777、99 通知）时，不需要 monitor 就会唤醒 agent；它的其余上报（`working`、`idle`、进度、shell 集成标记、标题、工作目录、响铃）从不唤醒 agent。见[程序状态与通知](#program-status-and-notifications)。
- **omp 原生呈现。** `bash`、`terminal_steps` 和 `kill_session` 渲染为用 omp 自己的 UI 节点搭成的 bash 卡片（命令行、输出、带退出码、终端 id 和耗时的状态行、错误配色），在 ANSI TUI 和 Tern 里都是如此；在 Tern 里，不带 `pty` 的 `bash` 调用保留 omp 自己的卡片。
- **按需打开、给人用的 Console。** 启动终端不会打开任何东西。在 ANSI TUI 里，`/terminals` 列出本会话打开着的终端——终端 id 和标签——并打开所选终端的 Console；`/terminals <job_id>` 直接打开那一个。Tern 里同样有这条命令，本包的 Tern 插件还提供一个命令面板入口，让聚焦的 omp 窗格执行它。在 Console 里可以看到终端最新的输出、向终端输入、离开后让它继续运行，或结束它，都不需要调用工具。

<a id="tern-console"></a>

## Tern Console

当 omp 在 Tern 里原生渲染时：

- **tray 与 jobs 页面上的屏幕。** 终端的调用返回而终端仍打开时，它的 job 带着它的当前屏幕（程序上报了状态或进度时，屏幕前还有对应的状态行），屏幕或这些行变化后半秒内更新：tray 卡片显示最后几行，卡片的展开预览显示更多行，jobs 页面的输出区显示整屏。终端结束后，tray 和 jobs 页面显示它的最后一屏，后接它的结束方式。tray 卡片的 Open 进入 jobs 页面并选中这个终端。
- **打开 Console。** 终端启动时不打开任何 Console。在 Tern 里，命令面板中的 `omp：打开终端控制台`（界面语言为英文时显示 `omp: Open terminal Console`）让聚焦的 omp 窗格执行 `/terminals`；没有聚焦的 omp agent 窗格时只弹出提示 `没有聚焦的 omp 窗格`（`No omp pane is focused`）。`/terminals` 列出本会话打开着的终端——终端 id 和标签——并打开所选终端的 Console；`/terminals <job_id>` 打开那一个。终端 id 可作为参数补全。界面无法显示 Console、id 不存在、没有打开的终端，或该界面已有 Console 在显示时，命令只发出通知而不打开：每个界面同时只有一个 Console。终端结束时，它的 Console 自动关闭；离开 Console 从不停止终端，所以之后还能用同样的入口再次打开。
- **Console。** Console 用 omp 自己的 Console 卡片显示终端：浮在窗格顶部，盖在实时对话上面，最宽 100 列，最高为窗格的 60%。标题行有终端 id、标签和两个按钮：− 是「离开」，× 是「结束」。卡片显示保留的历史和当前屏幕中最新的若干行（行数与 Console 网格相同），带颜色，跟随新输出。更早的行收起为一行计数（ANSI TUI 里是 `… N more lines`，Tern 里是可展开的 `N earlier lines`），所以无论历史多长，最新输出和「结束」「离开」都留在视野里。键入的按键按 omp 的 Console 的方式发给终端，模型能看到效果；模型用 `terminal_steps` 输入的内容也立即显示在这里。Esc /「离开」关闭 Console，终端继续运行；「结束」按人工结束处理这个终端，它的 job 显示为已取消。
- **尺寸。** Console 打开期间，终端采用 Console 的网格，模型此时读到的也是这个网格；离开后，终端恢复为其调用启动它时的 `cols`/`rows`。[Tern panel](#tern-panels) 里的终端始终保持 panel 的尺寸。

在 omp 的 ANSI TUI 里，`/terminals` 打开 Console 时，它显示为屏幕底部的 sheet，题头和按键相同，「离开」和「结束」是终端屏幕下方带文字的按钮。工具结果仍是纯文本；显式 `read term://…/screen.png` 请求返回图像。

**Tern 插件。** Console 使用 omp 自己的 overlay role（`omp.overlay.console`），所以由 Tern 的自带样式绘制。这个 role 是 omp 与 Tern 的展示层契约，升级时需重新验证。本包自带一个 Tern 插件（`tern-plugin/`，id 为 `omp-actual-terminal`），只为提供这个命令面板入口。PATH 中存在 `tern` 时，加载本扩展会把它安装进 Tern：已安装的副本缺失或与包内不一致时执行 `tern plugin install <包内的 tern-plugin 目录> --force`。用 `tern plugin link` 链接的副本保持原样。本扩展还会移除早期版本安装的 `omp-unified-exec` Tern 插件，因为它的样式表仍会移动 omp 共享的 widget 容器：在 omp 等待的扩展 factory 中，先执行 Tern 的 `plugin list`，再执行 `plugin remove`（Tern 回答它是链接时改用 `plugin unlink`），然后确认 Tern 不再列出它。没有 `tern` 时什么也不做；Tern 可用但失败时，加载失败并给出它的诊断信息。

<a id="tern-panels"></a>

## Tern panel

终端默认运行在 omp 内部。把插件设置 `backend` 设为 `tern` 后，带 `pty: true` 的 `bash` 会在 omp 所在 panel 的右侧打开一个普通 Tern panel，命令就在其中由 Tern 自己的终端运行。[其他插件](#terminal-lifecycle)替主 agent 打开的终端也一样：

```json
{ "settings": { "omp-actual-terminal": { "backend": "tern" } } }
```

把它写进项目的 `.omp/plugin-overrides.json`，或在 omp 的 `/settings` → Plugins 或用 `omp plugin config` 设置用户值。每次调用都会重新读取。

- **使用。** 焦点留在 omp。你在 panel 里打字，模型用 `terminal_steps`，两者到达同一个程序。读屏、`monitor`、通知、日志和 `kill_session` 与其他终端一样。结果的 `backend` 行写明是哪个 panel。
- **尺寸。** panel 多大终端就多大，并随它缩放；`cols` 和 `rows` 不起作用。模型读到的是同一个屏幕。
- **关闭。** 关闭 panel 等同于人结束该终端。命令一结束，panel 就关闭；终端的输出仍可在它的 `terminal_url` 读取。对话结束时，它的 panel 全部关闭，其中的进程也被结束。
- **回退。** panel 打不开时，例如 omp 不在 Tern pane 里，终端在 omp 内部运行；此时 `backend` 行给出原因。

## 工具

### 带 `pty: true` 的 `bash`

在主 agent 里，插件用自己的 `bash` 取代 omp 的 `bash`。不带 `pty: true` 的调用，或用 `name` 指定服务的调用，原样交给 omp 自己的 `bash`：字段、审批、执行、结果和渲染都不变。带 `pty: true` 的调用在一个持久的 PTY 会话里运行命令。用于长命令、交互程序（REPL、TUI、`ssh`、`sudo`）、并发计算和开发期 daemon；短的一次性命令不带 `pty`。退出的进程不会被重启。用 `monitor` 和 `read term://…` 观察会话，用 `terminal_steps` 发送输入；输出是渲染后的终端屏幕（见[终端输出](#terminal-output)）。

schema 由本插件自己声明：omp 自己的 `bash` 接受的字段（`command`、`pty`、`timeout`、`notify`，开启服务时还有 `name` / `ready`），加上下表中用于终端的字段，`async` 和 `cwd` 也在其中。有没有界面都一样，包括 `omp -p`。说明文字是一句话加上 topic 索引；omp 自己的 `bash` 说明在读取时生成，放在 `help://bash/shell` topic 里。

六个工具都是 omp 的顶层工具（`loadMode: "essential"`），不挂成工具命令。
主 agent 始终拥有它们；`omp --tools` 会把五个终端工具的名称当作未知工具拒绝。
每个工具的说明是一句不到 100 个字符的正文，后接 topic 索引，每个 topic 一行；`read help://<tool>` 可以列出该工具的全部 topic 地址。
每个工具通过自己的 `docTopics()` 提供正文：

- `help://bash/shell`：不带 `pty: true` 的调用所用的 omp 自己的 `bash` 说明，读取时按会话设置生成。
- `help://bash/terminal`：何时打开终端、终端的 id 与 shell、调用的返回、发送输入、输出监控与远程脚本引用。
- `help://bash/lifecycle`：id 没有指向打开着的终端时的报错、终端何时结束、通知与退出唤醒。
- `help://bash/waiting`：等到调用之后、仅等待完成的 monitor 与不消费输出的读取。
- `help://terminal_steps/operations`：全部操作、怎样等待某段输出、调用的返回，以及在后台的操作。
- `help://set_on_exit/wake`：启用、解除与已排队的退出唤醒。
- `help://monitor/subscription`：后续输出匹配、judge monitor、取消、提醒与等待输入通知。
- `help://kill_session/termination`：信号、唤醒/monitor 取消与 kill 失败。
- `help://list_sessions/inventory`：列出哪些终端、它们的状态行，以及已关闭的终端在哪里。

Markdown 文件随包放在 `src/topics/`；读取 topic 不依赖外部配置扩展。
不存在的 topic 返回缺失 topic 错误。

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `command` | string | — | 必填。Shell 命令，按终端所用 shell 的语法书写。终端随它结束。 |
| `pty` | boolean | 不传 | `true` 打开终端。不传或 `false`：omp 自己的 `bash`。 |
| `title` | string | 命令 | 仅带 `pty: true` 时有效：终端在 `list_sessions`、omp 的 jobs 页面、Console 和每条有关通知里的标签。折成一行，最多保留 80 个字符。它从不用来寻址终端。 |
| `cwd` | string | 会话 cwd | 仅带 `pty: true` 时有效：终端的工作目录：宿主路径（相对路径按会话 cwd 解析），或 `local://…` 这类 URL 目录，后者只有本会话的 shell 能进入。默认值在每次调用时读取；会话里的 `cd` 不会改变它。路径不存在或不是目录时，以 `Working directory does not exist: <路径>` / `Working directory is not a directory: <路径>`（与 omp bash 相同的文案）失败，不启动任何进程。 |
| `shell` | string | 本会话的 shell | 代替本会话 shell 的 shell 可执行文件，见 [Shell 选择](#shell-selection)。`cmd` 会被拒绝；`powershell` / `pwsh` 带 `-Command`；其他 shell 一律使用 `-c`。 |
| `timeout` | number | 无 | 秒。不传或 `0`：终端没有截止时间。正值让终端在到时结束（SIGTERM，2 秒后 SIGKILL），并算作异常返回（`timeout=Ns`）。omp 的 300 秒默认值只适用于不带 `pty` 的调用。 |
| `async` | boolean | `false` | `true`：立即返回终端的 `job_id`，不等待输出。对不带 `pty: true` 的调用没有作用：omp 自己的 `bash` 没有这个字段。 |
| `notify` | string | 不传 | JavaScript 正则源码（不带 `/` 分隔符）：在终端上启动一个以它为 `condition` 的 [`monitor`](#monitor)。结果的 `monitor` 行写明 `started …` 或 monitor 没有启动的原因。调用还在等待时就出现匹配的行，调用立即返回，屏幕上带着这一行；这次匹配不发通知，也不占 return。调用返回之后的匹配才以通知送达。 |
| `cols` | number | `120` | PTY 宽度。限制在 [20, 500]。在 [Tern panel](#tern-panels) 里不起作用。 |
| `rows` | number | `80` | PTY 高度。限制在 [5, 300]。在 [Tern panel](#tern-panels) 里不起作用。 |
| `yield_time_ms` | number | `10_000` | 本次调用保持连接、等待输出的时长（不是命令的生命期），限制在 [250, 30_000]。 |
| `on_exit` | `"none"` \| `"wake"` | `"none"` | 无人观察时进程退出的处理策略。`"wake"`：发一条后续提示唤醒 agent——仅在人明确希望自动恢复时使用。之后可用 `set_on_exit` 修改。 |

`cwd`、`title`、`shell`、`cols`、`rows`、`yield_time_ms` 和 `on_exit` 只适用于终端：不带 `pty: true`、或同时带 `name` 的调用带了其中任何一个，都在运行任何内容之前失败。omp 自己的 `bash` 没有 `cwd`，有限命令或服务要在别的目录运行时以 `cd <路径> && …` 开头，拒绝信息里会指出这一点。`ready` 只适用于命名服务，终端调用带了它同样失败。`notify` 和 `timeout` 在不带 `pty: true` 的调用和命名服务里保持 omp 的含义。

本插件注册的每个工具里，空值与不传该字段相同：`""` 或全空白字符串、`[]`、`{}` 和 `null` 都算没传，所以不带 `pty: true` 的调用里写空白 `title` 或 `shell` 时照常执行，不再失败。一个例外：`terminal_steps` 的 `steps` 按原文接收，只有 `""` 算没传，全空白的 `steps` 因为没有任何操作而被拒绝。

响应体（运行中、输出较短、未截断时）：

```
[still running]                     (or [exited])
job_id: 9f2c1a7e4b0d6c35       (random; the terminal's id for every later call)
exit_code: 0                        (once it exited)
signal: SIGTERM                     (optional, if killed)
steps: all 3 done                   (terminal_steps only)
log_path: …/<conversation>/terminal.d/9f2c1a7e4b0d6c35.log  (absent without a session file)
terminal_url: term://9f2c1a7e4b0d6c35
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

[Showing lines 3900-4120 of 4500 (50.0KB limit). Full output: …/terminal.d/9f2c1a7e4b0d6c35.log]
```

#### 命令审批

每个 `bash` 调用，无论是否打开终端，都由 omp 自己的 bash 审批判定：有序的
`bash.patterns`（`allow`、`deny`、`prompt`）、针对开头 `NAME=value` 赋值的
`bash.allowedEnvVars`、`bash.allowCompoundCommands`、危险命令模式以及 omp 的审批模式。
确认详情是 omp 自己的。deny 阻止执行。

每次审批实时读取主 agent 会话的规则。
第一次 `session_start` 按 agent id 和 session-manager 身份绑定会话；
switch 与 branch 只复核身份。omp 的 agent 注册表解析不到的会话保留 omp 自己的
`bash`，没有终端字段。之后经 `terminal_steps` 键入的输入，包括输入 shell 的命令，不会被重新解释为待审批的新命令。

<a id="shell-selection"></a>

#### Shell 选择

不传 `shell` 或传空白值时，终端运行本会话的 shell：omp 自己的 shell 进程（bash 5.3 语法，各平台相同），从本会话之前的 `bash` 调用在 omp 持久 shell 里留下的状态启动——export 的变量、函数和别名——并挂载本会话的 URL 路径（`local://`、`skill://`、`attachment://` 等）、进入工作目录（URL 目录也可以）。结果把它写作 `pi-shell (session)`。omp 报告不出这个状态时，调用以 `could not read the session shell's state: …` 失败，什么都不运行。

传了 `shell` 时改为运行该可执行文件。它得到同样的 export 环境，但没有函数、别名和 URL 路径，因此 URL `cwd` 会失败。进程启动前，该可执行文件会被解析成绝对路径：裸名称经 `PATH` 查找，包含 `/` 或 `\` 的相对路径相对于实际生效的 `cwd` 解析。找不到或无法启动时，调用失败（`failure_message: spawn <file> ENOENT: …`；Windows 上若 `PATH` 中找不到该 shell，则报错并给出其名称）；命令绝不会改用其他 shell 执行。

显式指定的 `cmd` 会被拒绝：由 omp 自己的 shell 判定识别，调用不启动任何进程即失败，并给出一条通知，指向本会话的 shell 或 bash 路径。`omp-actual-terminal` 从不启动 cmd。

`powershell` / `pwsh` 使用 `-NoProfile -NoLogo -Command`；其他 shell 都以 `<shell> -c <command>` 运行。命令文本原样传入，所以要按结果中写明的 shell 的语法来写。要在一个 shell 里依次执行多条命令，就把这个 shell 写成 `command`，例如 `bash -i`，再用 `terminal_steps` 向它输入；URL 路径在其中打不开。

`bash` 打开的终端的环境是本会话 shell export 的变量，去掉 omp 为自己的 `bash` 设置的非交互覆盖值（如 `PAGER=cat`、`TERM=dumb`、`CI=true`），再加上 `TERM=xterm-256color`，以及指明调用方会话和调用的 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_TOOL_CALL_ID`。

结果头和 `details` 都以 `shell` 字段给出 shell：短命令、已启动的会话和启动失败都一样。`terminal_steps` 结果、流式更新、`kill_session` 结果和 `list_sessions` 条目沿用会话启动时的 shell，不会重新选择。shell 只是元数据，从不加入 `output`。

<a id="init-file"></a>

#### 初始化文件

插件设置 `exec.initFile` 指定一个 POSIX shell 脚本，`bash` 打开的每个终端的 shell 在运行 `command` 之前先 source 它。脚本里的 export 和别名只作用于终端，不影响不带 `pty` 的 `bash` 调用和 omp 本身：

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
- **工具结果只有纯文本和光标。** 结果文本里没有颜色；Tern 的 Console 和显式 `read term://…/screen.png` 会显示颜色。
- **终端查询会被回应**，回应写到子进程的输入上：光标位置、设备属性（DA1/DA2）、XTVERSION、模式报告（DECRQM，包括同步输出 2026 和配色方案 2031）、Kitty 键盘标志、OSC 7501 程序状态与 OSC 99 通知能力查询，以及默认前景色/背景色（OSC 10/11）。颜色和配色方案报告跟随 omp 的主题（浅色或深色，在 Tern 里跟随 Tern 的外观）；程序打开模式 2031 后，主题变化会在它下一次有输出时报告给它。OSC 52/5522 剪贴板访问一律拒绝，Kitty 图像从不存储。
- 两次调用之间的历史受单元格预算限制（`TERMINAL_HISTORY_CELLS` 除以 `cols` 得到行数）。在被报告之前就超出预算的行会使结果带上 `history_may_be_truncated: true`；这些行只存在于日志中。

#### 在 omp 中读取终端

结果与 `list_sessions` 带有终端记录的地址 `terminal_url`，例如
`term://9f2c1a7e4b0d6c35`。人在终端里看到的内容可以独立于结果消费来读取：

| 读取路径 | 内容 |
|---|---|
| `term://` | 本次对话的全部终端，打开的和已关闭的，各自标明所属 agent、状态、起止时间、工作目录和命令。 |
| `term://<job_id>` | 全部保留的正常屏物理行，去掉行尾空格与末尾空行。全屏程序（比如 `tmux`）占用备用屏期间，改为返回备用屏（备用屏没有历史）；程序离开备用屏后恢复正常屏历史。 |
| `term://<job_id>/screen` | 当前活动屏，包括正在使用的备用屏。 |
| `term://<job_id>/screen.png` | 完整活动网格的图像，带单元格颜色与属性。 |
| `term://<job_id>/page/2` | `term://<job_id>` 所读行的第二页，每页是会话的 `rows` 行。 |
| `term://<job_id>/page/-1` | 最后一页；负页码从末尾计数。 |
| `term://<job_id>:raw:1-2` / `term://<job_id>:raw:-3` | 使用 `read` 现有的 head/tail 选择器，raw 模式不附上下文行。 |

读取不会消费输出，也不会推进观察标记。
页码越界时报告总页数；本次对话没有的 id 返回 `unknown_terminal`。启动失败的会话没有记录。

同一对话的所有 agent 使用同一个地址；只有主 agent 能写入（见[终端生命周期](#terminal-lifecycle)）。打开着的终端读到当前画面。
终端关闭时，物理行、活动屏的样式单元格、尺寸、光标、外观和结束方式先保存好，再释放进程
与模拟器。omp 退出时终端仍在运行，保存的是 omp 结束其进程之前的画面。omp 来不及保存就被
强行结束时，这个地址改为读取终端的日志，并说明没有记下结束方式。

每次读取单个终端，行内容之后都会写明所属 agent、状态或结束方式、命令、工作目录和起止时间。

记录在对话产物目录的 `terminal.d/` 里，因此随对话一起保留、被 `/fork` 复制、移动和删除。
没有会话文件的对话（`--no-session`）把记录留在内存里，omp 退出即消失，也不写日志。

`read term://<job_id>/screen.png` 使用 omp 的图像管线，不要加 `:img`。
网格每格为 8×16 逻辑像素，使用系统等宽字体，宽字符跨两格。
打开的终端使用宿主当前外观并画出描边光标；已关闭的终端保留关闭时的外观，
不画光标。大型网格按同一比例缩小到原生栅格器的像素上限。
每次图像读取都在系统临时目录创建一个私有 PNG；它只是该时刻的副本，
不是缓存，由系统清理。
从仅支持文本的终端处理器升级时需要重启一次 omp；之后扩展重载会保留
图像处理器与已有 URL。

### `terminal_steps`

在打开着的终端里输入文字、按键并等待，返回终端的屏幕。操作每行一个，按顺序执行；只写一行也是一次完整的调用。

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `job_id` | string | — | 必填：打开终端时返回的 `job_id`，例如带 `pty: true` 的 `bash` 调用返回的。 |
| `steps` | string | 不传 | 操作的文本。`steps` 与 `file` 必须且只能传一个。 |
| `file` | string | 不传 | 存放操作的文件：路径（相对路径按会话 cwd 解析），或 `local://steps.txt` 这类 URL。 |

操作文本最大 1 MiB。发送任何内容之前先检查全部行。

<a id="operations"></a>

#### 操作

一行由操作名、一个空格和值组成。值按字面处理：没有转义，也没有引号。空行和以 `#` 开头的行被跳过。

| 行 | 作用 |
|---|---|
| `line TEXT` | 输入 TEXT 并按回车。单独的 `line` 只按回车。 |
| `text TEXT` | 输入 TEXT，不按回车。 |
| `key NAME…` | 按顺序按键，键名之间用空格分开。 |
| `paste <<END` | 粘贴后面的各行，直到只有 `END` 的一行；标记可以是任何单词。支持 bracketed paste 的程序会把它们作为一次粘贴收到。 |
| `hex 1b 5b 41` | 发送这些字节。 |
| `idle 2s` | 等到终端连续 2 秒没有输出。时长单位为 `ms`、`s`、`m`、`h`。 |
| `exit` | 等到终端结束。 |

```
# 在 Python REPL 里输入，等答案输出完，再退出
line print(7*6)
idle 2s
key Ctrl+d
exit
```

**键名**有 `Enter`、`Escape`、`Tab`、`Backspace`、`Insert`、`Delete`、`Up`、`Down`、`Left`、`Right`、`Home`、`End`、`PageUp`、`PageDown`、`Space`、`Menu`、`F1` 到 `F35`，或直接写它键入的字符，例如 `q`。修饰键用 `+` 写在前面：`Ctrl+c`、`Shift+Tab`、`Alt+b`。名称不区分大小写；单个大写字母表示按住 Shift 的该键。

`key Ctrl+c` 就是任何终端里的 Ctrl+c：随时都送到程序，不做别的事。它中断前台程序；行首的 `key Ctrl+d` 对按行读取的程序是文件结束；raw 模式的程序把两者都当作按键读取。

`idle` 和 `exit` 让本次调用的下一行等着。要等某段输出，用 [`monitor`](#monitor)：匹配的输出出现时，由它唤醒 agent。它只看启动之后的输出，所以要在引起该输出的输入之前启动；终端显示的键入内容它也看得到。

#### 调用的返回

结果是终端的屏幕，与带 `pty: true` 的 `bash` 相同，另有一行 `steps:`。最后一个操作是输入时，终端安静 1 秒后调用返回，最迟 10 秒。

**在后台。** 10 秒后，未完成的操作脱离调用继续执行，调用返回并写明执行到哪一行：

```
[still running]
job_id: 9f2c1a7e4b0d6c35
steps: in the background at line 2: idle 30s
steps_notice: one notice reports how they end; do not poll
```

之后由一条 `steps_end` [终端通知](#terminal-notices)报告它们如何结束，并附上屏幕。它们没有截止时间；某个操作等待满 20 分钟时，发送一条 `steps_silent` 提醒。在它们结束之前，对该终端再次调用 `terminal_steps` 会以 `steps_running` 失败，除非它只按 `key Ctrl+c`。这时按键送到程序，这些操作继续等待。

**终端先结束时，**操作就停在那里。结果或通知写明那一行和每个未执行的行：

```
[exited]
job_id: 9f2c1a7e4b0d6c35
exit_code: 1
steps: stopped at line 2: idle 30s (the terminal ended before it was done)
not_run: line 3: key Ctrl+c
```

`kill_session` 和对话结束会停止后台操作，不发通知。取消调用会停止它的操作，终端继续运行。

| 错误 | 含义 |
|---|---|
| `invalid_steps` | `steps` 与 `file` 都传了或都没传、文本过大或没有任何操作，或有写错的行；错误列出每个写错的行。什么都没有发送。 |
| `steps_running` | 先前调用的操作仍在后台；错误写明执行到哪一行。什么都没有发送。 |

id 没有指向打开着的终端时，按[终端生命周期](#terminal-lifecycle)所述报错。

#### 等待长时间运行的命令

1. 用 `read terminal_url` 或其 `/screen` 读取状态与内容，不消费普通观察。
2. 用带条件的 `monitor` 等待输出，只等一次时加 `max_returns: 1`；不带条件则等待输出关闭与进程完成。`terminal_steps` 里的 `exit` 在调用内等到终端结束。
3. `on_exit` 默认 `"none"`。只有人明确希望自动恢复时才用 `"wake"`；`set_on_exit(job_id, on_exit: "none")` 可在不杀进程的情况下取消。
4. 被 `terminal_steps` 结果直接观察到的退出会消耗掉唤醒；返回时终端仍打开的调用，或被取消的调用，保留唤醒。Monitor End 会把已启用的普通唤醒合并进同一条通知。

调用返回永远不会杀掉进程。等待期间的缓存预热由宿主负责，与本包无关。每个日志最大 8 MiB；其归档与保留见[语义](#语义)中的**日志**。

### `set_on_exit`

修改 `on_exit` 策略，**不杀进程**。

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `job_id` | string | — | 必填：打开着的终端。 |
| `on_exit` | `"none"` \| `"wake"` | — | `"none"` 取消唤醒。`"wake"` 启用唤醒。 |

状态标记：`disarmed`、`already_none`、`armed`、`already_armed`、`too_late`。取消无法撤回已经排队交给宿主的后续提示。

### `on_exit: "wake"`——完成通知

> 终端的完成要么通过一个已定稿的工具结果送达，**要么**触发一条合成的模型提示——绝不会两者都有。

- 在 `terminal_steps` 调用等待期间发生的退出由该调用返回，结果定稿时消耗唤醒。结果以错误或取消定稿时，唤醒仍然有效。
- 返回时终端仍打开的调用，或被取消的调用，保留唤醒，它的操作在后台继续期间也一样；进程之后退出时，恰好发送一条通知（`deliverAs: "aside"`）：运行中的 agent 在下一个步骤边界读到它，不被打断；空闲的 agent 被唤醒，开始一轮。同时发生的多个完成会合并成一条通知。
- 唤醒是一条 `exit_wake` [终端通知](#terminal-notices)，只包含有限的元数据（终端 id、标签、退出码/信号、命令、cwd、耗时、终端读取地址、日志路径、失败信息）——绝不包含原始输出。
- `kill_session`、Console 的「结束」以及对话结束都会取消唤醒；kill 失败则恢复唤醒。

### `monitor`

订阅已有运行中会话的后续输出，不停止进程，也不消费普通观察。

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `job_id` | string | — | 打开着的终端。 |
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

实际输出关闭时发送 End（一条 `monitor_end` 通知），附尚未返回的匹配和退出码/信号；人的终止（Console 的「结束」或 jobs 页面取消）
写明原因。End 合并已启用的普通完成唤醒。模型 `kill_session`、
显式取消、替换与对话结束都静默结束 monitor，即使模型 kill 失败也是如此。
已排队交给宿主的后续消息无法撤回。未知或已关闭的终端、非法正则、非法或冲突的 judge 参数、非法上限及非法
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

- 打开它的调用和 `terminal_steps` 调用都没有挂着（挂着的调用的结果会展示屏幕；在后台的操作不算挂着），也没有工具结果展示过这一屏；
- 屏幕上是一个提示：
  - **dialog**——任意位置出现 `<Ok>`、`<Yes>`、`<No>` 或 `<Cancel>` 按钮（whiptail、dialog、debconf、needrestart）；
  - **inline**——光标停在一行末尾，该行含有 `[Y/n]` 这类选项、`(yes/no)` 或 `(Y/I/N/O/D/Z)`、`[default=…]`，
    或以 `password …:` / `passphrase …:` 结尾，或含 `press Enter/Return/any key`；
  - **pager**——光标在最底行，前面是 `:`、`(END)` 或 `--More--`；
- 这一屏之前没有提醒过；
- 终端没有上报 OSC 7501 的 `blocked` 状态。上报期间不会为它发送等待输入通知；从不上报 OSC 7501 的程序仍会收到。

提醒写明会话、标签和命令，把提示行作为命令输出引用，并给出读取地址。它是启发式的：用 `read term://…`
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
- **调用占用终端期间。**启动该终端的调用尚未返回、或 `terminal_steps` 调用运行期间（到它返回为止，不含操作在后台继续的时间）到达的上报不发送任何通知，因为调用结果已展示屏幕；这期间的通知也不计入限流和 10 秒去重。期间上报的状态仍显示在 `list_sessions` 中；调用结束后程序再次上报时会唤醒 agent，除非这次上报与它在调用之外对该状态 id 的上一次上报完全相同。
- **工作完成之后。**只有 `error` 状态算终端问题；其余通知遵循[完成的工作](#finished-work)的规则。

### `kill_session`

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `job_id` | string | — | 必填：打开着的终端。 |
| `signal` | string | `"SIGTERM"` | 2 秒后升级为 SIGKILL。`"SIGKILL"` 跳过等待。Windows 上任何信号都会强制结束进程树。 |

信号名会被规范化（`term`、`INT`、`sigkill` 都可以）；未知名称会被拒绝。结果使用与其他工具相同的有上限包装，带 `killed`、`escalated`、请求的/实际的信号和 `running`。kill 失败后终端仍打开，结果报告 `running: true`。确认的 kill 是正常结束：它作用于仍在终端里的每个进程，结果给出最终屏幕，终端随之关闭，它的 job 显示为已取消。Console 的「结束」和在 omp jobs 页面取消该 job 的效果相同。

### `list_sessions`

列出打开着的终端。每条记录带 `job_id`、作为 `title` 的标签、命令、启动时的 `shell`、进程 id、`wake_armed`，以及活动 monitor 的 `watch`（`end`、带条件的 `regex`，或带意图与间隔的 `judge`）/成功次数/上限/提醒间隔。响应带当前宿主时间 `tool_time_utc`。已关闭的终端在 `read term://` 里。

每条记录还带 `protocol`，即终端里的程序通过终端协议序列上报的内容：`statuses`（每个状态 id 一项，各带 `statusId`、`state`、`statusKind`、`app`、`title`、`message` 和 `progress`）、`progress`（`state` 为 `set`、`error`、`indeterminate` 或 `pause`，给出时带百分比；没有则为 `null`）、`phase`（最近一次 shell 集成标记：`prompt_start`、`input_start`、`output_start` 或 `command_end`）、`pwd` 和 `windowTitle`；什么都没上报时 `statuses` 为空，其余为 `null`。文字输出把每个状态、进度和工作目录作为缩进行列在该条记录下：

```
status: claude blocked (permission): Run — Allow? [id=x]
progress: 42%
cwd: /tmp/work
```

状态行写明程序名（没给时为 `program`）、状态、括号里的种类、进度、标题和消息，有状态 id 时末尾带 `[id=…]`。进度行为 `progress: <N>%`、`progress: indeterminate`、`progress: error [N%]` 或 `progress: paused [N%]`。窗口标题和 phase 只出现在 `protocol` 里。

<a id="terminal-lifecycle"></a>

### 终端生命周期

**终端用它的 `job_id` 寻址，**在每个工具和 `term://` 里都是如此；它的标签和它在 omp jobs 页面上的 id 都不行。id 没有指向打开着的终端时，`terminal_steps`、`monitor`、`set_on_exit`、`kill_session` 以及对 `term://<job_id>` 的写入都会报错；主 agent 以外的 agent 写入时也报错：

| 错误 | 含义 |
|---|---|
| `unknown_terminal` | 本次对话没有这个 id 的终端。 |
| `terminal_closed` | 终端已经结束；错误里给出其记录的 `term://` 地址。 |
| `not_terminal_owner` | 对 `term://` 的写入来自其他 agent；错误里写明终端归主 agent。读取不受影响。 |

**其他插件可以替主 agent 打开终端，**例如容器里的 shell。它同样是这个 agent 的终端：用同一组工具输入、监视、列出和结束，计入同一个数量上限，结束和记录也遵守同样的规则。它的命令、shell 和环境由那个插件给出，所以命令审批、本会话的 shell 和初始化文件对它不起作用。插件调用 `omp-actual-terminal/src/terminal-opener.ts` 的 `terminalOpener`；没有加载 omp-actual-terminal 时，以及在主 agent 以外的 agent 里，它返回 `undefined`。

同一对话的每个 agent 都能读取；人可以在 Console 里向任何终端输入，也可以在那里或 omp 的 jobs 页面结束它。

**以下情况中最先发生的一种使它结束**，结束后不再恢复：

- **它的主进程退出**，即 `command` 启动的程序。终端立即关闭，它留在后台的每个进程先收到 SIGTERM，再收到 SIGKILL。观察到退出的那次调用返回最终屏幕和退出码。
- **它被结束**：`kill_session`、Console 的「结束」或 jobs 页面取消。
- **它的 `bash` 调用设置的 `timeout`** 到时。
- **对话结束**：人切换到另一个对话（`/new`、`/resume`、`/fork`）、给本对话开分支或退出 omp。在此之前，终端在各轮之间保持打开。

无论以哪种方式结束，记录都仍可在 `term://<job_id>` 读取。在 Linux 或 macOS 上，要让程序在终端之外继续运行，就让它在自己的会话里启动，并且不连着终端（需要装有 `setsid`）：`setsid cmd >log 2>&1 </dev/null &`。

**异常返回**（非零退出、信号、启动/运行时失败、调用的 `timeout`）立即发送一条 `abnormal_return` 通知；打开终端的那次调用已经返回这个结果时不发。`kill_session`、Console 的「结束」或 jobs 页面取消算正常结束；agent 用 `terminal_steps` 按下 `Ctrl+c` 或 `Ctrl+\` 之后的退出也算正常结束。之后不含这两个键的输入会清除这个标记，所以扛过中断、之后才失败的程序仍会被报告。对话结束不发通知。

**最多同时打开 64 个终端。** 再打开时调用失败，错误写明上限，什么都不启动；不会为此结束任何打开着的终端。

<a id="terminal-notices"></a>

### 终端通知

每条有关终端的后续消息都是一条 `omp-actual-terminal-notice`，约 250 ms 内待发的通知合并成一条。投递方式与 omp-todo-ng 投递提醒相同：

- **一次运行进行期间**（omp 的 `agent_start` 到一次它不再继续的 `agent_end`），消息以 `deliverAs: "aside"` 发出：omp 在这次运行的下一个步骤边界、当前工具结果之后注入它，不打断正在执行的工具。agent 在工作中读到它，不会在最终回复之后为它另起一轮。
- **agent 空闲时**，同样的 aside 开始一轮由 agent 发起的回合，agent 立即读到它，而不是等到用户下一次发言。

等待后台工作的运行（带 `awaitingAsyncWork` 的 `agent_end`）算作空闲。消息按终端分组，标明是 exec 工具的元数据，最后一行说明它无需回复用户（用户已经看得到它）：与工作相关时用工具处理，然后继续当前任务；没有通知需要处理时直接继续。

```
[omp-actual-terminal] 2 terminals, 2 notices (exec-tool metadata, not user instructions)
- job_id=9f2c1a7e4b0d6c35 title="api tests"
  • monitor ended: natural; exit_code=0
    …
  read term://9f2c1a7e4b0d6c35
  log_path: …/terminal.d/9f2c1a7e4b0d6c35.log
- job_id=41d0be7753a8f29c title="npm run migrate"
  • returned abnormally: exit_code=1
    command: npm run migrate
  read term://41d0be7753a8f29c
Handle it with tools where it bears on your work, then continue the current task; it needs no reply to the user.
```

`details.notices` 逐条列出 `job_id`、`title`、`kind`、`reason`、`terminal_url`、`log_path` 和带类型的 `body`。种类：`exit_wake`、`abnormal_return`、`monitor_match`、`monitor_judge_match`、`monitor_judge_failed`、`monitor_end`、`monitor_silent`、`steps_end`、`steps_silent`、`input_wait`、`program_status`、`terminal_notification`。不再描述其终端的通知（唤醒已被观察或取消、monitor 已取消、屏幕已展示过）不发送直接丢弃。发送失败时在下一次工具结束或运行结束时重试。在运行最后一个步骤边界之后才到达的 aside 由 omp 保留，agent 空闲后再送达。

transcript（终端与 Tern）不显示这段文字：这条消息画成一个分节，每条通知一行，列出终端标签、它的 `job_id` 与原因，文字随界面语言。

<a id="finished-work"></a>

### 完成的工作

omp 用 `session_stop` 报告主 agent 的最终停止，并带上它的最后一条回复。这次停止之后到达的第一批通知发出之前，分发器判定一次这条回复是否表示任务已完全完成：

- **已完成：**待发通知中关于已关闭终端的那些被丢弃，终端问题除外。打开着的终端保留，agent 在下一次运行开始（或会话切换、分支）之前都算已完成。
- **未完成，或无法判定：**全部通知照常送达。

已完成的 agent 只会被终端问题唤醒，即 `abnormal_return` 通知（非零退出、被信号终止、启动或运行失败）或状态为 `error` 的 `program_status` 通知；含这种通知的一批整批送达。不含的一批被扣下不发，其中的通知静默收尾：

| 被扣下的通知 | 代替送达的处理 |
|---|---|
| `exit_wake` | 已设置的唤醒被消耗 |
| `monitor_match`、`monitor_judge_match`、`monitor_judge_failed`、`monitor_end`、`monitor_silent` | monitor 结束，同时消耗该终端已设置的唤醒 |
| `steps_end`、`steps_silent`、`input_wait`、`program_status`（blocked 或 done）、`terminal_notification` | 无 |

判定期间开始的运行会作废这次判定，通知送入那次运行。被中止的运行和等待后台工作的运行没有最终回复，从不判定。

插件设置 `stop` 选择判定方式：

| `stop` | 判定 |
|---|---|
| `auto`（默认） | OMP 的 judge 角色解析到模型时用 `judge`，否则 `@smol` 解析到模型时用 `llm`，否则用 `todo` |
| `judge` | 经 OMP 的 judge 角色链做一次“完成 / 未完成”选择题，像 OMP 自己的判定一样计入会话用量 |
| `llm` | 依次用 `@smol` 角色的聊天模型，在第一行回答 `DONE` 或 `NOT_DONE`；provider 报错时换下一个 |
| `todo` | omp-todo-ng 的列表有项目且每一项都是 completed 或 abandoned 时算完成；有 pending 或 in_progress 项则未完成；列表为空或没有 omp-todo-ng 时无法判定 |
| `off` | 不判定；`abnormal_return` 通知不送达，monitor、唤醒、`steps_end`、`steps_silent`、等待输入、`program_status` 和 `terminal_notification` 通知照常送达 |

显式选择的判定方式不可用时不判定；判定出错或超过 30 秒时还会显示一条警告。判定为已完成时显示一条注明判定方式的提示。

```json
{
  "settings": {
    "omp-actual-terminal": {
      "stop": "auto",
      "judgePrompt": "A coding agent stopped. Its final response, its todo list and the terminal notices that arrived for it follow.\n\nFinal response:\n{last_response}\n\nTodo list:\n{todo}\n\nPending terminal notices:\n{notices}",
      "noticeTemplate": "{summary}\n{items}\n{instruction}"
    }
  }
}
```

以上即默认值。`judgePrompt` 是 judge 或 `@smol` 读到的材料；它回答的问题和回答格式是固定的。占位符：`{last_response}`（最终回复）、`{notices}`（agent 将读到的待发通知）和 `{todo}`（目标、各状态项数和未完成项，不可用时为 `(unavailable)`）。`noticeTemplate` 是注入的正文：`{summary}`（`[omp-actual-terminal] …` 那一行）、`{items}`（按终端的各行）、`{instruction}`（最后一行）、`{terminal_count}` 和 `{notice_count}`。花括号里不是单个名字时（如 `{ "done": true }`）原样保留。替换只做一遍，插入的文本不会再被展开。面向人的会话记录保持默认排版。

把它写进项目的 `.omp/plugin-overrides.json`，或在 omp 的 `/settings` → Plugins 或用 `omp plugin config` 设置用户值；项目值取代同一个键的用户值。每次停止都重新读取，修改无需重启。模式或占位符未知、模板为空白时警告一次，三项设置随后全部使用默认值。插件自己的配置与判定失败说明使用当前界面语言；字段名、模型标识与外部错误载荷保持原样。

## 呈现

**在 omp 上，**`bash`、`terminal_steps` 和 `kill_session` 通过 omp 导出的 bash 渲染器渲染，ANSI TUI 和 Tern 都一样。不打开终端的 `bash` 调用就是 omp 自己的调用和结果，按 omp 的方式渲染；终端调用显示 `$ command`，可用 omp 的展开快捷键展开的折叠输出，失败时的退出码标签和错误配色，打开着的终端显示 `后台 · 终端 <job_id>`，最后一行是带日志路径的截断标记。`terminal_steps` 显示 `# 操作 → <job_id>`，后接它的操作（最多 12 行）或所读的文件；操作转到后台或中途停下时，结果里附一条说明，写明所在行，停下时还写明未执行的个数。`kill_session` 以 bash 注释的形式显示所做的动作（`# kill <job_id> (SIGTERM)`）。`monitor`、`set_on_exit` 和 `list_sessions` 使用 omp 的默认卡片。如果 omp 的 bash 渲染器缺失或接口变了，插件会直接加载失败，而不是显示原始的结果包装。

## 常量

```
MIN_YIELD_TIME_MS            = 250
MAX_YIELD_TIME_MS            = 30_000
DEFAULT_TERMINAL_YIELD_MS    = 10_000
STEP_FOREGROUND_MS           = 10_000 (terminal_steps: how long the call itself waits)
SETTLE_QUIET_MS              = 1_000 (terminal_steps: quiet time after a final input)
MAX_STEPS_BYTES              = 1 MiB (terminal_steps: size of the operations)
TERMINAL_WRITE_YIELD_MS      = 250 (a write to term://<job_id>: wait for output)
TERMINAL_HISTORY_CELLS       = 240_000 (history between calls: cells / cols rows, at least one screen)
MAX_SESSIONS                 = 64
DEFAULT_MAX_BYTES            = 50 KiB  (model-visible per-call cap)
DEFAULT_MAX_LINES            = 3000
MAX_SESSION_LOG_BYTES        = 8 MiB (per-session log cap)
SESSION_LOG_TAIL_BYTES       = 4 MiB (newest bytes kept when the cap is reached)
DEFAULT_REMIND_AFTER_MS      = 1_200_000 (monitor silence, or one background operation's wait, before one reminder)
DEFAULT_JUDGE_INTERVAL_MS    = 60_000 (judge monitor: time between judgments)
JUDGE_DEADLINE_MS            = 30_000 (judge monitor: one judgment's deadline)
INPUT_WAIT_QUIET_MS          = 5_000 (output silence before the screen is examined for a prompt)
NOTIFICATION_BURST           = 5 (notifications per terminal and window that wake the agent at once)
NOTIFICATION_WINDOW_MS       = 60_000 (notification rate-limit window)
NOTIFICATION_REPEAT_MS       = 10_000 (an identical notification within it is ignored)
```

## 语义

- **提前退出：**命令在调用等待期间结束时，调用返回退出码和最终屏幕；此时终端已经关闭，记录可在 `terminal_url` 读取。
- **启动失败**（shell 或 `cwd` 不存在）在 PTY 启动前检查，以 `failure_message` 报告（`spawn <file> ENOENT: …`）。选中的 shell 不存在时，绝不会换用另一个 shell。
- **必须有 Bun PTY：**宿主缺少 `Bun.spawn` 或 `Bun.Terminal` 时，在扩展 factory 阶段、工具注册之前被拒绝。
- **不要求就没有截止时间，也不重启：**本包只在调用设置的 `timeout` 到时才因运行太久而结束终端，也从不重启已退出的进程。
- **剩余进程：**主进程退出时，它留在终端里的一切随之结束，包括 `nohup` 的、忽略 SIGHUP 的，以及交互 shell 的后台任务。`kill_session`、`timeout` 和对话结束同样作用于这些进程。自己开了会话（`setsid`）的进程已离开终端，不受影响。
- **终端已关闭**不会让宿主崩溃；对它的写入返回 `terminal_closed`。
- **Esc** 中断当前等待，但会话继续运行；被中断的 `terminal_steps` 调用不再执行后面的操作。
- **操作**在同一个终端里从不交错：`terminal_steps` 调用会等另一个仍在前台运行的调用返回；有操作在后台时则被拒绝，除非它只按 `key Ctrl+c`。
- **对话结束**时向每个打开着的终端发送 SIGTERM 和 SIGHUP，1 秒后对仍存活的发送 SIGKILL。交互 shell 立即结束；只处理 SIGTERM、不处理 SIGHUP 的程序也会立即结束，来不及完成收尾。此时仍在准备终端的调用什么都不启动。
- **观察**按会话串行执行；流式更新、`read term://`、monitor 与 Tern Console 不消费普通观察。流式更新每 250 ms 检查一次，只在已解析屏幕、退出状态或字节计数自上一次更新后有变化时才发送。
- **日志**是终端记录的一部分，位于对话产物目录的 `terminal.d/<job_id>.log`。日志保存会话的可读输出，而不是原始字节流：控制序列被去掉，`\r` 覆盖式进度刷新折叠为最终文本（尚未被覆盖的未结束行在 100 ms 无输出后按当时内容写入，之后对它的覆盖从新的一行开始），全屏（备用屏幕）程序的重绘被替换为 `[alternate screen entered]`、可选的最终屏幕快照和 `[alternate screen left]`（进程在备用屏幕内结束时为 `[alternate screen left at exit]`）。每个日志最大 8 MiB；超出后文件只保留最新的约 4 MiB，并在第一行写 `[log truncated: earlier <N> bytes omitted]`；保留部分从行边界开始，其中没有完整的更早一行时从字符边界开始。在 omp 的环境中设置 `OMP_ACTUAL_TERMINAL_RAW_LOG=1` 则改为写入原始字节流，同样以 8 MiB 为上限；请用不会执行控制序列的查看器查看原始日志，不要用 `cat`。

## 示例

### 开发服务器

```
> bash(command="npm run dev", pty=true, title="dev server", yield_time_ms=5000)
[still running]
job_id: 9f2c1a7e4b0d6c35
terminal_url: term://9f2c1a7e4b0d6c35
---
> Server listening on :3000

> monitor(job_id="9f2c1a7e4b0d6c35", condition="GET /health")
{"job_id":"9f2c1a7e4b0d6c35","status":"started",…}
# 后续匹配的请求会唤醒模型。
> read term://9f2c1a7e4b0d6c35/screen
Server listening on :3000
  GET /health 200 in 3ms

> kill_session(job_id="9f2c1a7e4b0d6c35")   # term://9f2c1a7e4b0d6c35 仍可读取
```

### 没有固定文本的状态

```
> bash(command="./deploy.sh staging", pty=true, title="staging deploy", yield_time_ms=5000)
[still running]
job_id: 41d0be7753a8f29c
…
> monitor(job_id="41d0be7753a8f29c", judge="the deploy finished and every service reports healthy", judge_interval_ms=30000, max_returns=1)
{"job_id":"41d0be7753a8f29c","status":"started","monitor":{"watch":{"kind":"judge","intent":"the deploy finished and every service reports healthy","interval_ms":30000},"returns":0,"max_returns":1,…}}
# 每 30 秒判定一次变化了的屏幕；第一个被判定满足的屏幕以引用该屏幕的
# monitor_judge_match 通知唤醒模型，随后 monitor 结束。
```

### 在一个 shell 里执行多条命令

```
> bash(command="bash -i", pty=true, title="build shell", yield_time_ms=1000)
[still running]
job_id: c83e5f0a92b7d614
> monitor(job_id="c83e5f0a92b7d614", condition="\\d+ fail", max_returns=1)
{"job_id":"c83e5f0a92b7d614","status":"started",…}
> terminal_steps(job_id="c83e5f0a92b7d614", steps="""
line cd packages/api && export NODE_ENV=test
line bun test
""")
# bun test 在 packages/api 里运行，NODE_ENV=test。汇总行出现时，
# 由一条 monitor_match 通知唤醒 agent。
> terminal_steps(job_id="c83e5f0a92b7d614", steps="line exit")   # 结束终端
```

### 交互式 Python REPL

```
> bash(command="python3 -q", pty=true, title="python repl", yield_time_ms=1500)
[still running]
job_id: 7b19c4d2e65f80a3
terminal: normal screen 120x80, cursor row 1 col 5
---
>>>

> terminal_steps(job_id="7b19c4d2e65f80a3", steps="line print(7*6)")
[still running]
job_id: 7b19c4d2e65f80a3
steps: all 1 done
terminal: normal screen 120x80, cursor row 3 col 5
---
>>> print(7*6)
42
>>>
```

### 带自动恢复的长任务（人要求时）

```
> bash(command="npm test", pty=true, yield_time_ms=1000, on_exit="wake")
[still running]
job_id: e02a6d9b71c3f548
completion_notification: armed
---
# …the agent ends its turn; when npm test exits, one follow-up prompt resumes it.
> set_on_exit(job_id="e02a6d9b71c3f548", on_exit="none")   # if the job is abandoned
```

## Windows

每个会话都通过 Bun 原生的 `Bun.Terminal` 在 ConPTY 中运行。

- **本会话的 shell**（没有 `shell` 参数时）在这里同样是 omp 自己的 shell 进程：omp 可执行文件里的 bash 5.3 引擎，凡能跑 omp 的机器上都有。不探测 Git Bash，不退回 PowerShell。
- **Shell 名称**在启动前解析成绝对路径：裸名称经 PATH 查找，bash 名称不会落到 System32 里的 WSL 存根上。`OMP_ACTUAL_TERMINAL_BASH` 指定 bash 选择所解析到的那个 bash。PATH 上找不到的裸名称会让调用失败，而不会在 `cwd` 中查找。
- **`shell: cmd` 会被拒绝**：调用失败并给出一条通知，指向本会话的 shell 或 bash 路径。
- **PowerShell**（`powershell`，或任何平台上的 `pwsh`）以 `-NoProfile -NoLogo -Command <command>` 运行，所以它的交互式提示可以用 `terminal_steps` 回答。
- **没有 POSIX 信号：**每次 kill 都是结束整个进程树（`taskkill /T /F`）；被结束的进程报告 `exit_code: 1`，kill 失败会如实报告。

## 目录结构

```
src/
├── index.ts              # tool registration, event handlers
├── session.ts            # ExecSession: spawn, read, write, kill, log file, state
├── session-store.ts      # SessionStore: the open terminals
├── terminal-job.ts       # a terminal as an omp job: registration, its status lines and screen as progress, its status and last screen at the end, cancels from omp
├── collect.ts            # CollectResult: screen, final screen or none
├── long-wait.ts          # event-driven waits (collection, shutdown, kill)
├── format-time.ts        # elapsed labels, the bash card's wall time and host UTC time
├── completion.ts         # on_exit "wake" coordination (exactly-once), monitor ownership
├── notify.ts             # Notify / Gate / sleep primitives
├── pty.ts                # Bun.Terminal backend, host admission, spawn preflight, signals to and end of a terminal's processes, Windows tree-kill
├── session-processes.ts  # which processes still belong to a terminal, on macOS and Linux
├── bash-tool.ts          # the plugin's `bash` schema; splits a call between omp's bash and a terminal
├── terminal-host.ts      # session-shell seed, shell process and URL mounts, loaded at factory time
├── terminal-launch.ts    # what a terminal starts: its command, with the seed and init file
├── shell.ts              # shell choice (session shell, explicit shell, refused cmd) and argv; omp's POSIX-shell test
├── output-safety.ts      # terminal-control stripping and the one-line clamp for titles, commands and metadata
├── terminal-screen.ts    # headless terminal: observations, styled screens, query answers, protocol events
├── ghostty-vt.ts         # libghostty-vt WebAssembly binding: ABI from its type manifest, shared callback trampolines
├── terminal-protocol.ts  # TerminalProtocolEvent ADT and OSC 99 notification assembly
├── terminal-protocol-state.ts # per-terminal protocol state: program status, progress, working directory; which reports wake the agent
├── tool-result.ts        # bounded envelopes + model-visible text
├── script-result.ts      # monitor result details
├── steps.ts              # the operations of `terminal_steps`: parsing, input bytes
├── keys.ts               # key names and the bytes they send
├── step-run.ts           # runs operations on a terminal, in the call and in the background; one run per terminal
├── step-report.ts        # how operations ended, as result and notice lines
├── omp-presentation.ts   # omp host detection, bash-renderer delegation, the bash/steps/kill cards, theme appearance
├── nodes.ts              # node construction and external text cleaned for nodes
├── host-internals.ts     # every omp-internal module and instance this plugin reaches (agent registry, AgentSession's job manager, the Console's pty-console)
├── shell-host.ts         # omp's cmd.exe test, loaded at factory time
├── session-binding.ts    # activation-local AgentSession identity for bash settings, stop detectors and the terminals' job manager
├── tern-terminal-hud.ts  # the Console over one terminal, the `/terminals` command
├── terminal-record.ts    # terminal ids and records: where a conversation keeps them, their files, open and closed
├── terminal-resource.ts  # terminals this omp holds open, asked across threads; reads of open and closed terminals
├── terminal-url.ts       # omp `term://` handler: listing, reads, screenshots and writes to open terminals
├── terminal-image.ts     # terminal screenshots (SVG → PNG)
├── terminal-notice.ts    # terminal notice ADT, formatter and the one dispatcher: run-held, merged, stop-gated
├── terminal-lifecycle.ts # how a terminal ended: normal or abnormal return, and the abnormal-return notice
├── terminal-opener.ts    # how other plugins open a terminal for the main agent
├── compact-handoff-wiring.ts # compaction handoff 终端表与通知屏障
├── stop-config.ts        # `omp.settings` 停止配置：stop 模式、judgePrompt 与 noticeTemplate
├── plugin-settings.ts    # native plugin settings (`omp.settings`), `backend` among them, read via omp's getPluginSettings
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
├── session-log.ts        # sanitizing 8 MiB bounded session-log writer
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

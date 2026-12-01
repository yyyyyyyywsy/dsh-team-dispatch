# dsh-team-dispatch

把多 Agent 调度从「靠自觉」变成「绕不过去」：**规则由 `systemPrompt` 常驻注入，违规由 `tools/pre-execute` 直接拒绝**。三条机械闸门管「该建任务没建、建了没写范围、认领没带版本」，三条提醒管「建了不收口、收了口不清理、收到结果不继续派」。界面只是把已有状态显示出来，不新增任何拦截条件。

它不读任何提示词文件，也不假设使用者写过调度规矩：装上去自带协议，卸掉就什么都不留。

不判断「这件事值不值得派团队」——插件拿不到这个判断所需的上下文，判错就是卡死正常任务。也不改写已冻结的调用参数（宿主在闸门之前就把 `subagent` 的参数深冻结了），所以子代理模型与推理强度只能写成要求，由台账按期望记录。

## 一眼看完

| 能力 | 落在哪 |
|---|---|
| 协议段常驻注入 | `systemPrompt.section`，`order: 210`（排在 fast-mode 的 `520` 之前，调度规则先于提速规则被读到） |
| 没有任务板记录就 spawn | 拒绝，`TEAM_DISPATCH_REQUIRED` |
| 花名册里有职责重叠的老代理、本轮还没查过花名册就 spawn | 拒绝，`TEAM_REUSE_REQUIRED` |
| 打开了派发前检查、本轮还没回读过任务就 spawn | 拒绝，`TEAM_PREFLIGHT_REQUIRED` |
| 建任务不带 `write_scopes` | 拒绝，`TEAM_TASK_NEEDS_SCOPE` |
| `claim` 不带正整数 `expected_revision` | 拒绝，`TEAM_CLAIM_NEEDS_REVISION` |
| 任务建了不收口 | 下一步提醒，`TEAM_LITTER_NUDGE`（每会话最多 2 次） |
| 完成了没从板上删掉 | 提醒，`TEAM_PURGE_NUDGE`（单条最多催 `purgeNudgeLimit` 次） |
| 拿到子代理结果后不再派活 | 提醒，`TEAM_REDISPATCH_NUDGE` |
| 串行豁免 | 工具 `team_serial_ack`，只有三条闭集理由 |
| 花名册 | 工具 `team_roster`：`list` / `match` / `append` |
| 用户要求清单 | 工具 `team_requirement`：`add` / `sync` / `list` / `done` / `start` / `reopen` / `delete`，一个会话一个 JSON 文件 |
| 自己梳理的那份 | 同一个工具加 `list="notes"`，另一个文件 `<sessionId>.notes.json`，id 前缀 `note-`，两本都要清到零才算能交付 |
| 其他说明 | 约束 / 方向 / 补充说明，不分来源并成一组；没有「做完」这一档，只有 `action=delete`（过时或写错），也不参与收尾判定 |
| 本会话还没有过需求记录就 spawn | 拒绝，`TEAM_REQUIREMENTS_REQUIRED`（写过一条后这道放过） |
| 用户插了话、新要求还没 add 进清单 | 拒绝，`TEAM_REQUIREMENTS_REQUIRED`（每次插话都重新立起来） |
| 输入框开关 | 槽位 `conversation.input.right`，一个图标，右键开面板 |
| 设置页 | 槽位 `settings.section` + `settings.section.icon`，五组 29 项 |
| 台账视图 | 槽位 `conversation.view`，**顶栏** Chat / Trajectory / Context / Bill / Fleet 那一排里的一个 tab（`order: 40`） |
| 台账文件 | `~/.dsh/team-dispatch-metrics.jsonl`，一行一个 JSON，只追加 |

零依赖，只用 Node 内置模块（`node:fs` / `node:path` / `node:os` / `node:crypto`），不联网。
## 界面长什么样

`screenshots/` 里的图都是 `工具/render-fixtures.mjs` 渲染出来的：它用极简 react 替身驱动 `client.js` 里真实导出的组件，序列化成静态 HTML，再由 `工具/shoot.py` 截图。夹具的字典直接取 `client.js` 导出的那一份，不手抄——所以图里的文案不会落后于代码。

| 图 | 内容 |
|---|---|
| `view-tab.png` | 顶栏台账：上面一行一个子智能体，下面一行一条任务，再一块需求清单 |
| `view-tab-narrow.png` | 同一张表在窄窗口下的样子：列按优先级依次掉 |
| `settings-section.png` | 设置页条目：五组 29 项 |
| `chip-and-panel.png` | 输入框右侧图标三态，加右键快捷面板 |
| `icon-states.png` | 图标在 16px / 24px 下的细节 |

重新生成：`TD_SHOT_DIR=screenshots node 工具/render-fixtures.mjs && TD_SHOT_DIR=screenshots python 工具/shoot.py`（第二句要 python 版 playwright + chromium；不设 `TD_SHOT_DIR` 时默认写 `中间产物/截图`）。

## 怎么装

两条路，装完都要重启 DeepSeek Harness。

### 从 npm 装（推荐）

```bash
bash scripts/install-npm.sh               # 默认装进 desktop profile
bash scripts/install-npm.sh web           # 或指定 profile
bash scripts/install-npm.sh desktop 0.4.12  # 钉版本
```

脚本做三件事：备份 profile 的 `package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`；
`pnpm add dsh-team-dispatch@<version>`；把包名追加进 profile `package.json` 的 `dsh.profile.bundles`。

第三步不能省。DSH 是按 profile 的 bundles 清单加载插件的，光装进 `node_modules` 不会出现在插件列表里。

### 从本地源码装

```bash
# 在工程目录下（scripts/ 自包含，不需要工作单元里的其它目录）
bash scripts/install-local.sh            # 默认装进 desktop profile
bash scripts/install-local.sh web        # 或指定 profile
```

脚本做四件事：

1. 备份 profile 的 `package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`，带时间戳后缀 `.bak-<stamp>`
2. 已装旧版先 `pnpm remove`——lockfile 钉住了旧 tarball 的 integrity，不 remove 会拒装
3. `pnpm add file:<tarball> --config.confirmModulesPurge=false`
4. 把 `dsh-team-dispatch` 追加进 profile `package.json` 的 `dsh.profile.bundles`

装完重启 DeepSeek Harness，Settings → Plugins 里能看到条目，会话输入框右侧出现图标。

## 各个开关在做什么

34 项，与 `src/config.js` 的 `DEFAULTS` 一一对应。其中 29 项出现在设置表单（`FORM_FIELDS`）；`enabled` 归插件列表、`sessions` 由界面自动维护，另外三个（`showCompletedRequirements` / `showCompletedInPanel` / `showIdleSubagents`）是面板自己的开关，只挂在顶栏那几块的标题上，不进设置页。全部标了 `.volatile()`——不标的话字段连设置页都进不去，只能在文件里手改。

表单实际渲染的输入框是 26 个，比 `FORM_FIELDS` 少一个：`maxBlockedPerTurn` 只在 `mode: enforce` 下出现，`warn` 模式从不下发拒绝，留着那个输入框等于摆一个不生效的旋钮。

| 开关 | 原理 | 默认 |
|---|---|---|
| `enabled` | 总开关。启动时关：`apply()` 直接 return，什么都不注册；运行中关：协议段返回空字符串（装配器丢弃）、每个钩子入口即 `next()`、客户端四个座位都不注册 | `true` |
| `mode` | `enforce` 返回 `{kind:'deny'}` 真拦；`warn` 只写一条 `event: 'deny'` 台账后放行，用来量「开了会拦多少次」 | `enforce` |
| `defaultDispatchOn` | 某会话在 `sessions` 里没有自己的条目时，派发开关的初值 | `true` |
| `dispatchMode` | `A` 全部派出去、主代理只做拆解与汇总；`B` 主代理也在板上占一条 owner 任务。写进协议附加段，每次请求重算 | `A` |
| `reusePolicy` | `reuse` 优先唤醒花名册里职责重叠的老代理：spawn 时插件会拿这次的 `description` 去查花名册，查得到候选就拒一次 `TEAM_REUSE_REQUIRED`，直到本轮调用过 `team_roster action=match`。`new` 每次都新派，整条闸门关掉。旧存档的 `reuseExisting` / `alwaysSpawnNew` 仍被识别 | `reuse` |
| `preflightCheck` | 派之前先让主对话把这次要派的任务读回来核一遍。开 → `spawn` 前必须调用过 `team_task_get`，且回读结果里四项都得过：任务还在（不是 `completed` / `deleted`）、`write_scopes` 非空、`description` 至少 20 字、`blocked_by` 为空。没过就拒一次 `TEAM_PREFLIGHT_REQUIRED`，理由里点名哪几项不合格，先去 `team_task_update action=edit` 改好再派。四项全过台账记 `preflight`（`ok: true`）；回读但没过也记（`ok: false` + `problems` 条数），事后能复盘当时查没查。关 → 整条闸门与那段 prompt 一起消失 | `false` |
| `sessions` | 会话级覆盖列，形如 `{"会话id":{"dispatchOn":true,"dispatchMode":"A"}}`，由界面两半自动维护，不是手改项 | `''` |
| `followMainModel` | 主对话换了模型之后，子代理要不要跟着换。开 → **已经存在的子代理**在下一次接到活时，路由被推成主对话当前那条（`agent.model.select`，台账记 `route-aligned`）；关 → 一切都不动，按 `subagentModel` 来。创建那一刻的路由由宿主定、插件改不了（`subagent` 的参数在 `tools/pre-execute` 之前就深冻结了）；**已存在的 agent 换路由是能做到的**，见「子代理换模型：跟随是真的跟随」 | `true` |
| `subagentModel` | `same` 跟随主对话；具体值只能作为**要求**写进 prompt 与台账（参数已冻结，插件改不了） | `same` |
| `subagentReasoning` | 同上，推理强度 | `same` |
| `subagentGoalMode` | 打开后，每次派发的 prompt 首段必须原样带上目标模式指令（`create_goal` → 按轮推进 → `update_goal`） | `false` |
| `meaningfulSubject` | 打开后，要求派活时给对方起能看出在做什么的名字，不用 `t1`/`t2`/`agent-1`；`team_task_list` 的「主题」列取的就是这个名字 | `true` |
| `deliverGate` | 收尾闸门。开 → 两本清单（用户要求 + 自己梳理的）还有没清的条目时，宿主不让你关掉这一轮（`agent/turn-stopping` 里 `steer` 一条，正文点名哪几条没结束、该用 `done` 还是 `delete`）。**子代理还在跑不拦**：在这个宿主里结束这一轮就是等它的正确姿势，它的结果会作为一条新消息进来，拦着只会逼模型去调没用的工具凑步数。关 → 这道闸门整条消失 | `true` |
| `pollGuard` | 轮询闸门。开 → 子代理还在跑时 `wait_agent` / `list_agents` 被拒（`TEAM_POLL_BLOCKED`，理由写清在等谁），等它的正确做法是结束这一轮。关 → 允许反复查状态 | `true` |
| `maxBlockedPerTurn` | 同一轮被 `TEAM_DISPATCH_REQUIRED` 拒到第 N 次就放行并记 `TEAM_DENY_CAP_REACHED`。防死锁阀，不是许可。只作用于 spawn 闸门 | `3` |
| `litterNudges` | 板上有未关闭任务、这一轮又没派新活时提醒一句。每会话最多 2 次。**子代理还在跑时不说**：任务开着的执行者还没交卷，这时候催「把手上这批收口」是让人去做一件做不完的事 | `true` |
| `redispatchNudge` | 连续派发：拿到子代理的结果之后、或者接到用户的新要求之后，会继续派发给子代理。它管两处——子代理回报那条收据里的「三步动作」（关掉就不催），以及「这一步没派活」的运行期提醒。提醒按 6 步的间隔说，但**子代理还在跑的时候不说**：等待本身就不是「没派活」，冲着正确的等待状态喊「你怎么还没派」只会把主代理逼去调没用的工具应付 | `true` |
| `resumeInterrupted` | 子代理因为报错或卡住停下时，先 `send_message` 让它接着做（带上「卡在哪 / 下一步做什么」），两次救不回来才由主对话接手。关掉就直接接手 | `true` |
| （无配置项） | 僵死子代理核对：面板上还挂着「运行中」、但宿主报的活动状态已经不是 `running` 的子代理，下一步会提醒主对话去核实——还活着就继续等，真死了就 `send_message` 救或者接手。判死活只认 `listDescendants` 的活动状态，不看插件自己那张事件表；同一个子代理只喊一次，名单读失败时一声不吭（误报比不报更贵） | 常开 |
| `rosterPath` | 花名册文件 | `~/.dsh/agent-roster.md` |
| `metricsPath` | 台账文件 | `~/.dsh/team-dispatch-metrics.jsonl` |
| `rosterBackupDir` | `team_roster append` 之前那份原文的存放目录 | `~/.dsh/agent-roster-backups` |
| `requirementTracking` | 用户要求清单总开关。关 → 不读清单文件、不往协议段注入那一段、`team_requirement` 照旧可用但读到的永远是空清单，顶栏那块也不显示 | `true` |
| `requirementGate` | 开工闸门，两层。第一层：本会话还没有过一条需求记录时，`team_task_create` 与 `subagent` / `subagent_fork` 两条路都拒 `TEAM_REQUIREMENTS_REQUIRED`，理由里给出 `team_requirement action=add` 与 `action=sync` 两条路，写过一条后这层放过。第二层：用户插话之后，这次的新要求没 add 进清单之前，同样两条路都拒，`action=add` 或 `action=sync` 成功后清掉。两层都排在串行声明之前——声明串行不是跳过梳理需求的理由 | `true` |
| `requirementNudge` | 清单里还有 `open` 项时，每轮开头在协议段里加一句「## 需求清单还有没做完的」。关掉只是不催，清单本身照常注入 | `true` |
| `autoPurgeRequirements` | 做完的需求自动清掉：把状态是 done 的条目从清单文件里摘掉，`seq` 与 `open` 原样保留（所以删掉之后新加的 id 不回收）。什么时候动手由下一行的 `requirementPurgeTiming` 决定，这个是总开关，关掉则时机设成什么都不清 | `false` |
| `requirementPurgeTiming` | 需求清理时机。`off` 不清；`immediate` 只在刚把某条标成 done 的那一次调用里清；`next-turn` 反过来，标 done 的那次不动，等下一次别的 `team_requirement` 调用或下一轮开头再补做 | `off` |
| `showCompletedRequirements` | 只筛顶栏需求清单那块里已完成的条目：开则留着，关则不显示。和任务板那个 `showCompletedInPanel` 是两个开关，互不影响。它不进设置页，开关挂在顶栏那一块的标题上 | `false` |
| `requirementDir` | 需求清单目录，一个会话一个 JSON 文件（`<sessionId>.json`，`sessionId` 里非 `[A-Za-z0-9_-]` 的字符换成 `_`）。`team_requirement` 读写这里 | `~/.dsh/team-requirements` |
| `autoPurgeCompleted` | 开启后让模型把已完成任务从板上删掉；关掉就一直留在板上 | `true` |
| `purgeTiming` | `off` 关掉催删，只靠协议段里那条规矩自己清；`next-turn` / `immediate` 当前都走同一个位置——任务 complete 之后入待清理队列，下一次 `agent/pre-step` 提醒。两个值都合法、都会被归一保留，但实现里还没有分开的触发点 | `next-turn` |
| `purgeNudgeLimit` | 同一条任务最多被催几次。超了就写一条 `purge:unfulfilled` 并停止再提——没人执行的提醒只是占上下文 | `2` |
| `showCompletedInPanel` | 只筛**任务板**里已完成的任务：开则置灰留在原位，关则不显示。**子智能体那块不受它影响**——那张表列的是「这个会话派过哪些子代理」，收工的代理照样在，否则查不到谁干过什么。已删除的任务永远不显示。开关同样挂在顶栏标题上，不进设置页 | `false` |
| `showIdleSubagents` | 顶栏子智能体那块要不要显示已经不在跑的代理。默认关，只列运行中的；打开后收工的也留着，能看到这个会话一共派过谁。同样只挂在顶栏标题上，不进设置页 | `false` |
| `purgeArchive` | 任务 complete 的那一刻就把 id 和 subject 写进台账（`event: purge:archived`），这样行被删掉之后审计线索还在 | `true` |

**没有 `mode: off`。** 关掉插件就那一件事，`enabled` 已经说了；表单里再来一个 off 就是两个门管同一个开关，一处关掉、另一处还显示开。旧存档里 `mode: off` 会被归一成 `enforce`，`enabled` 保持原样。

**`enabled` 不在设置表单里。** 它属于插件列表，和别的插件开关放在一起；两个入口管同一个开关，用户在一处关掉会以为另一处也关了。

## 什么情况下不拦

任务板四工具挂在 Team 模式上，Team 关掉的会话里 `team_task_create` / `team_task_list` / `team_task_get` / `team_task_update` 根本不存在。此时要求「先建任务再 spawn」是个无解的要求，会把正常任务锁死。所以闸门先看板在不在，两条独立证据任一成立即放行并记 `reason: board-unavailable`：

- 本步的工具准入里没有 `team_task_create`（`toolAdmitted` 返回 `known: true, admitted: false`）
- 本会话调过板工具、返回 `unknown tool`，快照置 `boardMissing`

`exec.toolSet.view()` 拿错 scope key 时返回的 view 连正在执行的工具都没有，所以它只在自己认得自己时才用来判断别人；认不出就按「不知道」处理，不按「不存在」处理。

另外两种放行：

- **串行豁免**：调过 `team_serial_ack` 且理由在这三条闭集里——`real_dependency` / `same_files` / `shared_state`。`turn` 作用域到用户下一句话为止，`session` 到会话结束。
- **拦截上限**：同一轮 spawn 被拒满 `maxBlockedPerTurn` 次后放行，台账记 `TEAM_DENY_CAP_REACHED`。

三条提醒都不阻断：它们只往这一步的消息前面插一条 notice，拦不住任何调用。

## 子代理换模型：跟随是真的跟随

`followMainModel` 早期只做一件事：往协议段里写一句话，让模型自己别在 prompt 里钉死模型名。那句话约束的是模型，不是宿主——没有任何代码真去改子代理的路由。现在不是了，它有两层：

**第一层是文字。** 开着写「## 模型跟随主对话」，关着写「## 模型不跟随主对话」。这层没变。

**第二层是实装。** 两处会调对齐：子代理**自己的** `agent/pre-step`（主路，下面详说），和 `tools/pre-execute` 里指向队友的 `send_message`。两者都把主对话当前的 provider / model / reasoningEffort 推给一个**已经存在**的子代理。这层只对已存在的 agent 有效，下面几件事决定了它的边界。

**只有已存在的子代理能被对齐。** `subagent` / `subagent_fork` 那一刻孩子还不存在，创建时的路由由宿主决定——参数在 `tools/pre-execute` 之前就深冻结了，插件改不了。所以对齐只发生在「给一个已经在的队友发消息」这种调用上。

**为什么主路挂在子代理自己的 `agent/pre-step` 上。** 最初只有 `tools/pre-execute` 一条路，条件是调用参数里有 `args.agent`——也就是只有 `send_message` 才会经过。上线之后台账里 `send_message` 的调用数是 **0**：模型派活从来都是 `subagent` 新开一个，而不是叫醒旧的。于是那条路一次都没执行过，`route-aligned` 也是 0 行。而队友真正被唤醒的场景本来就不过派发方的手：它自己队列里的下一步活、一次重试、它自己领到的任务，全都直接进它自己的 `pre-step`。那是它下一次请求装配前的最后一刻，也正是「下一次接到任务」的字面意思。

**主路：子代理自己的 `agent/pre-step`。** 条件是 `live.enabled` 为真、`live.followMainModel !== false`、且这个 agent 的 `session.header.origin === 'subagent'`（用 `parentSessionOf` 判断，它同时会爬到能点开关的那个会话去读配置）。主对话自己不会被对齐——它的路由是目标，不是跟随者。

**辅路：`tools/pre-execute` 里的 `send_message`。** 同一个 `applyRoute`，条件是 `args.agent` 有值。它现在多半不会命中，但留着：等哪天模型真的开始复用旧队友，这条路不用再补一遍。

**链路。** 主路：`payload.agent` 直接就是子代理自己的 Agent 对象 → `ctx.get('subagents').rootOf(agent)` → `root.model.current()` 拿主对话路由 → `agent.model.select(...)`。辅路：`args.agent` 名字 → `subagents.resolveName(caller, name, signal)` → `ctx.get('agents').get(targetId)` → 同样落到 `applyRoute`。取不到 `exec.signal` 时用 `new AbortController().signal` 兜底，不是跳过——没有信号的调用也得能对齐。

**路由一致就什么都不做，也不记账。** 这条对主路更要紧：`pre-step` 是每一步都跑的，一个跑了 200 步的子代理会写 200 行。所以先读 `agent.model.current()`，`sameRoute(from, to)` 成立就直接 return，一行日志都不写。辅路同理——同一个队友的收件箱一天可能收到几十条消息。

**任何一步失败都放行，只记账。** 对齐是给派发做改进，从来不是给队友发消息的前提。失败按原因分：

| 情况 | 台账 `event` / `reason` | 后果 |
|---|---|---|
| 辅路：子代理还没被宿主实例化（停着、已结束） | `route-align-failed` / `no-agent` | 照常发消息；它自己的下一步 `pre-step` 会补上对齐 |
| 辅路：Agent 对象在，但身上没有 `model` | `route-align-failed` / `no-model` | 目标保持原路由。和上一行分开记，因为这是契约问题、不是时机问题 |
| 主对话当前路由读不到 | `route-align-failed` / `main-route-unknown` | 不猜，目标保持原路由 |
| 目标没有 `select` 能力 | `route-align-failed` / `no-select` | 目标保持原路由 |
| 名字解析失败（如 `AGENT_NAME_NOT_FOUND`） | `route-align-failed` / 该错误码 | 照常发消息，让宿主自己报它的错 |
| 其它异常 | `route-align-failed` / `unresolved` | 照常发消息 |
| 主路：agent 身上没有 `model` | 不记账 | 安静跳过，每一步都记会灌满台账 |
| 主路：主对话路由读不到 | 不记账 | 同上，一个读不到的根会永久刷 |

**每条失败都带 `via`**（`pre-execute` 或 `pre-step`），说清是哪条路记的。早先没有这个字段时，`not-live` 混着两条路的事实、也混着「没实例化」和「没 model」两种原因，读台账只能猜——35 条记录读下来还是不知道错在哪。现在按 `via` + `reason` 两组维度都能切。

对齐成功后写一行 `route-aligned`，带 `agent`、`from`、`to`、`via`（`pre-step` 或 `pre-execute`）四个字段，能直接看出是哪条路、换了什么。

这里不查 `llm.resolveCallConfig`：这条路由本来就在当前会话里跑着，拿目录去校验一条宿主正在服务的模型，只会凭空造出一个对齐失败点。

## 台账

`~/.dsh/team-dispatch-metrics.jsonl`，一行一个 JSON，只追加，写失败不影响被描述的那次调用：

```json
{"ts":"2026-11-28T03:21:14.882Z","session":"session-…","turn":3,"step":7,"event":"deny","tool":"subagent","taskBoard":0,"code":"TEAM_DISPATCH_REQUIRED","reason":"…","mode":"enforce"}
```

`event` 取值：`deny` / `allow` / `serial_ack` / `preflight` / `task_created` / `task_claimed` / `task_completed` / `dispatch` / `roster_hit` / `roster_append` / `board_missing` / `nudge` / `requirement_seeded` / `purge:archived` / `purge:unfulfilled` / `resume` / `route-aligned` / `route-align-failed`。

数一数各类拦截：

```bash
grep -o '"code":"TEAM_[A-Z_]*"' ~/.dsh/team-dispatch-metrics.jsonl | sort | uniq -c
```

### 顶栏台账：两块，各自带数量

视图挂在 `conversation.view`（顶栏那一排 tab）。**一块台账装不下两件事**，所以分成上下两块，各自的标题后面跟着数量：

- **子智能体** —— 一行一个子智能体，回答「现在有几个人在干活、谁在跑」。
- **任务板** —— 一行一条任务，回答「还有什么没做完、谁在做、在等谁」。

标题里的数量是实时算的：子智能体那块写「共 3 个 · 1 个在跑」，任务板那块写「共 3 条 · 2 条未完成」。一块空着也照样出标题和一行说明，不会整块消失——消失就没法判断是「没有」还是「坏了」。

#### 子智能体那块的十列

列定义在 `src/ui.js` 的 `COLUMNS`，十个键固定顺序：

| 列 | 标题 | 取值来源 |
|---|---|---|
| `index` | 编号 | 行号，从 1 起 |
| `agent` | 子智能体 | 子代理的 `name`，没有就用 `label`，再没有用 id 前 8 位 |
| `state` | 状态 | `subagentTiming.active` 有值就是「运行中」，没有就是「已收工」。存的是字典键（`state.running` / `state.settled`），因为 `rowCells` 是纯函数、手上没有 `t` |
| `doing` | 在做什么 | 优先取花名册里该代理的「干过什么」，没有再退回子代理的 `label`。宿主把 `label` 在创建时冻结、也没有改名接口，复用过一次的代理会一直显示它当初被造出来时的那件活，所以这里让会动的那一列赢。**花名册是全局的、`t1` 这种序号会跨对话重复**，所以还要拿子代理的 `createdAt` 挡一道：只认「最后使用时间」不早于本代理创建时间的那条登记。挡不住就回落 `label`，宁可显示旧活也不贴别人的活 |
| `model` | 模型 | `modelSelection.next`，为空中退 `modelSelection.lastUsed`，取其中的 `model` |
| `spend` | 花费 | `tokenUsage` 的四个**扁平**计数器（`uncachedInputTokens` / `outputTokens` / `cacheReadTokens` / `cacheWriteTokens`）乘 `client.js` 里的单价表，只在客户端估算 |
| `duration` | 耗时 | `subagentTiming`：`settledMs` 加上 `active.since` 到现在（还在跑）或到 `active.through`（已结束） |
| `cache` | 缓存命中 | `cacheReadTokens / (cacheReadTokens + uncachedInputTokens + cacheWriteTokens)`，分母为 0 时显示 `—` |
| `turns` | 轮数 | `sessionStats.turns`；子会话通常没有这个投影，回退 `contextTimeline.counts.turns`，再回退 `tokenUsage.last.turn` |
| `steps` | 步数 | `sessionStats.steps`；同上，回退 `contextTimeline.counts.steps`，再回退 `tokenUsage.last.step` |

#### 任务板那块的五列

读的是 `agentTeam.tasks` 投影（`readTasks`），不是花名册也不是子代理目录：

| 列 | 标题 | 取值来源 |
|---|---|---|
| `id` | 任务号 | 任务 id，如 `task-7` |
| `subject` | 标题 | 任务标题 |
| `status` | 状态 | `pending` / `in_progress` / `completed`，渲染成「待认领 / 进行中 / 已完成」 |
| `owner` | 谁在做 | 认领它的代理名，没认领写 `—` |
| `blocked` | 等谁 | `blockedBy` 里还没完成的任务号，用 `, ` 连起来；没有写 `—` |

`status === 'deleted'` 的**永远不显示**——删除就是删除，不是「已完成」的一种。宽度不够时先丢「谁在做」（<520px）、再丢「等谁」（<700px），任务号和标题永远留着。

#### 共同约定

- **投影缺失写 `—`，不写 `0`。** `tokenUsage` 先按扁平形状读（计数器就挂在对象上）；扁平里一个计数器都没有时，才回退旧存档的 `totals` 包装，所以存量会话不会整列变空。两种形状都没有才显示 `—`。
- **`external` 子代理跳过**，和宿主自己的子代理列表一致。
- **「还在跑」只认 `subagentTiming.active`。** 宿主在投影里不发 `running` 这种键，只发 `settledMs`（已收工的累计耗时）和一个可选的 `active`。有 `active` 就是在跑，没有就是已收工——按别的键判会把所有行都当成已完成，每秒走表也永远起不来。
- **两张表两种口径。** 上面那张列的是「这个会话派过哪些子代理」，**不管它现在还在不在跑**；下面那张列的是「还有哪些活没干完」。收工的代理照样在表里、状态写「已收工」、「在做什么」写破折号（花名册那条记录只说明它上一次干什么，画在收工行上会被读成活还没完）。行不抽走还有一个原因：抽走会让表格在指针底下跳，而且行没了就看不出它到底是收工了还是卡住了。
- **三个显示开关都挂在各自那一块的标题上**，不进设置页：`showIdleSubagents` 挂子智能体块（默认关，只列运行中的），`showCompletedInPanel` 挂任务板块（默认关，已完成的不显示），`showCompletedRequirements` 挂需求清单块（默认关，已完成的条目不显示）。任务板那个不筛上面那张表——它俩是两张表，口径本来就不同。

列宽按百分比分（`[4,15,8,18,21,9,8,7,5,5]`），每列先拿最小值再分余量；窗口变窄按固定顺序掉列（步数 → 轮数 → 缓存命中 → 模型 → 耗时 → 在做什么），640px 十列仍在，440px 以下才轮到「在做什么」。地板定得比看上去该有的窄是有原因的：十列地板加起来 462px，640px 窗口的内容盒只有 464px（`640 - 32 - 16*9`），地板再宽一点就会触发挤压分支，每列都被压到地板以下，反而更难看。

## 用户要求清单

任务板记**派出去的活**（谁在做、卡在谁身上），需求清单记**用户从头到尾提的要求**（验收基线）。两件事分开存，因为它们的生命周期不一样：任务做完就删，要求得留到用户说「可以了」。混在一张表上，删任务的时候会把「用户要过什么」一起删掉。

工具是 `team_requirement`，七个 action：

| action | 干什么 |
|---|---|
| `add` | 加一条。`text` 必填，空字符串返回 `{ok:false, error:'text-required'}`；同样的文本已经有一条还开着，返回原来那条、不重复加 |
| `sync` | 一次性覆盖整份清单，开工时用这个。`items` 一条一行，行首带 `[x] ` 的算已完成；同文本沿用旧 id 和旧状态 |
| `list` | 读清单，返回 `{ok:true, stats, items}` |
| `done` | 标完成，`id` 找不到返回 `{ok:false, error:'not-found'}` |
| `start` | 标「进行中」——认领了但没交，面板上跟没动过的区分开，仍不算做完 |
| `reopen` | 重新打开 |
| `delete` | 删掉 |

落盘是 `<requirementDir>/<sessionId>.json`，默认 `~/.dsh/team-requirements`，一个会话一个文件。`sessionId` 里非 `[A-Za-z0-9_-]` 的字符换成 `_`。文件读坏或不存在都当空清单处理，不抛——一份坏掉的清单不该让整个会话起不来。

清单在协议段里长这样（`src/requirements.js` 的 `requirementBlock`，下面是真跑出来的输出）：

```
## 用户要求清单（还差 2 条没做完）
这些是用户从头到尾提的全部要求，不是任务板。任务板只记已经派出去的活，这里记的是用户说过的话。
- [ ] req-1 把插件装上并确认面板出现
- [ ] req-2 检查每个设置键是否真的生效
还剩 2 条没干，抓点紧：接手一条就先标 in_progress（team_requirement action=start id=req-1），做完再改成 done（action=done），清单全清空之前不许说「都做完了」。

## 主代理总结的清单（1 条，这些不是用户要求）
这是主代理自己梳理出来的：打算怎么做、从环境推出来的判断、还没拿准的方案。
- [ ] note-1 待办 图标用 Pillow 画，512 再缩
做完的标 done、想错或过时的删掉，都带上 list="notes"（team_requirement action=delete list="notes" id=<条目 id>）。别把它当「用户说过」。

## 其他说明（3 条，不分来源）
这些不是活，也没有「做完」这一档：不用为它们改代码，也不用等它们结束。
- req-3 约束 不许改用户已装的插件
- req-4 方向 先按 A 方案做
- note-2 约束 只能离线跑，机器没网（主代理记的）
只有过时或写错了才删：team_requirement action=delete id=<条目 id>（主代理记的那几条再带上 list="notes"）。别为了「清空」把还成立的约束删掉。
```

三段是三种东西，不是三种排版：**用户提的活**欠着就要做，**主代理自己记的活**也欠着但欠的是自己，**其他说明**根本不欠——一句「只能离线」永远不会做完。第三段不分来源，用户提的和主代理推的并在一起，因为看的人只关心「现在还有哪些前提成立」；名字叫「其他说明」而不是「约束与方向」，是因为这一组里还有「说明」这一类，只写前两个会把它漏在名字外。

最后那句「只有过时或写错了才删」是必须的：清单每轮都会重新注入，一条用户早就改主意的约束留在里面，下一轮照样被当成「用户说过的」送到模型眼前。做过的标 `done` 只是把活结掉，作废的得真删。

`- [x] ` 前缀代表已完成，`sync` 时手写这个格式也能被识别。默认只列 20 条，超了加一句「还有 N 条没列出来」。一条 open 都没有时整段返回空串，装配器当没有这一段——全做完的清单不该再占上下文。

顶栏那块跟着清单走：标题写「共 N 条 · M 条待办」，`showCompletedRequirements` 关掉时只留 `open` 的。`requirementTracking` 关掉整块不显示。

### 两本账：用户说的，和我自己梳理的

用户那句话和模型自己的执行方案，在下一轮会被同等对待——都是「已经确认过的前提」。所以它们不能存在同一个列表里。

| | 用户那本 | 自己那本 |
|---|---|---|
| 记录什么 | 用户原话提的要求、方向、约束 | 打算怎么做、从环境推出来的约束、还没拿准的判断 |
| 怎么调 | `team_requirement action=add`（默认 `list="user"`） | 加 `list="notes"` |
| id 前缀 | `req-` | `note-` |
| 落盘 | `<requirementDir>/<sessionId>.json` | `<requirementDir>/<sessionId>.notes.json` |
| 面板 | 「用户要求清单」 | 「主代理总结的清单（不是用户要求）」 |
| 进协议段 | 「## 用户要求清单（还差 N 条没做完）」 | 「## 主代理总结的清单（N 条，这些不是用户要求）」 |

自己那本的标题里就写着「不是用户要求」，正文头一句是「这是我自己梳理出来的判断，不是用户提的要求，别拿它当『用户说过』」。不放这句，两张表长得一样，下一轮读注入的时候没人分得清哪条是用户要的。

**两条不重复**：`add` 先算相似度（字符二元组，`hit / min(len)`，阈值 `0.5`），命中就把新内容用 `；` 接在原条目后面，返回 `{mergedInto: 'req-3'}`，不新开一条。用户补细节最常见，而补细节不该变成两张要清的条目。

**两本都要清到零**才算这一轮能收（`req-148`）：用户那本清到零是活干完了，自己那本清到零是判断都落定了。一条想错的判断留在账上，下一轮会被当成前提继续推——所以 `done` 和 `delete` 在两本上同样适用，只是清自己那本每句都得带 `list="notes"`。

**其他说明例外**（`req-149`）：它们没有「做完」这一档，`action=done` / `action=start` 打上去会返回 `{ok:false, error:'not-a-task'}`——一句「只能离线」不会因为代码写完了就不成立，标成 `done` 只会让下一轮真需要它的时候找不到。它们的出口只有 `action=delete`：过时了，或者当初就写错了。也正因为如此，它们不参与收尾判定，只在文案里提一句「那些不是活，别去动」——算进欠账，模型就只剩撒谎和永远收不了尾两条路。

清法也自动：`autoPurgeRequirements` 那条流水线两本都扫，台账里记 `notes:note-3` 这种带前缀的 id，一眼看得出清的是哪本。

### 开工前先梳理需求

接到用户任务，第一件事是把他的要求写进清单，再建任务、再派活。`requirementGate` 开着（默认）时，本会话还没有过一次成功的 `add` 或 `sync`，`team_task_create` 和 `subagent` / `subagent_fork` 都会被拒一次，错误码 `TEAM_REQUIREMENTS_REQUIRED`，理由里给出下一步：

```
需求清单还是空的，team_task_create 被拒绝。下一步：先用 team_requirement action=sync 把用户从头到尾提的要求写进清单（items 一条一行，已经做完的加 "[x] " 前缀），再回来建任务。任务板记派出去的活，清单记用户说过的要求——先把要求对齐了，任务才建得对。
```

派发那条路的理由结构一样，只是把工具名换成被拒的那个（`subagent` / `subagent_fork`），最后一句换成「清单跟任务板是两件事」。两处都在 `src/guard.js`：`decideSpawn` 里那段是 Gate 1.5，`decideTaskCreate` 里那段在写作用域检查之前。

三条放行条件：`requirementGate` 关掉；本会话已经成功 `add` / `sync` 过一次（写一次就够，之后清空清单也不算没梳理过）；被拒满 `maxBlockedPerTurn` 次后的上限放行照旧生效——一个不知道怎么写清单的模型不该被彻底锁死。`list` / `done` / `reopen` / `delete` 不落这个戳：它们没有写进任何新要求。

这道闸排在串行声明之前。声明 `team_serial_ack` 不是跳过梳理需求的理由，两道闸是两件事。

## 冒烟测试

不装 DSH 也能跑：构造一个假 context 把插件挂上去，用假工具调用驱动真实钩子。命令里的 `工具/` 是仓库里的位置；这几份脚本只在工作区有一份，不进 npm 包。

```bash
node 工具/smoke.mjs            # 三闸门、串行豁免、拦截上限、催收/催删/连续派发/子代理中断/僵死子代理、收据四种由头、轮内复查（每 6 步一次，派过也说，但子代理还在跑时不说）、路由对齐（七条）、派发前检查（十四项）、需求闸门与清单落戳、状态重放、配置归一、台账字段
node 工具/ui-selftest.mjs      # 十列列宽与掉列顺序、十格格式化、sessions 编解码、模型目录、client 与 ui 的一致性
node 工具/client-residue.mjs   # enabled: false 时零槽位、零 <style>；打开时四个座位（图标 / 设置页条目 / 设置页图标 / 顶栏视图）各一个，侧栏座位一个都不注册；文案与 A/B 已删的反向断言；花名册按 createdAt 挡同名串台；running 只认 active；面板八项都走 setOwn
node 工具/verify-injection.mjs # 子代理沿父链找到点过开关的那个会话、同一 ctx 改 reusePolicy 即生效、收据四种由头各有开场句且跟着 live config 装配
node 工具/verify-settings.mjs  # 逐键核对 DEFAULTS / FORM_FIELDS / 服务端消费点三处是否对得上，把只到界面没接线的键单列出来
```

每份管的事：

| 文件 | 测什么 |
|---|---|
| `smoke.mjs` | 钩子层。闸门的六种拒绝码与放行路径、串行声明三闭集、拦截上限、三类提醒、子代理中断两条文案、僵死子代理核对（五条路径）、收据四种由头、轮内复查节奏、路由对齐七条、派发前检查十四项、需求闸门与 `requirement_seeded` 落戳、状态重放、配置归一、台账字段 |
| `ui-selftest.mjs` | 服务端面板。十列的列宽与掉列顺序、十格格式化、`sessions` 编解码、模型目录、`client.js` 与 `ui.js` 的常量一致性 |
| `client-residue.mjs` | 客户端残留。关掉时零槽位零样式；打开时四个座位各注册一个、侧栏座位零注册；已删文案的反向断言；花名册同名串台；`running` 只认 `active` |
| `verify-injection.mjs` | 注入装配。子代理沿父链找到真正点过开关的会话、同一 `ctx` 改 `reusePolicy` 下一次请求即生效、收据四种由头各有开场句且跟 live config 走 |
| `verify-settings.mjs` | 设置键落地。逐键对三处：`DEFAULTS` 有、`FORM_FIELDS` 有、服务端真有消费点。对不上的单列，不混进通过项 |

断言脚本不写死项目目录结构：从自己所在位置向上找带 `package.json`、且 `name` 为
`dsh-team-dispatch` 的那一层当插件根；向上找不到（插件在 `结果/` 下，是子目录不是祖先）
再从上一层的子树扫两层，扫到 `结果/dsh-team-dispatch/`，定位逻辑只此一份。

这几份脚本只有一份，在 `工具/`，不进 npm 包（`files` 里没有 `工具/`）。

每份脚本的终态都是「0 失败」，但具体条数每版都在变（加断言就涨），所以这里不抄数字——
跑一遍看末行。判断标准只有一条：失败为 0。有失败时先读它自己打出来的那条断言名，
再翻验证报告对应章节，那里按版本记了每次失败的原因和修法。

需求闸门落地时 `smoke` 红过一批：老断言在 `subagent` 那一步先撞上
`TEAM_REQUIREMENTS_REQUIRED`，还没走到自己要验的分支；另有一条「注入文本 ≤72 行」
因为清单那几行变长而超限。两处都改在断言侧，不是放宽功能——改法见验证报告里
需求清单那一节。

`工具/` 下另有八个 `.mjs` 同样只在工作区，不进包：

- `prove-injection.mjs`：把插件挂到假 ctx 上，逐项打出注入文本随开关的变化。跟 `verify-injection.mjs` 的分工是前者只打印、后者做断言，所以它不上表。
- `dump-presence.mjs` / `dump-presence2.mjs`：打出六种由头的实际正文。前一份管 `turn`、`settings`、`user`，后一份先走一次 `subagent` 的 `post-execute` 记下「有结果回来了」，才看得到 `reply`，再靠改 `sessions` 里的派发开关触发 `open` / `close`。
- `scan-session.mjs`：从会话文件里翻 team-dispatch 的证据。会话文件是多个 zstd frame 连在一起，`zlib.zstdDecompressSync` 一次只吃一个 frame，所以先按 frame 边界切开再拼回 JSONL。
- `probe-route-align.mjs`：临时探针，用来抓子代理路由对齐那一次真调用。它的断言版本已经搬进 `verify-injection.mjs`，这份留着现场排查。
- `verify-live-config.mjs`：对着一份真实的已安装 profile 读 live config，核对界面改过的值有没有真的落进 `rawConfig`。
- `verify-real.mjs`：核对已安装副本的花名册真落盘与备份 sha256，下面单独说。
- `render-fixtures.mjs`：驱动 `client.js` 导出组件出 HTML 给 playwright 拍照，见本节末尾。

这八份不参与上表那几项的统计：它们要么只打印不断言，要么要真宿主、真 profile 才能跑。

`shoot.py` 也在 `工具/`，不是 JS 测试，不在这张表里：截图目录同样由 `TD_SHOT_DIR` 指定，
没设时取 `工具/` 旁边的 `中间产物/截图`。

`npm pack` 出来的包是 17 份文件：`LICENSE`、`README.md`、`client.js`、`cordis.patch.yml`、
`index.js`、`package.json`、`scripts/` 3 份、`src/` 8 份。

`render-fixtures.mjs` 的截图目录由 `TD_SHOT_DIR` 指定；没设时写 `中间产物/截图`
（目录存在时），否则落到系统临时目录，不往 `node_modules` 里造文件。

`verify-real` 不在表里，也不随仓库发布：它核对的是已安装副本的花名册真落盘与备份 sha256，
路径写死到本机安装目录，所以只有工作区 `工具/` 那一份，包内没有。
本机实跑 15 通过 0 失败。

界面截图不用起第二个 DSH 实例（desktop profile 由 Electron 独占）：
`工具/render-fixtures.mjs` 用极简 react 替身驱动 `client.js` 里真实导出的组件，序列化成 HTML
再交给 playwright 拍照。夹具的字典直接取 `client.js` 导出的那一份、不手抄，所以截图里的文案
不会落后于代码。

## 注入进去的那段话

插件往每次请求的 system prompt 里加一段，`order: 210`，紧跟在其它插件的规则之后。这段是**按会话实时装配的**，不是加载时定死的常量：改完设置，下一次请求就是新的。同一段里这几块随开关出现或消失：

| 开关 | 注入内容 |
|---|---|
| `reusePolicy` | `reuse` → 「## 复用优先」（先 `team_roster` match/list，职责重叠就 `send_message` 唤醒）；`new` → 「## 每次新派」（明说不要去翻花名册找可复用的）。这两段不只是文案：`reuse` 时 `decideSpawn` 会真的拦一次 `TEAM_REUSE_REQUIRED` |
| 恒在 | 「## 连续派发（主动，不等提醒）」：判定结果 → 重新差分剩余活 → 立刻派下一批，三步同一步做完；不派的例外只有依赖链、同一批文件、共用外部状态 |
| `preflightCheck` | 开 → 「## 派发前先回读任务」（派之前用 `team_task_get` 读回目标任务，核四件事，有问题先改）。关掉时这一段整段不出现，不是留个空壳 |
| `resumeInterrupted` | 开 → 「## 子代理中断：先救它」（`send_message` 带上卡在哪、下一步做什么，两次救不回才接手）；关 → 「## 子代理中断：主对话接手」 |
| 恒在（提醒，不进协议段） | 「面板上还挂着「运行中」的子代理 X，宿主报的活动状态已经不是 running 了」：`subagent/end` 没送到时，面板和主对话都会以为队友还在跑。每个 step 用 `subagents.listDescendants()` 核对一次活动状态，对不上就发一条，同一个子代理只发一次；名单读失败不发（把读失败当成「它死了」会误伤活着的队友）。核对出僵死的同时把它从「在跑」表里划掉，否则下一步会拿着一张过期的名单继续问宿主 |
| `followMainModel` | 开 → 「## 模型跟随主对话」（主对话换模型后新派的也跟着换）；关 → 「## 模型不跟随主对话」（按固定模型来）。开的时候不只是这段文字：子代理自己的 `agent/pre-step` 会真去对齐路由，见「子代理换模型：跟随是真的跟随」 |
| `meaningfulSubject` | 开 → 「## 子代理要有名字」（`roster-parse` 这种，不用 `t1`/`t2`/`agent-1`） |
| `litterNudges` / `redispatchNudge` | 关掉哪一个，就在「## 本会话关掉的提醒」里点名说清，不留含糊 |
| `deliverGate` | 开 → 「## 收尾前先看两件事」：子代理在跑可以什么都不做就结束这一轮（它的结果会作为一条新消息进来，别为了等它去调没用的工具凑步数）；清单还有没做完的活才会被顶回来——其他说明不算，它们永远做不完 |
| `maxBlockedPerTurn` | 「## 本会话的上限」写明每轮最多拦几次，以及放行是防死锁、不是许可 |
| `requirementTracking` | 开 → 三段依次注入：「## 用户要求清单（还差 N 条没做完）」（在办的行首是 `[~]`，末尾一句「清单全清空之前，不许说『都做完了』」）、「## 主代理总结的清单」（标题里就写着不是用户要求）、「## 其他说明（不分来源）」（明说没有「做完」这一档，只有过时或写错才删）。关 → 三段都不注入，两个清单文件也不读 |
| `pollGuard` | 开 → 收尾那段会多一句「走的时候别去敲它的门」：子代理还在跑时 `wait_agent` / `list_agents` 被拒，结束这一轮就是等它。收尾段关掉时这条规则自己占一段。关 → 一个字都不提 |
| `requirementGate` | 开 → 「## 开工前先梳理需求」：接到任务先用 `action=sync` 一次写完，写之前建任务和 spawn 都被拒；中途补的和插话带来的用 `action=add`，写过一次不等于之后免检。为了行数预算这段压成了一行，不是多段 |
| `requirementNudge` | 开且清单里还有没清完的 → 再补一段「## 需求清单还有没做完的」：清单是欠账不是参考资料，每轮挑一条能推进的；顺手清清单——做完的标 `done`，想错或过时的用 `action=delete` 删掉；其他说明没有「做完」这一档，标 `done` 会被拒。关 → 这一段不出现 |

子代理继承父会话：一层层往上找到那个真正点过开关的会话，所以父会话关着的时候它派出去的活也关着。父会话自己没有条目时按 `defaultDispatchOn` 起步。

## 快捷面板：默认值和本会话覆盖

设置页里的「派发模式」是**新对话继承的默认值**；快捷面板里的「本会话派发模式」只改当前这个对话，
写进 `sessions` 那列的 per-session 条目，不动共享列。同一个设置两个入口不是重复，是两种生命周期：
默认值管以后，覆盖管现在。改完下一次请求就生效，因为协议段每次装配都重读 `cfgForAgent`。

凡是一个问题只有一个答案的（复用策略 reuse/new、派发模式 A/B），面板里都是**下拉**，不是两行单选。
理由放在代码注释里了：下拉一行就能看清当前选的是什么，两块单选要读完两个标签才知道哪个亮着；
而且 `select` 天生表达不了「两个都选」，单选按钮可以。

剩下的四项是开关，仍是带勾选框的行：自动清理已完成任务、子代理中断后先救它、为子代理开启目标模式、
要求子代理用有意义的名字。它们各自独立，不互斥。

## 注入什么时候发生、为什么你能看见

「为什么我看着还是没注入」这个问题，答案在两条通道上：系统提示词里的一段，和界面上的一条。前者决定模型手里有没有规矩，后者才是你眼睛里的证据。这两条不是一回事，混在一起就觉得插件没干活。

### 一、协议段：每次请求重新装配，改完设置下一次请求就换

协议段挂在 `systemPrompt.section`，名字 `team-dispatch:protocol`，`order: 210`（排在 fast-mode 的 `520` 之前——先读调度规则，再读让它到处派的提速规则）。它的 `text` 不是常量串，是 `(context) => {...}`：宿主每装配一次请求就调一次，函数体里从 `rawConfig` 现算 `cfgForAgent(scope)`，拼 `buildProtocolText(...) + buildDispatchAddendum(...)`（`index.js:430-452`）。

所以「改完设置什么时候生效」的答案是**下一次请求**——不用重启、不用重装、不用重开会话。反过来，把 `text` 写成返回固定字符串的无参函数，就是「设置页存了值、prompt 一个字都不变」，症状是开关像坏的。

### 二、三道闸，决定这一次请求里到底有没有这段话

`text` 被调用时先过三道，任何一道不过就返回空串，装配器把空串当成「没有这一段」整段丢掉，一个 token 都不花：

| 顺序 | 判据 | 位置 | 不过会怎样 |
|---|---|---|---|
| 1 | `dispatchOn(rawConfig, switchKeyOf(scope))` | `index.js:433` | 本会话派发开关关着 → 空串，提示词里这段没有了；但界面上那条收据还在，只是改成说「未注入」 |
| 2 | `live.enabled` | `index.js:435` | 插件总开关关着 → 空串；启动时就关的话连 section 都不注册（`apply()` 直接 return），收据也不发 |
| 3 | 沿 `header.parentSession` 上爬找会话 id | `switchKeyOf`，`index.js:409` | 见下 |

第三道值得单说。子代理自己的 id 在 `sessions` 列里没有条目，直接拿它去问派发开关，读到的永远是 `defaultDispatchOn`——于是「这个会话关着」对所有它派出去的活都是假话。所以 `switchKeyOf(agent) = parentSessionOf(agent) ?? sessionKey(agent)`，一直往上找到那个真正点过开关的会话。**读谁的配置**上爬，**存快照**仍按自己的 id，两件事分开。爬的时候带 `visited` 防环。

### 三、界面上那一条，来自 pre-step 的 notice

系统提示词在界面上不出折叠行——`systemPrompt.section` 加进去的是 prompt 正文，不是一条消息。面板里出现的「上下文注入 · plugin:team-dispatch · …」只认一种东西：`agent/pre-step` 往 `decision.messages` 里 push 的 user 消息，且 `source = { kind: 'plugin:team-dispatch', form: 'notice', summary }`。

### 四、一条收据，四种由头

只在开头说一次是不够的。一段协议讲完，模型走到第七步就容易忘了自己还有团队可用——不是它不听，是那段话在上下文里已经很远了。所以这张收据**每次该说话的时候都再说一遍**，而且由头不同、正文不同：

| 由头 | 什么时候 | 折叠行写的是 | 正文多出来的部分 |
|---|---|---|---|
| `turn` | 这一轮还没说过话 | 调度协议已注入 · 模式 B · 复用优先 · 连续派发 | — |
| `settings` | 配置变了（对比上一次的签名） | 设置变了 · 协议已重装 | 按新配置重算的六项，例如复用策略从「复用优先」变成「每次新开」 |
| `reply` | 本轮的某个子代理回来了结果 | 子代理回报 · 协议已重装 | **继续派发的三步**（见下） |
| `user` | 你插了话（新一轮的第一条不是你插的，走 `turn`） | 你插了话 · 协议已重装 | — |
| `open` / `close` | 派发开关从关到开、或从开到关 | 派发已打开 · 协议已注入 / 派发已关 · 协议不注入 | — |

判定顺序是 `turn`（从没说过）→ `settings`（签名不同）→ `reply`（本轮有回报且这条还没说过）→ `user`（本轮还没说过）。配置签名是这九个值的 JSON：`dispatch`、`mode`、`reusePolicy`、`redispatchNudge`、`resumeInterrupted`、`meaningfulSubject`、`maxBlockedPerTurn`、`autoPurgeCompleted`、`purgeTiming`——所以改任何一个，下一次请求就会多一条「设置变了」。

`reply` 那条是用户要求最具体的：**子代理回来了，收据要催主对话接着派**。只有 `redispatchNudge` 开着时才有这一段，正文是：

> 现在做三件事，同一步做完：①判定这个结果——通过 / 不通过 / 需要补证；②重新差分手里剩下的活：哪些因为这条结果变得可以开工了，哪些还挡着；③立刻派出新一批能并行的（`team_task_create` + `subagent`），别攒着等全部回齐。剩下的事全是同一条依赖链、或者要改同一批文件、或者共用同一个外部状态，才不用再派——说不出属于哪一种，就是该派没派。

这是插件里唯一一处「你关掉了它就真的不再说」的正文。`redispatchNudge` 关掉之后，`reply` 那条收据照样发（你还是看得见子代理回来了），只是不再催你派活。

展开是正文，约 300 字，写当前生效的六项（派发模式、复用策略、连续派发、子代理中断、命名要求、每轮拦截上限）和四条硬门槛（spawn 前先 `team_task_create`、create 带 `write_scopes`、claim 带 `expected_revision`、complete 后 delete）。文案从 `live` 现算，不是常量——它显示的就是这一段真的在说什么。

**这条不看派发开关。** 派发开关关着的时候协议段是空串，收据照样发，只是改成说「调度协议未注入 · 本会话派发关着」并解释三条催办也一并停了。理由很简单：你装了插件就该看得见它到底在不在干活，关掉是信息，不是噪音。所以开关管的是三块催办和协议段本身，管不到这张收据——`presenceNotice(live, mode, dispatch, why)` 的第三个参数才是它，`index.js:257`。

实现上的几条取舍：

- **一轮一条 `turn`，不是每步一条。** 一步常常只是一个工具调用，每步一行会把对话埋掉。判据是 `snap.presenceTurn !== snap.turn`，`presenceTurn` 在 `src/state.js` 的 `emptySnapshot()` 里初始成 `-1`。
- **每个由头各记一个戳，只有自己写自己的。** `settings` 比签名、`reply` 记 `presenceReply`、`user` 记 `presenceUserSig`（用户消息内容的指纹，不是 turn 号——宿主 turn 会卡住，卡住之后靠 turn 判据就再也说不出「你插了话」）。这里踩过一个真坑：最初命中之后无差别写满所有戳，结果首轮那条 `turn` 把 `presenceReply` 也占了，于是「子代理回报」永远被判成「已经说过了」，那条一次都不会出现——**四组断言全绿，功能是死的**。现在只有 `presenceWhy === 'reply'` 时才写 `presenceReply`。
- **`reply` 的判据必须是 `resultTurn === snap.turn`。** 写成 `resultTurn !== undefined` 的话，上一轮那次回报会在本轮每一步都重播一遍。
- **`user` 的判据是消息指纹，不是 `payload.turn`，也不是数 `messages` 里的用户条数。** `pre-step` 收到的 `messages` 是**这一步之前**的那批历史，你刚打进去的那句还没进来——按条数数，插话永远不改变计数，`user` 这条就一次都不会发。真踩过：台账里 `turn` 四条、`reply` 一条，`user` 与 `settings` 各 0 条，而当时连插了六句。现在 `index.js` 读 `payload.turn` 定轮次边界，插话本身靠**消息指纹**判（`userSigOf`，有 `id` 用 `id`，否则按内容算长度 + FNV-1a）——宿主 turn 会卡住，卡住之后靠 turn 就再也说不出「你插了话」。

- **「谁的发言」用白名单，只认 `source` 缺失、`kind` 缺失、`kind: 'user'`。** 原来是黑名单，跳过 `kind` 以 `plugin` 开头的。插件命名空间没有统一前缀：`dsh-ops` 注入的是 `dsh-ops:step-tail`，于是每一条注入都被当成用户发言——台账 321 条收据里 198 条 `reason=user`，用户看到的就是「我明明没插话，它说我插话了」。现在 `isHumanMessage(message)` 一处判定，`userSigOf` 与 `countTurns` 共用，和宿主的 `fromUser` 同口径。
- **排在最后。** 催收、催删、连续派发三类提醒是「欠着的活」，只扫第一行的人必须先看到它们；收据往后放。这不只是排版问题：`工具/smoke.mjs:368` 那版催收断言按 `notices[0]` 取，收据排最前就会被当成催收取走；现在改成按 `source.summary === CODE.LITTER_NUDGE` 精确筛。给这个通道加东西的人得同时看一眼那些断言。
- **`summary` 上限 120 字**（`index.js` 的 `SUMMARY_MAX`，宿主折叠行的截断上限）；六种前缀实测最长 30 字。
- **`kind` 必须是 `plugin:<name>`。** 裸 `kind: 'plugin'` 会被会话格式 v4 的编码器拒掉，报 `SessionFormatError: format v4 message requires a producer-owned source kind`；而且它是在落盘事件时抛的、跑在 `agent/pre-step` 处理器之外，表现是整个 turn 失败。

一句话收口：**看不见不等于没注入**——`section` 在 prompt 里，界面不显示；**看得见的那一行来自 pre-step**，是你的收据。两条都要在，插件才算真的在工作。而收据只在开头发一次，就等于「开头是真的，后面全靠记性」——所以它跟着对话走，该重说的时候重说。

`reply` 由头的那段三步动作是 `afterReply` 拼进去的；它只在 `redispatchNudge !== false` 时出现。装配是 `[opening, body, afterReply, gates].join('')`——`afterReply` 夹在配置正文和四条硬门槛之间，关掉时它是空串，拼完看不出接缝。

## 回滚

```bash
bash scripts/uninstall-local.sh                              # 自动挑最新的 .bak-<stamp>
bash scripts/uninstall-local.sh desktop 20261127-194238       # 或指定时间戳
```

恢复三个 profile 文件 + `pnpm remove`，然后重启 DSH。台账和花名册不会被删——那是发生过的事实，不是安装状态。

## 这一版核过的数字

上面每一个数字都是量出来的，不是抄下来的。改版后按右边这列重跑一遍再动笔——数字错了，读的人就是拿错的规格在验收。

| 数字 | 实测值 | 核对命令（在插件根跑） |
|---|---|---|
| `DEFAULTS` 项数 / 开关表行数 | 32 / 32 | `node -e "import('./src/config.js').then(c=>console.log(Object.keys(c.DEFAULTS).length))"` |
| 设置表单项数（`FORM_FIELDS`） | 27（表单实际渲染 26 个输入框，`maxBlockedPerTurn` 只在 `enforce` 下出现） | 同上，把 `DEFAULTS` 换成 `FORM_FIELDS`，取 `.length` |
| 设置页分组 / 快捷面板可写控件 | 五组（`group.policy` `group.runtime` `group.purge` `group.requirements` `group.files`）/ 8 个（2 下拉 + 6 开关） | `grep -n "'group\." client.js`；`grep -cE "^\s+(item|picker)\('" client.js` |
| 台账列数 | 子智能体十列 / 任务板五列 | `grep -n "COLUMNS = \[" src/ui.js`；`grep -n "const columns = \['id'" client.js` |
| 测试条数 | 每版都变，只要求 0 失败；当前是 smoke / ui-selftest / client-residue / verify-injection / verify-settings 五份全绿 | `for f in smoke ui-selftest client-residue verify-injection verify-settings; do node 工具/$f.mjs \| tail -1; done` |
| npm 包内文件数 | 17 份（`src/` 8 份） | `npm pack --dry-run` |

## 许可

MIT。

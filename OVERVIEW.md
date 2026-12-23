# 会话工作台

版本历史见文末「版本说明」，需要 Paseo 守护进程与客户端 0.22.2 或更高版本（清单要求 `>=0.22.2`，派单 137-B C1 随四机统一 0.22.2 抬升；当前 SDK pin 对齐本机宿主 `0.22.4`：`@getpaseo/client` 与 `@getpaseo/plugin` 精确 `0.22.4`，dependencies/devDependencies 与 lock 一致，宿主编译门禁三方版本按 `0.22.4` 全等；历史记录中的旧版本号保留不改）。桌面端（电脑客户端与浏览器 Web）与移动端通用。

会话工作台把三个会话级能力整合为一个统一跨平台插件：会话目标胶囊、需求清单、聊天批注。其余舰队插件保持独立。本插件替代旧 `chat-annotations`（v0.5.0）与 `requirement-checklist`（v0.4.0），旧数据无损迁移、旧工具名完全兼容。

## 会话目标胶囊

会话处于目标模式时，输入框上方显示极简目标胶囊（图标 Target，宿主 maxWidth:160 单行省略）。R57 主控定稿（随终审集中修复提交到 feat/goal-cadence）：等待重试胶囊把关键时间/动作置前（如「13:56 重试 · 网络超时」「15:20 续跑 · 限额」，非今天带「明天 HH:mm」或「MM-DD HH:mm」并按用户本地零点自动刷新），其他状态显示紧凑状态词（运行中/等待子会话/已暂停/已停/等待用户/续跑中）在前、目标摘要只用剩余宽度；完整原因、绝对本地日期时间与目标全文保留在无障碍标签/宿主提示与展开面板，胶囊省略不丢信息。底层 `decide()` 的完整运行时文案仍按原规则供面板块、无障碍与测试使用。派单 143-B（2026-12-23 状态机定稿）起执行状态只由事实现算：`shared/goal/runtime.ts decide(facts, now)` 按 隐藏→已暂停→状态未知→等待你确认→运行中→未运行·原因（对话中但目标已受阻/已停，绝不误绿）→等待子任务（主机离线/子会话状态未知时注明）→受阻·具体原因→已停·原因→即将继续→状态未知 取首个命中；引擎、胶囊、面板共用同一函数与文案。目标文档只存事实与计数（`paused`、宿主 `agent.turn.after` 的 `lastTurn`、`obstruction`、`continuationCount`、`noProgressCount`、发送前写入的 `continuationIntent`/`continuedTurnIds` 等可选字段），派单 154-B 起旧线上 `loop` 仅在唯一解析入口 `normalizeLegacyGoalDoc` 一次性迁移为这些新事实并删除 loop，旧文档不再丢暂停/停止，新写入不保存旧结论。点开面板为「顶部固定操作区 → 中间可滚动正文 → 底部元信息行」三段结构（派单 79 对齐 Codex 四正交操作 set/pause/resume/clear；派单 106-A 面板只读）：顶部操作区承载执行状态、恢复提示与续跑进度（如「已续跑 2 次」）及暂停·继续/清除两个正交操作按钮，永不被长目标顶出宿主弹层 440px 裁切边界；中间滚动区经 Paseo 官方 `<Markdown>` 组件渲染目标全文（`###` 小标题/`- ` 列表项/`**加粗**` 等极简 Markdown 排版由宿主主题/选区/链接行为承载；派单 91：AI 自启来源与理由、修订历史仅服务端留痕供审计，不在面板展示）；底部单行展示状态 · Provider · 模型。外层容器与正文滚动区保持 Paseo 官方画布弹层双态契约（派单 83 根治）：有 `goal` 时外层与滚动区 `flex: 1, minHeight: 0`、`contentContainerStyle` 仅 `paddingBottom: 4`；`!goal` 时 `flexShrink: 1, minHeight: 0`，底抽屉静态测高不塌陷。

- 修改目标（派单 106-A：面板编辑彻底移除）：目标面板只读——「编辑」按钮与原地编辑态退役，查看/确认清除双态共用同一棵三段骨架与同一个 `ScrollView` 实例（切态零卸载/零重挂载），任何状态零输入框/零保存按钮/零通知开关。后续修改目标直接在对话里让 AI 调整（`session_goal_update`），或经 Command Center「设置会话目标」的全屏 `GoalEditScreen` / `GoalEditor`（固定标题 + 「保存目标」按钮行）：「保存后立即通知会话按新目标执行」开关默认开启；保存经串行事务写入 `agent.metadata["session-workbench-goal"]`（revision+1），开启通知时服务端经官方 `send` 发送权威目标变更消息（唯一 messageId，steer）；保存失败脱敏报错且草稿不丢。派单 100-C SW-1 防丢草稿完整保留：仅按 agentId 键控，远程 revision 更新时未修改草稿静默同步最新正文、未保存草稿保留不丢弃并显示温和提示「目标已被更新，已保留你的当前草稿，保存将覆盖最新正文。」，保存成功后刷新基线并清空提示。服务端 `goalControlRpc` `update`/`complete` 动作保留（协议向后兼容）。
- 暂停/继续（派单 74 → 143-B 改口径）：互斥主控按钮——停下/受阻/未知/对话中但目标已停显示「继续」，运行/等待/即将继续显示「暂停」。暂停是意图事实 `paused:true`，只由用户操作改变；取消全部待发/轮询/确认定时器与续跑意图，会话运行中同步发送暂停通知。暂停期间普通聊天、回合完成、插件重启、宿主状态事件、切换 Provider、重开与切号落定都绝不解除；只有显式「继续」（面板按钮、`/goal resume`）或真实用户回合中 AI 明确要求继续的 `session_goal_update` 才清除。胶囊与面板实时优先显示「已暂停」。
- 受阻/已停与恢复（派单 143-B，取代旧重试/自动恢复）：任何失败（额度已用完 `quota_wait`、网络超时 `network_timeout`、回合/Provider 报错 `turn_failed`、进程退出 `process_exit`、续跑发送失败 `send_failed`、会话报错/关闭 `agent_error`/`agent_closed`）一律停在受阻并显示具体原因，零续跑、零重试、零次数消耗、不探测不按时间或外部迹象恢复；上一回合被中止/续跑次数用尽/连续 3 次自动续跑无进展为已停并显示原因。只有用户点「继续」、真实用户回合中明确要求继续（`session_goal_update` 返回 `restored/userRequested`），或真实用户回合正常结束（清除受阻/无进展/次数上限；不解除手动暂停）才解除对应停止原因；派单 145 起手动停止（`user_stopped`）由真实用户的下一条消息在开始新一轮时即解除——该轮正常结束后续跑、失败转受阻零续跑、再次中止重新记已停，提示文案同步为「直接发消息即可恢复：该轮正常结束后目标继续推进；也可以点「继续」立即恢复。」，手动暂停仍只由「继续」/显式继续解除。仅 `decide` 返回 `resuming + action:"continue"`（上一回合 `completed`、目标未完成、无等待子会话/后台工作）时发送一次续跑：发送前重取实时事实、发送前先写 turnId 幂等键与意图、发送失败不耗次转受阻且不重发、确认窗口超时只转受阻。次数上限含义为无人参与连续自动续跑次数（默认 30），真实用户消息即清零；连续 3 次自动续跑回合无工具调用/需求变化/子会话变化转「已停 · 没有新进展」。
- 远端等待（派单 143-B R52，派单 154-B 补运行中捕获）：观察到 `waitingOn/localWaitingOn` 不全来自本机时记录远端主机候选与 connectedAt；**运行中收到原始快照更新即在去重/去抖前记录**（只读 `paseo.hosts.list()` 落盘，不新增运行期轮询；同内容不重复写），不再只等 idle/closed，且 `turn.before/turn.after` 先等待已启动捕获，故同一回合内“先派远程子会话说 waitingOn 升、随即断线归零、回合正常结束”也保留事实。计数掉 0 后经公开 `paseo.hosts.list()/client()` 复核——记录主机离线、目录/探针失败、刚重连未过稳定期或探针发现本会话子会话仍运行，一律继续等待并如实标注「等待子任务（某主机离线/状态未知）」，不设上限、到期也绝不续跑；无在线候选但已观测到远端为正时落为具名离线/`unconfirmed` 候选，目录恢复后仍须探针确认，不因目录可读直接放行；主机恢复且稳定期后探针确认无运行子会话，才按三条件判定。从未记录远端等待的目标不触碰 hosts 接口，长期离线无关主机不影响续跑；有界轮询仅存在远端等待事实时运行。
- 全账号耗尽（派单 109-B F4 改写）：antigravity 全部账号额度耗尽时守卫 `status()` 返回 `quota_wait`，目标引擎如实落盘阻碍 `quota_wait`（面板「受阻 · 额度已用完」），期间零发送零耗次并保持守卫观察；配额自然恢复（守卫直接 idle、`lastSwitch` 编号不变）不算切号、不自动续跑，保持受阻等用户点「继续」或发消息；只有真实切号落定（守卫空闲且持久编号 `lastSwitch.id` 变化）才按派单 145 清除故障类受阻并至多接力一次。
- 完成目标（派单 79 精简）：面板不再提供「完成」按钮——它与「清除」（原「删除」）功能重复（都停止循环、隐藏胶囊、运行中通知 AI 停止），且 Codex 目标命令只有 set/pause/resume/clear 四个正交操作、没有单独的「完成」命令（Paseo 0.22.1 安装包源码核实）。目标完成由 AI 经 `session_goal_complete` 工具（含未闭需求守卫）或回复中的 `<!-- GOAL_COMPLETE -->` 标记触发；服务端 `complete` RPC 动作保留向后兼容（运行中同步发结束通知，发送失败按「目标已标记完成，但结束通知发送失败」明确报错）。
- 清除目标（派单 79 批注 2 改名，对齐 Codex clear）：危险按钮 + 原地二次确认（「清除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认清除？」，确认按钮「确认清除」/取消「取消清除」）；确认后彻底退出目标模式并取消待发续跑；若会话正在运行，同步发送退出指令（告知 AI 用户已清除目标，若处于 Antigravity `/goal` 循环立即停止并输出 `<!-- GOAL_CANCELLED -->`）。服务端 RPC `action: "delete"` 与历史文档 `status: "deleted"` 保持不变，协议与旧数据向后兼容。
- 清除/完成/取消/归档后胶囊立即隐藏；失败在面板内展示脱敏错误，绝不吞错。
- 目标由 AI 自启时（`origin: "ai"`），胶囊清楚标出「AI 根据你的消息启动」；服务端完整持久化 `origin/rationale/triggerMessageId` 与修订历史（最近 20 条，含来源 AI/用户与变更说明）供审计，目标面板滚动区不再展示来源与理由、修订历史（派单 91，2026-12-20 用户明确精简）；用户设置与旧文档胶囊不标 AI 来源。

目标模式入口（派单 67 单一权威架构，派单 74 对齐 Codex 四子命令）：`/goal` 由客户端斜杠命令 `addSlashCommand("goal")` 在消息发出前全权拦截接管——`/goal <目标内容>` 设置（默认立即通知会话执行）、`/goal pause` 暂停、`/goal resume` 恢复生效目标（含解除手动暂停）、`/goal clear` 或 `/goal cancel` 清除退出、留空打开设置面板；宿主优先级为内置客户端命令 > 插件命令 > Provider 原生命令，底层执行器（Claude/Antigravity/Codex/OMP）的原生目标循环不再劫持。服务端 turn.before/turn.after 的 /goal 识别保留为 CLI（paseo send）与插件离线时的兜底（pause/resume 同语义）。Command Center「设置会话目标」为辅助快捷入口，适用于所有 Provider（派单 106-A 起面板编辑已移除，目标修改直接在对话里让 AI 调整）；AI 自启——AI 理解用户希望以目标模式持续执行时可调用 `session_goal_start`（见下）。新建目标同样透传界面默认勾选的「保存后立即通知会话按新目标执行」开关：勾选时新建发送启动通知、替换已有生效目标发送变更通知（唯一 messageId），关闭则仅保存胶囊；通知发送失败按「目标已保存，但通知发送失败」明确报错。

AI 自启（`session_goal_start(text, rationale)`）：交互式根会话始终注入该工具与简短提示。意图由 AI 判断——不论用户以什么形式表达，AI 充分理解后把目标整理成最合适的正文 `text`（1–8000 字，建议含目标、成功标准、关键约束，不是用户原话摘抄），并用 `rationale`（必填 ≤500 字）一句话说明判断依据供审计。插件用程序守三条确定性边界：只允许交互式根会话（子会话/后台一律拒绝）；已有生效目标时拒绝并提示改用 `session_goal_update`；本回合必须由真实用户消息触发——最新入站消息须是非本插件前缀的 `user_message`，插件自己的续跑/接力消息、其他会话的消息/通知、定时任务触发的回合一律拒绝（宿主 0.22.0 把通知/其他会话消息/定时任务投影为 tool_call 而非 user_message，判定依据经宿主源码与真实时间线样本核实）。任何一条不过或读取失败都返回直白中文拒绝原因且不写入任何数据。通过后沿用 set 事务新建目标（revision 递增），记录 `origin: "ai"`、rationale 与触发消息标识 triggerMessageId；不发送 set 通知（AI 正处回合中），回合结束后由统一 reconcile 照常接管续跑。
启动成功返回会同步告知退出契约（派单 73-A）：后续如需调整可调 `session_goal_update`，全部完成并经实测验证后调 `session_goal_complete` 或输出 `<!-- GOAL_COMPLETE -->` 退出目标模式。

AI 持续更新（`session_goal_update(text, changeNote)`）：交互式根会话始终注入（派单 73-A）、只允许根会话调用；无生效目标时调用确定性拒绝且不写数据。用户提出新要求或补充、AI 在执行中发现关键补充时，AI 把最新完整目标重新整理后覆写（不是追加碎片），changeNote 说明本次变更；每次更新 revision+1 并写入修订历史（最近 20 条，来源 AI/用户，服务端留痕供审计；派单 91 起面板不再展示）。AI 更新绝不向本会话发送目标变更消息（避免自激循环）；用户经 Command Center 全屏编辑屏手动编辑仍按原逻辑默认发送变更通知。提示词约束：不得借更新删掉用户明确提出的要求或降低验收标准，确需取舍时先问用户。

极简 Markdown 排版规范（派单 106-A）：目标正文使用极简 Markdown 排版——`###` 小标题划分核心板块（如目标、关键里程碑、核心约束）、`- ` 短列表项罗列要点、少量 `**加粗**` 突出关键词、板块之间保留空行、每条精炼且最重要内容置顶；不使用宽表格、大段代码块、冗长日志或内部哈希，兼顾桌面弹层与手机抽屉的可读性。该规范以 `shared/goal/prompt.ts` 唯一权威常量 `GOAL_MARKDOWN_FORMAT_RULE` 统一接入启动提示、权威规则更新指引与 `session_goal_start`/`session_goal_update` 工具描述；目标面板查看态经官方 `<Markdown>` 渲染该排版正文。

跨 Provider 持续执行：目标持久化在代理 metadata，切换 Provider 或模型后只要目标仍 active 就继续目标模式。每次打开交互根会话无论是否已有生效目标，始终注入全部 4 个目标工具 `session_goal_start` / `session_goal_update` / `session_goal_complete` / `session_goal_cancel` 与简短提示（派单 73-A：真实宿主仅在进程打开时触发一次 open.before，中途经 /goal、面板、Command Center 或 AI 自启激活的目标也能在同一工具实例上更新/关闭；无生效目标时后三者调用确定性拒绝、零写入，绝不覆盖历史文档）；目标生效时另注入权威规则（胶囊最新目标全文为唯一权威，高于任何历史或 Stop hook 旧文本；未全部实测验证完成前不提前停止；等待子会话/后台工作正常挂起不误判完成）。启动/变更/接力/续跑四条结构化消息全部自包含退出契约（完成/更新/取消的工具与标记），不依赖系统提示注入时机。真实 Provider 切换后短延迟（默认 1500ms）检查会话空闲且无等待工作即接力续跑；回合完成（仅 completed，绝不在用户 Stop 的 canceled 或 failed 时）后通用续跑——派单 67 单轨：任何 Provider（含 antigravity）均由引擎统一接管，废弃原生宽限让出特判，原子递增续跑计数，达到上限（默认 30）自动停止。关闭目标（清除/完成/取消）即清空执行态 loop；resume 仅恢复生效目标，已清除（deleted）/已完成/已取消的历史目标绝不复活。等待判定以真实宿主契约为准：`snapshot.waitingOn/localWaitingOn`（等待远程/本机子会话回调时 status 仍 idle、本机列表查不到远程子会话，waitingOn 才是权威）与 `backgroundWork.count`、labels 子会话列表三重检查，任一有等待即不催促。AI 回复输出 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 自动关闭目标；标记检测先剥离围栏代码块、缩进代码与行内代码，AI 在解释规则或代码示例中引用标记不会误关闭正在进行的目标。所有续跑消息携带唯一 messageId（agentId+action+定长 ref+随机后缀；续跑 ref=revision+续跑序号+turnId sha256 前 8 位短哈希，真实 ACP 回环把上一条 messageId 包装为下一轮 turnId 时绝不递归嵌套膨胀），绝不触发宿主判重冲突；后台 Promise 统一捕获脱敏记录，零 unhandledRejection。

派单 77（R24）需求清单 × 目标联动：回合续跑消息附带本会话未关闭需求的精简索引（与打开会话注入的 `<session-requirements-open>` 同一格式），引导每轮自检并及时关闭已达成 doneWhen 的条目；需求停滞累计与目标续跑共用同一按 agentId 串行事务，续跑索引反映本回合最新停滞轮数。`session_goal_complete` 关闭目标前默认核查未关闭需求：仍有未关需求时 fail-closed 拒绝（零写入、目标保持生效，返回 id/status/title/doneWhen 精简待处理列表），确需带未闭需求关闭时传 `allowOpenRequirements: true` 并附非空 `openRequirementsReason` 才放行（返回留痕摘要）；服务端 `complete` RPC 与 `session_goal_cancel` 不受守卫影响。

离线 /goal 不丢失：插件不在线期间输入的原生 `/goal` 不会被记录。插件启动扫描与会话重开（`agent.open.before` reason resume/create）时，对没有目标文档的交互式根会话回查时间线最后 N 条用户消息（默认 50 可配置，有界分页）：最后一条 `/goal <文本>` 且其后没有完成/取消标记（代码块包裹的不算）就补建目标（来源 user）并按统一 reconcile 恢复；最后一条是 clear/cancel、其后出现完成/取消标记、或会话已有任何目标文档（含已完成/已取消/已删除）一律不动，绝不复活用户删掉的目标。回查失败只记脱敏日志，不阻塞会话打开。

切号重启恢复（2026-12-20 线上实测）：`agy` 本地会话 DB 无独立 `/goal` 持久化表，原生 `/goal` Stop hook 存于进程内存，会随 `antigravity-accounts` 切号（server restart）丢失。因此同 Provider 发生切号重启/会话重开（`agent.open.before` 且目标仍 active、`reason` 为 `resume` 或 `create`）时，引擎立即清空 `nativeGoalProvider`（不再指望 agy 内存 Stop hook），由插件统一接管短延迟空闲接力检查与 `agent.turn.after` 回合续跑；重开后运行中/已有新轮排队/等待子会话或后台工作时同样保守不催促。

## 需求清单（完整继承 requirement-checklist）

交互式根会话自动注入 `requirement_upsert` 与 `requirement_list` 工具（工具名与 cross-host-orchestrator 等提示词 100% 兼容；后台/子会话/非交互不注入，尊重宿主工具策略）。用户陆续提出的需求自动归集、按 R1..Rn 编号合并覆写为最新唯一要求、状态实时流转（pending/in_progress/waiting/done/cancelled），整批校验一次写入，防止长会话遗漏与前后矛盾。

派单 77（R24）精简回显与完成判据：`requirement_upsert` / `requirement_list` 默认返回精简条目（不含全文 detail，根治长会话输出被截断落盘导致 AI 看不到其他未关闭条目），并始终附带确定性 nudges 提醒；`requirement_list` 可传 `includeDetail: true` 取全文、`ids`（最多 50 个）精确拉取指定编号。每条需求可写一句话 `doneWhen` 完成判据（实测达成什么即标 done；upsert 传空串/纯空白清空），提示词明确区分「修改原需求前提 → 更新原 id」与「可独立验收的新阶段 → 单开新条并写清 doneWhen」，不再诱导往旧大条叠罗汉。每次打开交互根会话，确有未关闭需求时在需求规范之后注入 `<session-requirements-open>` 精简索引（默认 ≤12 条，超出附其余 N 条指引）；metadata 损坏按脱敏警告静默降级绝不阻塞打开，工具被禁用时仅注入只读索引不引导调用被禁工具。每回合结束静默累计 in_progress 条目的停滞轮数 staleTurns（封顶 999，不改 revision/updatedAt，无 in_progress 零写入，绝不向会话发消息），upsert 触碰条目即归零；旧 metadata（无 doneWhen/staleTurns）100% 无损兼容。

派单 169（R66，功能分支 `feat/requirement-order`，未发版）：需求清单改按「剩余工作量最小优先」排序并让依赖有代码依据。每项新增可选字段 `size`（small/medium/large，表示剩余量）、`remaining`（还差什么 ≤120 字）、`blockedBy:[{id,evidence}]`（在等谁及具体代码位置/接口/同一处代码文件依据，evidence 必填 ≤200 字）、`userPriority/userPriorityReason`（仅用户明确要求优先并写原话要点）；旧数据无新字段照常读取、不强制迁移，未知字段经 passthrough 保留不丢。程序整批校验 evidence 必填、引用不存在/已关闭/自身拒绝、按整批最终状态检测并拒绝循环等待；被等需求 done/cancelled 后（含 upsert、面板 set_status、clear_closed）自动从等待者移除对应 blockedBy，在 latestNote 记一条 `依赖已解除：`/`依赖部分解除：` 历史，全部解除恢复可推进但不擅改 status。唯一纯排序 `sortRequirements` 用于工具返回/注入索引/面板：可推进在前，被阻塞与等用户在后；可推进按 用户指定优先→剩余量小到大（未填按 medium）→已开始先于未开始→编号。返回 `next:{id,title,remaining}`（排序第一的已开始项，否则第一可推进项）；`requirement_upsert` 只回本次实际改动条目、summary、openIds、next 与最多 3 条可执行提醒——顺序不合理（标较大 in_progress 时列出可推进更小未开始项，要求立即并行或 changeNote 写原因）、依赖已解除可以开工、doneWhen 缺失；取消按轮数停滞提醒与膨胀提醒（staleTurns 仅兼容静默维护不再展示）。未关闭索引按新排序每项一行 `编号 | 标题 | 大小 | 还差：remaining | 等：等待编号/用户/无`，不再输出 doneWhen/latestNote/依据/停滞数，面板展开仍可见 doneWhen。需求工具规范重写压缩并新增立项拆分到可独立上线验收、doneWhen 写具体版本不写“最新版”、依赖先查代码、status 如实（没动手就是 pending）、更小新需求立即并行不叠大需求分支、大需求先设计再拆分、同插件并行开发逐个发版、汇报还剩几项/刚关闭哪项/下一个关闭哪项，总字数 1046→1022 不增。目标续跑逻辑与 choices 零改动（仅继续复用同一索引构造器）。追加一（合并与编批）：每项新增可选 `area`（所属插件/模块，≤80，比较忽略大小写与首尾空格）、`batch`（同一次发版的批次名，≤80）、`mergedInto`（已并入目标编号）；同批只表示一起开发/测试/发版并各自验收关闭，绝不参与排序、不让小项等大项。新增或首次填写 area 且有同 area 未完成项时，upsert 额外返回 `sameArea`（编号/标题/有效 size/remaining/batch，最多 5 条，无同类字段不出现、不是提醒不刷屏）。合并：对 ≤被并入项传 `mergedInto`，目标须存在、未关闭、非自身、未被并入、不成环，且同批由 AI 用目标条目的 `detail`+`doneWhen` 写成合并后完整要求（未更新目标 detail 整批拒绝）；程序只把被并入项存储层写成 `status:"cancelled"`+`mergedInto`（并保留内部恢复位供拆回），原文 detail、doneWhen 与 latestNote 历史原样保留供查询，绝不自动拼接重复正文；`summary.merged` 单列，不计完成也不计取消，胶囊/面板显示“已并入 Rx”。被并入项不可再直接改内容/状态/再并入；清空 `mergedInto`（空串/null）可拆回并恢复原状态，原内容完整。其他开放需求 `blockedBy` 指向被并入项时自动改指目标并保留 evidence；因此指向自身的引用移除并记历史，重复目标引用去重，后续目标关闭仍照常自动解除。`clear_closed` 与面板清理不计也不删除已并入来源。工具规范压缩旧句后纳入合并/编批规则，最终两工具齐备 1046→1045、仅 upsert 869→868、仅 list 273→261 字符均不增加。

输入框上方「需求 · X/Y」胶囊（全完成/全取消/只剩待确认各有口径），点开面板按原生任务轨道几何展示：waiting 待确认醒目、单条手风琴展开进展备注、未完成项手动标记完成/取消、已结束项一键清理（清理到 0 胶囊自动收起）。视图经官方 useAgent 原生响应式读取，宿主广播全端同步，守护进程重启水合后自动恢复，绝不串会话。展开态在进展备注上方克制展示「完成标准：doneWhen」一行（派单 77 R24：让用户看到做到哪一步即关单；旧条目无完成判据不渲染）。派单 169（R66）起面板按同一 `sortRequirements` 顺序显示；**派单 176（R71，取代 R66/R69 的面板元信息展示口径）起需求卡片彻底精简：需求卡片中不向用户展示大中小与「还差：…」，折叠列表只简洁列出有哪些需求——每行只有 [状态图标 + 标题]，标题列唯一子节点是标题 `<Text>`，不渲染大小徽标、剩余量、纯「等待 Rx」、批次或已并入标签，整块元信息行（`hasMeta`）删除；未完成置顶、已结束沉底、两组间分隔线与已关闭项灰化删除线标题保留，桌面宽屏/触屏折叠行高回归原生最小 32/44。** 点击展开后仍按需展示必要详情：`原要求：detail`（仅已并入项）、`已并入 Rx` / `批次：xxx`（如有，历史标签只放进展开详情供核对，沿用 statusWarning/accent 语义色）、`等待 Rx 的依据：evidence`（仅开放阻塞）、`完成标准：doneWhen`（如有）、最新备注，以及未完成条目的「标记完成 / 取消需求」按钮；展开态同样不渲染大小徽标与「还差：…」，关单按钮仍是标题行的兄弟节点绝不嵌套。`size`/`remaining`/`blockedBy`/`batch`/`mergedInto` 仍完整保留在数据结构、`shared/requirements.ts` 的 `requirementSizeOf`/`sortRequirements`、工具 schema 与系统提示词中，仅供 AI 内部排序调度；排序顺序不变（显式 small→medium→large、旧数据默认 `medium`、被阻塞/等用户在中间后段、已关闭 done→cancelled→已并入沉底）。已并入项仍收在已关闭区，无障碍标签仍为 `…，已并入 Rx`（不显示已取消），折叠不展示原文正文，展开才显示原要求并保留原完成标准与历史备注；已结束/已并入行无等待依据与关单按钮。仅只读展示不做拖动，沿用宿主主题令牌与轨道几何，桌面 1280 与 390 宽均不溢出、不增多余留白；`shared/`、`server/`、工具 schema、排序规则、多选卡片与目标胶囊零改动。

无损双键兼容：优先读新键 `session-workbench-requirements`，新键不存在时无缝回退旧键 `requirement-checklist`；首次写入迁至新键，旧键原样保留可安全回滚。极早期 `PASEO_HOME/plugin-settings/requirement-checklist` 文件账本继续一次性无损迁入（已有新/旧键跳过绝不覆盖、损坏隔离、失败幂等重试、旧文件原样保留）。

## 聊天批注（完整继承 chat-annotations）

桌面/浏览器选中聊天文字右键「批注」写问题；原文高亮与图标可改可删；全部待发送批注维护成一个官方汇总附件（`<chat-annotations>` 块）随原输入框发送，正文可留空；发送与发送后清理由 Paseo 完成，手动移除附件同步清空草稿。动态 CommonMark 围栏（按原文最长反引号序列加长）与结束标签中和保证引用内容永远是数据；流式漂移按四级安全回退重定位；聊天窗格联合锚点缺失或无法唯一归属时降级手动引用并经 `web.annotations.diagnostic` 上报结构化诊断（仅原因码/匹配数，不含选区文字）。`Mod+Shift+A` 与 Command Center 可达；操作失败走官方 useToast 桥。

手机端：完成回复下方「批注」入口，流式消息完全跳过；长按选字原生菜单「批注」项。**披露（与旧插件一致的已批准例外）**：原生选区菜单注入依赖少量私有运行时表面（React 内部实例句柄、Fabric 属性接口、宿主 Markdown 选区菜单属性），隔离在单一原生专属文件并带特性检测——缺失/形状不符/注入失败时静默降级，不影响渲染、选区与发送，用户仍可用消息「批注」按钮与手动引用；降级只记一条脱敏警告并经 RPC 上报主机日志。桌面端与其余手机端能力均基于公开插件 API。Command Center「手动添加批注」列出本机在线会话粘贴引用创建。

未发送草稿统一保存在连接主机（`plugin-data/session-workbench` 下按会话隔离的 v2 存储），PC/浏览器/手机经官方订阅 `annotations.state.watch` 实时同步；快照携带 epoch 与单调 seq，重启/乱序不回退旧状态；写入失败不保存并经 `shared/sanitize.ts` 脱敏显示错误。归档保护：`workspace.archive.before` 先警告未发送草稿阻止非强制归档（派单 100-C L-5：底线 `>=0.22.0` 内该钩子必然在位，旧宿主降级分支已移除），用户确认后才由 `agent.archive.after` 清理；启动清扫只清理宿主明确确认归档（archivedAt）会话的草稿，不完整遍历零删除。

草稿无损迁移：新目录尚无草稿而旧 `plugin-data/chat-annotations-mobile`（兼容极早期 `chat-annotations`）存在草稿时，启动自动只读拷贝迁移；严禁删除旧目录，确保可安全回滚；新目录已有数据绝不覆盖。

## 多选卡片（R48 / R62）

会话需要用户从 ≥2 个离散条目中挑选或确认时，AI 调用 `request_user_choices` 弹出可勾选的多选卡片，替代长段文字让用户逐条回复（用户原话「在会话让我确认的时候，应该用多选卡片的形式……不要一下子给我很多文字」）。Antigravity、DSH（`dsh-managed`）与定时任务创建的顶层会话均可用（均走交互根会话 `purpose:"interactive"`、`background:false`、无 `paseo.parent-agent-id`，经 Paseo HTTP MCP 暴露）。工具立即返回不阻塞执行器（不产生原生 permission 请求，天然兼容定时任务）；卡片经时间线 `addTimelineTransformer`/`addTimelineRenderer` 自绘，桌面与手机严格按宿主传入的 `layout.compact` 区分（派单 161 紧凑简洁设计 + 16:50 追加修正）：头部合并为一行（左标题最多两行无装饰图标，右灰色「已选 X/Y」+ >5 条无底色文字按钮「全选/清空」），有 hint 时紧跟间距 2；条目行单行桌面高 32 / 手机高 40、行距 0、多行（带说明或换行标题）上下内边距统一为桌面 6 / 手机 8（相邻条目视觉间隔差 ≤4px）、16px 实心主题勾/灰色描边勾选框与首行居中对齐、已选不铺灰底（桌面悬停/键盘聚焦浅底/焦点框）、长标题自然换行不截断；列表基于实际内容高度与滚动位置判定（桌面最大高度 420 / 手机 360，超出不足 1 行半直接完整显示；仍需滚动且未到底时下沿固定占位显示细分隔线与「下方还有内容」，点击向下滚一屏，滚到底后隐藏且底部按钮不跳动）；底部动作按钮桌面高 30 / 手机高 40，零勾选禁用主按钮并将原因写入无障碍提示（勾选不导致卡片高度跳动），提交中显示「发送中…」且宽度不跳变、防连点；提交 RPC 错误经 `formatDisplayError` 统一脱敏展示。用户提交后会话收到 `<session-workbench-choices submitted>` 结构化消息（cardId/action/selectedIds 独立，确定性 messageId + steer），卡片收成紧凑摘要（「已提交」+「动作 · N 项 · HH:mm」+ 最多 3 行可「展开全部」，零选纯动作仅显示动作名与时间）；刷新/换设备经 `agent.metadata["session-workbench-choices"]` 权威广播仍显示已提交；双端并发首写获胜不重复发消息；发送失败保留已选摘要、红色短句「发送失败」与「重试」（messageId 不变）；过期/归档仅标题+状态+一行说明不列条目。匹配器双形态兼容 Antigravity（`mcp.server==="paseo"`）与 DSH（`name=mcp__paseo__*`），以 `choiceInputKey` 指纹定位权威卡片；提交态经 `useAgent` 响应式读取（不烘焙进 transform 缓存）。所有文案纯文本渲染防注入，UI 令牌取自宿主主题；移动端所有可点元素 ≥40pt、长列表有界滚动不塌陷、支持键盘 Tab/空格操作。v1 不做自由文本输入；TTL 默认 72h（1–168 可调），每会话保留最近 20 张（未提交不淘汰）。

## 共享基础设施

- `shared/sanitize.ts`：全插件唯一日志/错误/显示脱敏限长入口。派单 145 起路径/凭据/邮箱规则全部委托共享 `shared/private-text-redaction.ts`（`sync-gates --apply --repos session-workbench` 按字节同步，三模板 SHA-256 对齐 `fix-144/shared-ready.md`；本文件不再自带路径或凭据正则）。`sanitizeText/sanitizeError` 用于服务端日志、抛错、RPC payload、agent 工具结果与降级公告：路径整段 `[路径已隐藏]`（含主目录、撇号、空格括号、UNC/file:///POSIX）、凭据 `[REDACTED]`、邮箱 `[邮箱已隐藏]`、控制字符折叠、先脱敏后限长 200；`formatDisplayError` 保留 fs 错误码中文映射（分类先于脱敏）与 `操作失败：` 本地化、全角标点边界、cap200、幂等，修复 SW-Z2-01。用户正文/目标全文/需求内容由各自存储原样保留，绝不经上述出口。`paseoGates.sanitizers` 三名称保持母版声明；`failureText` 以 `sanitizerTests` 声明真实降级行为测试。
- `server/metadata-tx.ts`：按 agentId 串行的 MetadataTransactionManager，目标与需求共享，事务内新鲜读、只改本模块键、写回；单次失败不毒化队列。
- 统一入口合并同名钩子（agent.open.before / turn.before / turn.after / archive.after / workspace.archive.before 各注册一次），返回完整幂等清理：全部钩子解除函数（含 workspace.archive.before）纳入 cleanup，重载/停止零泄漏。

## 数据与边界

目标与需求数据存放于官方代理 metadata，随代理存亡，卸载插件不丢数据；批注草稿存放于主机 plugin-data。本插件零运行时依赖（全部 SDK 引用由宿主外部化），不触碰网络配置，不安装/重载其他插件。原始需求档案与测试绑定见 `REQUIREMENTS.md`（遵循 `paseo-island/requirements-spec.md`）。

## 开发与验证

```powershell
npm.cmd run typecheck
npm.cmd run build:check
npm.cmd test
node scripts/check-host-compile.mjs . --managed-install
```

`npm test` 串联：node 原生单测（批注继承套件 + 目标引擎/事务/脱敏/迁移 + 多选卡片契约与服务）、vitest 需求套件、G2 UI 结构门禁（GoalPanel/RequirementPanel/批注胶囊与编辑弹窗）、verify:ui（真实 Chromium 浏览器 E2E + 原生 React 生命周期 + 多选卡片桌面/移动 E2E）。

## 版本说明 / Version notes

### v0.4.1（2026-12-24）

- 派单 180（R71 合并发版 v0.4.1）：在已发布 `v0.4.0`（R57，`744313a`）之上合入需求卡片彻底精简，四机可一次性滚装 R57 + R71；本版用户可见变化仅 R71——需求卡片中不向用户展示大中小与「还差：…」，列表只简洁列出有哪些需求。折叠态每行只剩 [状态图标 + 标题]，`sizeLabel`/`remainingText`/`blockedLabel`/`batchLabel`/`mergedLabel` 与 `hasMeta` 元信息整块删除，标题列唯一子节点为标题 `<Text>`；展开态按需保留原要求（仅已并入）、已并入 Rx / 批次历史标签（如有，只进展开详情，沿用 statusWarning/accent 语义色）、等待 Rx 的依据 evidence（仅开放阻塞）、完成标准、最新备注与未完成项「标记完成 / 取消需求」按钮；展开态同样不显示大小徽标或「还差：…」，关单按钮仍为标题行兄弟节点不嵌套。`size`/`remaining`/`blockedBy`/`batch`/`mergedInto` 仍完整保留在数据结构、`shared/requirements.ts` 排序、工具 schema 与提示词中供 AI 内部排序调度。R57 的 `shared/goal/`、`server/goal/`、`client/goal/`、`client/choices/`、`shared/choices.ts`、`server/choices/` 相对 `744313a` 逐字节一致，共享需求排序/工具 schema/服务端零改动。先红后绿：在旧 v0.3.4 `9657d3e` 上新增 `tests/requirements/r71-card-minimal.test.ts` 前三条与同步后的 `r69-meta-display.test.ts` 合计 8 失败/2 通过、真实结构测试 4 失败/27 通过（均为 R71 断言收到旧的 `小/中/大`、`还差：…`、`批次：`、`已并入`、`等待 Rx` 或两子节点标题列）、真实无头 Chromium 前 45 条既有检查 PASS 后新增 R71 桌面检查在旧 DOM 收到标题列 `2 !== 1` 而失败（红日志 `artifacts/self-check-133/fix-176/red-r71.log` 与前后对比截图 `screenshots/`，均不入 Git）；实现后 R71/R69 单测 10/10、真实结构全文件 31/31、真实浏览器全套 68 checks PASS，旧 `client/structure/browser` 断言按新口径同步，有效断言全部保留并加强。合并 v0.4.0 后联合回归与发版门禁全绿：typecheck、build:check（host=0.22.4 installedSdk=0.22.4，35 client-reachable source files U1/U3/U4/U5a clean）、check-host-compile --managed-install、test:unit 1018/1018、test:vitest 21 files/253 tests、test:ui-structure 4 files/85 tests、verify:ui（真实浏览器 browser 70 checks 同时包含 R57-P1/P2 与 R71 六条修订及两条新增检查；native React lifecycle 37 checks、choices-browser 52 checks、choices-native 13 checks）、check-requirements、check-docs、check-log-sanitize。
- 发版方式与基线：官方 `scripts/release.mjs 0.4.1` 在 `suite-lock.mjs` 互斥锁内经零绕过全部门禁后，将 `package.json`/`package-lock.json`/`paseo-plugin.json` 精确升至 `0.4.1`（清单描述前缀 `v0.4.1`）、将本节晋为 `v0.4.1（当日）`，在单一原子发布树中创建 `Release v0.4.1` 提交与带注释 tag `v0.4.1` 并原子推进 dev/main/tag，随后普通推送 `origin/dev`、`origin/main`、`v0.4.1` 与 `origin/feat/req-card-minimal`。SDK 保持 `@getpaseo/client` 与 `@getpaseo/plugin` 精确 `0.22.4`，`requirements.paseo` 保持 `>=0.22.2`；v0.4.0 的 R57 发布说明原样完整保留于下。发版日志见 `artifacts/self-check-133/fix-176/logs/release-v041.log`（不入 Git）。

### v0.4.0（2026-12-23）

- **R57 单一定时器状态机**：每会话唯一 `AgentRuntime` 内存记录与唯一 `reschedule` 调度入口，纯函数 `nextWakeAt` 统一计算重试计划/待发退避与 10 分钟截止/已受理确认窗/本机子会话稳定窗/closed 稳定窗/远端探测的最早唤醒；reconcile 串行、异常按退避重排不丢唤醒；归档/清除/完成/取消/dispose 淘汰记录（在途发送保留世代号至结束）。拆分 `server/goal/delivery.ts`（发送归属/撤回回滚）与 `remote-probe.ts`（按父标签完整翻页、在途合并）。
- **续跑节奏（设计四点七）**：临时错误 1/2/5/10/30 分钟后稳态每 30 分钟、自首次失败满 24 小时停；限额有重置时间按重置后 60～120 秒、无重置每 30 分钟满 8 天停；不可恢复（登录/密钥/权限/模型不存在/上下文超长）零重试直接停；任意 5 分钟 5 次频繁保护；不限总次数、连续 3 轮无进展停。唯一持久 `retryPlan`，重启/休眠按原 id/at/firstFailureAt 保持。
- **方案 A（2026-12-23 用户卡片 c-1 正式拍板）保守边界**：宿主 0.22.3 取消不回滚已流出的半截 `assistant_message`、也不删 `completed tool_call`，且 running→idle 一律写 `attentionReason:"finished"`，公开接口无法区分“插件离线窗口内正常完成”与“离线窗口内手动取消”。故**彻底废除离线窗口盲猜 finished 的补判自动续跑**（删除 `hasCompletedTurnTerminal` 及凭 finished 合成 `completed/recovered` 的分支）：离线未知回合一律保守停未知，不盲猜、不自动续跑、不自增 noProgressCount、不伪造 completed/recovered，绝不误复活手动取消的会话，等用户重新发话或手动继续。**完整保留确定性重启恢复**：在线已实时落盘 `lastTurn.completed` 整宿主重启后恰好续一次；在线已落盘有效 `retryPlan` 重启后按原 id/at/firstFailureAt 到点续跑。
- **停止/编辑/切换撤回（S1）**：用户停止/暂停/关闭/归档/编辑/切号/切模型/真实用户抢先作废旧意图时，主动撤回仍挂宿主队列的本插件托管消息（仅 `goal-continue:`/`goal-relay:` 前缀，绝不误撤多选卡片 `choices:*`）。
- **R55 防截断胶囊**：可见 label 服从宿主 `ComposerPill maxWidth:160` 单行省略，状态词/关键时间在前；完整原因、绝对本地日期时间与目标全文保留在无障碍标签/tooltip 与面板，窄屏不溢出。
- **SDK 对齐 Paseo 0.22.4**：运行时 `@getpaseo/client` 与 dev `@getpaseo/plugin` 对齐宿主 0.22.4（`requirements.paseo>=0.22.2` 不变）；`shared/goal` 对外契约（状态/停止原因/重试模式）相对上一版零变化，灵动岛据此刷新 provenance。
- **已知宿主/传输边界（诚实告知，非缺陷补丁）**：
  1. **宿主 `cancelAgent` 仅中断活动 run**：在失败重试等待期（`wait-stop`）或授权待发毫秒窗（`stop@pending`）调用原始取消，宿主无活动 run 可中断、不产生取消事件（`not_running`），界面空闲态也无 Stop 按钮；要控制目标请用面板「暂停/编辑/删除」。此为宿主既定边界，不做人为延迟补丁。
  2. **在途派发毫秒窗编辑（`edit@pending`）**：若旧正文在点击编辑前已进入宿主在途派发（`already_dispatching`，跨进程管道传输物理不可撤回），该在途旧回合等价于“运行中编辑”，完成后下一轮续跑严格使用新正文；编辑后插件不再重发旧正文。主控已逐毫秒核查放行，属跨进程在途派发边界，不做人为延迟补丁。

### v0.3.4（2026-12-23）

- 派单 171（R69）需求面板元信息克制展示：去掉无意义占位行——不再渲染「还差：未填写」，未显式设置 `size` 的旧条目不画默认兜底「中」徽标（`requirementSizeOf`/`sortRequirements` 仍按默认 `medium` 排序，工具 schema、共享索引格式与排序算法零改动），已关闭（`done`/`cancelled`，含已并入）条目不再显示剩余大小徽标与「还差：…」，只按需保留有历史意义的「批次：…」「已并入 Rx」等标签；某条没有任何实际要显示的元信息时整行不渲染元信息 `<View>` 容器（连 `marginTop: 2` 都不占，桌面宽屏 32 / 触屏 44 保持原生最小行高）。显式 `size`（含显式 `medium`）与 `remaining.trim()` 非空时照常展示，`等待 Rx`、批次与已并入标签以及展开态等待依据/原要求/完成标准/备注全部保留；仅改 `client/requirements/card.tsx` 展示与测试、文档。先红后绿：旧 v0.3.3 `da7a566` 上新增 `tests/requirements/r69-meta-display.test.ts` 7/7 红、真实结构测试 R69 2/2 红、真实无头 Chromium 新增 R69 检查在旧实现收到旧数据行元信息 `中`+`还差：未填写` 而红；实现后全绿，真实浏览器全套 66 checks PASS，前后对比截图与基线日志在 `artifacts/self-check-133/fix-171/`（不入 Git）。

### v0.3.3（2026-12-23）

- 派单 169（R66）需求清单按剩余工作量排序、依赖须有代码依据、尽量并行：新增可选 `size/remaining/blockedBy/userPriority/userPriorityReason`（旧数据无损、未知字段保留）；唯一 `sortRequirements` 供工具返回/未闭索引/面板共用；整批校验 evidence、引用不存在/已关闭/自身与循环等待；被等需求关闭自动移除 blockedBy 并在 latestNote 记历史、恢复可推进不改 status；`next`（排序第一已开始项否则第一可推进项）；upsert 只回本次改动条目 + summary/openIds/next/最多 3 条可执行提醒（顺序不合理、依赖已解除可以开工、doneWhen 缺失），取消停滞与膨胀提醒，staleTurns 仅兼容读取；提示词新增立项拆分/具体版本/先查代码/如实状态/小需求立即并行/大需求先设计再拆分/同插件并行开发逐个发版/汇报口径，规范 1046→1022 字符；14 项改 1 项返回 7793→1161 字节（-85.1%；追加一增加 summary.merged 后最终 1172 字节、-85.0%）；面板显示大小、还差、等待 Rx 与展开依据，真实无头浏览器桌面与 390 宽零横向溢出。追加一（合并与编批，2026-12-23 20:10）：新增可选 `area/batch/mergedInto`；同 area 未完成项 `sameArea` 提示（≤5，不刷屏）；同一件事/须一起验收合并保留双方原话与全部要求、目标同批写全 detail+doneWhen、原文/判据/历史保留、可拆回原状态；依赖自动改指目标/自指移除记历史；`summary.merged` 单列不计完成取消，已并入项 clearClosed 保留；同 batch 只编批一起开发测试发版各自验收关闭、绝不改变剩余工作量排序；面板显示批次标签与「已并入 Rx」并可展开看原要求，真实无头浏览器桌面/390 零溢出；提示词再压缩后最终 1046→1045（仅 upsert 869→868、仅 list 273→261）仍不增加。目标续跑与 choices 零改动。
### v0.3.2（2026-12-23）

- **本版给用户带来的变化（发版说明）**
  - **新增会话交互式多选卡片（R48 + R62）**：当会话需要从多项条目中挑选或确认（如日报筛选发送、待办勾选、文件列表确认）时，AI 调用 `request_user_choices` 弹出可勾选多选卡片，一键勾选发送，不再用大段编号文字让用户手打 `123456` 回复。支持 Antigravity、DSH（`dsh-managed`）与定时任务顶层会话，不阻塞执行器；提交后跨设备与刷新保持紧凑摘要（最多 3 行可「展开全部」），双端并发首写获胜不重复发消息，发送失败保留已选并可原地重试（确定性 `messageId` 不重复发送），过期或归档明确提示不可提交。
  - **桌面与手机紧凑自适应布局**：按宿主 `layout.compact` 区分桌面（单行 32px、按钮 30px、列表上限 420px）与手机（单行 40px、全部可点热区 ≥40pt、列表上限 360px）；头部合并单行（「已选 X/Y」+ 超阈值无底色「全选/清空」）；16px 实心主题勾/灰色描边勾选框，已选行不铺灰底；多行条目（带说明或换行标题）行距节奏统一；超出不足 1 行半直接完整显示，仍需滚动且未到底时下沿以固定占位显示细分隔线与「下方还有内容」（点击向下滚一屏，到底隐藏且按钮不跳动）；勾选/清空与提交中（「发送中…」）卡片高度与按钮宽度均不跳变；支持键盘 Tab/空格操作，浅/深主题对比度全部达标。
  - **门禁与基础设施同步**：同步共享门禁母版 `scripts/check-docs.mjs`、`scripts/check-host-compile.mjs` 与 `server/local-daemon-connection.ts`，测试页面同步 RN-web 样式展开与真实 Lucide 图标保真。本版独立发布多选卡片，不包含 R57 目标续跑重构与 R50 `waiting-user`，目标模式逻辑与线上 v0.3.1 完全一致。

### v0.3.1（2026-12-23）

- **v0.3.1 修复：通过 Paseo 宿主正常安装或自动更新后可直接启动（家-pc v0.3.0 安装失败）**
  - **给用户的变化**：v0.3.0 开始，工作台启动时需要使用随插件安装的 `@getpaseo/client`，但安装清单漏写了“先安装运行时依赖”这一步，导致家-pc 在宿主里更新 v0.3.0 时编译找不到 `@getpaseo/client/node/lean`，更新失败并继续运行旧版 v0.2.1。v0.3.1 已在清单补上宿主认可的 `npm ci --omit=dev`，由宿主导入新版本时先安装工作台自己的运行依赖再编译启动；不需要手工删除重装，目标正文、需求、批注和旧目标迁移行为均不变。仍支持 Paseo `>=0.22.2`，SDK 对齐 0.22.3。
  - **防复发门禁**：同步新版 `scripts/check-host-compile.mjs`。`--managed-install` 现在严格按真实 Paseo 0.22.3 宿主规则执行：仓库外干净副本中按 `paseo-plugin.json` 的 `build` 逐条原样运行；清单没写 `build` 就什么都不安装；有运行时 `dependencies` 却无安装步骤直接失败；`build` 试图运行仓库内脚本（如账号插件 v0.8.2 的 `node scripts/embed-runtime.mjs`）直接失败；依赖安装参数不同（灵动岛含 `--ignore-scripts`）或无依赖插件照常通过并真实编译。母版自测旧版 0/4→新版 4/4；证据与真实隔离宿主从 v0.2.1 Git 安装再 `paseo plugin update` 升级 v0.3.1 的安装、运行、旧目标迁移记录见 `fix-154/report-154-b.md` 第五阶段（不入 Git）。

### v0.3.0（2026-12-23）

- **本版给用户带来的变化（发版说明）**
  - **目标续跑更可靠，状态与真实情况一致**：目标是否继续，只看宿主报告的上一回合真实结果和当前是否还有任务在等。只有上一回合正常完成、目标仍启用、没有在等本机或远端子任务/后台工作、没有暂停/受阻/次数用尽时，才会自动续跑一次；失败、手动中止、额度用完、发送失败会如实停下等用户处理，不再自动重试、不再靠额度恢复或不明原因抢跑。连续多次没有实际进展时会停下。胶囊和需求面板会明确显示「运行中 / 等待子任务 / 已暂停 / 已受阻 / 已停 / 状态未知」及真实原因，不再把已暂停或已停的目标显示成还在运行。
  - **断线或远端等待时不再误续跑**：本回合运行中派出的远端子任务，即使随后主机断线、宿主等待数暂时归零，甚至主机刚恢复联网但等待数尚未回填，也只会在确认子任务真正结束后继续一次；等多久都不会到期强跑或白白消耗续跑次数。从未派出远端子任务的目标不受无关主机离线影响。灵动岛也同步识别新状态：目标暂停、停止或等待你处理时会正常完成提醒，不再一直占着「运行中」。
  - **自动切号、切换 Provider、切换模型后目标延续**：确实发生账号切换、Provider 或模型变化时，只接续一条包含完整目标的接力消息，目标正文和修订历史不变，也不会在切号过程中抢着发。手动暂停、手动停止、次数用尽或没有进展不会因为切换被错误解除或清零。切号进行中的中止/失败会等切换落定后按真实结果处理，不再误判成用户停止或白耗次数。旧版账号插件不写新切换编号时，不会冒认切号自动接力，会如实停下等用户。
  - **升级后旧目标自动迁移，无需手工重配**：旧版本保存的暂停、手动停止、失败/额度/次数用尽等状态在首次读取时自动转成新版事实并保留正文、修订历史和计数；旧的已暂停目标收到普通消息或切模型仍保持暂停，旧的已停止目标不会因切模型被重启，只有用户明确继续才恢复。旧版因宿主机休眠/退出留下的「代理已关闭/出错」不再当成永久停止理由，也不再让整份目标突然消失：状态无法确认时仍能看到原目标和历史，后续由真实回合结果决定。重复读取不会重复迁移，新版本写回后不再保留旧格式字段。
  - **宿主与 SDK 对齐**：继续支持 Paseo `>=0.22.2`，本版 SDK（`@getpaseo/client`、`@getpaseo/plugin`）精确对齐当前 0.22.3 宿主，升级插件无需重配目标或需求数据。
- 派单 154-B R52 补洞（2026-12-23，仅推 dev 不发版不改版本号）：主控真实断线发现线上旧版在断线中及恢复后 waitingOn 未回升窗口各误续跑；源码+先红测试证实 `server/goal/engine.ts` 仅在 idle/closed 记录远端等待，运行中派出远端子会话后同回合断线使 waitingOn 归零时从未落盘 `remoteWait`。修复：`onAgentUpdate` 入口在任何指纹去重/去抖前对 running/initializing/nextTurnPending 且 `waitingOn>localWaitingOn` 的活跃未暂停目标立即捕获，`reconcileNow` 对运行中权威快照同样记录；复用 `recordAuthoritativeRemoteHosts`/`patchGoal`，仅在事实变化时写入、不排新轮询；`turn.before/turn.after` 等待本会话已启动捕获落盘，保证瞬时升高随即归零不被200ms去抖合并丢失。目录失败/无定位主机落 `unconfirmed`；无在线候选时具名落离线/不可核实候选；`unconfirmed` 目录恢复后实际走稳定期+公开探针，绝不只因 list 可读放行；从未派出远端子会话的目标零 hosts 查询，无关离线主机不阻塞。先红基线 `r52-running-remote-red1.log`：24条中21绿3红（仅新增3条缺口例红，无关离线保护例原绿）；修复后 `r52-running-remote-green1.log` 24/24，全 goal `r52-goal-tests-green1.log` 275/275，`r52-typecheck2.log` 通过。真实隔离双守护进程断线证据见 `fix-154/report-154-b.md` 追加节与 `fix-154\logs\` R52 运行目录。
- 派单 154-B 发版前置 SDK 对齐（2026-12-23，独立提交，仅推 dev 不发版不改版本号）：本机宿主已为 `0.22.3`，`check-host-compile` 要求安装依赖与宿主一致。`package.json` 既有 `@getpaseo/*` 精确升级：runtime `dependencies.@getpaseo/client` `0.22.2→0.22.3`、`devDependencies.@getpaseo/plugin` `0.22.2→0.22.3`；`package-lock.json` 同步 root pins、两包 integrity/resolved 及其传递 `@getpaseo/protocol`/`@getpaseo/relay` `0.22.3`。`paseo-plugin.json` 的 `requirements.paseo` 保持 `>=0.22.2`，版本号/历史记录不动，未改 `scripts/` 母版。`npm run typecheck` PASS；`npm run build:check` PASS（`host=0.22.3 installedSdk=0.22.3 id=session-workbench`，UI contract 30 源文件 U1/U3/U4/U5a clean）。证据 `fix-154/evidence-b/sw-sdk-0223-*.log`。
- 派单 154-B 旧目标文档唯一入口迁移（2026-12-23，基线 dev `a1dbfe8`，仅推 dev 不发版）：旧线上 ≤v0.2.1 把执行结论写在 `goal.loop`，此前重写只做只读换算，导致旧 paused/stopped 在首次新写入被抹掉后误续跑、旧 `agent_closed` 整份文档解析失败而目标消失。现将迁移集中到 `shared/goal/contracts.ts normalizeLegacyGoalDoc`（`goalDocSchema` preprocess，服务端/客户端共用）：`stalled/user_paused→paused:true`，`stalled` 其余有效原因→`obstruction{reason,since}`，旧实时镜像 `agent_closed/agent_error` 丢弃结论保持未知，未知原因安全归 `unknown`，未知/畸形 loop 不拖垮目标，`waiting/resuming` 换算 `lastTurn completed`/`legacy-resuming` 意图，`running/resuming` 次数用尽换算 `max_continuations`；已有新版事实字段时以新字段为准只丢残留 loop，迁移幂等且不改原始对象。`runtime.ts`/`engine.ts` 删除全部分散旧 loop 分支与 `loop:undefined` 写入。旧 paused 普通消息/切模型/Provider/切号均保持暂停零续跑，仅显式继续解除；旧 `user_stopped` 切模型零接力，真实用户新消息开始解除并正常续跑。旧版全部状态×原因夹具来自线上 `24fc9b8` 旧引擎真实落盘，新增 7 条迁移/写入回归；真实隔离宿主升级复测见 `artifacts/self-check-133/fix-154/report-154-b.md`。
- 派单 145-S 脱敏接入（2026-12-23，dispatch-144 接入做法，单独提交）：`node scripts/sync-gates.mjs --apply --repos session-workbench` 同步母版门禁/发布脚本、共享 `shared/private-text-redaction.ts` 与 237 条统一向量夹具；`shared/sanitize.ts` 删除全部本地路径/凭据正则，`sanitizeText/sanitizeError/formatDisplayError` 统一委托 `redactPrivateText`（保留 fs 码中文映射、`操作失败：`前缀、控制字符折叠、占位符 `[路径已隐藏]`/`[邮箱已隐藏]`/`[REDACTED]`、cap200 与幂等）。关闭 SW-Z2-01（撇号路径截断、含空格括号/纯字母尾词残片）与日志门禁 3 个声明项：`sanitizeText`/`sanitizeError` 直接执行组合哨兵 0 泄漏，`failureText` 以 `package.json` `paseoGates.sanitizerTests` 绑定原生选区菜单真实降级出口测试；真实出口回归断言 console 公告与 onDegraded detail 均不含带空格/撇号路径、邮箱、带前缀变量名凭据并保留失败原因。用户正文/目标全文/需求内容经批注/目标/需求三条真实持久化路径验证逐字保留。新增 `tests/shared/redaction-145.test.ts` 并扩充 sanitize/display-funnel/native-selection-menu 测试；向量测试改按母版 per-vector `options` 驱动共享模块并保留 200 字上限/幂等/两处 formatDisplayError 静态锚点。
- 派单 151-S R57 新续跑节奏（2026-12-23，基线 a1dbfe8→变基最新 origin/dev 489b92c（含 0e1d7b4 运行中远端等待），仅推 feat/goal-cadence 不发版）：新增纯规则源 `shared/goal/cadence.ts`（失败分诊 transient/quota/unrecoverable；真实 Claude/SDK 额度文案与时区重置解析、用量窗口第二来源；临时失败1/2/5/10/30分钟后稳态30分钟、24小时止；限额已有重置时间约1分钟后错峰、未知每30分钟、8天止；5分钟5次频率保护与近5条记录）。新文档不再写 `maxContinuations`，新引擎不设总次数上限；旧 `loop` 迁移完全沿用主仓 dev 154-B 的 `normalizeLegacyGoalDoc` 不改，迁移产生的旧 `max_continuations` 只读终态仍如实显示但不再扩展新计划。新增持久 `retryPlan/failureStreak/recentContinuations` 与 `continuationIntent.messageId`；引擎 `waiting_retry` 自动唤醒、事务内唯一计划授权、成功清零、切号/暂停/归档/新回合作废、失败惰性重分类；追加修复自动续跑刚受理尚未开始时真实用户抢先发消息的归属竞态——按实际发送 `messageId` 对照入站身份判真实用户，不再靠 `awaitingAutoTurn` 猜，真实新回合清零计数/频率/旧失败串并作废待确认自动意图。面板只显示「已续跑 N 次」，提示/续跑头部无 /30；Web 390 宽锚定面板修正不越界。追加复测与 0e1d7b4 交互：完整保留其运行中远端捕获/确认方法；存在未解除远端等待（含宿主 error 镜像、断线未确认）或本机等待时，reconcile 与发送授权二次闸门只保留原计划、不挂重试定时器不消费，等待解除后按原 at/id 到期恰续跑一次（R57-W1..W3 红3→绿3，dev remote-wait 24 条全保留通过）。先红后绿与真实验证见 `artifacts/self-check-133/fix-151/report-151-s.md`。- 派单 145-S（2026-12-23，目标延续收尾，基线 dev `fd38ab5`，仅推 dev 不改版本号）：① 手动停止由真实用户下一条消息解除——`onTurnBefore` 对真实用户回合开始即清除 `user_stopped`，`onTurnAfter` 真实用户回合 `completed` 清除受阻/无进展/上限并走正常续跑（含目标全文），失败转受阻、再次中止重新记已停；自主续跑/子会话通知/其他会话消息/定时任务/无入站均不算用户操作；`GOAL_STOP_REASON_HINT.user_stopped` 改为「直接发消息即可恢复：该轮正常结束后目标继续推进；也可以点「继续」立即恢复。」。② 切号事实持久编号：`switch-guard.json` 可选 `lastSwitch:{id,at}`，`SwitchGuard.lastSwitch()` 只读持久编号（缺省/旧写入器/非法 fail-open 为 null，非 antigravity 不读，不随心跳/PID 丢失）；`GoalDoc.lastSwitchId` 首次只记基线，编号变化且守卫空闲才算一次真实切号（清故障受阻、每次至多一条 `goal-relay`、计入次数），守卫忙零发送且不写基线，重启后补判，快速多次按最终编号一次；删除内存 `settledSwitch`/`guardLastStatus`；旧版账号插件无字段时仅 `switching→idle` 不识别切号、不接力，未确认的切换中断还原为真实回合结果停在受阻/已停等用户；`quota_wait` 直接恢复且编号不变不算切换；暂停/次数上限/无进展/手动停止不被切号解除。真实 0.22.2 隔离宿主联调发现并修复一处钩子时序竞态：`turn.before` 到达时实时快照可能仍是 idle，真实用户回合开始除清 `user_stopped` 外同步清空旧 `lastTurn`，防止同次 reconcile 从旧 `canceled/failed` 把已解除的停止原因重新推导落盘（新增 `派单145-A7` 回归）。新增/改写测试见 `REQUIREMENTS.md` REQ-02/03/17/23，真实 0.22.2 隔离宿主实测与门禁证据见 `artifacts/self-check-133/fix-145/`（不入 Git）。
- 派单 146-S S-1 缺陷修复（2026-12-23，仅逻辑/测试/文档，后于 145-S 两个提交）：首次见到守卫 `lastSwitch` 且目标尚无 `lastSwitchId` 时不再一律只记基线；`lastSwitch.at` 不早于 `max(lastTurn.at, obstruction.since)`（存在者较晚）则判定为安装新版/守卫重建后的首次真实切号，写编号并 `applySwitchFact`（清故障受阻、至多接力一次）；更早或两者皆无才是历史编号只记基线。暂停/手动停止/上限/无进展既有规则不变。`r56-switch-continuation.test.ts` 新增 S1-①..⑥，先红 r56 4 失败/16 通过，后绿 20/20；另在真实 antigravity-accounts `SwitchEngine`+`SwitchGuardWriter`（假账号后端）上复现①运行中首次切号、②额度失败受阻后首次切号：旧 HEAD 源码两例均漏接力（红），修复后两例均写编号、清阻碍、恰好一条 `goal-relay` 含目标全文（绿），证据 `artifacts/self-check-133/fix-146/`（不入 Git）。
- 派单 147-S 启动自举 + 切号常驻观察（2026-12-23，B-1/B-2 根治）：新增内部 `session-workbench.goal.wake`（只 bind 上下文，返回是否已绑定）；`index.server.ts` 贡献完成后异步以官方 `@getpaseo/client` 0.22.2 lean client + `sync-gates` 同步的共享 `server/local-daemon-connection.ts` 回连本机 daemon 仅调用该 RPC。连接绝不发消息/读写会话/订阅；hook/RPC 先 bind 即 abort 在途自举；失败按 0.5/1/2/5/10 秒后退避、每30秒重试，仅首次和每第10次失败脱敏日志；dispose 清定时器/abort/等待 settle；`bind` 的观察与启动扫描失败同样有界重试。`GoalEngine` 绑定后只维护一份全局 `SwitchGuard.observe`：出现可见 antigravity 目标才目录监听+轮询，`lastSwitch.id` 变化或忙→空闲去抖落定时对全部此类目标单飞 reconcile；暂停仍记录 lastSwitchId 不接力，目标关闭/归档/删除/引擎 dispose 即释放。per-agent `watchAgent/unwatchAgent` 旧接口及分支已删除，测试断言全部迁移到 `observe`（只保留一套机制）。新增 `r147-bootstrap-observer.test.ts` 5 条覆盖退避/日志节流/取消/hook 抢绑/dispose；真实隔离宿主机 E8 全部场景重跑且 ⑤b 原红例转绿，证据 `artifacts/self-check-133/fix-146/report-147-s.md`（不入 Git）。
- 派单 150-S 宿主实时状态≠停止原因（2026-12-23，设计四点六）：`closed` 与 `idle` 同判定且续跑前稳定 10 秒（`GOAL_CLOSED_STABLE_MS`），到期重新读取仍 closed/未归档/条件成立才发送；`error` 有切换资格或用户继续时按 idle 判定，无资格只现场显示受阻不落盘；`agent_closed` 枚举/文案删除，旧文档 `agent_closed/agent_error` 解析兼容丢弃重判；`writeObstruction` 改为事务内 fresh 事实（lastTurn/switchRelay/resumeRequestedAt）与判定时一致且无已落盘阻碍才写；发送前最终检查未归档、已归档零发送不取消归档；回合开始即清旧 `lastTurn`，中途被杀重启不沿用 completed。REQ-02 增 150 注并绑定 150-A~E；真实隔离 0.22.2 宿主 e1/e2 success+fail/e3/e5/e6 全绿，证据 `fix-150/report-150-s.md`（不入 Git）。
- 派单 151-S R57 独立终审集中修复（2026-12-23，与胶囊定稿同提交 feat/goal-cadence，不合 dev 不发版）：**执行事实单一清理入口**（set/update/updateVerified/resume/手动停止/真实用户抢先/关闭/归档共用 `clearExecutionFacts`+`scrubExecution`，显式参数决定保留项，取消定时器）；**等待与宿主状态解耦**（decide 是唯一判定，等待事实优先于到期计划，running 不发送；idle/closed/error 均复核本机子会话与远端探针，未解除只保留 2s 有界轮询）；**发送结果未知不冒充失败**（真实 0.22.3 MessageReceipts 按 messageId 去重，时间线/队列可查；意图身份全链路统一 messageId，进入「核对中」verifying，查询失败继续核对，仅权威确认 absent 且空闲稳定满窗才同编号重发）；**错误分诊与周限额解析**（结构化码优先、真实 DSH/agy/Claude 文案表驱动、sign in to increase quota 属限额、星期全称/缩写/可选 at 按 IANA 时区与 DST 取下一次）；**退役旧总次数上限**（唯一迁移不再产生 max 阻碍/停止，灵动岛终止集合去 max，旧 running 不猜，只有确实正常结束且未归档无等待的旧目标才在限频内续跑）；**时钟回拨保护**（未来记录仍占 5 分钟窗口名额，最终重试定时器到点收敛回拨后的墙钟，不连发不无限推迟）。验证证据见 `artifacts/self-check-133/fix-151/evidence-r57-blockers/`。
- 派单 143-B 并入 R56（2026-12-23 用户新增，设计四点五节）：切号/切换 Provider/切换模型后目标必须延续。`contracts.ts` 增 `switchRelay` 与 `lastTurn.interruptedBySwitch`；`decide` 在无暂停/阻碍/等待/运行时对切换授予的接力资格返回 `resuming/continue`；引擎以守卫 `switching→落定` 或会话 provider/model 与 `lastActive*` 基线差异识别真实切换（模型切换不重开也由 `agent_update` 识别），切号期间 canceled/failed 记切换中断不落 `user_stopped`/受阻，落定只清故障类受阻（额度/网络/报错/发送失败/未送达等），不清手动暂停/用户停止/次数上限/无进展且不清零计数；空闲发送恰好一条含目标全文的 `goal-relay`，幂等键为 `switch:<切换id>:<turnId>`，不被切换前同 turnId 已续跑阻挡，计入 `continuationCount`，反复切换受上限约束，切换后再次失败转受阻等下一次真实切换/用户；守卫 quota_wait 直接恢复不算切换。宿主 0.22.2 核实运行中切 Provider 与手动 Stop 共用 `session.interrupt()`、canceled reason 相同且事件先后不能可靠区分，故不以时间间隔猜测、不事后覆盖一般 user_stopped，该边界见 `fix-143b/r56-host-cancel-evidence.md` 与报告。新增 `tests/goal/r56-switch-continuation.test.ts`（先红 10 失败/1 通过，后绿 11/11），REQ-02/REQ-23 同步 R56 注与绑定，旧冲突用例按新契约改写。
- 派单 143-B（2026-12-23，R52 + R55 目标模式状态机，基线 dev `73e26dd`，仅推 dev 不发版不改版本号）：`shared/goal/runtime.ts` 以纯函数 `decide(facts, now)` 取代 `deriveGoalRuntime`；`shared/goal/contracts.ts` 增可选事实/计数字段（旧文档无损、不再写 `loop` 结论）；`server/goal/engine.ts` 重写为只记录宿主事实并仅经 `decide` 发送续跑，退役有界重试/额度恢复自动续跑/异常自动接力，错误分类受阻零重试零耗次，连续无进展 3 次转已停，`session_goal_update` 真实用户回合恢复并清零、自主更新不清零；远端等待改为事实记录+有界轮询，断线/探针失败/长期离线继续等待无到期续跑，重连稳定期后探针确认才可能续跑。同步重写 `REQUIREMENTS.md` REQ-02/03/17/19/23 与测试绑定（新增 `tests/goal/state-machine.test.ts`、`tests/goal/r37-engine-state.test.ts` 等），新增/改写测试与门禁证据见 `artifacts/self-check-133/fix-143b/`。
- 派单 139 补充（三仓统一路径脱敏验收，仅推 dev 不发版）：20 条合成验收样例入仓作夹具，逐条断言不得含私有路径片段、保留指引正文、幂等，并加长前缀使路径跨越截断边界验证先脱敏后截断。按规则把全角标点（，。；：！？、）设为显示漏斗的路径硬边界——路径后的中文指引（如「，请检查权限后重试」）不再被吞；正文/日志脱敏契约不变。
- 派单 139 扩展（错误/告警显示统一漏斗，仅推 dev 不发版、不改版本号、不打 tag）：新增显示专用漏斗 `formatDisplayError`（语义与文件打开/远程工作区插件一致：Node fs 错误码给中文、绝对路径脱敏含无引号跨空格延伸、凭据脱敏、未识别英文加「操作失败：」中文说明、先脱敏后限长、幂等）。批注/目标/需求面板与 web 错误提示的全部显示出口统一经此漏斗；**显示与正文分离**——日志、抛错正文、发给智能体/持久化的 payload 仍走原 `sanitizeText/sanitizeError`，用户批注/目标/需求正文里的功能性路径不被改写。新增 wiring 锁：未来新增显示出口绕过漏斗即测试变红。真实无头浏览器桌面与 390 宽零路径像素断言。
- 派单 137-B（R46 集中根治，audit-136-z2 立项，仅推 dev 不发版）：① SW-R46-01 必修——暂停/停机态异步窗竞态根治：`writeLoop` 与续跑增量 tx 新鲜读复查 `user_paused/user_stopped/max_continuations` 停机终态（正常在途 reconcile 绝不覆写），`sendGoal` 前增加新鲜读守卫，彻底消除 `hasActiveWork`/`getOpenRequirements` 异步窗内被暂停/Stop 后仍覆写停机态、照发续跑、递增计数的竞态；显式 resume/open.before 切号恢复路径保留。② SW-R46-04——`shared/sanitize.ts` JSON 引号键短秘密脱敏（与母版 S9 同口径）。③ SW-R46-07——`tests/host-theme.mjs` effectiveBg 沿祖先链完整 alpha 合成至不透明层/文档根主题底色，消除白底假定。④ SW-R46-03/05/06——默认证据目录收回 tmpdir、native-ui 移植 SW-01 有界收尾、browser catch 诊断保护。⑤ C1——manifest `requirements.paseo` 抬升 `>=0.22.2`。返工 R1（主控验收）：守卫+写 resuming 合并同事务消除双事务 TOCTOU、发送前终检、`writeLoop` 返回布尔使 stallAndRetry/confirm 定时器按写入结果 gating，停机后零泄漏。先红后绿与全门禁证据见 `artifacts/self-check-133/fix-137b/`（不入 Git）。
- 派单 134-C（SW-01，audit-133-g1 立项，仅推 dev 不发版）：browser E2E 收尾健壮化——`tests/browser.mjs` finally 中裸 `browser.close()`/`server.close()` 拆为带 5s 有限超时与 try/catch 的故障隔离收尾（先 browser.close，再 server.closeAllConnections?.()+server.close；close 拒绝/超时强杀残留浏览器进程保证确定性退出），失败仅记脱敏诊断（home 前缀归一为 `~` 后经统一 sanitizeError 漏斗限长）。收尾瞬时竞态不再把主结果（现 57/57 PASS）翻成非确定 exit 1，也绝不吞掉主流程自身抛出的失败。属测试资产健壮性改动（不适用生产红基线），生产代码零改动；改后连续 3 次 `node tests/browser.mjs` 均全 PASS 且 exit=0（135-B/137-B 后计数 57/57）。证据见 `artifacts/self-check-133/fix-134c-ag-dsh-sw/`（不入 Git）。

### v0.2.1（2026-12-21）

- 派单 125-Fix-Z101：同步共享母版脱敏门禁 `check-log-sanitize.mjs` 的 `console.*` 全覆盖（consoleRe 扩展至 log/warn/error/info/debug/dir/trace/table，并覆盖 `process.stdout/stderr.write` 全部生产日志出口）；本仓仅同步该门禁脚本，运行时代码零改动。
- 派单 120-B（SW-01..06）：切号守卫三态（idle/switching/quota_wait）实时跃迁（switching↔quota_wait 立即触发并保留 watcher、busy→idle 去抖后落定注销）；停机终态（user_paused/user_stopped/max_continuations）统一豁免绝不覆写，quota_wait 期间诚实写 stalled/quota_wait 并持续 watch；已关闭目标禁复活（goalVisible 归一 + control(update) 拒绝）与忠实 clearGoal 替身；SDK 精确 pin `0.22.2`（`requirements.paseo` 保持 `>=0.22.0`）；closeVerified 末尾解除切号守卫监听，卸载/停机后延迟返回的订阅立即释放。

### v0.2.0（2026-12-21）

- 派单 109-B（F4 根治 + F2 契约锁死，基线 dev `02ced87e` / v0.1.12，仅推 dev 不发版）：全账号耗尽等待诚实展示——切号守卫读取器解析写侧新增可选布尔 `quotaWaiting`（非布尔 fail-open、缺省兼容旧写入器），新增三态权威 `status`（idle/switching/quota_wait）；目标引擎总闸在 `quota_wait`（全耗尽 wait + 闸门开 + 已确认待续跑，5min 心跳 TTL）期间诚实写 `stalled/quota_wait`，面板直白中文「所有账号额度已用尽，等待账号额度恢复后自动续跑」，消除写侧 30s 心跳 < 90s resume-only TTL 导致的永久假黄「接力中」；零发送零耗次、终态（user_stopped/max_continuations/user_paused）绝不覆写，账号恢复切号落定后 switch-settled 按需恰好续跑一次。`goalStopReasonSchema` 新增 `quota_wait`（loop 4 态不变，与灵动岛 reporter 天然兼容），`deriveGoalRuntime` 实时 error 时保留 quota_wait 原因不被 agent_error 盖掉。F2 跨插件契约锁死：续跑/接力消息双行头部精确匹配 antigravity-accounts 文本兜底判别正则（prompt.test.ts 锁定，防改文案漂移）。先红后绿证据 `artifacts/wave6/fix-109b/red-baseline.txt`（不入 Git）；R36/R37 既有行为零回归。
- 派单 107-C（R37，基线 dev `42514c88` / v0.1.12，仅推 dev 不发版）：切号期间禁止目标续跑打扰切号，落定后按需续跑。新增 `server/goal/switch-guard.ts` 守卫读取器（零三方运行依赖）：读取 antigravity-accounts 原子发布的 `plugin-data/antigravity-accounts/switch-guard.json`，fail-open 铁律（文件缺失/损坏/写入进程 PID 已死/心跳陈旧一律放行，绝不锁死目标模式），仅 antigravity 系 provider 受约束；目标引擎在真实切号期间（draining/switching/reloading/resuming、关闸未放行、切号插件待续跑名单）暂缓一切合成续跑/接力/重试——canceled 不误判用户停止、闸门错误不消耗重试次数、open.before 不排 1500ms 接力定时器（4 个目标工具与规则照常注入）；守卫监听仅在有暂缓会话时启动（fs.watch + 有界 1500ms 轮询兜底），busy→idle 经 350ms 去抖二次确认后汇入 switch-settled 重判：已被切号插件自动续跑/等待子任务/已暂停/已停止/达上限零发送，确实空闲才恰好续跑一条；pause/archive/close/dispose 释放全部监听。切号权威侧守卫文件发布与合成 goal-continue/goal-relay 补发过滤由 antigravity-accounts 同派单承接。R36 官方 Markdown 查看态与 R34 软额度出错态行为零回归；证据见 `artifacts/wave5/r37-switch-goal/`。
- 派单 106-A（R36，用户确认；基线 dev `b6035110` / v0.1.12，仅推 dev 不发版）：① 目标面板查看态改经 Paseo 官方 `<Markdown>` 组件渲染 `goal.text`（`MarkdownProps = { children: string }`），`###` 小标题/`- ` 列表项/`**加粗**` 块级排版由宿主主题/选区/链接行为承载；② 彻底移除面板「编辑」按钮与原地编辑态（`mode` 仅查看/确认清除），顶部仅保留暂停/继续与清除，后续修改目标直接在对话里让 AI 调整或经 Command Center 全屏编辑屏；③ 双态测高契约完整保留（有 goal `flex:1/minHeight:0`、`contentContainerStyle` 仅 `paddingBottom:4`；!goal `flexShrink:1/minHeight:0`）；④ Command Center `GoalEditScreen`/`GoalEditor`/`useGoalEditorState`（含 SW-1 baseText 防丢草稿）与服务端 `goalControlRpc` `update`/`complete` 动作零回归；⑤ `shared/goal/prompt.ts` 唯一权威常量 `GOAL_MARKDOWN_FORMAT_RULE` 统一接入启动提示、权威规则 6 更新指引与 `session_goal_start`/`session_goal_update` 工具描述（极简 Markdown 排版，零裸 /goal）。测试先红后绿（未改生产源码基线：单测 3 红、结构 7 红、browser G1 红、native N1 红），面板编辑边界用例迁移至全屏编辑屏，新增块级 Markdown 替身（浏览器/原生共用，纯文本逐字保真）并完整保留 chat-annotations 私有选区 attach 钩子；证据见 `artifacts/wave5/r36-sw/`。

### v0.1.12（2026-12-20）

- 派单 100-C（R31，audit-98-g2 立项根治 + L-5 旧宿主兼容精简，仅推 dev 不发版）：① SW-1 全屏目标编辑屏防丢草稿——`GoalEditScreen` 仅按 agentId 键控（移除 revision remount 键），远程 revision 更新时未修改草稿静默同步、未保存草稿保留并温和提示「目标已被更新，已保留你的当前草稿，保存将覆盖最新正文。」，保存成功刷新基线清空提示；面板原地编辑三态骨架零回归。② SW-2 Web 批注高亮 `renderMarks` 每帧每 pane 只建一次 messageId→元素索引，批注循环 O(1) 查表（O(消息+批注)），锚点/rowId/排除列表语义不变。③ L-5 宿主底线 `>=0.21.5` → `>=0.22.0`（四机统一 0.22.1），移除三处 <0.22.0 旧宿主降级分支（统一入口 workspace.archive.before try/catch、客户端 addSlashCommand 缺失守卫、批注独立注册包装器同类 try/catch），对应单测改为 fail-fast 契约；旧持久化数据兼容零改动。先红后绿与全门禁证据见 artifacts/optimize-check-97/fix-100c-sw-ag-dsh/。
- 派单 94（R4-B-01 + 同类批注草稿段陈旧措辞，纯文档现时态摘要同步，零运行时/测试改动，按选项 B 仅推 dev 不空发版）：「会话目标胶囊」摘要段对齐派单 83 双态测高契约（有 goal 外层与滚动区 `flex: 1, minHeight: 0` 弹性可滚到底、`!goal` `flexShrink: 1, minHeight: 0` 绝不塌陷）与派单 86 原地就地编辑（三态同一 `ScrollView`、顶部「保存/取消/保存后通知」、无内部标题、底部元信息原位、全屏 `GoalEditScreen`/`GoalEditor` 独立保留）；批注草稿段「原样显示错误」更正为经 `shared/sanitize.ts` 脱敏显示（对齐 R2-G5-03 客户端错误出口统一 `sanitizeError`）。历史版本说明原文不动。

### v0.1.11（2026-12-20）

派单 91（R30，用户明确精简目标面板查看态；基线 dev `44facc4` / v0.1.10，仅推 dev 不发版）：

- 目标面板滚动区（查看态）仅展示目标正文 `goal.text`，移除「目标来源（AI 根据你的消息启动 · 理由）」与「修订历史（最近 N 条）」渲染块；服务端持久化契约零改动，`agent.metadata["session-workbench-goal"]` 仍完整记录 `origin/rationale/triggerMessageId/history`（最近 20 条）供审计，胶囊「AI 根据你的消息启动」提示保留，顶部固定区/原地编辑态/底部元信息/双态测高契约原位不动。
- 测试先红后绿：REQ-18/REQ-20 结构测试改为反向锁定（origin ai + rationale + 多条 history 齐全时滚动区仅 goal.text，整个面板零渲染来源/理由/修订历史/changeNote/历史正文）；browser G8 / native N13/N14 底部哨兵移至 8000 字正文末尾（DOM Range 量取哨兵字形矩形，滚到底严格落在可见边界内），G4/N2 增补保存后新正文恰现一次、仅存于 history 的旧正文零渲染、metadata history 忠实递增断言（G14/G15/R6、N17/N18/N19 替身契约回归不变）。旧 44facc4 未改 goal-panel.tsx 上红基线实测在案（结构 2 红、browser G4 红、native N2 红）。
- 全套门禁全绿：typecheck 0 错、单测 300/300、vitest 196/196、UI 结构 70/70、verify:ui 5 连跑 0 失败（browser 52 / native 33）、build:check、check-host-compile --managed-install、check-requirements/check-docs/check-log-sanitize 全 PASS；`git diff 44facc4 -- server/ shared/ index.server.ts` 为空。证据见 `artifacts/goal-zero/fix-91/`。

派单 89-B（R3-G4-01 根治，仅测试替身与文档，零生产运行时代码改动；基线 dev `2c153ca` / v0.1.10，仅推 dev 不发版）：

- 测试替身保真根治：`tests/browser-host.jsx`（`hostGoalRpc`/`hostRequirementRpc`）与 `tests/native-ui.mjs`（`nativeGoalRpc`/`nativeRequirementRpc`）严格对齐真实服务端契约——① `set` 替换目标（含非生效文档作 base）显式重置 `continuationCount:0`/`lastContinuedTurnId:null`/`nativeGoalProvider:null`/`loop:undefined`/`origin:"user"`/`rationale`/`triggerMessageId`/`history:undefined`，保留 `createdAt` 与 `revision+1`（`engine.ts:517-557`）；② `update` 修订历史末条写**新正文**、`changeNote` trim 空值回退「用户手动编辑目标」、复活非生效文档、保留最近 20 条、无文档按引擎文案拒绝（`engine.ts:324-351`）；③ 需求 `set_status` 无文档/已归档拒绝、未知编号列出有效编号、同状态幂等不递增 revision、写入固定 `latestNote`（`service.ts:106-132`），`clear_closed` 同步对齐 `service.ts:88-98` 幂等隐藏视图。
- 先红后绿：新增 RPC 直调契约回归 browser G14/G15/R6 与 native N17/N18/N19（直接驱动与生产 `useRpc` 同一替身入口），旧替身上红基线实测在案（G14/N17 `continuationCount` actual 7≠0，既有 47+30 断言全过）；根治后全绿。替身历史忠实写新正文后，G4/N2 四处保存后正文断言由非精确 `getByText` 同步为 `exact` 精确匹配正文 span（语义不变、定位更严，非削弱；避免正文与修订历史同含新文本的 strict mode 双命中）。
- 全套门禁全绿：typecheck 0 错、单测 300/300、vitest 196/196、UI 结构 70/70、verify:ui 5 连跑 0 失败（browser 52 / native 33）、build:check（真实 0.22.1 宿主编译 + U1/U3/U4/U5a）、check-host-compile --managed-install（npm ci --omit=dev）、check-requirements/check-docs/check-log-sanitize 全 PASS；`git diff 2c153ca -- server/ client/ shared/ index.*` 为空。证据见 `artifacts/goal-zero/fix-89B/`。

### v0.1.10（2026-12-20）

派单 86（R28）：目标面板「编辑」改造为原地就地编辑——整张面板三段骨架不动（基线 dev `eb0ba6d` / v0.1.9，仅推 dev 不发版，待主控验收后由 `release.mjs` 转正为 v0.1.10）：

- 有 goal 时查看/确认清除/编辑三态始终渲染同一棵三段骨架：顶部固定区（`goal-panel-header`，状态/进度行原位保留 + 同一排按钮槽统一 minHeight）→ 中间同一个 `ScrollView` 实例（`goal-panel-scroll`，`flex:1/minHeight:0`，切态零卸载/零重挂载）→ 底部元信息行（`goal-panel-meta`，三态原位保留）。编辑态仅把按钮槽原地切换为「保存」（主色填充 + `Check`）/「取消」（`取消编辑会话目标`，不发 update RPC、原目标完整保留）/ 同排「保存后通知」开关（默认开启可切换、窄屏安全换行），中间正文原地替换为多行 `TextInput`。
- 双端输入框约束：原生端 `scrollEnabled={false}`、无硬 `maxHeight`、`minHeight 120`，`BottomSheetTextInput`（UITextView）按内容自然撑高、滚动交由外层唯一 `ScrollView`，`contentContainerStyle` 绝不设 `flexGrow:1`（防短目标误拉满 80% 屏高）；桌面 Web 端 `flex:1/minHeight 160` 填满 440px 中间区。移除多余「编辑会话目标」内部标题与仅供面板用的 `GoalPanelEditor` 包装，面板直接复用 `useGoalEditorState`（进入编辑以最新 goal.text 重置草稿、notify=true、清空旧错误）；查看/编辑共用同一个顶部脱敏错误位，保存失败保持编辑态且草稿不丢。全屏 `GoalEditor`/`GoalEditScreen` 零回归。
- 测试先红后绿：native-ui 增 ScrollView 挂载/卸载计数探针与 UITextView 自然撑高忠实替身，升级 N1–N3/N9–N11/N13/N15（原地编辑布局不变式 + notify:false + 软键盘物理点击）；browser 升级 G3–G5/G8–G11（三按钮严格位于输入框上方且 top 对齐、textarea>=160、notify:false）；结构测试重写为派单 86 三段骨架顺序契约与双端 TextInput 约束。红基线（旧 eb0ba6d：结构 4 红、browser G3 红、native N1 红）与绿态全绿、verify:ui 5 连跑 0 失败证据见 `artifacts/goal-zero/fix-86/`。iPhone 真机原地编辑/软键盘触感属 device-only 待用户复测。

### v0.1.9（2026-12-20）

派单 83（R27）：根治移动端目标面板与同类需求面板下滑反弹无法滚到底部（基线 dev `448419a` / v0.1.8，仅推 dev 不发版，待主控验收后由 `release.mjs` 转正为 v0.1.9）：

- 根因（Paseo v0.22.1 上游源码核实）：旧 GoalPanel/RequirementPanel 误用根 `flexShrink: 1` + `ScrollView flexGrow: 0/flexShrink: 1`。短目标动态贴合时 `bodyTruncated` 锁入 `intrinsicScrollHeight`，更新为长目标时宿主切 `rawStaticMeasure { flexShrink: 0 }` 无界自动测高，ScrollView 撑到完整内容高（`scrollLayoutHeight === scrollContentHeight`，可滚余量 0），外层 `rawSheetScrollFrame { overflow: hidden }` 裁切在 80% 屏高，且 `getScrollStyleSizing` 因 `flexGrow: 0` 判 `flexible = false` → iOS 仅弹性回弹永远滚不到底。
- GoalPanel 双态契约（`popover.tsx:64-67` 官方原始画布弹层）：有 goal（查看/确认清除/编辑均挂载纵向 ScrollView）根 `flex: 1, minHeight: 0`；!goal（加载/错误态无 ScrollView）根 `flexShrink: 1, minHeight: 0` 绝不 flex:1（静态测高 Yoga 塌陷防护保留）。查看/编辑态 ScrollView 均 `flex: 1, minHeight: 0` + `contentContainerStyle={{ paddingBottom: 4 }}`，顶底固定区 flexShrink: 0。
- 同类 RequirementPanel 一并根治：根 `flex: 1, minHeight: 0`、ScrollView `flex: 1, minHeight: 0` + paddingBottom: 4，顶部清理行/分隔线/错误位 flexShrink: 0；annotations Manager 横向 ScrollView 宿主不注册无需改。
- 测试先红后绿：native-ui BottomSheetScope 忠实升级（MenuSheetCanvasBody 双态测高 + resolveSheetCanvasScrollContentHeight 锁存 + getScrollStyleSizing + MenuPage raw/rawEndMarker/rawStaticMeasure/rawSheetScrollFrame + 动态贴合 + 键盘探针），升级 N13 新增 N14（四路径滚到底哨兵）/N15（编辑+软键盘）/N16（需求 30 条滚到底 R30 可见清理栏钉顶）；browser G2 短目标贴合、G8 长目标滚到底顶底钉住、新增 R5 桌面 30 条；结构/client 单测按双态契约同步。红基线（旧 448419a：native intrinsic 锁死/flexible=false、结构 3 红、client 3 红）与绿态全绿、verify:ui 5 连跑 0 失败证据见 `artifacts/goal-zero/fix-83/`。iPhone 真机滚动/回弹手势属 device-only 待用户复测。

### v0.1.8（2026-12-20）

派单 79：根治目标面板点击「编辑」白屏 + 精简冗余「完成」按钮 + 补齐真实 UI 渲染与交互 E2E（基线 dev `70c2937` / v0.1.7，仅推 dev 不发版）：

- 编辑白屏根治：外层容器去 `flex: 1`/硬编码 maxHeight 改 `flexShrink: 1, minHeight: 0`（对齐需求面板）；查看态正文 ScrollView 改 `flexGrow: 0, flexShrink: 1` 由宿主 440px / 80% 屏高统一约束；编辑态重构为固定标题 + ScrollView 包裹输入区 + 底部固定「返回/保存」按钮行——进入编辑不卸载 ScrollView（`hasScrollView` 恒 true），移动端底抽屉不再切换静态自动测高，Yoga `flexBasis: 0` 塌陷白屏根治；读取中/错误态同样无塌陷。编辑器拆为共享 hook + 输入区/按钮行子组件，面板编辑态与全屏设置屏零重复逻辑。
- 三正交按钮：移除与「清除」功能重复的「完成」按钮（Codex 目标命令只有 set/pause/resume/clear 四正交操作，0.22.1 app.asar 核实），顶部仅保留编辑/暂停·继续/清除；服务端 `complete` RPC 与 AI `session_goal_complete` 工具（含 R24 未闭需求守卫）保留向后兼容。
- 真实 UI E2E 补强（先红后绿）：浏览器 E2E 新增忠实 0.22.1 AnchoredSurface（440px/overflow hidden）壳体内目标面板 G1–G8（50 字/8000 字短长目标全点击链路 + 边界内像素测高）与需求面板 R1–R4（折叠/展开完成标准/标记完成/清理到空关闭）；原生 E2E 忠实还原 MenuSurface P()/BottomSheetScope 双模式测高（registerScroll 计数 + 静态测高 flex:1 塌陷布局不变式），新增 N1–N8（编辑 ScrollView 持续挂载/保存/返回/暂停继续/清除确认/加载态/错误态）。红基线实测：旧代码 G1 失败（4 按钮含「完成」）、N1 失败（编辑后 hasScrollView true→false）；修复后全绿，verify:ui 连跑 5 次 0 失败。
- 批注 2 改名「清除」：退出目标按钮统一改名与 Codex clear 一致——主按钮「清除」（accessibilityLabel 清除会话目标，红色危险态 + Trash2 保留）、二次确认文案「清除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认清除？」、确认按钮「确认清除」/取消「取消清除」；服务端 `action: "delete"` 与历史 `status: "deleted"` 不变保向后兼容。结构/浏览器/原生测试与 REQUIREMENTS/OVERVIEW 同步。
- 批注 1 桌面 + 移动双端边界补强（先红后绿）：浏览器新增 G9–G13（空白/纯空白禁用保存、编辑改字返回不丢原目标、保存失败脱敏且保留草稿、暂停/继续连续切换与失败不崩、加载态与清除失败错误态边界内可见无塌陷）；原生新增 N9–N13（同型移动端用例 + 8000 字长目标底抽屉查看/编辑无塌陷、编辑元素像素可见）。改名红基线实测：旧「删除」代码上结构 7 失败、浏览器 G1 失败、原生 N5 失败；改名后全绿。
- 结构测试与需求档案同步：移除「完成」按钮旧断言（写明 Codex 源码依据），新增三正交按钮/无 flex:1/编辑态 ScrollView 持续挂载断言；REQ-01/07 修订并绑定新测试。iPhone 原生真机触控/物理软键盘待用户确认。

### v0.1.7（2026-12-20）

派单 74：目标面板对齐 Codex 功能 + 操作栏置顶防 440px 裁切 + 暂停/继续/标记完成闭环：

- 共享契约新增 `user_paused` 停止原因与 `pause` 控制动作（loop 4 态与 version 1 不变，旧文档 100% 兼容）；`deriveGoalRuntime` 最先判断手动暂停，即使回合还在收尾也如实显示「已暂停」，胶囊文案「目标 · 已暂停 · 摘要」。
- 引擎暂停闭环：事务内新鲜读核实、写 `stalled/user_paused`、取消全部待发续跑；运行中同步发暂停通知（`goal-pause`），发送失败统一脱敏报错。reconcile 铁壁守卫 + open.before 暂停保护：暂停期间任何非 resume 触发零覆写、零续跑；只有显式 resume（面板或 `/goal resume` CLI 兜底）解除并立即续跑。
- `complete` 运行中同步发结束通知（`goal-complete-exit`，与 delete 同型），发送失败脱敏报错；新增文案零裸 /goal。
- 斜杠命令对齐 Codex 四子命令：`pause | resume | clear | <目标内容>`，argumentHint 同步更新。
- GoalPanel 结构重做：顶部固定操作区（状态/进度 + 编辑/暂停·继续/完成/删除 + 错误位 + 分隔线）→ 中间有界滚动正文（目标全文/AI 来源/修订历史）→ 底部元信息行；外层 maxHeight 432 对齐宿主 MenuSurface 440 裁切边界，2000 字长目标按钮永不裁切；编辑模式输入框限高、返回/保存同行。

派单 76-C：SDK 对齐 Paseo `0.22.1`（devDependency `@getpaseo/plugin` `0.22.0` → `0.22.1`，lock 同步，未引入 `zod-aot`），派单 74 全部改动原样保留。真实 `0.22.1` 宿主只读核验：21/21 锚点 PASS；`addSlashCommand` 注册校验与合并优先级（内置客户端命令 > 插件命令 > Provider 原生命令，`mergeSlashCommandSources` 同名跳过）契约未变；`MenuSurface` `maxHeight: 440` 与弹层结构未变；`EnrichedMarkdownManager` 选区菜单接口未变（上游 v0.22.0/v0.22.1 `ManagerInterface` 与 `NativeComponent` 字节全等，Manager 实现差异仅为内部依赖注入与渲染管线，不触及选区菜单）；`waitingOn/localWaitingOn/nextTurnPending` 投影、`agent_request_key_conflict` 判重、`workspace.archive.before` 钩子与通知/定时任务 `tool_call` 投影均在 0.22.1 安装复核在位。

派单 77（R24）：需求清单子系统根治改造（用户 2026-12-20 批准，从插件程序与契约层彻底改造，基线 dev `9d934d4`，派单 74/76-C 改动完整保留）：

- 共享契约 version 1 向后兼容扩展：`requirementItemSchema` 新增可选 `doneWhen`（≤300 字完成判据）与 `staleTurns`（0–999 只读停滞计数，仅服务端 turn.after 维护，工具入参禁传）；新增 `RequirementBriefItem` 精简条目类型与 schema（严格不含 detail）。
- 工具回显根治截断：`requirement_upsert` / `requirement_list` 默认返回精简条目并始终附带确定性 `nudges`（陈旧在办 ≥3 轮且排除本批触碰、雪球膨胀 detail≥800 字或 revision≥6、缺 doneWhen）；list 新增 `includeDetail`/`ids`（≤50）；upsert 的 doneWhen 空串/纯空白清空、被触碰条目 staleTurns 归零；提示词与工具描述重写为「改原前提更新原 id / 可独立验收新阶段单开新条写清 doneWhen / 收到提醒第一时间核查关单」。
- 打开会话自动注入未闭索引：`agent.open.before` 从请求 metadata 快照确定性解析，在需求规范后注入 `<session-requirements-open>`（≤12 条+溢出指引）；损坏脱敏降级不阻塞打开；tools 被禁时仅只读索引不引导被禁工具。
- 停滞静默累计：`agent.turn.after` 与目标共用同一串行事务，in_progress 条目 staleTurns +1（封顶 999、不改 revision/updatedAt、无 in_progress 零写入、无关会话零 RPC、绝不发消息）。
- 目标联动 3 合 1：续跑消息附带精简未闭索引（零裸斜杠 goal）；`session_goal_complete` 有未关需求默认 fail-closed 拒绝（零写入+待处理列表），`allowOpenRequirements: true` 须附非空 `openRequirementsReason` 才放行并留痕；面板手动完成与 `session_goal_cancel` 畅通。
- 客户端展开态在 latestNote 上方克制渲染「完成标准：doneWhen」行（同左缩进、次要字色），折叠态视觉 100% 不变。
- 全部新测试先红后绿，新增/核心联动测试连跑 20 次 0 失败；全套门禁全绿（含真实 Paseo 0.22.1 `--managed-install` 宿主编译）；仅推 dev 不发版。

### v0.1.6（2026-12-20）

派单 73-A：中途激活目标缺工具/退出指引与续跑 messageId 递归嵌套根治（派单 72 真机实测两处必修级缺陷）：

- 交互式根会话 `agent.open.before` 无论是否已有生效目标，始终注入全部 4 个目标工具（真实宿主仅在进程打开时触发一次 open.before）；中途经 /goal、面板、Command Center 或 `session_goal_start` 激活的目标，可在同一工具实例上更新/关闭，不再必空转 30/30。
- 新增 `closeVerified` 确定性守卫：`session_goal_complete` / `session_goal_cancel` 无生效目标时 fail-closed 拒绝（零写入、绝不覆盖历史文档），有生效目标时关闭并清空 loop；面板/RPC control 行为不变。
- `session_goal_start` 成功返回同步告知更新/完成退出指引；启动/变更/接力/续跑四条结构化消息全部自包含退出契约（`session_goal_update` / `session_goal_complete` / `<!-- GOAL_COMPLETE -->` / `session_goal_cancel` / `<!-- GOAL_CANCELLED -->`），保持零裸 /goal。
- 续跑 messageId 定长唯一：ref 改为 `r{revision}-c{序号}-{turnId sha256 前 8 位}`（turnId 为空不带哈希段），根治真实 ACP/DSH 把上一条 messageId 包装为下一轮 turnId（acp:<messageId>）导致的逐轮递归嵌套膨胀；lastContinuedTurnId 防重完全保留。

### v0.1.5（2026-12-20）

64-G5 复查四条发现一次根治（派单 69，R2-G5-01..04）：

- R2-G5-01：目标引擎 agent_update 指纹纳入宿主自有实时工作字段（waitingOn/localWaitingOn/backgroundWork.count/nextTurnPending，严格区分 undefined 与 0）——等待态工作清零后自动续跑不再被去重吞掉；插件从不写回这些字段，无反馈环。
- R2-G5-02：正文头部不再手工重复版本号，版本单一权威由 package.json / paseo-plugin.json 与本节承载。
- R2-G5-03：需求面板/批注编辑弹窗/批注胶囊 toast/会话错误态/Web 批注错误展示与需求工具 errorResult 统一经 shared/sanitize 脱敏限长，消除与 REQ-15 的措辞矛盾（REQ-07 同步修订）。
- R2-G5-04：运行中删除目标且退出指令发送失败时，统一结构化中文报错「目标已删除，但退出指令发送失败：…」（与 set/update 同契约）；面板在 goal 已空但错误存在时优先展示脱敏错误与关闭按钮，不再渲染误导性「正在读取会话目标…」占位。

### v0.1.4（2026-12-20）

/goal 客户端全权接管 + 单轨根治（派单 67；65-E 共享门禁同步后统一发版 v0.1.4）：

- 客户端 `addSlashCommand("goal")` 发送前拦截接管 /goal（设置/清除/恢复/留空开面板），杜绝底层 provider 原生 /goal 劫持与双轨漂移；旧宿主无此 API 时优雅降级。
- `parseGoalSlashArgs` 单一权威解析；超 8000 字清晰中文拒绝，不截断不静默。
- control 收口：set 替换生效目标发变更通知（新建发启动通知）；resume 拒绝复活历史目标；closeGoal 清空 loop。
- 废弃 nativeGoalProvider 宽限让出特判（schema 保留旧字段兼容，新写入统一 null）；服务端 /goal 识别保留为 CLI/离线兜底。
- 插件提示词/消息模板零裸 /goal 字样；续跑/接力加强自检验收纪律（逐条对照成功标准、禁止凭记忆宣称完成）。
- C2 脱敏收敛：原生选区菜单降级公告与上报 detail 经 sanitizeText，不直出原始错误对象。

### v0.1.3（2026-12-20）— AI 自启目标模式 + 持续更新 + 离线 /goal 不丢失（派单 63 及返工 1）
- 新增 `session_goal_start(text, rationale)`：AI 理解用户要以目标模式运营时自启；程序守确定性边界——交互式根会话、无生效目标（已有则提示改用 update）、本回合必须由真实用户消息触发（插件续跑/接力、其他会话消息/通知、定时任务触发的回合一律拒绝，判定经 0.22.0 宿主源码与真实时间线样本核实）。写入 origin ai、rationale、triggerMessageId；不发 set 通知，reconcile 照常接管。
- 新增 `session_goal_update(text, changeNote)`：目标生效时注入，AI 持续整理覆写目标；修订历史最近 20 条（来源 AI/用户）面板可查；AI 更新不发变更消息（防自激），用户手动编辑仍发通知；禁止借更新删要求/降标准。
- 离线 /goal 回查（REQ-19）：插件启动扫描与会话重开（resume/create）时，无目标文档的根会话回查最后 N 条用户消息（默认 50 可配置、有界分页），最后一条 /goal 且无完成/取消标记则补建（origin user）；已有任何文档（含已删除/损坏）一律不复活；失败只记脱敏日志不阻塞打开。
- 胶囊标出「AI 根据你的消息启动」，面板显示 rationale 与修订历史；需求档案新增 REQ-18（按用户批注重写）/REQ-19/REQ-20，修订 REQ-01/REQ-05。
- 触发来源判定测试连跑 20 次全绿；全部新测试先红后绿。

### v0.1.2（2026-12-20）— 目标胶囊如实反映执行状态并可恢复（派单 58 及返工 1）
- REQ-17：两层模型（意图层 + 可选 loop 执行记录）、客户端/服务端共用 deriveGoalRuntime（绿/蓝只由实时快照证明）、统一单飞 reconcile（所有触发源汇入 + 有界重试 + 原生宽限期 + 接力确认窗口 + 启动扫描 + 官方 agent_update 状态观察）、手动 resume 与红色面板原因/恢复按钮、切会话严格键控。
- 返工 1：接力窗口到期自动重渲染转红、live store 改标准外部 store（useSyncExternalStore）、等待字段未知≠0、user_stopped 文案涵盖手动停止与切换。

### v0.1.1（2026-12-20）— 第 2 轮验收返工 5 项根治 + 门禁同步
- waitingOn/localWaitingOn 权威等待检查防误催；插件接管续跑即清空原生段；完成/取消标记剥离代码块后检测；set 通知透传界面开关；统一入口 workspace.archive.before 解除纳入 cleanup。
- 同步 check-requirements 门禁、精确 ASAR pickle 读取器与脱敏的本机 daemon 连接探针。

### v0.1.0（2026-12-20）— 首个 3 合 1 整合版本（派单 52）
- 会话目标胶囊、需求清单（继承 requirement-checklist）、聊天批注（继承 chat-annotations）整合为统一跨平台插件；旧数据无损迁移、旧工具名兼容；按 agentId 串行 metadata 事务、全插件统一脱敏限长。

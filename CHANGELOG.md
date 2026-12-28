# Changelog

## v0.8.18（2026-12-29）

### R203 问答发送链路瘦身与 `agent.metadata` 减重（分支 feat/r203-sw-send-speedup，基线 v0.8.17=b00a7e40，仅推特性分支不发版）

- **已终态 `sent` outbox 立即瘦身 + 有界历史**：`shared/qa-contract.ts` 允许 `sent` 摘要不携带 `queuedPayloadText`/`topicEffects`，新增 `canonicalizeQaOutboxDoc`/`slimQaOutboxSentJob` 与 `QA_OUTBOX_SENT_HISTORY_LIMIT=12`。`queued`→`sent` 结算与迟到成功收敛同一事务落盘轻量摘要（保留 `jobId/order/kind/messageId/createdAt/submittedAt/attempts/cardIds/supersededCardIds/followTopicId/payloadHash/recoveryIntentHash/replayProgressFingerprint/sentAt`），**不再持久化大体积 `queuedPayloadText`、`recovery`、`topicEffects` 等**；仅保留最近 12 条 `sent` 摘要，超出自动淘汰，`queued`/`failed` 任务完整保留且永不被该上限提前裁剪。`choices.cards` 既有结构与提交回执零改动。
- **旧档平滑兼容自愈**：旧版含 64 条胖 `sent` 的 `session-workbench-qa-state` 严格解析兼容；`projectQaStateDoc` 成为唯一 canonical 持久化边界，旧档在下次正常写入（`get_topic` 自愈写、`mark_read`、`submit_batch` 或后台终态写）自动裁剪瘦身；字节守卫按实际将落盘的 canonical `outbox` 计算。主控长会话样例中的 86 KB outbox 预期坍缩至约 1–3 KB 量级。
- **R184/R185/R191 幂等与恢复不变量保持**：`sent` 摘要保留 `payloadHash`/`replayProgressFingerprint`/`recoveryIntentHash`，2 秒内同文或同原始 recovery 意图重放仍合并原任务，新助手轮/水位/游标进展仍必二发；`failed`/`queued` 继续保留完整载荷、恢复快照与主题回翻快照供失败回灌、同键同字节重试与迟到收敛；前端 `compensatedByOlderSent` 改按 `payloadHash` 比较并保留旧字段回退。**窗口口径补注**：2 秒纯文字重放防重窗口（`recentSentTextReplays` / `RECENT_SENT_TEXT_REPLAY_MS=2000`，按真实墙钟 `Date.now()` 计时）为进程内存态、是 v0.8.17 基线既有设计，不写入 metadata，进程重启后不保证跨进程合并；`queued` 同文合并与整档 `replayProgressFingerprint` 守卫不受影响。
- **`submit_batch` 同步链路消除冗余刷新**：纯文字/批注路径把焦点话题解析并入原 `tx.run` 同一新鲜快照；带卡片路径由 `ChoiceStore.readSnapshotLocked` 单次刷新返回 choices+metadata+agent 快照，`ChoiceBatchStageHooks` 新增 `resolveFollowTopicId`/`onSnapshot` 并把同一快照传入 `augmentStageOne`，幂等零写早退路径也直接复用捕获的权威 QA 文档，移除写入后回退刷新。M-01 实时目标守卫（非归档/非子会话/非后台/存在且 id 匹配）改在同一事务新鲜快照上以 `validateQaControlTargetSnapshot` 执行，拒绝语义与零写盘不变；`MetadataTransactionManager` 串行锁、single-flight `BUSY`、后台 FIFO/重试/CAS 清理未动。三条路径同步刷新由旧基线 3/3/4 次降为 **1 次 refresh + 1 次 setMetadata**。
- **先红后绿与门禁**：新增 `tests/qa/r203-outbox-slim-and-send-speedup.test.ts`（A 瘦身/有界/failed 保留/旧档自愈、B 三条同步路径单次刷新 + 内联守卫、C 轻量摘要重放幂等）；未改基线 `b00a7e40` 上红基线见仓外 `artifacts/work-r203-sw-send-speedup/logs/red-baseline.log`，修复后定向绿与全套门禁结果见 `report-r203.md`。既有 R184 断言仅迁移 **4 处**旧 `sent` 胖字段存储形态断言：`M1b`（`tests/qa/r184-r2-final-audit-regressions.test.ts` 1 处）与 `R184-j` / `R184-k` / `R184-l`（`tests/qa/r184-round-cursor-async-queue.test.ts` 3 处），功能与宿主载荷不变量断言零放宽；版本与受保护清单/发布脚本零改动。
- **返工 #1（跨机终审 `284295ee` 清零 MF-01～MF-04 + S-01/S-02/S-04）**：① **MF-01+MF-04**：抽离零依赖 `shared/sha256.ts`，在 `slimQaOutboxSentJob`/`canonicalizeQaOutboxDoc` 剥离 `recovery`/`queuedPayloadText` 前无损回填 `payloadHash`/`recoveryIntentHash`/`recoveryFollowTextHash`/`supersededAnnotationKeys`，确保旧 `queued`/旧胖 `sent` 2 秒批注重放去重与前端 `isQaOutboxFailedCompensatedByOlderSent` 补偿不断裂；② **MF-03**：`sent` 摘要仅保留极简有界 `supersededAnnotationKeys`（anchor 定位四字段哈希，绝不存 `question`/`quote`），恢复跨话题及同话题卡片+批注重发的精确取代；③ **MF-02**：前后端共用 `resolveQaOutboxRecovery`，服务端在 `sent` 结算与旧档 canonical 压缩时原子消解全量/部分覆盖的更早 `failed` 恢复态（全量落轻量 `recoveryResolvedAt` 墓碑并有界 ≤12 防容量锁死，部分剪除已覆盖项并记 `recoveryTrimmedAt`，同话题编辑正文重发保持 `v0.8.17` 语义、仅批注/仅卡片不误删正文，`queued` 绝不动 `failed`，不同话题未补偿失败稿完整保留），前端批注回灌溯源改用稳定锚点键防移位重复；④ **S-01+S-02+S-04**：`ChoiceStore.readSnapshotLocked` 安全克隆冻结隔离快照、`submit_batch` 缺失目标恢复原始 M-01 错误文案、同步 `REQUIREMENTS.md` 与先红（`5b63b8d1` 11/11 全红）后绿（Node 11/11 + 结构 4/4 + 全套门禁）证据。
- **返工 #2（跨机独立终审 R2 清零 `R2-MF-01`/`R2-MF-02`/`R2-MF-03` + `R2-S-01`/`R2-S-02`）**：① **R2-MF-01（反方向旧 `sent` 补偿原子消解）**：`shared/qa-contract.ts` 抽出唯一辅助 `findOlderSentCompensatingJob(failedJob, allJobs)`（`isQaOutboxFailedCompensatedByOlderSent` 与 `canonicalizeQaOutboxDoc` 共用，杜绝双份实现漂移）；服务端 canonical 对未消解 `failed` 先查 `order < failed.order` 且同 `messageId` + 同 `payloadHash` 的旧 `sent`，命中即原子 `slimResolvedFailedJob(job, olderSent.sentAt ?? job.failedAt ?? doc.updatedAt)` 落有界墓碑，未命中再走 `resolveQaOutboxRecovery`；消解发生在 12 条裁剪之前，13+ 条无关成功发送挤出旧 `sent` 后较新 `failed` 仍为墓碑、真实 `QaCuratedFocusScreen` 重挂载零回灌；② **R2-MF-02（`samePayload` 话题与时序收紧）**：`resolveQaOutboxRecovery` 的整单覆盖 `samePayload` 仅当 `payloadHash` 双方均存在且相等、`(witness.followTopicId ?? "") === (failedJob.followTopicId ?? "")` 且 `witness.createdAt >= (failedJob.failedAt ?? failedJob.createdAt)`；绝不跨话题匹配，绝不以失败前创建的其他任务倒推覆盖后失败任务；`sameMessageId` 与 `cardOverlap` 语义不变；跨话题同文失败稿、同话题早于 `failedAt` 的先行成功见证均不误杀，晚于 `failedAt` 的同话题原样重发仍正确补偿；③ **R2-MF-03（同锚点多批注 `originId` 防碰撞）**：`client/qa/qa-curated-focus.tsx` 失败批注回灌前新建局部 `anchorCounts = new Map<string, number>()`，每条按 `anchorKey` 取局部 `occurrence` 并设三段式 `originId`（`job.jobId` + `anchorKey` + `occurrence`）；同锚点多条不同问题批注全部无损恢复，重挂载/编辑其中一条或全部问题后不重复不丢失，前面其他锚点被部分剪除移位后局部 `occurrence` 仍稳定；全文件同类仅按 `anchorKey` 去重写点复核无其他遗漏；④ **R2-S-01/S-02（文档口径）**：`CHANGELOG.md`/`REQUIREMENTS.md` 首轮旧断言迁移数纠正为 4 处（`M1b` / `R184-j` / `R184-k` / `R184-l`），补注 2 秒纯文字重放防重窗口为进程内存态（基线既有设计，重启后不保证跨进程合并），并同步 `REQ-98` 验收与新增测试绑定；先红（父提交 `6d6aafc7` 生产代码零改动：Node 5/5 失败、真实结构 3/3 失败，`logs/rework2-red.log`）后绿（Node 27/27、结构 7/7，全套门禁见 `report-r203.md` 返工 #2 章节）。

## v0.8.17（2026-12-28）

### R191 v0.8.17 抽屉弹出即自动聚焦（分支 fix/r191-v0817-sheet-autofocus，基线 v0.8.16=80321bb5）

- **弹出即直接输入（用户真机体验反馈）**：QaComposerSheet 与 ChoiceNoteSheet 的 SDK TextInput 加 `autoFocus={open && editable}` + 打开当次一次性短延时（120ms）`focus()` 兜底（宿主 Gorhom `present()` 在 passive effect/动画期，首帧 autoFocus 可能未生效）；无需二次点击输入框。
- **三条硬守卫**：仅绑定 open false→true 转换（不绑 text/value），已聚焦不重复 focus、不重挂（不破中文 IME）；open=false 或 editable=false 绝不聚焦（不后台抢焦点弹键盘）；关闭/卸载 clearTimeout。
- **宿主契约核验（Paseo v0.22.4 一手源码）**：plugins/react-native/modal.tsx:21-28/71-84（Modal 恒挂载 children、AdaptiveModalSheet visible=open）；plugins/react-native/text-input.tsx:6-13 + components/ui/text-input/sheet-aware.tsx:9-24（autoFocus/ref 全量转发 BottomSheetTextInput/NativeTextInput）；adaptive-modal-sheet.tsx:773-781/955-990（visible 当帧 mount children）；isolated-bottom-sheet-modal/index.tsx:269-272 + visibility-tracker.ts:110-118/81-85（present 在 passive effect/动画期）→ 短延时兜底必要。
- 测试：结构 AUTOFOCUS-1/2（autoFocus 契约+打开当次 focus+输入期间不重复+不可编辑不聚焦）、Edge AUTOFOCUS（curated+备注弹出即 activeElement、打字/删空不丢焦）；先红（80321bb5 结构 2 fail/Edge AUTOFOCUS fail）后绿（结构 28/28、Edge 12/12、DRAFT-PERSIST 5/5、全套门禁绿）。替身保真：choices-host TextInput 转发 autoFocus+ref 并镜像 isFocused；ui-doubles TextInput 记录 focus/blur；r193-sheet-ui 登记打开时已聚焦输入。
- **返工#1（跨机审查 0a461b3c 清零 MF-01 + S-01）**：MF-01 两抽屉增 focusedInOpenRef（渲染期 open 转换重置）+ onFocus 立即置 true 并当场取消兜底定时器；兜底仅「本次打开从未聚焦且当前未聚焦」才 focus，杜绝 120ms 窗口内用户主动收起键盘/点选图后被重抢；关闭/卸载/不可编辑取消定时器；外部 onFocus 串联不吞。S-01 ui-doubles 状态化焦点模型 + harness.textInputHandles；守卫3负向回归 AF-GUARD3-QA/NOTE + Edge AF-GUARD3（窗口内 blur 后不重抢、终态失焦）+ 正向 AF-FALLBACK（首帧未聚焦兜底仍一次）；先红（7eb855da）后绿（结构 31/31、Edge 13/13、DRAFT-PERSIST 5/5、全套门禁绿）。

## v0.8.16（2026-12-28）

### R191 v0.8.16 抽屉改「完成」仅确认不发送（分支 fix/r191-v0816-sheet-confirm-only，基线 v0.8.15=b23e1d40）

- **抽屉仅确认不发送（用户真机交互反馈）**：QaComposerSheet 右下角「发送」改「完成」（testID qa-followup-sheet-done），点击仅把非受控草稿同步回父级预览/ref 并关抽屉回问答页，绝不触发 submit_batch/followUp；空草稿也允许完成（不禁用），移除「请输入…后再发送」误导文案；保留文字与已选图片回底栏。ChoiceNoteSheet 核查已为「完成」仅保存备注关抽屉，统一口径。
- **唯一最终提交入口**：问答页底栏右下角「发送」直发文字/图片/已选卡片，不弹抽屉；原「抽屉内发送 + sheetSendPendingRef/sheetSendAttempt + 落定自动关抽屉」状态机整体移除（死代码精简），curated/legacy 一致。
- **保留 v0.8.15 全部修复**：非受控 defaultValue + 渲染期同步派生 mountKeyRef + 显式 resetSeq + followTextRef 唯一权威 + 选图居左首行齐平；中文 IME/退格不失焦/重开不闪旧值/recovery 不截断 均不回退。
- 测试：结构 SHEET-1/INFLIGHT-MAIN/INFLIGHT-FAIL/DONE-LEGACY/DONE-IMAGES/DONE-EMPTY 与 Edge LIGHT/DARK/NATIVE/IMAGE/LEGACY 改「完成→底栏发送」链路；先红（b23e1d40 结构 7 fail/Edge LIGHT fail）后绿（结构 26/26、Edge 11/11、DRAFT-PERSIST 5/5、全套门禁绿）；重截浅/深四图至仓外 screenshots-r191-v0816（抽屉「完成」、选图居左齐平、底栏「发送」）。

## v0.8.15（2026-12-28）

### R191 v0.8.15 真机三项修复（分支 fix/r191-v0815-ime-send-layout，基线 v0.8.14=4b658844）

- **中文 IME 根治（REQ-97①，P0）**：QaComposerSheet/ChoiceNoteSheet 的 SDK TextInput 移除受控 `value`，改 `key={sessionKey}`+`defaultValue`（同 editor-modal.tsx:92 真机先例）；sessionKey 仅关闭→打开/发送成功清空时递增重挂，输入期间稳定不重挂不回绑，iOS 拼音组合态不再被覆盖打断；onChangeText 实时写草稿、父级空/非空切换节流刷新，关闭再开以最新草稿重挂不丢。
- **右下角发送直发（REQ-97②）**：qa-curated-focus/qa-focus 右下角 qa-followup-send 直接 sendBatch/followUp，不再弹输入抽屉；仅底栏输入区/加图入口开抽屉；sendDisabled 语义保持。
- **抽屉选图同行居左（REQ-97③）**：QaComposerSheet 上方仅缩略图条（showPicker=false，0 图不占行），下方统一圆角 row 容器左 QaImagePickerButton（≥40×40）右非受控 TextInput；真实 Edge 断言同行居左+0 图无占位。
- 测试：结构新增 IME-1/IME-2/SEND-2 + 既有草稿断言迁移 defaultValue；Edge SHEET-LIGHT 增布局断言；先红（结构 6 fail/Edge LIGHT fail）后绿（结构 14/14、Edge 10/10、全套门禁绿）；重截浅/深四图至仓外 screenshots-r191-v0815。
- **返工#1（跨机审查 bb50772e 一轮清零 MF-01/02/03 + S-01/02）**：MF-01 两处抽屉挂载 key/初值改渲染期同步派生（取消 useEffect 延迟），重开首帧 0ms 即最新草稿，官方 DRAFT-PERSIST 连续 5 遍 5/5；MF-02 删除「text 非空→空即重挂」启发式，改父级显式单调 resetSeq（仅发送成功/迟到 sent CAS 真正清空递增），退格删到空不重挂不失焦（Edge IME-BACKSPACE curated+legacy）；MF-03 清理器正文 CAS 一律读实时 followTextRef（弃滞后 state 回退），保留待确认期间追加稿、仅真正清空才递增 resetSeq；S-01 固化 IME-3/IME-4/MF03-LATE/SEND-LEGACY/NOTE-CARRY-CARD/BAR/Edge IME-BACKSPACE；S-02 输入行 flex-start+图标 marginTop 4 与首行齐平并重截浅/深 after。
- **返工#2（二轮终审 bb50772e 清零 R2-MF-01 + R2-S-01/02）**：failed-outbox 恢复 effect 改以实时 followTextRef 为唯一权威（非空新稿完全保留仅同步预览；仅空稿才恢复快照并递增 resetSeq 让已开抽屉当帧显示），同类横扫全仓 16 写点统一不变量；IME-3 纠偏为源码契约+行为双断言（旧 act 冲刷版无效）、IME-4 如实定位首轮已满足、新增 IME-5/6 删空挂载稳定守卫、SEND-LEGACY 加固 sendDisabled/直发/早退语义+源码契约；RECOVERY-THROTTLED/EMPTY 先红（be22025）后绿。

## v0.8.14（2026-12-28）

### R193 止损重设计原型（分支 fix/r191-kb-redesign，基线 v0.8.13，未发版）

- **根因调查**（官方 Paseo v0.22.4 + RNKC 1.21.12 + RN 0.86.3 只读源码，file:line 见仓外报告）：插件 `react-native` 为真模块（evaluate.ts 描述符转发，Keyboard 未做桩）；插件 screen 为普通 stack push（无 formSheet/modal，父链 flex 约束，padding 不会被吞）；宿主根部 RNKC KeyboardProvider 在位，但宿主主聊天自身从不消费 RN Keyboard 事件（走 RNKC+Reanimated 原生驱动），源码层面未发现 RNKC 阻断 RN 事件派发；移动端 bundle 每次连接从所连 daemon 新鲜拉取、按内容同一性复用、无持久缓存。真机上事件是否到达插件、手机实际加载的包 revision 与所连主机：未证实，由信标取证。
- **键盘诊断信标（REQ-95，默认关闭）**：设置「诊断」页（宿主 SettingsSwitch）开启后，专注页把客户端构建标识（`shared/version.ts::PLUGIN_VERSION` 确定性构造 `${PLUGIN_VERSION}+r191-sheet`，返工#2 弃 stamp）、Platform.OS、每个公开 RN Keyboard 事件（名称/height/screenY/时间）、根与底栏 onLayout、window 尺寸、hook 解析结果经新增 `mobile.keyboard.beacon` RPC 写插件日志；白名单键+枚举/安全字符集、逐字段脱敏、落盘行恒合法 JSON、客户端+服务端双重限频；旧正式包无信标代码，开启后仍零日志即证明手机在跑旧客户端包。
- **方案 A 完整实现（REQ-96，用户 c-120 拍板）**：原生 iOS/Android 问答底栏与卡片备注/回答输入保持外观只作入口，点按打开 SDK Modal 底部抽屉（宿主 Gorhom keyboardBehavior=extend/restore 契约），抽屉内 SDK TextInput 编辑同一草稿，图片/批注/发送按原功能保留，抽屉关闭再打开草稿不丢；发送仍走唯一 submit_batch/followUp，outbox/幂等/图片/批注/重试/自动回主语义零变化；卡片结构化提交（cardId/actionId/selectedIds/note）不变。桌面/移动 Web 保持 v0.8.13 内联输入不变（方案A仅原生，无开关）。批注编辑器 editor-modal.tsx 已核实为同机制真机先例。
- **清理 useKeyboardInset 原生-only 分支**：移除原生 RN Keyboard/Dimensions 订阅、原生几何/pre-shrink、measureInWindow 安全区推断；原生恒零避让（键盘交宿主抽屉）；移动 Web visualViewport 路径逐字保留。web 与其余套件断言保持不变；被设计 intentional 移除的原生专用断言按 REQ-94→REQ-96 接替先例迁移/替换（几何/滚动迁到仍存活的 web 路径、原生-only 改新原生契约），属诚实范围变更而非掩盖回归。
- **返工#1（跨机审查 379f392d 一轮清零）**：MF-01 抽屉发送标记单次请求生命周期（手动关/落定即清零，杜绝过期标记死锁，主+legacy 回归）；MF-02 设置页改宿主 SettingsSwitch（弃作曲家 Toggle）；S-01 信标逐字段脱敏+落盘恒合法 JSON+schema 枚举/字符集收紧；S-03 HtmlFrame 替身保真+原生抽屉选图/缩略图/移除/带图提交 E2E+重截浅/深四图（清 textarea focus outline）；S-04 双草稿关闭再开/切换卡片不丢；S-05 卡片开抽屉显式 onInputFocus；S-06 文档/注释漂移收口+R195 seq59 溯源如实标注。（S-02 当时以 stamp-build 实现，返工#2 已统一替换为共享 version.ts 契约。）
- **返工#2（第二轮终审 379f392d 一轮清零 R2-MF-01/02 + R2-S-01/02）**：`scripts/release.mjs` 逐字节恢复共享模板（blob 28b9ed03，与父提交 0 diff）；删除 `scripts/stamp-build.mjs`/`shared/build-revision.ts`/`stamp:build`；新增标准 `shared/version.ts`（PLUGIN_VERSION），`SW_CLIENT_BUILD=${PLUGIN_VERSION}+r191-sheet` 由共享 release.mjs prepareMetadata 原生随发版更新，门禁/发布树/打包值精确一致；隔离 TEMP 真实 `release.mjs patch` 演练 exit 0（v0.8.14，不推送）；BEACON-2 改验 PLUGIN_VERSION=package.json+schema；MF01-MAIN 改真实停留场景（仍有未读待办）；新增 S-05 聚焦回调结构断言；残留旧注释纠偏。
- 测试：新增 Node 信标契约/限频/脱敏 4 条、结构 7 条、真实 Edge 移动视口 9 条（原生通道浅/深抽屉前后四截图 + 卡片结构化提交 + 草稿不丢 + web 零回归 + legacy 语义保留 + 信标开/关）；先红后绿日志在仓外 logs/。

## v0.8.13（2026-12-28）

### R191 iOS 真机回归：固定底部输入统一改用公开 RN Keyboard 真实 frame 高度

- **真机现象与根因**：v0.8.12 在真实 iPhone 上主聊天输入框随键盘上移，但问答专注页底部追问输入被键盘遮住。Paseo 0.22.4 主聊天由根 `KeyboardShiftProvider`（`react-native-keyboard-controller` + Reanimated）驱动内部 `KeyboardTranslateView` 位移；插件公开 `PluginScreenProps.layout` 仅 `{compact, platform}`，没有键盘高度/inset，插件页面也不在宿主的位移容器内。v0.8.12 在 iOS 生产分支改用 RN `KeyboardAvoidingView` 并把真实 `useKeyboardInset` 的 `paddingBottom` 强制归零；而旧结构/真实 Edge 测试替身要么把 `KeyboardAvoidingView` 画成惰性 div，要么让 `Platform.OS` 停留在 web 只验证 `visualViewport`，因此漏过真机。
- **修法**：移除生效入口 `QaCuratedFocusScreen` 的 `KeyboardAvoidingView` 包装、`keyboardAvoidingViewActive` 互斥让位及 hook 内归零分支。iOS/Android 固定底栏与历史/卡片专注页 `QaFocusScreen` 共用同一个 `useKeyboardInset`：直接订阅公开 RN `Keyboard` 的 will/did show、change-frame、hide 真实坐标/高度，按实高扣宿主底部安全区一次后写入根 `paddingBottom`，键盘增高跟随、收起归零；不估固定高度、不叠加双份 padding。卡片「补充说明」仍在滚动区，沿用原滚动跟随。三项暂缓（c-115）保持原样，未触碰其他功能。
- **忠实测试替身与回归**：`tests/choices-host.jsx`、`tests/native-ui.mjs`、`scripts/ui-structure/rn-mock.tsx` 的 `Keyboard.addListener` 改为真实订阅/退订的事件替身；`KeyboardAvoidingView` 改为显式报错，禁止再以惰性 div 伪装可用。把曾在 iOS 原生用例中把 `Platform.OS` 留在 `web` 的 r192/r192-r2 结构测试对齐为真实 `ios/android`；新增/更新 V0813-NATIVE-KB-1/2、V0813-NATIVE-KB-LEGACY-1 与真实 Edge 移动视口 V0813-EDGE-NATIVE-KB-1，既保留原 `visualViewport` 移动 Web 端到端，也覆盖原生 RN Keyboard 的真实高度驱动。版本目标 0.8.13，经特性分支复审后由既有 `release.mjs` 归档发布。

## v0.8.12（2026-12-28）

### R191 → v0.8.12（DeepSeek 接替）：问答面板方案 A 底栏重构 + 规则 A「发完即走、胶囊归零」原子收口 + iOS 软键盘避让根治

- 基线：`v0.8.11 = c14bf77`，严格基于上一版干净体验基准 `v0.8.10 = 59ba2403` 演进；撤销 `v0.8.11` 三处体验退化，只保留经真机验证的图片灯箱、相册选图压缩桥接、带图单飞防重发状态机。
- **方案 A 底栏**：选图入口内嵌输入框左侧同一圆角边框盒（`surface0` 同底色 + `foregroundMuted` 浅灰细线图标，40×40 热区，消灭 `accent` 大黑块与独占行）；纯问答未读左侧紧凑 64px「✓ 已读」，有待处理卡片时隐藏；仅当已选图片 `items.length > 0` 时在主输入行上方渲染 48px 横向缩略图条（右上角 ×），0 图严格不渲染占位 View；取消选图静默无「已取消选择图片」废话提示，真实错误仍保留。
- **规则 A 发送语义**：底栏为空 → `v0.8.10` 一键确认全部已填卡；显式触碰且已填卡 + 追问 → 同包提交；从未触碰的默认勾选卡/未填必填卡 + 追问文字/批注/图片 → `submit_batch.supersedeCardIds` 在同一原子事务把追问真实送达并收口未触碰卡为 `superseded`（旧版 legacy 未接管卡 `answered_in_chat`），**绝不伪造 `selectedIds` 或 `<session-workbench-choices submitted>` 选择块**；成功后 `pendingCount = unreadCount = actionableCount = 0`、清空草稿与图片、立刻自动回主、问答胶囊立刻消失；发送失败保留全部内容，带图超时 `unknown` 保留「查询状态 / 放弃待确认」防重发状态机。失败回翻与迟到成功重新收口均持久化实际 `supersededCardIds`，兼容旧客户端缺省字段。
- **iOS 键盘避让根治**：真实 iOS 以原生 `KeyboardAvoidingView behavior="padding"` 为第一防线（宿主编译器实测外部依赖可用），并与 `useKeyboardInset` 互斥防双倍；`screenHeight` 不可用时合法键盘高度改用安全上限 1200 封顶绝不归零；iOS 实测容器底边仍被键盘覆盖时，表观容器收缩不再误判 `alreadyAdjusted` 清零 `paddingBottom`；`Dimensions`/`Keyboard`/`KeyboardAvoidingView` 改具名导入。
- **跨机终审返工（F-01～F-07、S-01～S-04）**：服务端为唯一权威，仅实际 `resolvedIds` 可收口/回翻/记入账本 `resolvedSupersededCardIds`（请求候选仅 `requestedSupersedeCardIds` 审计）；迟到成功不再吞掉同卡较新失败提交；纯图/卡片+图绝不吞 `send_failed` 显式回答；客户端不再把失败卡列为 supersede 候选或假回主；乐观 superseded 随后台失败/权威回翻立即撤销（单调快照仅对规则 A 暂定终态允许严格更新帧回翻）；统一 `QA_MAX_CARDS_PER_BATCH = maxActiveTopics×maxAwaitingCardsPerTopic = 240` 消除 20 张硬编码；恢复精确游标 `===4`、真实 Edge seq56 复位未读、Web 聚焦无默认黑框、强制满 10 张真实横向滚动与假 RPC 镜像水位/回翻对齐。三项暂缓口径保持现行行为待用户决定。
- **发版前复审收口（R-S1、R-S3；R-S2 异常帧锁本次不做）**：`R195-REQ92-E2E-15` 取消勾选后以最长 3s 的 `waitForFunction` 等待 `aria-disabled` 精确收敛为 `"true"`，超时仍由原精确断言失败，未放宽/删除检查；REQ-93 实现约定来源补入设计稿 `qa-composer-layout-design.html`（公司-pc 共享盘）的文件名与已核实行号指针 `:344,351-413,418-487,536-537`（A1/A2 可见设计、待处理卡隐藏「✓ 已读」）。
- 版本号保持 `0.8.11`、不发版、不打 tag；完整需求与验收绑定见 `REQUIREMENTS.md` REQ-93。

## v0.8.11

- 已发布基线（tag `v0.8.11`，`@getpaseo/plugin 0.22.4`）：R191/R192/R195 合并、带图提交统一状态机与迟到收敛等（详见 `OVERVIEW.md` 版本说明与 `REQUIREMENTS.md` REQ-89/90/91/92）。

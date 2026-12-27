# REQ-89 / R185 问答底部传图模块 · 接线说明（第二阶段已接线；R185 r2 终审修订见下）

> **R185 r2 修订（feat/qa-panel）**：下文第 3 节中“RPC 超时一律不删图但仍按失败提示/可直接改图再发”的旧表述已被统一提交状态机取代。现在客户端每次显式发送生成稳定 `submissionId` 并冻结原图/正文/卡片备注/批注/游标；同一次提交的重试始终复用冻结快照、同一 `submissionId` 与同一宿主 `messageId`。全链路唯一超时 `QA_IMAGE_SEND_TIMEOUT_MS = 30_000`；超时或断线只显示中性「结果待确认」（`ok:true, delivery:"unknown"`，`qa-pending-notice`），不删任何内容、不乐观消费、不显示 SEND_FAILED；待确认期间再次点击「发送」只查询/重试原冻结提交，编辑或追加的内容不会被当作新消息偷发。宿主确认后仅按快照 CAS 移除原图，保留之后编辑的正文和新增图片；只有原提交确认且当前无未发送图/文字/批注才自动返回。确定性宿主拒绝才落 `failed/send_failed` 并允许同标识同键重试；成功后再发相同内容或改内容后新发由客户端生成新 `submissionId`，服务端持久账本 `session-workbench-qa-image-submissions`（只存标识/内容哈希/终态，无图片字节/正文/备注）保证跨重启不复用旧成功键。服务端同时以魔数嗅探真实 PNG/JPEG/WebP/GIF 并校验声明 MIME 一致。原 E2E-1..7 保留，新增 R185-r2-E2E-8..12 覆盖键盘多图底栏、卡片备注+批注+图片单发、失败保留、撤回暂存卡不丢图、纯图超时待确认与编辑保留；详见 `REQUIREMENTS.md` REQ-89 第 9 条。

> 第一阶段交付独立新模块；第二阶段已在 `client/qa/qa-curated-focus.tsx` 完成端到端接线：底栏统一「发送」→ `qa.control submit_batch`（RPC 新增可选 `images`）→ 服务端同 `agentId` FIFO lane 直接调用宿主 `send(text, { messageId, activeTurnBehavior: "queue", images })`。本页保留接口与接线契约，手机原生真机未验项见第 6 节。

## 1. 唯一公开接口

```ts
import { useQaImages, QaImageBar, toHostImages } from "../image-attach";
// 目录：client/qa/image-attach/index.ts（相对本文件位于 client/qa/ 下时用 "./image-attach"）

const images = useQaImages();                 // 内存状态 + 选图/粘贴/拖拽/手机帧回传/移除/清空
<QaImageBar images={images} theme={theme} compact={compact} />
const payload = toHostImages(images.items);   // [{ data, mimeType }]，纯 base64，无 data: 前缀
```

`images`（`QaImagesController`）字段：`items`、`notice`、`frameToken`、`pickFiles()`、`addFiles(files)`、`remove(id)`、`clear()`、`acceptFrameMessage(value)`、`handleFrameError()`。后两个由 `QaImageBar` 内部消费，业务侧不需要直接调用。组件只用宿主 `PluginTheme` 令牌取色；不新增依赖、不改版本。

## 2. 第二阶段实际接线位置（`client/qa/qa-curated-focus.tsx`）

统一持有底部「发送」按钮与 `followText` 的组件是 `QaCuratedFocusScreen`（`qa-focus-toolbar` / `qa-focus-followup-row`）：

1. 组件顶层调用 `const qaImages = useQaImages();`（只在专注页挂载期间生效：Web 的文档级粘贴/拖拽监听随挂载安装、卸载自动移除；图片只在内存中）。
2. 在 `qa-focus-toolbar` 内、`qa-focus-followup-row` **上方**渲染 `<QaImageBar images={qaImages} theme={theme} compact={compact} />`。桌面/Web 渲染「添加图片」按钮 + 缩略图条；`Platform.OS !== "web"` 由同一 `QaImageBar` 自动改为 44px `HtmlFrame` 选图入口 + 原生缩略图条。
3. **发送可用条件**：`sendDisabled` 的内容判定包含 `&& qaImages.items.length === 0`；`sendBatch` 两处空内容 early-return 均允许 `hasImages`。仅图片即可点「发送」，与文字 / 待确认卡片 / 批注共用同一个统一按钮、同一次 `submit_batch`。
4. **载荷**：`const outgoing = qaImages.items.slice(); const hostImages = toHostImages(outgoing);`，只在 `hasImages` 时随 RPC 传入 `images: hostImages`（`[{ data, mimeType }]`）。服务端 `submit_batch`：
   - **无图片**（`images` 缺省或 `[]`）：100% 沿用 R184 两阶段秒返 `delivery:"queued"` + 持久 outbox 后台 FIFO；
   - **有图片**：在同一个 `agentId` FIFO lane（`outboxWorker.runExclusive`，先让更早的无图持久任务投递完毕）直接调用宿主 `paseo.agents.ref(agentId).send(payloadText, { messageId, activeTurnBehavior: "queue", images })`。纯发图无正文时使用 `QA_IMAGE_DEFAULT_TEXT = "请查看我发送的图片。"`，绝不向宿主发空文本；有文字/批注/卡片时原样使用其正文，不注入默认文本；卡片 + 图片经 ChoiceService 直接同步传输生成同一条合并回执消息并带 images。仅宿主确认 resolve 后才提交卡片为 `sent`、推进 QA 未读/轮次消费；失败回翻卡片 `send_failed`、未读/水位不消费，并用同一 `messageId`/同字节载荷允许原样重试。
   - **P0 隐私**：`images` 只是 RPC 瞬时入参，严禁写入 `agent.metadata`（公开 `session-workbench-qa` 维持 8/13/6/3/2/4 冻结白名单；私有 `session-workbench-qa-state` / outbox 均无图片字段）；服务端 `qaSubmitBatchInputSchema` 严格校验白名单 MIME、纯规范 base64、≤10 张、单张 ≤2.5 MiB（`{"data","mimeType"}` UTF-8 JSON）、总量 ≤12 MiB、无额外键。
5. `SendMessageOptions.images[].data` 必须是**纯 base64**：宿主 `writeUploadedImage` 直接 `Buffer.from(input.data, "base64")` 后落盘，带 `data:image/...;base64,` 前缀会解码出坏字节。`toHostImages` 只输出 `data` 与 `mimeType`。

## 3. 成功后何时清空 / 失败如何保留

- **成功才清空**：仅当 RPC `submit_batch` 明确返回 `ok:true`（有图路径服务端只在宿主 send resolve 后返回）之后，才清理本次发送的图片；点击时、乐观更新时、读取文件完成时、RPC `ok:false` 或抛异常/超时时一律不删。
- **快照 CAS，绝不 `clear()`**：发送前冻结 `outgoing = qaImages.items.slice()`；成功后仅 `for (const sent of outgoing) qaImages.remove(sent.id)`。发送期间用户追加的新图片 id 不在冻结快照内，原样保留（真实 Edge E2E 已验证在途追加图不被误删且可继续发送）。
- **失败保留**：抛异常、Promise reject、RPC 返回 `ok:false` / `accepted:false` 时，**一张都不删**，与现有错误提示（`setError(formatDisplayError(...))`）并存；用户可直接重试、换图或手动移除。宿主以 `TooManyImagesError` / `ImageTooLargeError` / 解码失败拒绝时同样保留，由现有发送错误区显示失败原因。**超时/断线不再算失败**：显示中性结果待确认，保留冻结快照并按同一 `submissionId` 查询/重试（详见页首 R185 r2 修订）。
- 现有卡片/多步 legacy 提交若失败后只部分送达，只有实际携带图片的 v3 `submit_batch` 确认成功才清理对应快照；失败提示显示于 `qa-focus-error`，图片、文字、卡片草稿、批注全部保留，可直接点「发送」一键重试。

## 4. 草稿是否保存图片及理由

**不保存。** 图片只在 `useQaImages` 的组件内存中（离开专注页即释放）；不改现有文字/批注/选项草稿的存储格式，不把 base64 塞进草稿、`agent.metadata`、服务端 QA store、日志或事件上报。

理由：① 单张上限 2.5 MiB、总量上限 12 MiB（上限 10 张），持久化会让宿主草稿与同步消息膨胀并可能触发宿主 RPC/存储上限；② 现有草稿 schema 没有图片字段，强行扩展需 R184/宿主共同改约；③ 图片像素属于敏感原文，落盘到元数据/日志会扩大泄漏面，且用户在专注页离开后重新进入应显式重选，避免“以为已发送/仍保留”的错觉。文字草稿行为保持不变；图片未发送即离开会丢弃，这是第一/二阶段明确取舍。

## 5. 限制与宿主依据（写在 `shared/qa-images.ts` 顶部注释）

| 限制 | 值 | 依据 |
| --- | --- | --- |
| 类型白名单 | `image/png`、`image/jpeg`、`image/webp`、`image/gif`（`image/jpg` 归一为 jpeg） | 宿主栅格嗅探白名单；SVG/HTML/PDF/BMP/HEIC 拒绝 |
| 单张 base64 JSON | `2.5 * 1024 * 1024 = 2,621,440` UTF-8 字节（`{"data","mimeType"}`；手机整条回传信封同样受此上限约束） | 低于 HtmlFrame 单条 4 MiB（`packages/app/src/html-frame/messages.ts` `MAX_MESSAGE_BYTES`）与宿主单图 base64 4.5 MiB 预算（`@getpaseo/server` 0.22.4 `agent/preprocess-image.js` `MAX_IMAGE_BYTES`） |
| 张数 | `10` | 主动收紧适配手机中继：手机 WebView 逐张回传 + 中继转发，100 张满额会造成超时/内存峰值；宿主 `MAX_IMAGES_PER_PROMPT = 100` 仍是硬上限，10 张远低于它，客户端与服务端同常数拒绝第 11 张 |
| 已选总量 | `12 * 1024 * 1024` 字节（按每张 `{"data","mimeType"}` JSON 累加） | 兼顾日常连续贴多张截图（约 4 张满额 2.5 MiB 或更多常规压缩截图）与手机中继内存/超时预算；远低于宿主 WebSocket `maxPayload = 100 MiB`，服务端 `qaSubmitBatchInputSchema` 按同一常量严校验 |
| 手机原始文件预检 | `32 * 1024 * 1024` 字节 | 早于宿主 `MAX_SOURCE_BYTES = 64 MiB`（base64 字符长度）拒绝，保护 WebView 内存 |
| 去重 | 图片字节（纯 base64 字符串）完全相同即重复，忽略文件名/声明 MIME | 避免重复占额度；重复返回 info 提示，不破坏已有条目 |

桌面/Web 不重编码：损坏/截断图用魔数 + 浏览器 `Image` 解码双重校验后拒绝；原始文件等效超过约 1.96 MiB（10 的 base64/JSON 预算）会提示「图片过大，单张不能超过 2.5 MB」。手机帧内用 canvas：最长边 ≤1600、逐步降质 `0.86→0.4`、必要时按 0.75 缩到 ≥320，PNG 先尝试无损、超预算回退 JPEG（透明底铺宿主 `surface0`），因此静态输出不会触发宿主对动图/矢量图 passthrough 的 2000px 限制。注意：桌面选择超大尺寸**动态 GIF/WebP** 可能通过客户端字节预算却被宿主 passthrough 拒绝；发送失败会保留图片，按第 3 节处理。手机帧 select 的 `max_count`/`too_large`/`decode_failed`/`unsupported`/`read_failed`/`cancel` 都映射为简短中文提示，不静默。

## 6. 隐私与待真机验证

- 模块全程无 `console.*`、无持久化、无 `agent.metadata` 写入；提示只含原因短句，不含 base64/data URL/堆栈/文件系统路径。缩略图仅用内存 data URI 渲染；`toHostImages` 的结果只作为发送载荷。第二阶段服务端只把 `images` 原样交给宿主 `send(..., { images })`（宿主自行落盘上传文件），插件公开 `session-workbench-qa` 严格 8/13/6/3/2/4 白名单、私有 `session-workbench-qa-state`/outbox 与 `session-workbench-choices` 均不含图片 base64 或 `images` 字段。
- 已由独立宿主页在真实 Edge（`CA_BROWSER_CHANNEL=msedge`）验证：Web 桌面 1280 与 390px、浅/深色下的选图/粘贴/拖拽/移除/超限/损坏/纯文字不拦截/横向滚动/对比度；手机分支 `Platform.OS=ios` 下生产组件渲染真实 `iframe` 并执行帧内脚本、canvas 压缩、逐张 `postMessage` 回传与全部提示。
- **真机待验（电脑端无法验证，不得写成已通过）**：iOS/Android 上 Paseo 的真实 `HtmlFrame`（react-native-webview）能否由 `label + input[type=file][multiple]` 实际弹出系统相册/文件选择器；iOS 相册选图是否回传 `change`、取消时是否派发 `cancel`（不派发则取消提示可能不出现，本模块已在收到 change 空选择或 cancel 时提示）；HEIC/云相册图片经系统转码后的 MIME 是否落在白名单；低端真机大图 canvas 内存/耗时与 44px 热区手感；真实宿主深浅主题令牌取值下的最终外观。
- 第二阶段新增真实 Edge + 真实 Node 插件服务栈（真实 `createQaV3Handlers`/`createChoiceHandlers`/`MetadataTransactionManager`，仅宿主传输为协议忠实替身）端到端 `tests/r185-qa-images-focus-browser.mjs`：覆盖真实文件选择器纯发图、Ctrl+V 图片 + 文字、拖拽 + 单张移除、待确认卡片 + 图片、批注 + 图片、失败保留全部图片/文字一键重试复用同幂等键、发送中追加新图只 CAS 清理已发快照；断言宿主收到精确 `images:[{data,mimeType}]` 且元数据零图片泄漏。

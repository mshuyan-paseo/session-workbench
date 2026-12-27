# REQ-86 / R185 问答底部传图模块 · 接线说明（第二阶段）

> 第一阶段只交付独立新模块，**尚未接入** `client/qa/qa-curated-focus.tsx` / `qa-focus-shared.tsx` / 任何现有入口；R184 合入后再按本页接线。

## 1. 唯一公开接口

```ts
import { useQaImages, QaImageBar, toHostImages } from "../image-attach";
// 目录：client/qa/image-attach/index.ts（相对本文件位于 client/qa/ 下时用 "./image-attach"）

const images = useQaImages();                 // 内存状态 + 选图/粘贴/拖拽/手机帧回传/移除/清空
<QaImageBar images={images} theme={theme} compact={compact} />
const payload = toHostImages(images.items);   // [{ data, mimeType }]，纯 base64，无 data: 前缀
```

`images`（`QaImagesController`）字段：`items`、`notice`、`frameToken`、`pickFiles()`、`addFiles(files)`、`remove(id)`、`clear()`、`acceptFrameMessage(value)`、`handleFrameError()`。后两个由 `QaImageBar` 内部消费，业务侧不需要直接调用。组件只用宿主 `PluginTheme` 令牌取色；不新增依赖、不改版本。

## 2. 第二阶段在哪里插入（以 R184 合入后的底部输入框为准）

当前仓库底部工具条在 `client/qa/qa-curated-focus.tsx` 的 `qa-focus-toolbar` / `qa-focus-followup-row`；R184 可能移动/重构这些节点，接线时以**实际持有统一「发送」按钮与 `followText` 的专注页组件**为准：

1. 在该组件顶层调用 `const qaImages = useQaImages();`（只在专注页挂载期间生效：Web 的文档级粘贴/拖拽监听随挂载安装、卸载自动移除）。
2. 在底部工具条内、输入行（`qa-focus-followup-row`）**上方**渲染 `<QaImageBar images={qaImages} theme={theme} compact={compact} />`。桌面/Web 渲染「添加图片」按钮 + 缩略图条；`Platform.OS !== "web"` 自动改为 44px `HtmlFrame` 选图入口 + 原生缩略图条，无需分支代码。
3. **发送可用条件**：把「仅有图片」视为可发送内容。例如现有 `sendDisabled` 的内容判定要加上 `&& qaImages.items.length === 0`；`sendBatch` 开头的空内容 early-return 同样要允许 `qaImages.items.length > 0`。图片必须随同一个统一「发送」动作与文字/选择一起发出，不能另起一条消息。
4. 组装发送载荷时使用 `toHostImages(images.items)`。若 R184 走宿主 SDK，形状是：
   ```ts
   const handle = client.paseo.agents.ref(agentId);
   const outgoing = qaImages.items.slice();          // 冻结本次发送快照
   const hostImages = toHostImages(outgoing);        // [{ data, mimeType }]
   await handle.send(text, { images: hostImages });  // PaseoAgentHandle.send → sendAgentMessage
   ```
   （等价底层：`client.paseo.agents` 对应的 `sendAgentMessage(agentId, text, { images })`；`PaseoAgentSendOptions = SendMessageOptions`。）如果 R184 仍经插件服务端 RPC 发送，必须让该 RPC 把同一个 `hostImages` 数组原样传到宿主 `sendMessage/sendAgentMessage`；在 RPC 未接 images 前不要声称图片已发送。
5. `SendMessageOptions.images[].data` 必须是**纯 base64**：SDK 类型只写 `data: string`；宿主 `writeUploadedImage` 直接 `Buffer.from(input.data, "base64")` 后落盘，带 `data:image/...;base64,` 前缀会解码出坏字节。`toHostImages` 已去掉 `id/fileName/字节数`，只输出 `data` 与 `mimeType`。

## 3. 成功后何时清空 / 失败如何保留

- **成功才清空**：仅当承载图片的那一次宿主发送 Promise 成功 resolve（或服务端 RPC 明确返回已接受）之后，才移除本次已发送的图片；不要在点击时、乐观更新时或读取文件完成时清空。
- 推荐用**发送快照**避免误删发送期间新加的图：`const sentIds = outgoing.map(i => i.id); ...成功后 for (const id of sentIds) qaImages.remove(id);`。若第二阶段像现有 `busy === "send"` 一样在发送期间禁止编辑（输入框已 `editable={busy !== "send"}`），成功后可简化为 `qaImages.clear()`。
- **失败保留**：抛异常、Promise reject、RPC 返回 `ok:false` / `accepted:false` 或超时（结果不确定）时，**一张都不删**，与现有错误提示（`setError(formatDisplayError(...))`）并存；用户可直接重试、换图或手动移除。宿主以 `TooManyImagesError` / `ImageTooLargeError` / 解码失败拒绝时同样保留，由现有发送错误区显示失败原因。
- 现有卡片/多步 legacy 提交若失败后只部分送达，图片归属于哪一步由 R184 统一发送语义决定：**只有实际携带图片且已确认接受的那一步**才能清理对应快照。

## 4. 草稿是否保存图片及理由

**不保存。** 图片只在 `useQaImages` 的组件内存中（离开专注页即释放）；不改现有文字/批注/选项草稿的存储格式，不把 base64 塞进草稿、`agent.metadata`、服务端 QA store、日志或事件上报。

理由：① 单张上限 2.5 MiB、总量上限 32 MiB，持久化会让宿主草稿与同步消息膨胀并可能触发宿主 RPC/存储上限；② 现有草稿 schema 没有图片字段，强行扩展需 R184/宿主共同改约；③ 图片像素属于敏感原文，落盘到元数据/日志会扩大泄漏面，且用户在专注页离开后重新进入应显式重选，避免“以为已发送/仍保留”的错觉。文字草稿行为保持不变；图片未发送即离开会丢弃，这是第一/二阶段明确取舍。

## 5. 限制与宿主依据（写在 `shared/qa-images.ts` 顶部注释）

| 限制 | 值 | 依据 |
| --- | --- | --- |
| 类型白名单 | `image/png`、`image/jpeg`、`image/webp`、`image/gif`（`image/jpg` 归一为 jpeg） | 宿主栅格嗅探白名单；SVG/HTML/PDF/BMP/HEIC 拒绝 |
| 单张 base64 JSON | `2.5 * 1024 * 1024 = 2,621,440` UTF-8 字节（`{"data","mimeType"}`；手机整条回传信封同样受此上限约束） | 低于 HtmlFrame 单条 4 MiB（`packages/app/src/html-frame/messages.ts` `MAX_MESSAGE_BYTES`）与宿主单图 base64 4.5 MiB 预算（`@getpaseo/server` 0.22.4 `agent/preprocess-image.js` `MAX_IMAGE_BYTES`） |
| 张数 | `100` | 宿主 `MAX_IMAGES_PER_PROMPT = 100`；若同批还有宿主/其他来源图片，需合并计入 100 |
| 已选总量 | `32 * 1024 * 1024` 字节（按每张 `{"data","mimeType"}` JSON 累加） | 宿主 WebSocket `maxPayload = 100 MiB`（`protocol/websocket-message-limit.js`）；100 张满额约 250 MiB 必超限，32 MiB 给整条 `send_agent_message_request`（文本/attachments/信封）留 ≥68 MiB 余量，并限制客户端内存峰值 |
| 手机原始文件预检 | `32 * 1024 * 1024` 字节 | 早于宿主 `MAX_SOURCE_BYTES = 64 MiB`（base64 字符长度）拒绝，保护 WebView 内存 |
| 去重 | 图片字节（纯 base64 字符串）完全相同即重复，忽略文件名/声明 MIME | 避免重复占额度；重复返回 info 提示，不破坏已有条目 |

桌面/Web 不重编码：损坏/截断图用魔数 + 浏览器 `Image` 解码双重校验后拒绝；原始文件等效超过约 1.96 MiB（10 的 base64/JSON 预算）会提示「图片过大，单张不能超过 2.5 MB」。手机帧内用 canvas：最长边 ≤1600、逐步降质 `0.86→0.4`、必要时按 0.75 缩到 ≥320，PNG 先尝试无损、超预算回退 JPEG（透明底铺宿主 `surface0`），因此静态输出不会触发宿主对动图/矢量图 passthrough 的 2000px 限制。注意：桌面选择超大尺寸**动态 GIF/WebP** 可能通过客户端字节预算却被宿主 passthrough 拒绝；发送失败会保留图片，按第 3 节处理。手机帧 select 的 `max_count`/`too_large`/`decode_failed`/`unsupported`/`read_failed`/`cancel` 都映射为简短中文提示，不静默。

## 6. 隐私与待真机验证

- 模块全程无 `console.*`、无持久化、无 `agent.metadata` 写入；提示只含原因短句，不含 base64/data URL/堆栈/文件系统路径。缩略图仅用内存 data URI 渲染；`toHostImages` 的结果只作为发送载荷。
- 已由独立宿主页在真实 Edge（`CA_BROWSER_CHANNEL=msedge`）验证：Web 桌面 1280 与 390px、浅/深色下的选图/粘贴/拖拽/移除/超限/损坏/纯文字不拦截/横向滚动/对比度；手机分支 `Platform.OS=ios` 下生产组件渲染真实 `iframe` 并执行帧内脚本、canvas 压缩、逐张 `postMessage` 回传与全部提示。
- **真机待验（电脑端无法验证，不得写成已通过）**：iOS/Android 上 Paseo 的真实 `HtmlFrame`（react-native-webview）能否由 `label + input[type=file][multiple]` 实际弹出系统相册/文件选择器；iOS 相册选图是否回传 `change`、取消时是否派发 `cancel`（不派发则取消提示可能不出现，本模块已在收到 change 空选择或 cancel 时提示）；HEIC/云相册图片经系统转码后的 MIME 是否落在白名单；低端真机大图 canvas 内存/耗时与 44px 热区手感；真实宿主深浅主题令牌取值下的最终外观。

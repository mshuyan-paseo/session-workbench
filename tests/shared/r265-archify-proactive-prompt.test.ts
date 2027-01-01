import test from "node:test";
import assert from "node:assert/strict";
import {
  ARCHIFY_PROACTIVE_MODES,
  sessionWorkbenchSettings,
  type ArchifyProactiveMode,
} from "../../shared/settings.ts";
import { buildArchifyPrompt } from "../../shared/archify-prompt.ts";
import { createArchifyPromptHandlers } from "../../server/archify/index.ts";
import contribute from "../../index.server.ts";
import { createBareServicePaseo } from "./fake-service-paseo.ts";

/**
 * R265（session-workbench v0.9.10）：仅向交互式顶层根会话跨 Provider 注入 Archify 主动调用规则。
 *
 * 覆盖三层契约：
 *  1. shared/archify-prompt.ts 纯函数：off 零注入 / on-demand 精简按需 / proactive 高信噪比规则块，
 *     以及仅 platform==="linux" 的 sshfs 共享盘 /tmp finalize 避坑规则；总长 300–420 字。
 *  2. shared/settings.ts 单一宿主级 additive 设置：archifyProactiveMode 默认 proactive，
 *     旧存储 {}、{keyboardBeacon:true}、{askWithoutCardGuard:...} 全部无损解析。
 *  3. server/archify/index.ts 生命周期 + index.server.ts 完整 contribute 链路：
 *     程序级硬隔离全部子会话/后台/history，appendSystemPrompt=false 零注入，
 *     await 首次 read 的启动竞态、subscribe 优先、read 失败脱敏只记一次并回退默认、
 *     dispose 幂等取消订阅。
 *
 * 本文件位于 tests/shared/，由 package.json 既有 test:unit（tests/shared/*.test.ts）原生纳入
 * node --experimental-strip-types --test 执行，随 npm test 全量运行。
 */

const HEADING = "【Archify 可视化配图规范】";
const TOKEN_PROACTIVE = "[archify explainer: proactive]";
const TOKEN_ON_DEMAND = "[archify explainer: on-demand]";
const SKILL_PATH = "~/.agents/skills/archify/SKILL.md";
const CLI_PATH = "node ~/.agents/skills/archify/bin/archify.mjs";

function ready(values: Record<string, unknown> = {}, revision = "rev-1") {
  return {
    status: "ready" as const,
    revision,
    values: { keyboardBeacon: false, archifyProactiveMode: "proactive", ...values },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function openRequest(overrides: Record<string, any> = {}): any {
  const { capabilities, ...rest } = overrides;
  return {
    agentId: "agent-root",
    workspaceId: "ws-r265",
    provider: "claude",
    cwd: "/workspace/r265-demo",
    reason: "create",
    purpose: "interactive",
    background: false,
    title: "R265 root",
    labels: {},
    metadata: {},
    appendSystemPrompt: ["已有提示词"],
    tools: [{ name: "existing_tool" }],
    env: {},
    mcpServers: {},
    capabilities: {
      tools: true,
      disabledTools: [],
      appendSystemPrompt: true,
      mcpServers: true,
      ...(capabilities ?? {}),
    },
    ...rest,
  };
}

function archifyPrompts(out: any): string[] {
  const prompts = Array.isArray(out?.appendSystemPrompt) ? out.appendSystemPrompt : [];
  return prompts.filter((prompt: unknown) => typeof prompt === "string" && prompt.includes(HEADING));
}

function createManualSettings(options: { read?: () => any } = {}) {
  let listener: undefined | ((state: any) => void | Promise<void>);
  const calls = { subscribe: 0, read: 0, unsubscribe: 0 };
  const settings = {
    subscribe(next: (state: any) => void | Promise<void>) {
      calls.subscribe += 1;
      listener = next;
      return () => {
        calls.unsubscribe += 1;
        if (listener === next) listener = undefined;
      };
    },
    read() {
      calls.read += 1;
      return options.read ? options.read() : Promise.resolve(ready());
    },
  };
  return {
    settings,
    calls,
    emit(state: any) {
      return listener?.(state);
    },
    hasListener: () => listener !== undefined,
  };
}

function createDirectHandler(options: {
  platform?: string;
  read?: () => any;
  log?: (line: string) => void;
} = {}) {
  const lines: string[] = [];
  const controller = createManualSettings({ ...(options.read ? { read: options.read } : {}) });
  const handlers = createArchifyPromptHandlers({
    settings: controller.settings as any,
    platform: options.platform ?? "win32",
    log: options.log ?? ((line: string) => lines.push(line)),
  });
  return { controller, handlers, lines };
}

function createContributeHarness(options: {
  platform?: string;
  read?: () => any;
  logs?: string[];
} = {}) {
  const hooks = new Map<string, (...args: any[]) => any>();
  const removed: string[] = [];
  const logs = options.logs ?? [];
  const calls = { subscribe: 0, read: 0, unsubscribe: 0 };
  let listener: undefined | ((state: any) => void | Promise<void>);
  let definition: any;
  const server = {
    paseo: createBareServicePaseo(),
    addHook(name: string, fn: (...args: any[]) => any) {
      hooks.set(name, fn);
      return () => {
        if (hooks.get(name) === fn) hooks.delete(name);
        removed.push(name);
      };
    },
    handle() {},
    registerSettings(def: any) {
      definition = def;
      return {
        read() {
          calls.read += 1;
          return options.read ? options.read() : Promise.resolve(ready());
        },
        subscribe(fn: (state: any) => void | Promise<void>) {
          calls.subscribe += 1;
          listener = fn;
          return () => {
            calls.unsubscribe += 1;
            if (listener === fn) listener = undefined;
          };
        },
      };
    },
  };
  const cleanup = contribute(server as any, {
    log: (line: string) => logs.push(line),
    archifyPlatform: options.platform ?? "win32",
  }) as unknown as () => Promise<void>;
  return {
    hooks,
    removed,
    logs,
    calls,
    cleanup,
    definition: () => definition,
    emit(state: any) {
      return listener?.(state);
    },
  };
}

async function openChain(h: ReturnType<typeof createContributeHarness>, overrides: Record<string, any> = {}) {
  const hook = h.hooks.get("agent.open.before");
  assert.equal(typeof hook, "function", "contribute 必须注册唯一 agent.open.before 钩子");
  return await hook!(
    { request: openRequest(overrides) },
    { paseo: createBareServicePaseo() },
  ) as any;
}

/* ------------------------------------------------------------------ */
/* 1. 纯函数                                                          */
/* ------------------------------------------------------------------ */

test("R265-PURE-1 off 零注入；on-demand 仅按需生成规则块，含跨 Provider 入口、交付内联预览契约与 linux 专属避坑", () => {
  assert.deepEqual([...ARCHIFY_PROACTIVE_MODES], ["proactive", "on-demand", "off"]);
  const modes: readonly ArchifyProactiveMode[] = ARCHIFY_PROACTIVE_MODES;
  assert.equal(modes.length, 3);

  for (const platform of ["linux", "win32", "darwin", undefined]) {
    assert.equal(
      buildArchifyPrompt("off", platform === undefined ? undefined : { platform }),
      undefined,
      `off 在 ${String(platform)} 必须返回 undefined（零注入）`,
    );
  }

  for (const platform of ["win32", "darwin", "linux"]) {
    const prompt = buildArchifyPrompt("on-demand", { platform });
    assert.equal(typeof prompt, "string", `on-demand/${platform} 必须返回规则块`);
    const text = prompt!;
    assert.ok(text.startsWith(HEADING), "on-demand 标题必须是【Archify 可视化配图规范】");
    assert.ok(text.includes(TOKEN_ON_DEMAND), "必须含 on-demand 模式标记");
    assert.ok(!text.includes(TOKEN_PROACTIVE), "on-demand 不得混入 proactive 标记");
    assert.ok(text.includes("仅当用户明确要求画图/架构图/流程图/一页讲解时"), "必须明确仅在用户显式要求时调用");
    assert.ok(text.includes("不要主动生成"), "必须明确不要主动生成");
    assert.ok(text.includes(SKILL_PATH), "必须给出跨 Provider 统一 SKILL.md 入口");
    assert.ok(text.includes(CLI_PATH), "必须给出可直接运行的 node CLI 路径");
    assert.ok(text.includes("不依赖全局命令"), "必须说明不依赖全局命令");
    assert.ok(text.includes("<workspace>/.archify/<topic>/"), "必须指定产物落盘 .archify/<topic>/");
    assert.ok(text.includes("Git") && text.includes("严禁提交"), "必须严禁把产物提交进 Git 仓库");
    assert.ok(text.includes("同步导出伴随.png") && text.includes(".png"), "必须同步导出伴随 .png");
    assert.ok(text.includes("本地.png路径") && text.includes(".html"), "回复正文必须引用本地 .png 路径与 .html 链接");
    assert.ok(text.includes("桌面/手机聊天消息") && text.includes("本地图附图条"), "必须说明触发桌面与手机聊天消息下方本地图附图条");
    if (platform === "linux") {
      assert.ok(text.includes("sshfs"), "linux 必须提示 sshfs 共享挂载盘");
      assert.ok(text.includes("/e/ai-workspace"), "linux 必须给出 /e/ai-workspace 示例");
      assert.ok(text.includes("/tmp/...") && text.includes("finalize"), "linux 必须先在原生 /tmp 目录完成 finalize");
      assert.ok(text.includes(".html/.svg/.png") && text.includes(".archify"), "linux finalize 后必须把成品拷回工作区 .archify 目录");
      assert.ok(text.includes("Linux避坑"), "linux 规则必须醒目");
    } else {
      assert.ok(!text.includes("sshfs") && !text.includes("/tmp/...") && !text.includes("finalize"), `${platform} 不得追加 linux 专属避坑规则`);
    }
  }
});

test("R265-PURE-2 proactive 高信噪比规则块：高价值主动触发条件、明确刹车线、统一入口与交付契约（300–420 字）", () => {
  const win = buildArchifyPrompt("proactive", { platform: "win32" });
  const linux = buildArchifyPrompt("proactive", { platform: "linux" });
  const mac = buildArchifyPrompt("proactive", { platform: "darwin" });
  const fallback = buildArchifyPrompt("proactive");
  assert.equal(typeof win, "string");
  assert.equal(typeof linux, "string");
  assert.equal(mac, win, "非 linux 平台不得带 linux 专属规则");
  assert.equal(fallback, win, "缺省 platform 等同非 linux");

  const text = win!;
  assert.ok(text.startsWith(HEADING), "proactive 标题必须是【Archify 可视化配图规范】");
  assert.ok(text.includes(TOKEN_PROACTIVE), "必须含 proactive 模式标记");
  assert.ok(!text.includes(TOKEN_ON_DEMAND), "proactive 不得混入 on-demand 标记");

  // 高价值主动触发条件。
  for (const token of [
    "系统/插件架构",
    "多组件/跨主机链路",
    "复杂流程/状态机/时序",
    "多阶段故障根因链",
    "多方案深度对比取舍",
    "一页Explainer",
    "纯文字",
    "全局与因果",
    "主动调用archify出图",
  ]) {
    assert.ok(text.includes(token), `proactive 缺少高价值触发语义：${token}`);
  }

  // 明确刹车线：这些场景一律严禁主动调用。
  for (const token of [
    "刹车线",
    "简单问答",
    "简短结论",
    "状态汇报",
    "常规小改代码",
    "纯操作回执",
    "只要文字/简短回答",
    "子会话/后台任务",
    "一律不主动调用",
  ]) {
    assert.ok(text.includes(token), `proactive 缺少刹车线语义：${token}`);
  }

  // 跨 Provider 统一入口与交付/内联预览契约。
  for (const token of [
    SKILL_PATH,
    CLI_PATH,
    "不依赖全局命令",
    "<workspace>/.archify/<topic>/",
    "Git",
    "严禁提交",
    "同步导出伴随.png",
    "本地.png路径",
    ".html",
    "桌面/手机聊天消息",
    "本地图附图条",
  ]) {
    assert.ok(text.includes(token), `proactive 缺少入口/交付语义：${token}`);
  }

  // 总长度控制：高信噪比精简规则块（含标签/换行）严格不超过 420。
  assert.ok(text.length >= 300 && text.length <= 420, `proactive 基础规则块应在 300–420 字，实际 ${text.length}`);
  assert.equal(text.trim(), text, "规则块首尾不得有无意义空白");
  assert.ok(!text.includes("sshfs") && !text.includes("/tmp/...") && !text.includes("finalize"), "非 linux 不得追加避坑段");

  // 仅 linux 追加 1 句 sshfs /tmp finalize 避坑规则。
  const linuxText = linux!;
  assert.ok(linuxText.startsWith(text), "linux 规则块应保留同一 proactive 基线");
  assert.ok(linuxText.includes("Linux避坑"), "linux 必须追加避坑提示");
  assert.ok(linuxText.includes("sshfs/共享挂载盘"), "linux 必须提示 sshfs/共享挂载盘");
  assert.ok(linuxText.includes("/e/ai-workspace"), "linux 必须给出挂载盘示例");
  assert.ok(linuxText.includes("/tmp/...") && linuxText.includes("finalize"), "linux 必须先在原生 /tmp/... 完成 finalize");
  assert.ok(linuxText.includes(".html/.svg/.png") && linuxText.includes(".archify"), "linux 必须把成品拷回工作区 .archify 目录");
  assert.ok(linuxText.length > text.length && linuxText.length <= text.length + 120, "linux 仅追加 1 句避坑规则，不得膨胀");
});

test("R265-CONTRACT 宿主设置 additive schema：三模式常量、默认 proactive、旧存储与 R186 旧字段无损解析", () => {
  const parse = (input: unknown) => sessionWorkbenchSettings.schema.parse(input);
  assert.equal(sessionWorkbenchSettings.id, "session-workbench");
  assert.equal(sessionWorkbenchSettings.scope, "host");
  assert.equal(sessionWorkbenchSettings.version, 1);

  assert.deepEqual(parse({}), { keyboardBeacon: false, archifyProactiveMode: "proactive" });
  assert.deepEqual(parse({ keyboardBeacon: true }), { keyboardBeacon: true, archifyProactiveMode: "proactive" });
  assert.deepEqual(parse({ archifyProactiveMode: "off" }), { keyboardBeacon: false, archifyProactiveMode: "off" });
  assert.deepEqual(parse({ keyboardBeacon: true, archifyProactiveMode: "on-demand" }), {
    keyboardBeacon: true,
    archifyProactiveMode: "on-demand",
  });
  for (const mode of ARCHIFY_PROACTIVE_MODES) {
    assert.equal(parse({ archifyProactiveMode: mode }).archifyProactiveMode, mode);
  }
  for (const legacy of [{ askWithoutCardGuard: false }, { askWithoutCardGuard: true }, { askWithoutCardGuard: "broken" }, { askWithoutCardGuard: null }]) {
    assert.deepEqual(parse(legacy), { keyboardBeacon: false, archifyProactiveMode: "proactive" }, `R186 旧字段 ${JSON.stringify(legacy)} 必须被安全忽略且不复活`);
  }
  assert.equal(sessionWorkbenchSettings.schema.safeParse({ archifyProactiveMode: "always" }).success, false, "未声明的模式必须拒绝");
});

/* ------------------------------------------------------------------ */
/* 2. 服务端处理器生命周期                                            */
/* ------------------------------------------------------------------ */

test("R265-HANDLER-1 仅交互式顶层根会话注入并保留既有工具/提示词；子会话、后台、history 与能力关闭零注入", async () => {
  const { controller, handlers } = createDirectHandler({ platform: "linux" });
  try {
    const request = openRequest({
      provider: "dsh-managed",
      appendSystemPrompt: ["prior-a", "prior-b"],
      tools: [{ name: "existing_tool" }, { name: "second_tool" }],
    });
    const out = await handlers.openBefore({ request });
    assert.ok(out, "交互式顶层根会话必须注入");
    assert.deepEqual(out!.appendSystemPrompt, [
      "prior-a",
      "prior-b",
      buildArchifyPrompt("proactive", { platform: "linux" }),
    ]);
    assert.deepEqual(out!.tools, request.tools, "必须完整保留上游 tools");
    assert.equal(request.appendSystemPrompt.length, 2, "不得就地修改上游 request");

    // 工具能力关闭仍只应影响工具；本模块只依赖 appendSystemPrompt 能力。
    const toolsDisabled = await handlers.openBefore({
      request: openRequest({ tools: [], capabilities: { tools: false } }),
    });
    assert.deepEqual(archifyPrompts(toolsDisabled), [buildArchifyPrompt("proactive", { platform: "linux" })]);

    const childCases: Array<[string, Record<string, any>]> = [
      ["parentAgentId", { parentAgentId: "parent-1" }],
      ["parentAgent(object)", { parentAgent: { id: "parent-1" } }],
      ["parentAgent(string)", { parentAgent: "parent-1" }],
      ["labels paseo.parent-agent-id", { labels: { "paseo.parent-agent-id": "parent-1" } }],
      ["labels paseo.parent-server-id", { labels: { "paseo.parent-server-id": "server-9" } }],
      ["labels dsh-orchestrator.role=worker", { labels: { "dsh-orchestrator.role": "worker" } }],
      ["background=true", { background: true }],
      ["purpose=history", { purpose: "history" }],
      ["purpose=other", { purpose: "other" }],
    ];
    for (const [name, overrides] of childCases) {
      const result = await handlers.openBefore({ request: openRequest(overrides) });
      assert.equal(result, undefined, `${name} 必须程序级硬隔离零注入`);
    }

    const capDisabled = await handlers.openBefore({
      request: openRequest({ capabilities: { appendSystemPrompt: false } }),
    });
    assert.equal(capDisabled, undefined, "appendSystemPrompt=false 必须零注入");
  } finally {
    handlers.dispose();
  }
  assert.equal(controller.calls.subscribe, 1, "构造时注册且仅注册一次 subscribe");
  assert.equal(controller.calls.read, 1, "构造时立刻启动一次 read");
  assert.equal(controller.calls.unsubscribe, 1, "dispose 必须取消订阅");
});

test("R265-HANDLER-2 settings.subscribe 动态切换即时生效：proactive / on-demand / off 三态", async () => {
  const { controller, handlers } = createDirectHandler({ platform: "win32" });
  try {
    const first = await handlers.openBefore({ request: openRequest() });
    assert.deepEqual(archifyPrompts(first), [buildArchifyPrompt("proactive", { platform: "win32" })]);

    controller.emit(ready({ archifyProactiveMode: "on-demand" }, "rev-2"));
    const demand = await handlers.openBefore({ request: openRequest() });
    assert.deepEqual(archifyPrompts(demand), [buildArchifyPrompt("on-demand", { platform: "win32" })]);

    controller.emit(ready({ archifyProactiveMode: "off" }, "rev-3"));
    const off = await handlers.openBefore({ request: openRequest() });
    assert.equal(off, undefined, "切换到 off 后后续根会话必须零注入");

    controller.emit(ready({ archifyProactiveMode: "proactive" }, "rev-4"));
    const again = await handlers.openBefore({ request: openRequest() });
    assert.deepEqual(archifyPrompts(again), [buildArchifyPrompt("proactive", { platform: "win32" })]);
  } finally {
    handlers.dispose();
  }
});

test("R265-HANDLER-3 启动竞态：慢 read 必须 await 后尊重已保存 off；更晚 subscribe 不被慢 read 旧值覆盖", async () => {
  // 3a：read 未返回前 openBefore 不得提前注入；resolve 为 off 后首条根会话零注入。
  {
    const gate = deferred<any>();
    const { handlers } = createDirectHandler({ platform: "linux", read: () => gate.promise });
    try {
      const pending = handlers.openBefore({ request: openRequest() });
      let settled = false;
      void pending.then(() => { settled = true; });
      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(settled, false, "openBefore 必须等待首次 settings.read() 完成，不得抢跑按默认注入");
      gate.resolve(ready({ archifyProactiveMode: "off" }, "saved-off"));
      assert.equal(await pending, undefined, "重启后首条根会话必须尊重已保存的 off");
    } finally {
      handlers.dispose();
    }
  }

  // 3b：subscribe 已推送 off，随后慢 read 才返回旧 proactive，不得覆盖更新的订阅态。
  {
    const gate = deferred<any>();
    const { controller, handlers } = createDirectHandler({ platform: "win32", read: () => gate.promise });
    try {
      const pending = handlers.openBefore({ request: openRequest() });
      await new Promise(resolve => setTimeout(resolve, 5));
      controller.emit(ready({ archifyProactiveMode: "off" }, "sub-off"));
      gate.resolve(ready({ archifyProactiveMode: "proactive" }, "stale-read"));
      assert.equal(await pending, undefined, "慢 read 旧值绝不能覆盖更晚到达的 subscribe off");
      controller.emit(ready({ archifyProactiveMode: "on-demand" }, "sub-demand"));
      const next = await handlers.openBefore({ request: openRequest() });
      assert.deepEqual(archifyPrompts(next), [buildArchifyPrompt("on-demand", { platform: "win32" })]);
    } finally {
      handlers.dispose();
    }
  }
});

test("R265-HANDLER-4 read() 拒绝或同步抛错：安全回退默认 proactive、脱敏只记一次日志、零未捕获 rejection", async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const secret = "boom /home/alice/private/settings.json token=abc123456789 email=alice@example.com";
    const lines: string[] = [];
    const controller = createManualSettings({ read: () => Promise.reject(new Error(secret)) });
    const handlers = createArchifyPromptHandlers({
      settings: controller.settings as any,
      platform: "win32",
      log: (line: string) => lines.push(line),
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      const first = await handlers.openBefore({ request: openRequest() });
      assert.deepEqual(archifyPrompts(first), [buildArchifyPrompt("proactive", { platform: "win32" })], "read 失败必须回退默认 proactive");
      const second = await handlers.openBefore({ request: openRequest() });
      assert.deepEqual(archifyPrompts(second), [buildArchifyPrompt("proactive", { platform: "win32" })], "回退后后续请求仍按默认模式注入");
      await new Promise(resolve => setTimeout(resolve, 15));
      const archifyLogs = lines.filter(line => line.includes("Archify"));
      assert.equal(archifyLogs.length, 1, `read 失败只记录一次日志，实际：${JSON.stringify(lines)}`);
      assert.ok(archifyLogs[0].includes("proactive") || archifyLogs[0].includes("默认"), "日志应说明已回退默认模式");
      for (const sentinel of ["/home/alice", "abc123456789", "alice@example.com"]) {
        assert.ok(!archifyLogs[0].includes(sentinel), `日志必须脱敏，不得包含 ${sentinel}`);
      }
      assert.equal(unhandled, 0, "read 拒绝不得产生未捕获 rejection");
    } finally {
      handlers.dispose();
    }

    // 同步抛错同样安全收敛。
    const syncLines: string[] = [];
    const syncController = createManualSettings({
      read: () => {
        throw new Error("sync-fail /home/alice/private/settings.json token=sync987654321");
      },
    });
    const syncHandlers = createArchifyPromptHandlers({
      settings: syncController.settings as any,
      platform: "linux",
      log: (line: string) => syncLines.push(line),
    });
    try {
      const out = await syncHandlers.openBefore({ request: openRequest() });
      assert.deepEqual(archifyPrompts(out), [buildArchifyPrompt("proactive", { platform: "linux" })], "同步抛错同样回退 proactive");
      assert.equal(syncLines.filter(line => line.includes("Archify")).length, 1);
      assert.ok(!syncLines.join("\n").includes("/home/alice") && !syncLines.join("\n").includes("sync987654321"));
      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(unhandled, 0, "同步抛错也不得产生未捕获 rejection");
    } finally {
      syncHandlers.dispose();
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("R265-HANDLER-5 dispose 幂等：多次调用只取消订阅一次，关闭后与等待中均零注入", async () => {
  const gate = deferred<any>();
  const { controller, handlers } = createDirectHandler({ platform: "win32", read: () => gate.promise });
  const pending = handlers.openBefore({ request: openRequest() });
  handlers.dispose();
  handlers.dispose();
  handlers.dispose();
  assert.equal(controller.calls.unsubscribe, 1, "dispose 幂等，只取消订阅一次");
  assert.equal(controller.hasListener(), false, "订阅监听已解除");
  gate.resolve(ready({ archifyProactiveMode: "proactive" }, "late"));
  assert.equal(await pending, undefined, "await 期间被 dispose 时不得再注入");
  assert.equal(await handlers.openBefore({ request: openRequest() }), undefined, "dispose 后一律零注入");
  assert.equal(controller.calls.unsubscribe, 1, "dispose 后重复调用不再多次清理");
});

/* ------------------------------------------------------------------ */
/* 3. contribute 完整 agent.open.before 链路                          */
/* ------------------------------------------------------------------ */

test("R265-CHAIN-1 完整链路跨 claude/antigravity/dsh-managed 注入根会话，保留既有 appendSystemPrompt/tools 与 platform 注入", async () => {
  const h = createContributeHarness({ platform: "linux" });
  try {
    for (const provider of ["claude", "antigravity", "dsh-managed"]) {
      const existingTool = { name: "existing_tool" };
      const request = openRequest({
        provider,
        appendSystemPrompt: ["prior"],
        tools: [existingTool],
      });
      const out = await openChain(h, {
        provider,
        appendSystemPrompt: ["prior"],
        tools: [existingTool],
      });
      assert.ok(out, `${provider} 根会话必须得到完整请求对象`);
      assert.deepEqual(archifyPrompts(out), [buildArchifyPrompt("proactive", { platform: "linux" })], `${provider} 必须恰好注入一次 linux proactive 规则块`);
      assert.equal(out.appendSystemPrompt[0], "prior", `${provider} 必须保留上游既有 appendSystemPrompt`);
      assert.equal(out.appendSystemPrompt.at(-1), buildArchifyPrompt("proactive", { platform: "linux" }), `${provider} Archify 规则应串在链末尾`);
      assert.ok(out.tools.includes(existingTool), `${provider} 必须原样保留上游 tools`);
      assert.ok(out.tools.some((tool: any) => tool.name === "requirement_list"), `${provider} 链上既有工具仍保留`);
      assert.equal(request.appendSystemPrompt.length, 1, "上游 request 不得被就地修改");
      assert.equal(request.tools.length, 1, "上游 tools 不得被就地修改");
    }
  } finally {
    await h.cleanup();
  }
  const win = createContributeHarness({ platform: "win32" });
  try {
    const out = await openChain(win);
    assert.deepEqual(archifyPrompts(out), [buildArchifyPrompt("proactive", { platform: "win32" })], "archifyPlatform 测试注入必须生效");
    assert.ok(!archifyPrompts(out)[0].includes("sshfs"), "win32 链路不得注入 linux 避坑规则");
  } finally {
    await win.cleanup();
  }
});

test("R265-CHAIN-2 全量子会话信号、background、history 与 appendSystemPrompt=false 经完整链路零 Archify 注入", async () => {
  const h = createContributeHarness({ platform: "linux" });
  try {
    const signalCases: Array<[string, Record<string, any>]> = [
      ["parentAgentId", { parentAgentId: "parent-1" }],
      ["parentAgent", { parentAgent: { id: "parent-1" } }],
      ["paseo.parent-agent-id", { labels: { "paseo.parent-agent-id": "parent-1" } }],
      ["paseo.parent-server-id", { labels: { "paseo.parent-server-id": "server-1" } }],
      ["dsh-orchestrator.role=worker", { labels: { "dsh-orchestrator.role": "worker" } }],
      ["background=true", { background: true }],
      ["purpose=history", { purpose: "history" }],
    ];
    for (const [name, overrides] of signalCases) {
      const out = await openChain(h, overrides);
      assert.equal(archifyPrompts(out).length, 0, `${name}: 必须零 Archify 注入`);
      const joined = (out?.appendSystemPrompt ?? []).join("\n");
      assert.ok(!joined.includes(HEADING) && !joined.includes("[archify explainer:"), `${name}: 任何提示词都不得包含 Archify 规则`);
    }
    const capOff = await openChain(h, { capabilities: { appendSystemPrompt: false } });
    assert.equal(archifyPrompts(capOff).length, 0, "appendSystemPrompt=false 必须零 Archify 注入");
    assert.ok(!(capOff?.appendSystemPrompt ?? []).join("\n").includes(HEADING));
  } finally {
    await h.cleanup();
  }
});

test("R265-CHAIN-3 settings.subscribe 动态切换经完整链路生效：proactive→off→on-demand，off 只停 Archify 不破坏其余链路", async () => {
  const h = createContributeHarness({ platform: "win32" });
  try {
    const first = await openChain(h);
    assert.deepEqual(archifyPrompts(first), [buildArchifyPrompt("proactive", { platform: "win32" })]);

    h.emit(ready({ archifyProactiveMode: "off" }, "rev-off"));
    const off = await openChain(h);
    assert.equal(archifyPrompts(off).length, 0, "切换 off 后必须零 Archify 注入");
    assert.ok(off, "off 仅关闭 Archify 注入，链上既有目标/需求等输出仍应存在");
    assert.ok(off.tools.some((tool: any) => tool.name === "existing_tool"), "off 不得破坏上游既有 tools");
    assert.ok((off.appendSystemPrompt ?? []).includes("已有提示词"), "off 不得破坏上游既有 appendSystemPrompt");

    h.emit(ready({ archifyProactiveMode: "on-demand" }, "rev-demand"));
    const demand = await openChain(h);
    assert.deepEqual(archifyPrompts(demand), [buildArchifyPrompt("on-demand", { platform: "win32" })], "切回 on-demand 后按精简规则块注入");
  } finally {
    await h.cleanup();
  }
  assert.equal(h.calls.unsubscribe, 1, "contribute cleanup 必须调用 archifyPrompt.dispose 取消订阅");
});

test("R265-CHAIN-4A 重启后首条根会话：完整链路 await 慢 read，已保存 off 零注入不抢跑", async () => {
  const gate = deferred<any>();
  const h = createContributeHarness({ platform: "linux", read: () => gate.promise });
  try {
    const pending = openChain(h);
    let settled = false;
    void pending.then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(settled, false, "完整链路必须等待首次 settings.read()，不得在慢读返回前按默认 proactive 注入");
    gate.resolve(ready({ archifyProactiveMode: "off" }, "saved-off"));
    const out = await pending;
    assert.equal(archifyPrompts(out).length, 0, "慢 read 返回已保存 off 后首条根会话必须零 Archify 注入");
    assert.ok(out && out.tools.some((tool: any) => tool.name === "existing_tool"), "其余链路输出与既有 tools 仍完整");
  } finally {
    await h.cleanup();
  }
});

test("R265-CHAIN-4B 更快 subscribe 更新不被慢 read 旧值覆盖（完整链路）", async () => {
  const gate = deferred<any>();
  const h = createContributeHarness({ platform: "win32", read: () => gate.promise });
  try {
    const pending = openChain(h);
    h.emit(ready({ archifyProactiveMode: "off" }, "sub-off"));
    gate.resolve(ready({ archifyProactiveMode: "proactive" }, "stale-read"));
    const out = await pending;
    assert.equal(archifyPrompts(out).length, 0, "更晚 subscribe off 必须优先于慢 read 旧值 proactive");
    h.emit(ready({ archifyProactiveMode: "on-demand" }, "sub-demand"));
    const next = await openChain(h);
    assert.deepEqual(archifyPrompts(next), [buildArchifyPrompt("on-demand", { platform: "win32" })]);
  } finally {
    await h.cleanup();
  }
});

test("R265-CHAIN-5 read() 报错经完整链路安全回退 proactive、脱敏只记一次日志且无未捕获 rejection", async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  const h = createContributeHarness({
    platform: "linux",
    read: () => Promise.reject(new Error("settings read failed /home/alice/private/settings.json token=abc123456789 email=alice@example.com")),
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 15));
    const first = await openChain(h);
    assert.deepEqual(archifyPrompts(first), [buildArchifyPrompt("proactive", { platform: "linux" })], "read 失败必须回退默认 proactive 规则块");
    const second = await openChain(h);
    assert.deepEqual(archifyPrompts(second), [buildArchifyPrompt("proactive", { platform: "linux" })]);
    await new Promise(resolve => setTimeout(resolve, 20));
    const archifyLogs = h.logs.filter(line => line.includes("Archify"));
    assert.equal(archifyLogs.length, 1, `read 失败只能记录一次 Archify 日志，实际：${JSON.stringify(archifyLogs)}`);
    for (const sentinel of ["/home/alice", "abc123456789", "alice@example.com"]) {
      assert.ok(!archifyLogs[0].includes(sentinel), `日志必须脱敏，不得包含 ${sentinel}`);
    }
    assert.equal(unhandled, 0, "完整链路 read 失败不得产生未捕获 rejection");
  } finally {
    await h.cleanup();
  }
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(unhandled, 0, "cleanup 后仍不得产生未捕获 rejection");
  process.off("unhandledRejection", onUnhandled);
});

test("R265-CHAIN-6 contribute cleanup 解除唯一 open.before 钩子并幂等取消设置订阅", async () => {
  const h = createContributeHarness({ platform: "win32" });
  const out = await openChain(h);
  assert.deepEqual(archifyPrompts(out), [buildArchifyPrompt("proactive", { platform: "win32" })]);
  assert.equal(h.calls.subscribe, 1, "统一入口构造 archify 处理器时注册一次 subscribe");
  assert.equal(h.calls.read, 1, "统一入口构造 archify 处理器时立即读取一次设置");
  assert.equal(h.definition()?.id, "session-workbench", "registerSettings 仍注册同一宿主设置定义");
  await h.cleanup();
  assert.equal(h.calls.unsubscribe, 1, "cleanup 必须调用 archifyPrompt.dispose 取消订阅一次");
  assert.equal(h.hooks.has("agent.open.before"), false, "cleanup 必须解除唯一 agent.open.before 钩子");
  assert.ok(h.removed.includes("agent.open.before"));
  assert.equal(h.hooks.size, 0, "全部钩子解除无泄漏");
  h.emit(ready({ archifyProactiveMode: "off" }, "after-dispose"));
  assert.equal(h.calls.unsubscribe, 1, "cleanup 后幂等不再重复清理");
});

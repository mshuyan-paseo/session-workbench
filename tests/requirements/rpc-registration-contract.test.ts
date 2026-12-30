import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import contribute from "../../index.server.ts";
import { createBareServicePaseo } from "../shared/fake-service-paseo.ts";

/**
 * 242-SW 热修契约守卫（先红后绿）：
 * 加载真实正式入口 index.server.ts 的默认 contribute，程序枚举客户端源码实际引用的
 * 每一个 RPC / 订阅契约（定义来自 shared 下的 defineRpc / defineSubscription 调用），
 * 断言它们全部经 server.handle 注册。期望集合不手写清单：新增客户端 RPC 时自动纳入，
 * 遗漏正式入口注册会在此真实变红（v0.8.6 基线即缺少 requirement-checklist.live）。
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

type ContractKind = "rpc" | "subscription";
interface ContractDefinition {
  exportName: string;
  kind: ContractKind;
  rpcName: string;
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function parseSourceText(file: string, text: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

function parseSource(file: string): ts.SourceFile {
  return parseSourceText(file, readFileSync(file, "utf8"));
}

/** R187 r2：无法静态识别的 RPC 引用写法直接失败，提示改成可识别写法，绝不静默漏报。 */
function unrecognizedRpcReference(file: string, detail: string): Error {
  return new Error(`RPC 引用无法静态识别：${file} ${detail}；请改用可静态识别的命名 import（或直接 ns.契约名 属性访问），不要使用 re-export、命名空间解构/下标/别名、默认导入或动态 import/require`);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return modifiers?.some((modifier) => modifier.kind === kind) === true;
}

/** 单文件内从 @getpaseo/plugin 导入的 defineRpc / defineSubscription 本地别名。 */
function contractFactoryAliases(source: ts.SourceFile): Map<string, ContractKind> {
  const aliases = new Map<string, ContractKind>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== "@getpaseo/plugin") continue;
    if (statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = (element.propertyName ?? element.name).text;
      if (imported === "defineRpc") aliases.set(element.name.text, "rpc");
      if (imported === "defineSubscription") aliases.set(element.name.text, "subscription");
    }
  }
  return aliases;
}

/** 程序枚举 shared 下所有导出的 defineRpc / defineSubscription 契约（实际名称从契约对象读取，兼容常量/模板字面量）。 */
async function collectSharedContracts(root = ROOT): Promise<Map<string, Map<string, ContractDefinition>>> {
  const sharedDir = join(root, "shared");
  const byFile = new Map<string, Map<string, ContractDefinition>>();
  const sharedFiles = listSourceFiles(sharedDir);
  for (const file of sharedFiles) {
    const source = parseSource(file);
    const factories = contractFactoryAliases(source);
    if (factories.size === 0) continue;
    const pending: Array<{ exportName: string; kind: ContractKind }> = [];
    let factoryCalls = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && factories.has(node.expression.text)) {
        factoryCalls += 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement) || !hasModifier(statement, ts.SyntaxKind.ExportKeyword)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer || !ts.isCallExpression(declaration.initializer)) continue;
        const callee = declaration.initializer.expression;
        if (!ts.isIdentifier(callee) || !factories.has(callee.text)) continue;
        const definition = declaration.initializer.arguments[0];
        if (!definition || !ts.isObjectLiteralExpression(definition)) {
          throw new Error(`无法枚举契约 ${relative(root, file)}::${declaration.name.text}：define 调用参数不是对象字面量`);
        }
        pending.push({ exportName: declaration.name.text, kind: factories.get(callee.text)! });
      }
    }
    if (pending.length !== factoryCalls) {
      throw new Error(`契约枚举不完整：${relative(root, file)} 有 ${factoryCalls} 处 defineRpc/defineSubscription 调用，仅枚举到 ${pending.length} 个顶层导出契约`);
    }
    if (pending.length === 0) continue;
    const loaded = await import(pathToFileURL(file).href) as Record<string, unknown>;
    const definitions = new Map<string, ContractDefinition>();
    for (const entry of pending) {
      const value = loaded[entry.exportName] as { name?: unknown; output?: unknown; event?: unknown } | undefined;
      const rpcName = typeof value?.name === "string" ? value.name.trim() : "";
      if (!rpcName) throw new Error(`无法读取契约 ${relative(root, file)}::${entry.exportName} 的运行时 name`);
      if (entry.kind === "rpc" && !("output" in (value ?? {}))) throw new Error(`契约 ${relative(root, file)}::${entry.exportName} 缺少 output`);
      if (entry.kind === "subscription" && !("event" in (value ?? {}))) throw new Error(`契约 ${relative(root, file)}::${entry.exportName} 缺少 event`);
      definitions.set(entry.exportName, { exportName: entry.exportName, kind: entry.kind, rpcName });
    }
    byFile.set(file, definitions);
  }
  // R187 r2：shared 侧对契约模块的转发 re-export 同样无法由本守卫静态追踪，直接失败。
  for (const file of sharedFiles) {
    for (const statement of parseSource(file).statements) {
      if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const target = resolveLocalModule(file, statement.moduleSpecifier.text);
      if (target && byFile.has(target)) throw unrecognizedRpcReference(relative(root, file).replaceAll("\\", "/"), `转发 re-export 自契约模块 ${relative(root, target).replaceAll("\\", "/")}`);
    }
  }
  return byFile;
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}.cjs`, join(base, "index.ts"), join(base, "index.tsx")];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * 分析单个客户端源文件的 RPC/订阅引用（R187 r2：仅识别命名 import（含别名）与命名空间直接属性 ns.契约名）。
 * 无法静态识别的写法（re-export、默认导入、命名空间解构/下标/别名、动态 import/require）直接抛错，不静默漏报。
 */
function analyzeClientRpcSource(root: string, file: string, source: ts.SourceFile, shared: Map<string, Map<string, ContractDefinition>>): string[] {
  const rel = relative(root, file).replaceAll("\\", "/");
  const found: string[] = [];
  const seen = new Set<string>();
  const record = (rpcName: string) => {
    if (seen.has(rpcName)) return;
    seen.add(rpcName);
    found.push(rpcName);
  };
  const namedBindings = new Map<string, string>(); // local -> rpcName
  const namespaceBindings = new Map<string, Map<string, ContractDefinition>>(); // local ns -> shared definitions
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const target = resolveLocalModule(file, statement.moduleSpecifier.text);
    if (!target) continue;
    const definitions = shared.get(target);
    if (!definitions) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) throw unrecognizedRpcReference(rel, `默认导入契约模块 ${statement.moduleSpecifier.text}`);
    const bindings = clause.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaceBindings.set(bindings.name.text, definitions);
      continue;
    }
    if (!ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = (element.propertyName ?? element.name).text;
      const definition = definitions.get(imported);
      if (definition) namedBindings.set(element.name.text, definition.rpcName);
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveLocalModule(file, node.moduleSpecifier.text);
        if (target && shared.has(target)) throw unrecognizedRpcReference(rel, `re-export 自契约模块 ${node.moduleSpecifier.text}`);
      }
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          const local = (element.propertyName ?? element.name).text;
          if (namedBindings.has(local) || namespaceBindings.has(local)) throw unrecognizedRpcReference(rel, `本地 re-export 契约 ${local}`);
        }
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (dynamicImport || requireCall) throw unrecognizedRpcReference(rel, `动态 ${dynamicImport ? "import()" : "require()"} 无法静态确认 RPC 引用`);
    }
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && namespaceBindings.has(node.expression.text)) {
      throw unrecognizedRpcReference(rel, `命名空间下标访问 ${node.expression.text}[...]`);
    }
    if (ts.isIdentifier(node)) {
      const rpcName = namedBindings.get(node.text);
      if (rpcName) record(rpcName);
      const definitions = namespaceBindings.get(node.text);
      if (definitions) {
        const parent = node.parent;
        const directProperty = parent && ts.isPropertyAccessExpression(parent) && parent.expression === node;
        if (!directProperty) throw unrecognizedRpcReference(rel, `命名空间解构/别名/非直接属性访问 ${node.text}`);
      }
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const definitions = namespaceBindings.get(node.expression.text);
      const definition = definitions?.get(node.name.text);
      if (definition) record(definition.rpcName);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** 读客户端全部源码（正式客户端入口 + client/ 递归），返回 契约名 → 引用它的客户端文件相对路径。 */
async function enumerateClientRpcReferences(root = ROOT): Promise<Map<string, Set<string>>> {
  const shared = await collectSharedContracts(root);
  const clientFiles = [
    ...["index.client.ts", "index.client.tsx"].map((name) => join(root, name)).filter((file) => existsSync(file)),
    ...listSourceFiles(join(root, "client")),
  ];
  const references = new Map<string, Set<string>>();
  for (const file of clientFiles) {
    const rel = relative(root, file).replaceAll("\\", "/");
    for (const rpcName of analyzeClientRpcSource(root, file, parseSource(file), shared)) {
      let files = references.get(rpcName);
      if (!files) { files = new Set(); references.set(rpcName, files); }
      files.add(rel);
    }
  }
  return references;
}

interface FakeRegistrationServer {
  server: {
    addHook: (name: string, fn: (...args: any[]) => any) => () => void;
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => () => void;
    registerSettings: (definition: any) => { read: () => Promise<any>; subscribe: () => () => void };
  };
  hooks: Map<string, (...args: any[]) => any>;
  handlers: Map<string, (...args: any[]) => any>;
}

/** 真实 index.server.ts 默认入口 + 记录型宿主替身（只记录注册面，不触发宿主 I/O）。 */
function createRegistrationServer(): FakeRegistrationServer {
  const hooks = new Map<string, (...args: any[]) => any>();
  const handlers = new Map<string, (...args: any[]) => any>();
  const server = {
    paseo: createBareServicePaseo(),
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(contract: { name: string }, fn: (...args: any[]) => any) {
      if (handlers.has(contract.name)) throw new Error(`重复注册 RPC/订阅：${contract.name}`);
      handlers.set(contract.name, fn);
      return () => { handlers.delete(contract.name); };
    },
    registerSettings(definition: any) {
      return { read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }), subscribe: () => () => {} };
    },
  };
  return { server, hooks, handlers };
}

describe("RPC registration contract：正式入口对客户端引用的 RPC/订阅全覆盖（程序枚举）", () => {
  it("真实 index.server.ts 默认贡献注册客户端实际引用的每一个 RPC 与订阅", async () => {
    const clientReferences = await enumerateClientRpcReferences();
    // 反空集/反解析退化正控：枚举器必须同时看见需求面板的 live RPC 与批注订阅。
    expect(clientReferences.get("requirement-checklist.live")).toContain("client/requirements/requirement-panel.tsx");
    expect(clientReferences.get("annotations.state.watch")?.size ?? 0).toBeGreaterThan(0);

    const registration = createRegistrationServer();
    const cleanup = contribute(registration.server as any, { log: () => {} });
    try {
      const registered = new Set(registration.handlers.keys());
      const missing = [...clientReferences.entries()]
        .filter(([name]) => !registered.has(name))
        .map(([name, files]) => `${name}（引用：${[...files].sort().join("、")}）`)
        .sort();
      expect(missing, "正式入口 index.server.ts 必须注册客户端引用的每个 RPC/订阅").toEqual([]);
    } finally {
      await cleanup();
    }
  });
});

describe("R187 r2 契约守卫静态边界：无法静态识别的引用写法直接失败，不静默漏掉", () => {
  const fixtureFile = join(ROOT, "client", "requirements", "__r187_static_guard_fixture__.ts");
  // Shared contract definitions are immutable for this suite: parse/import them once instead of
  // re-scanning every shared module for each of the 12 synthetic-source cases (keeps the 5s timeout deterministic).
  let sharedContracts: Promise<Map<string, Map<string, ContractDefinition>>> | undefined;
  const analyze = async (text: string): Promise<string[]> => {
    sharedContracts ??= collectSharedContracts(ROOT);
    const shared = await sharedContracts;
    return analyzeClientRpcSource(ROOT, fixtureFile, parseSourceText(fixtureFile, text), shared);
  };
  const rejection = /RPC 引用无法静态识别/;

  it("可静态识别的写法继续正常枚举：命名导入（含别名）与命名空间直接属性访问 ns.契约名", async () => {
    expect(await analyze([
      'import { requirementRpc as control, requirementLiveRpc } from "../../shared/contracts";',
      "export const used = [control, requirementLiveRpc];",
    ].join("\n"))).toEqual(["requirement-checklist.control", "requirement-checklist.live"]);
    expect(await analyze([
      'import * as contracts from "../../shared/contracts";',
      "export const used = contracts.requirementLiveRpc;",
    ].join("\n"))).toEqual(["requirement-checklist.live"]);
  });

  it("re-export（具名/星号/本地再导出）、命名空间解构或下标、动态 import/require、默认导入均直接抛错并提示改用可识别写法", async () => {
    const unsupported: Array<[string, string]> = [
      ["具名转发 re-export", 'export { requirementRpc } from "../../shared/contracts";'],
      ["星号转发 re-export", 'export * from "../../shared/contracts";'],
      ["已导入契约本地再导出", 'import { requirementRpc } from "../../shared/contracts";\nexport { requirementRpc };'],
      ["命名空间解构", 'import * as contracts from "../../shared/contracts";\nconst { requirementRpc } = contracts;\nexport const used = requirementRpc;'],
      ["命名空间下标", 'import * as contracts from "../../shared/contracts";\nexport const used = contracts["requirementRpc"];'],
      ["命名空间别名", 'import * as contracts from "../../shared/contracts";\nconst alias = contracts;\nexport const used = alias;'],
      ["动态 import 字面量", 'export async function load() { return await import("../../shared/contracts.ts"); }'],
      ["动态 import 非字面量", "export async function load(name: string) { return await import(name); }"],
      ["require 调用", 'export const contracts = require("../../shared/contracts.ts");'],
      ["默认导入契约模块", 'import contracts from "../../shared/contracts";\nexport const used = contracts;'],
    ];
    for (const [label, source] of unsupported) {
      await expect(analyze(source), `${label} 必须显式失败`).rejects.toThrow(rejection);
    }
  });
});

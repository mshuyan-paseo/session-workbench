/**
 * R235-r2 D-C3/S-C2：唯一服务端有界全量枚举层。
 *
 * Paseo 0.23.1 `agents.list` 默认按可变 `updated_at DESC, id ASC` 键集分页（每页上限 200）；
 * 翻页期间被更新/新建的会话会前移越过游标而被静默跳过。全部 7 处服务端全量枚举统一经本助手：
 * - 每页显式传不可变排序 `sort: [{ key: "created_at", direction: "asc" }]`；
 * - 统一 seenCursors 防游标环、最大页数上限、hasMore=true 却缺失 nextCursor 的止损；
 * - 显式返回 `complete: boolean`（页上限/游标异常/畸形页一律 false），调用方保守处理。
 */

export type AgentEnumerationReason = "complete" | "page_cap" | "missing_cursor" | "cursor_cycle" | "invalid_page";

export interface AgentEnumerationRequest {
  filter?: Record<string, unknown>;
  sort: Array<{ key: "created_at"; direction: "asc" }>;
  page: { limit: number; cursor?: string };
}

export interface AgentEnumerationPage<TEntry = unknown> {
  entries?: readonly TEntry[] | null;
  pageInfo?: {
    hasMore?: unknown;
    nextCursor?: unknown;
    cursor?: unknown;
  } | null;
}

export interface EnumerateAllAgentsOptions<TEntry = unknown> {
  list: (request: AgentEnumerationRequest) => Promise<AgentEnumerationPage<TEntry> | null | undefined>;
  filter?: Record<string, unknown>;
  /** Page size (default 200, matching the real host page cap). */
  limit?: number;
  /** Maximum pages to walk (default 50). Exceeding it returns complete:false reason page_cap. */
  maxPages?: number;
}

export interface AgentEnumerationResult<TEntry = unknown> {
  entries: TEntry[];
  /** True only when the host definitively reported hasMore!==true on the final page without cursor anomalies. */
  complete: boolean;
  pages: number;
  reason: AgentEnumerationReason;
}

/** Canonical immutable ordering: creation time ascending; ties broken by id asc in the helper cursor. */
export function agentEnumerationSort(): Array<{ key: "created_at"; direction: "asc" }> {
  return [{ key: "created_at", direction: "asc" }];
}

export async function enumerateAllAgents<TEntry = unknown>(
  options: EnumerateAllAgentsOptions<TEntry>,
): Promise<AgentEnumerationResult<TEntry>> {
  const limit = Math.max(1, Math.floor(options.limit ?? 200));
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 50));
  const entries: TEntry[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const request: AgentEnumerationRequest = {
      ...(options.filter !== undefined ? { filter: options.filter } : {}),
      sort: agentEnumerationSort(),
      page: { limit, ...(cursor !== undefined ? { cursor } : {}) },
    };
    const result = await options.list(request);
    pages += 1;
    if (!result || !Array.isArray(result.entries)) {
      return { entries: [], complete: false, pages, reason: "invalid_page" };
    }
    const pageInfo = result.pageInfo;
    // R235-r3 F-R2-01：pageInfo 必须为纯对象且 hasMore 严格为 boolean；缺失/null/数组/缺字段/字符串
    // 一律 invalid_page（fail-closed），绝不因可选链或宽松 !== true 把畸形首屏误报为 complete。
    if (pageInfo === null || typeof pageInfo !== "object" || Array.isArray(pageInfo) || typeof pageInfo.hasMore !== "boolean") {
      return { entries: [], complete: false, pages, reason: "invalid_page" };
    }
    for (const entry of result.entries) entries.push(entry);
    if (pageInfo.hasMore !== true) {
      return { entries, complete: true, pages, reason: "complete" };
    }
    const rawNext: unknown = pageInfo.nextCursor ?? pageInfo.cursor;
    if (typeof rawNext !== "string" || rawNext.length === 0) {
      return { entries, complete: false, pages, reason: "missing_cursor" };
    }
    if (rawNext === cursor || seenCursors.has(rawNext)) {
      return { entries, complete: false, pages, reason: "cursor_cycle" };
    }
    seenCursors.add(rawNext);
    cursor = rawNext;
  }
  return { entries, complete: false, pages, reason: "page_cap" };
}

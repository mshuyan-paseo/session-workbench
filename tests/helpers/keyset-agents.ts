/**
 * R235-r2 test support: faithful Paseo 0.23.1 agents.list keyset pagination simulator.
 *
 * - No explicit `sort` → host default mutable `updated_at DESC, id ASC`.
 * - Explicit `sort: [{ key: "created_at", direction: "asc" }]` → immutable `created_at ASC, id ASC`.
 * - Cursor is the opaque last-row keyset position; rows that move ahead of it after page 1 are skipped,
 *   exactly like the real daemon's keyset walk.
 */
export interface KeysetAgentRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  payload: Record<string, any>;
}

export interface KeysetSortKey {
  key: string;
  direction: "asc" | "desc";
}

export interface KeysetPagerOptions {
  rows: KeysetAgentRow[];
  /** Simulates concurrent host activity after a page snapshot was produced. */
  afterPage?: (pageNumber: number, result: any) => void;
  /** Optional scripted response override (cursor cycle / missing cursor / page cap tests). */
  fault?: (pageNumber: number, result: any) => any;
}

interface CursorPayload {
  values: Array<string | number>;
  id: string;
}

function valueOf(row: KeysetAgentRow, key: string): string | number {
  if (key === "updated_at") return row.updatedAt;
  if (key === "created_at") return row.createdAt;
  if (key === "id") return row.id;
  throw new Error(`unsupported test sort key: ${key}`);
}

function compareValues(a: string | number, b: string | number, direction: "asc" | "desc"): number {
  if (a === b) return 0;
  const asc = a < b ? -1 : 1;
  return direction === "desc" ? -asc : asc;
}

function compareRows(a: KeysetAgentRow, b: KeysetAgentRow, sort: readonly KeysetSortKey[]): number {
  for (const spec of sort) {
    const cmp = compareValues(valueOf(a, spec.key), valueOf(b, spec.key), spec.direction);
    if (cmp !== 0) return cmp;
  }
  return compareValues(a.id, b.id, "asc");
}

function encodeCursor(row: KeysetAgentRow, sort: readonly KeysetSortKey[]): string {
  const payload: CursorPayload = { values: sort.map(spec => valueOf(row, spec.key)), id: row.id };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorPayload | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.values) || typeof parsed.id !== "string") return null;
    return parsed as CursorPayload;
  } catch {
    return null;
  }
}

function afterCursor(row: KeysetAgentRow, cursor: CursorPayload, sort: readonly KeysetSortKey[]): boolean {
  for (let i = 0; i < sort.length; i += 1) {
    const spec = sort[i]!;
    const cmp = compareValues(valueOf(row, spec.key), cursor.values[i]!, spec.direction);
    if (cmp !== 0) return cmp > 0;
  }
  return compareValues(row.id, cursor.id, "asc") > 0;
}

export function createKeysetAgentPager(options: KeysetPagerOptions) {
  const rows = options.rows;
  const calls: any[] = [];
  return {
    rows,
    calls,
    async list(opts: any = {}) {
      calls.push(opts);
      const pageNumber = calls.length;
      let filtered = rows.filter(row => {
        const labels = opts?.filter?.labels;
        if (labels && typeof labels === "object") {
          for (const [key, expected] of Object.entries(labels)) {
            if (row.payload.labels?.[key] !== expected) return false;
          }
        }
        if (opts?.filter?.includeArchived !== true && row.payload.archivedAt) return false;
        return true;
      });
      const sort: KeysetSortKey[] = Array.isArray(opts?.sort) && opts.sort.length > 0
        ? opts.sort
        : [{ key: "updated_at", direction: "desc" }, { key: "id", direction: "asc" }];
      filtered = [...filtered].sort((a, b) => compareRows(a, b, sort));
      const rawCursor = opts?.page?.cursor;
      if (typeof rawCursor === "string" && rawCursor.length > 0) {
        const cursor = decodeCursor(rawCursor);
        if (cursor) filtered = filtered.filter(row => afterCursor(row, cursor, sort));
      }
      const limit = typeof opts?.page?.limit === "number" ? opts.page.limit : 200;
      const pageRows = filtered.slice(0, limit);
      const hasMore = filtered.length > limit;
      const last = pageRows[pageRows.length - 1];
      const result = {
        entries: pageRows.map(row => ({ agent: structuredClone(row.payload) })),
        pageInfo: {
          hasMore,
          nextCursor: hasMore && last ? encodeCursor(last, sort) : null,
          prevCursor: null,
        },
        requestId: `keyset-${pageNumber}`,
      };
      options.afterPage?.(pageNumber, result);
      return options.fault ? options.fault(pageNumber, result) : result;
    },
  };
}

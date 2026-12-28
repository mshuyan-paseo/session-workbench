/**
 * V14 P1-09 纯规划器：从需求账本前后状态与整批入参推导租约动作。
 * 零 I/O、零权威/端口引用、零 token；只产出域名计划或抛结构化业务拒绝。
 * 规则见 DESIGN-p1-09 §4 与 DECISIONS D-3/D-4/D-7。
 */
import type { RequirementItem } from "../../shared/contracts.ts";
import { isMergedRequirement, isOpenRequirement } from "../../shared/requirements.ts";
import type { UpsertEntry } from "./service.ts";
import { domainRequiredError, RequirementLeaseToolError } from "./lease-errors.ts";

const DOMAIN_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * M1：入列 area 比较的唯一规范化（只用于比较，绝不写回存储的 area）。
 * 返工 #2 M1：先剥离 Unicode Default_Ignorable_Code_Point 及不可见格式/组合/控制符，
 * 再 NFKC，再剥离一次（NFKC 可能产生新的可忽略/组合码点）+ trim + 小写折叠。
 * 覆盖 variation selectors(U+FE00–FE0F/U+E0100…)、CGJ(U+034F)、蒙古自由变体(U+180B–180D)、
 * 韩文填充(U+115F/1160/U+3164)、tags/bidi/既有零宽等；不做字符黑名单。
 */
export function normalizeEnrolledAreaKey(value: string | undefined | null): string {
  if (typeof value !== "string") return "";
  const invisible = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Mn}\p{Me}\p{Cc}]/gu;
  return value
    .replace(invisible, "")
    .normalize("NFKC")
    .replace(invisible, "")
    .trim()
    .toLowerCase();
}

export interface LeaseDomainOption { domain: string; description: string; }

/** 由受信任引导构造；字段均来自本机受保护配置 + 受保护注册表，绝不来自工具入参。 */
export interface LeaseBindingPolicy {
  repo: string;
  /** 已登记（受保护注册表）的域 id；显式 domain 必须是其一。 */
  registeredDomains: ReadonlySet<string>;
  /** 本机 enforce===true 且已登记的域；只有这些参与强制。 */
  enforcedDomains: ReadonlySet<string>;
  /** 入列 area 键（trim + lower）：仓名及已登记域 id/别名。仅 enforcedDomains 非空时有意义。 */
  enrolledAreaKeys: ReadonlySet<string>;
  /** DOMAIN_REQUIRED 回显：仅域名 + 一句说明，无路径/token。 */
  domainOptions: readonly LeaseDomainOption[];
}

export interface LeasePlan {
  agentId: string;
  /** 本次必须持有（新取或复用复核）的域，已排序去重。 */
  acquire: string[];
  /** 本地落盘成功后应释放的域，已排序去重。 */
  releaseAfter: string[];
  /** M8：按关闭状态/入口细分的墓碑原因（仅 releaseAfter 中的域）。 */
  releaseReasons?: Readonly<Record<string, string>>;
}

export interface UpsertLeasePlanningInput {
  agentId: string;
  beforeItems: readonly RequirementItem[];
  entries: readonly UpsertEntry[];
  finalItems: readonly RequirementItem[];
  createdIds: readonly string[];
  /** 本次实际新增/显式更新/自动改写的最终条目 id（含自动解阻与合并改指）。 */
  touchedIds: Iterable<string>;
}

function boundOpen(item: Pick<RequirementItem, "domain" | "status" | "mergedInto"> | undefined): item is Pick<RequirementItem, "domain" | "status" | "mergedInto"> & { domain: string } {
  return Boolean(item) && typeof item!.domain === "string" && item!.domain.length > 0 && !isMergedRequirement(item as RequirementItem) && isOpenRequirement(item as RequirementItem);
}

function hasExplicitDomain(item: Pick<RequirementItem, "domain"> | undefined): boolean {
  return Boolean(item) && typeof item!.domain === "string" && item!.domain.trim().length > 0;
}

function openDomains(items: readonly RequirementItem[]): Set<string> {
  const out = new Set<string>();
  for (const item of items) if (boundOpen(item)) out.add(item.domain);
  return out;
}

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function invalidDomain(index: number | undefined): RequirementLeaseToolError {
  return new RequirementLeaseToolError("LEASE_DOMAIN_INVALID", false, "LEASE_DOMAIN_INVALID：domain 必须是受保护注册表中已登记的域 id（小写字母数字与连字符），且不能是内置集成锁；本次整批未写入。", { itemId: index === undefined ? undefined : `第 ${index + 1} 条` });
}

function normalizeExplicitDomain(entry: UpsertEntry, policy: LeaseBindingPolicy, index: number): string | undefined {
  if (entry.domain === undefined) return undefined;
  if (typeof entry.domain !== "string") throw invalidDomain(index);
  const value = entry.domain.trim();
  if (!value || value.length > 64 || !DOMAIN_RE.test(value) || value === "__merge__") throw invalidDomain(index);
  if (!policy.enforcedDomains.has(value) && !policy.registeredDomains.has(value)) throw invalidDomain(index);
  return value;
}

/**
 * 校验 D-3/D-4 与绑定不可变/并入同域规则，并计算 upsert 的租约计划。
 * 纯内存；任何抛错都必须发生在本地写盘与任何权威调用之前（整批零写）。
 */
export function planUpsertLease(policy: LeaseBindingPolicy, input: UpsertLeasePlanningInput): LeasePlan {
  const { entries, finalItems, createdIds, touchedIds, agentId } = input;
  const enforced = policy.enforcedDomains;
  const byId = new Map(finalItems.map(item => [item.id, item]));
  const beforeById = new Map(input.beforeItems.map(item => [item.id, item]));
  const explicitDomains = new Map<number, string | undefined>();

  entries.forEach((entry, index) => {
    if (entry.id !== undefined) {
      const original = beforeById.get(entry.id);
      if (original && typeof original.domain === "string" && original.domain.length > 0 && entry.domain !== undefined) {
        const attempted = typeof entry.domain === "string" ? entry.domain.trim() : entry.domain;
        if (attempted !== original.domain) {
          throw new RequirementLeaseToolError("LEASE_BINDING_IMMUTABLE", false, `LEASE_BINDING_IMMUTABLE：需求 ${entry.id} 已绑定域 ${original.domain}，不可改写或清除 domain；本次整批未写入。`, { itemId: entry.id });
        }
      }
    }
    // M9：已绑定条目任何显式值（含空串/空白/null 或非法/未登记值）只要不等于原绑定，均按不可改写/清除处理；
    // 必须先于通用格式校验，保证清域得到完整稳定码 LEASE_BINDING_IMMUTABLE。
    const boundBefore = entry.id !== undefined ? beforeById.get(entry.id) : undefined;
    if (boundBefore && typeof boundBefore.domain === "string" && boundBefore.domain.length > 0 && entry.domain !== undefined) {
      const candidate = typeof entry.domain === "string" ? entry.domain.trim() : "";
      if (candidate !== boundBefore.domain) {
        throw new RequirementLeaseToolError("LEASE_BINDING_IMMUTABLE", false, `LEASE_BINDING_IMMUTABLE：需求 ${entry.id} 已绑定域 ${boundBefore.domain}，不可改写或清除 domain；本次整批未写入。`, { itemId: entry.id });
      }
    }
    const explicit = normalizeExplicitDomain(entry, policy, index);
    explicitDomains.set(index, explicit);
    if (entry.id !== undefined) {
      const original = beforeById.get(entry.id);
      if (original && typeof original.domain === "string" && original.domain.length > 0) {
        // 已绑定（含已并入保留的绑定）：禁止改域或清域。
        if (entry.domain !== undefined && explicit !== original.domain) {
          throw new RequirementLeaseToolError("LEASE_BINDING_IMMUTABLE", false, `LEASE_BINDING_IMMUTABLE：需求 ${entry.id} 已绑定域 ${original.domain}，不可改写或清除 domain；本次整批未写入。`, { itemId: entry.id });
        }
      }
    }
  });

  // M1（取代旧“只看新建”判定）：按本批写入后的最终状态检查 D-4。
  // 最终开放 + 规范化 area 命中入列键 + 没有 domain => 整批 DOMAIN_REQUIRED；
  // 唯一豁免 grandfather：本批之前已存在、已开放、入列 area 已命中、无 domain，且本批未改 area（规范化后相同）。
  if (enforced.size > 0) {
    const enrolledKeys = new Set([...policy.enrolledAreaKeys].map(normalizeEnrolledAreaKey).filter(Boolean));
    let missing = false;
    for (const finalItem of finalItems) {
      if (!isOpenRequirement(finalItem)) continue;
      if (hasExplicitDomain(finalItem)) continue;
      const finalArea = normalizeEnrolledAreaKey(finalItem.area);
      if (!finalArea || !enrolledKeys.has(finalArea)) continue;
      const original = beforeById.get(finalItem.id);
      let grandfathered = false;
      if (original && isOpenRequirement(original) && !hasExplicitDomain(original)) {
        const originalArea = normalizeEnrolledAreaKey(original.area);
        if (originalArea && enrolledKeys.has(originalArea)) {
          const entry = entries.find(candidate => candidate.id === finalItem.id);
          const areaChanged = Boolean(entry && entry.area !== undefined && normalizeEnrolledAreaKey(entry.area) !== originalArea);
          if (!areaChanged) grandfathered = true;
        }
      }
      if (!grandfathered) { missing = true; break; }
    }
    if (missing) throw domainRequiredError(policy.repo, [...policy.domainOptions]);
  }

  // 合并：带域源条目并入后，目标最终必须仍归同一域且开放，租约继续覆盖该域。
  entries.forEach((entry, index) => {
    if (typeof entry.mergedInto !== "string" || entry.mergedInto.trim() === "") return;
    if (entry.id === undefined) return;
    const original = beforeById.get(entry.id);
    if (!original || typeof original.domain !== "string" || original.domain.length === 0) return;
    const targetId = entry.mergedInto.trim();
    const target = byId.get(targetId);
    if (!target || target.domain !== original.domain || !isOpenRequirement(target)) {
      throw new RequirementLeaseToolError("LEASE_MERGE_DOMAIN_CONFLICT", false, `LEASE_MERGE_DOMAIN_CONFLICT：带域需求 ${entry.id}（${original.domain}）只能并入同一域且仍开放的目标，且目标须在同批保持/声明相同 domain；本次整批未写入。`, { itemId: entry.id, conflictingDomainId: target?.domain && DOMAIN_RE.test(target.domain) ? target.domain : undefined });
    }
  });

  const touched = new Set<string>([...createdIds, ...touchedIds]);
  const acquire = new Set<string>();
  for (const id of touched) {
    const item = byId.get(id);
    if (!item || !boundOpen(item)) continue;
    if (enforced.has(item.domain)) acquire.add(item.domain);
  }

  const beforeOpen = openDomains(input.beforeItems);
  const afterOpen = openDomains(finalItems);
  const releaseAfter = new Set<string>();
  for (const domain of beforeOpen) {
    if (enforced.has(domain) && !afterOpen.has(domain)) releaseAfter.add(domain);
  }
  const releaseReasons: Record<string, string> = {};
  for (const domain of releaseAfter) {
    const closedCancelled = input.beforeItems.some(before => {
      if (!boundOpen(before) || before.domain !== domain) return false;
      const after = byId.get(before.id);
      return Boolean(after) && after!.status === "cancelled" && !boundOpen(after);
    });
    releaseReasons[domain] = closedCancelled ? "REQUIREMENT_CLOSED_CANCELLED" : "REQUIREMENT_CLOSED_DONE";
  }
  return { agentId, acquire: sorted(acquire), releaseAfter: sorted(releaseAfter), ...(releaseAfter.size > 0 ? { releaseReasons } : {}) };
}

/** 面板 set_status 等关闭路径：只需计算本地写成功后应释放的域（不获取新租约）。 */
export function planReleaseAfterClose(policy: LeaseBindingPolicy, input: { agentId: string; beforeItems: readonly RequirementItem[]; afterItems: readonly RequirementItem[]; source?: "PANEL" | "UPSERT"; status?: "done" | "cancelled" }): LeasePlan {
  const beforeOpen = openDomains(input.beforeItems);
  const afterOpen = openDomains(input.afterItems);
  const releaseAfter: string[] = [];
  for (const domain of beforeOpen) {
    if (policy.enforcedDomains.has(domain) && !afterOpen.has(domain)) releaseAfter.push(domain);
  }
  const statusSuffix = input.status === "cancelled" ? "CANCELLED" : "DONE";
  const entrySuffix = input.source === "PANEL" ? "_PANEL" : "";
  const releaseReasons: Record<string, string> = {};
  for (const domain of releaseAfter) releaseReasons[domain] = `REQUIREMENT_CLOSED_${statusSuffix}${entrySuffix}`;
  return { agentId: input.agentId, acquire: [], releaseAfter: sorted(releaseAfter), ...(releaseAfter.length > 0 ? { releaseReasons } : {}) };
}

/** 归档时本会话账本中仍开放的受管域（恢复失败无 tracked capability 时用于保留墓碑义务）。 */
export function openEnforcedDomains(policy: LeaseBindingPolicy, items: readonly RequirementItem[]): string[] {
  const domains = new Set<string>();
  for (const item of items) if (boundOpen(item) && policy.enforcedDomains.has(item.domain)) domains.add(item.domain);
  return sorted(domains);
}

/** 归档：该会话所有仍被跟踪的入列域（含仍有开放条目的域）都要释放。 */
export function allEnforcedDomains(policy: LeaseBindingPolicy): string[] {
  return sorted(policy.enforcedDomains);
}

import { isChildSessionSignals } from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";

/**
 * R122 审查 S-01 / M-01：宿主实时快照守卫。
 * @getpaseo/client 0.22.4 真实 `agents.ref(id).refresh()` 契约返回
 * `{ agent: PaseoAgent; project } | null`；测试/嵌入替身也可能直接返回代理快照对象。
 * 解析后必须是非数组对象且 id 为非空字符串、与预期 agentId 完全一致，否则 fail-closed。
 */
interface LiveQaAgentSnapshot {
  id?: unknown;
  parentAgentId?: unknown;
  parentAgent?: unknown;
  labels?: Readonly<Record<string, unknown>> | null;
  background?: unknown;
  archivedAt?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseLiveQaAgentSnapshot(value: unknown): LiveQaAgentSnapshot | null {
  if (!isRecord(value)) return null;
  // 真实 wrapper 带自有 agent 字段：只接受其中为合法对象的快照；{agent:null}/{agent:42} 明确拒绝。
  const candidate: unknown = Object.hasOwn(value, "agent") ? value.agent : value;
  if (!isRecord(candidate)) return null;
  if (typeof candidate.id !== "string" || candidate.id.trim().length === 0) return null;
  return candidate as LiveQaAgentSnapshot;
}

function snapshotArchived(snapshot: LiveQaAgentSnapshot): boolean {
  return Boolean(snapshot.archivedAt);
}

function snapshotBackground(snapshot: LiveQaAgentSnapshot): boolean {
  return snapshot.background === true;
}

function snapshotIsChild(snapshot: LiveQaAgentSnapshot): boolean {
  return isChildSessionSignals({
    labels: snapshot.labels,
    parentAgentId: snapshot.parentAgentId,
    parentAgent: snapshot.parentAgent,
  });
}

function fail(message: string): { ok: false; error: string } {
  return { ok: false, error: sanitizeText(message) };
}

export type QaGuardResult = { ok: true; snapshot: LiveQaAgentSnapshot } | { ok: false; error: string };

/**
 * publish_qa_answer 工具执行前实时身份核验（S-01）：
 * 必须真实存在、id 完全匹配、非子会话（含 paseo.parent-agent-id）、非 background:true、未归档；
 * 任意畸形响应/读取失败/缺失或类型错误一律拒绝，零写盘。
 */
export async function guardQaPublishSession(paseo: any, agentId: string): Promise<{ ok: true; snapshot: LiveQaAgentSnapshot } | { ok: false; error: string }> {
  try {
    if (typeof agentId !== "string" || agentId.trim().length === 0) {
      return fail("当前会话身份为空，已拒绝发布问答回答");
    }
    const agents = paseo?.agents;
    const ref = typeof agents?.ref === "function" ? agents.ref(agentId) : null;
    if (typeof ref?.refresh !== "function") {
      return fail("宿主未提供会话实时核验接口，已拒绝发布问答回答");
    }
    const raw: unknown = await ref.refresh();
    if (raw === null || raw === undefined) {
      return fail(`会话 ${agentId} 不存在或无法实时核验身份，已拒绝发布问答回答`);
    }
    const snapshot = parseLiveQaAgentSnapshot(raw);
    if (!snapshot || snapshot.id !== agentId) {
      return fail(`会话 ${agentId} 不存在、身份不匹配或实时快照无效，已拒绝发布问答回答`);
    }
    if (snapshotIsChild(snapshot)) {
      return fail("子会话不能发布问答回答到主控的问答面板；请将需要沉淀的问答回报给父会话/主控，由主控在交互式顶层根会话中调用 publish_qa_answer。");
    }
    if (snapshotBackground(snapshot)) {
      return fail("后台会话不能发布问答回答到主机问答面板；仅交互式顶层根会话可调用 publish_qa_answer。");
    }
    if (snapshotArchived(snapshot)) {
      return fail(`会话 ${agentId} 已归档，已拒绝发布问答回答`);
    }
    return { ok: true, snapshot };
  } catch (error) {
    return fail(`会话身份实时核验失败，已拒绝发布问答回答：${sanitizeText(error)}`);
  }
}

/**
 * QA 控制 RPC 服务端目标守卫（M-01）：Paseo 0.22.4 PluginHandlerContext 只有 { paseo }，
 * 没有独立 caller session token；不虚构 caller 身份，而是在已鉴权 UI 客户端边界内实时核验目标会话
 * 存在、快照有效且 id 匹配、非归档、非子会话、非 background:true。失败明确 ok:false 零写盘。
 */
export async function guardQaControlTarget(paseo: any, agentId: string): Promise<QaGuardResult> {
  try {
    if (typeof agentId !== "string" || agentId.trim().length === 0) {
      return fail("目标会话 agentId 无效，已拒绝问答控制操作");
    }
    const agents = paseo?.agents;
    const ref = typeof agents?.ref === "function" ? agents.ref(agentId) : null;
    if (typeof ref?.refresh !== "function") {
      return fail("宿主未提供会话实时核验接口，已拒绝问答控制操作");
    }
    const raw: unknown = await ref.refresh();
    return validateQaControlTargetSnapshot(raw, agentId);
  } catch (error) {
    return fail(`会话实时核验失败，已拒绝问答控制操作：${sanitizeText(error)}`);
  }
}

/**
 * R203: pure guard validation over an already-refreshed fresh snapshot. submit_batch runs it inside its
 * serialized metadata transaction so the live target check and the first authoritative read share one IPC refresh.
 */
export function validateQaControlTargetSnapshot(raw: unknown, agentId: string): QaGuardResult {
  if (raw === null || raw === undefined) {
    return fail(`会话 ${agentId} 不存在或无法核验，已拒绝问答控制操作`);
  }
  const snapshot = parseLiveQaAgentSnapshot(raw);
  if (!snapshot || snapshot.id !== agentId) {
    return fail(`会话 ${agentId} 不存在、身份不匹配或实时快照无效，已拒绝问答控制操作`);
  }
  if (snapshotArchived(snapshot)) {
    return fail(`会话 ${agentId} 已归档，已拒绝问答控制操作`);
  }
  if (snapshotIsChild(snapshot)) {
    return fail(`子会话 ${agentId} 不能执行问答控制操作；仅交互式顶层根会话可用。`);
  }
  if (snapshotBackground(snapshot)) {
    return fail(`后台会话 ${agentId} 不能执行问答控制操作；仅交互式顶层根会话可用。`);
  }
  return { ok: true, snapshot };
}

import { defineRpc, defineSubscription, type RpcInput } from '@getpaseo/plugin';
import { z } from 'zod';
const scopeSchema = z.object({ serverId: z.string().min(1), workspaceId: z.string().min(1), agentId: z.string().min(1) });
// D-CA-01: the write boundary must enforce the same interval invariant the store loader
// checks (end > start), so one malformed RPC can never brick a scope's draft storage.
const anchorSchema = z.object({ messageId: z.string().min(1), rowId: z.string(), start: z.number().int().nonnegative(), end: z.number().int().positive(), quote: z.string().min(1), prefix: z.string(), suffix: z.string() })
  .refine((a) => a.end > a.start, { message: '结束偏移必须大于起始偏移' });
/**
 * Mobile drafts persist on the connected host. Sending itself goes through the
 * official composer attachment, so the v0.1.x begin/finish batch ops are gone;
 * `clear` mirrors an external attachment removal or Paseo's post-send cleanup.
 */
const requestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('read'), scope: scopeSchema }),
  z.object({ op: z.literal('add'), scope: scopeSchema, anchor: anchorSchema, question: z.string().min(1) }),
  z.object({ op: z.literal('update'), scope: scopeSchema, id: z.string(), revision: z.number().int(), question: z.string().min(1) }),
  z.object({ op: z.literal('remove'), scope: scopeSchema, id: z.string(), revision: z.number().int() }),
  z.object({ op: z.literal('clear'), scope: scopeSchema }),
]);
export type MobileRequest = z.infer<typeof requestSchema>;
/**
 * One consistent draft snapshot. `epoch` identifies the host storage instance
 * (a daemon restart rotates it); `seq` increases monotonically per scope on
 * every actual change, so clients can drop stale RPC responses and pushes that
 * interleave out of order.
 */
const stateSnapshotSchema = z.object({ raw: z.string(), epoch: z.string(), seq: z.number().int().nonnegative() });
export type MobileStateSnapshot = z.infer<typeof stateSnapshotSchema>;
export const mobileStateRpc = defineRpc({ name: 'mobile.annotations.state', input: requestSchema, output: stateSnapshotSchema, permissions: ["daemon.manage"] });
/**
 * Real-time draft watch: the host pushes the initial snapshot on subscribe and
 * then one snapshot per actual change, so every client (phone, desktop, other
 * browser windows) converges on the same unsent drafts without polling.
 */
export const annotationsStateSubscription = defineSubscription({
  name: 'annotations.state.watch',
  input: z.object({ scope: scopeSchema }),
  event: stateSnapshotSchema,
  permissions: ["daemon.manage"],
});

/**
 * The renderer's console is not part of `paseo plugin logs`, so the native
 * client reports a degradation through this RPC and the host side logs it.
 * A report carries a reason code plus the failure's own text only — never the
 * selected text or any annotation content.
 */
export const mobileDiagnosticRpc = defineRpc({
  name: 'mobile.annotations.diagnostic',
  input: z.object({ reason: z.enum(['selection-menu-unavailable']), detail: z.string().max(200) }),
  output: z.object({ ok: z.literal(true) }),
  permissions: ["daemon.manage"],
});
export type MobileDiagnostic = RpcInput<typeof mobileDiagnosticRpc>;

/**
 * Web/desktop DOM-anchor degradation report. The renderer console never reaches
 * `paseo plugin logs`, so the web selection layer forwards a structural report
 * (reason code + anchor match count + a fixed structural detail) through this
 * RPC. It must never carry selected text, message content or any user privacy.
 */
export const webDiagnosticRpc = defineRpc({
  name: 'web.annotations.diagnostic',
  input: z.object({
    reason: z.enum(['chat-scroll-missing', 'chat-scroll-ambiguous']),
    selectorCount: z.number().int().nonnegative(),
    detail: z.string().max(200),
    // R221 D-C7: optional structured structural counts (numbers/booleans only; never user text).
    composerConnected: z.boolean().optional(),
    ancestorDepth: z.number().int().nonnegative().optional(),
    scrollRegionCount: z.number().int().nonnegative().optional(),
    testidHits: z.number().int().nonnegative().optional(),
    scrollIdHits: z.number().int().nonnegative().optional(),
    virtualizedIdHits: z.number().int().nonnegative().optional(),
  }),
  output: z.object({ ok: z.literal(true) }),
  permissions: ["daemon.manage"],
});
export type WebDiagnostic = RpcInput<typeof webDiagnosticRpc>;

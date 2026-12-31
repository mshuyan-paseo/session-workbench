import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { qaAgentIdSchema, qaImageErrorCodeSchema, qaImageReadOutputSchema, type QaImageReadOutput } from "./qa-contract.ts";
import { CHAT_IMAGE_STRIP_MAX_INDEX } from "./chat-image-strip.ts";
import { sha256Hex } from "./sha256.ts";

/**
 * R258: stable 16-hex fingerprint of authoritative assistant message text. Antigravity account
 * switches/reconnects may restart messageId numbering from `step-0`, leaving multiple timeline
 * entries with the same raw messageId but different bodies. The client computes this from the text
 * it already holds; the server recomputes it from the authoritative timeline entry.
 */
export function chatMessageTextHash(text: string): string {
  return sha256Hex(text).slice(0, 16);
}

export const chatMessageTextHashSchema = z.string().regex(/^[0-9a-f]{16}$/);

/**
 * R208: parallel main-chat message-bottom image-strip RPC.
 * Deliberately separate from the frozen QA archive reader (`session-workbench.qa.image.read`).
 * Input carries only stable location metadata; paths / roots / src are never accepted.
 */
export const CHAT_MESSAGE_IMAGE_READ_RPC_NAME = "session-workbench.chat.message.image.read";

export const chatMessageImageReadInputSchema = z.object({
  agentId: qaAgentIdSchema,
  messageId: z.string().min(1).max(300).refine(value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value), "messageId 非法"),
  index: z.number().int().nonnegative().max(CHAT_IMAGE_STRIP_MAX_INDEX),
  /** R258: optional authoritative text fingerprint; old clients omit it and keep legacy fail-closed behavior. */
  textHash: chatMessageTextHashSchema.optional(),
}).strict();

export type ChatMessageImageReadInput = z.output<typeof chatMessageImageReadInputSchema>;
/** R257: explicit output schema alias; shares the single 8 MiB limit-derived QA image read schema. */
export const chatMessageImageReadOutputSchema = qaImageReadOutputSchema;
export type ChatMessageImageReadOutput = z.output<typeof chatMessageImageReadOutputSchema> & QaImageReadOutput;

export const chatMessageImageReadRpc = defineRpc({
  name: CHAT_MESSAGE_IMAGE_READ_RPC_NAME,
  input: chatMessageImageReadInputSchema,
  output: chatMessageImageReadOutputSchema,
  permissions: ["daemon.manage"],
});

/**
 * R251: read-only whole-session gallery index and unified safe image read.
 * Additive siblings of chatMessageImageReadRpc (kept byte-for-byte compatible).
 * Client input carries only stable locator metadata (kind/locator/index); local paths and
 * user text are never accepted and never returned.
 */
export const CHAT_SESSION_GALLERY_MAX_ITEMS = 200;
export const CHAT_SESSION_IMAGES_LIST_RPC_NAME = "session-workbench.chat.session.images.list";
export const CHAT_SESSION_IMAGE_READ_RPC_NAME = "session-workbench.chat.session.image.read";

const galleryMessageIdSchema = z.string().min(1).max(300).refine(
  value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value),
  "messageId 非法",
);
const galleryLocatorSchema = z.string().min(1).max(300).refine(
  value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value),
  "locator 非法",
);

export const chatSessionGalleryAssistantItemSchema = z.object({
  kind: z.literal("assistant"),
  messageId: galleryMessageIdSchema,
  /** R256 / REQ-124: gallery-order index across all assistant images in the message. */
  index: z.number().int().nonnegative().max(CHAT_SESSION_GALLERY_MAX_ITEMS - 1),
  alt: z.string().max(300),
  fileName: z.string().max(255),
  /** R256 / REQ-124: matching message-bottom link-strip index when this image is also a strip candidate. */
  stripIndex: z.number().int().nonnegative().max(CHAT_IMAGE_STRIP_MAX_INDEX).optional(),
  /** R258: fingerprint of the authoritative assistant message text that produced this gallery item. */
  textHash: chatMessageTextHashSchema.optional(),
}).strict();

export const chatSessionGalleryUserItemSchema = z.object({
  kind: z.literal("user"),
  messageId: galleryLocatorSchema,
  imageId: z.string().max(300),
  index: z.number().int().nonnegative().max(CHAT_SESSION_GALLERY_MAX_ITEMS - 1),
  alt: z.string().max(300),
  fileName: z.string().max(255).optional(),
}).strict();

export const chatSessionGalleryItemSchema = z.discriminatedUnion("kind", [
  chatSessionGalleryAssistantItemSchema,
  chatSessionGalleryUserItemSchema,
]);
export type ChatSessionGalleryItem = z.output<typeof chatSessionGalleryItemSchema>;

export const chatSessionImagesListInputSchema = z.object({
  agentId: qaAgentIdSchema,
}).strict();
export type ChatSessionImagesListInput = z.output<typeof chatSessionImagesListInputSchema>;

export const chatSessionImagesListOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    items: z.array(chatSessionGalleryItemSchema).max(CHAT_SESSION_GALLERY_MAX_ITEMS),
    truncated: z.boolean(),
  }).strict(),
  z.object({ ok: z.literal(false), code: qaImageErrorCodeSchema }).strict(),
]);
export type ChatSessionImagesListOutput = z.output<typeof chatSessionImagesListOutputSchema>;

export const chatSessionImageReadInputSchema = z.discriminatedUnion("kind", [
  z.object({
    agentId: qaAgentIdSchema,
    kind: z.literal("assistant"),
    locator: galleryLocatorSchema,
    index: z.number().int().nonnegative().max(CHAT_SESSION_GALLERY_MAX_ITEMS - 1),
    /** R258: optional authoritative text fingerprint; old clients omit it. */
    textHash: chatMessageTextHashSchema.optional(),
  }).strict(),
  z.object({
    agentId: qaAgentIdSchema,
    kind: z.literal("user"),
    locator: galleryLocatorSchema,
    index: z.number().int().nonnegative().max(CHAT_SESSION_GALLERY_MAX_ITEMS - 1),
  }).strict(),
]);
export type ChatSessionImageReadInput = z.output<typeof chatSessionImageReadInputSchema>;
/** R257: explicit output schema alias; same 8 MiB derived limit for whole-session gallery reads. */
export const chatSessionImageReadOutputSchema = qaImageReadOutputSchema;
export type ChatSessionImageReadOutput = z.output<typeof chatSessionImageReadOutputSchema> & QaImageReadOutput;

export const chatSessionImagesListRpc = defineRpc({
  name: CHAT_SESSION_IMAGES_LIST_RPC_NAME,
  input: chatSessionImagesListInputSchema,
  output: chatSessionImagesListOutputSchema,
  permissions: ["daemon.manage"],
});

export const chatSessionImageReadRpc = defineRpc({
  name: CHAT_SESSION_IMAGE_READ_RPC_NAME,
  input: chatSessionImageReadInputSchema,
  output: chatSessionImageReadOutputSchema,
  permissions: ["daemon.manage"],
});

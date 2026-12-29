import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { qaAgentIdSchema, qaImageReadOutputSchema, type QaImageReadOutput } from "./qa-contract.ts";
import { CHAT_IMAGE_STRIP_MAX_INDEX } from "./chat-image-strip.ts";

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
}).strict();

export type ChatMessageImageReadInput = z.output<typeof chatMessageImageReadInputSchema>;
export type ChatMessageImageReadOutput = QaImageReadOutput;

export const chatMessageImageReadRpc = defineRpc({
  name: CHAT_MESSAGE_IMAGE_READ_RPC_NAME,
  input: chatMessageImageReadInputSchema,
  output: qaImageReadOutputSchema,
  permissions: ["daemon.manage"],
});

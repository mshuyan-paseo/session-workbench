/**
 * R251 chat image cache keys: assistant gallery entries share the exact namespaced key used by
 * ChatImageStrip tiles so clicking a loaded tile opens and navigates with zero extra RPC/cache
 * duplication; user uploads use their own namespaced key within the same bounded secure cache.
 */
export function chatStripImageCacheKey(hostId: string, agentId: string, messageId: string, index: number, textHash?: string): string {
  const base = `chat-strip\u0000${hostId}\u0000${agentId}\u0000${messageId}\u0000${index}`;
  // R258: optional authoritative text fingerprint isolates reused messageIds (e.g. two `step-67`);
  // omitted/empty keeps the legacy key byte-for-byte for old callers.
  return textHash !== undefined && textHash.length > 0 ? `${base}\u0000${textHash}` : base;
}

/**
 * R256 / REQ-124: inline host-rendered big images in a message use gallery-order indexes. Their
 * namespaced key is shared by ChatAssistantBody (initial zero-latency load) and ChatGalleryLightbox
 * so opening a big image never duplicates cache entries or issues an extra read RPC.
 */
export function chatInlineImageCacheKey(hostId: string, agentId: string, messageId: string, galleryIndex: number, textHash?: string): string {
  const base = `chat-inline\u0000${hostId}\u0000${agentId}\u0000${messageId}\u0000${galleryIndex}`;
  return textHash !== undefined && textHash.length > 0 ? `${base}\u0000${textHash}` : base;
}

export function chatGalleryUserImageCacheKey(agentId: string, locator: string, imageId: string, index: number): string {
  return `chat-gallery\u0000${agentId}\u0000user\u0000${locator}\u0000${imageId}\u0000${index}`;
}

/**
 * R251 chat image cache keys: assistant gallery entries share the exact namespaced key used by
 * ChatImageStrip tiles so clicking a loaded tile opens and navigates with zero extra RPC/cache
 * duplication; user uploads use their own namespaced key within the same bounded secure cache.
 */
export function chatStripImageCacheKey(hostId: string, agentId: string, messageId: string, index: number): string {
  return `chat-strip\u0000${hostId}\u0000${agentId}\u0000${messageId}\u0000${index}`;
}

export function chatGalleryUserImageCacheKey(agentId: string, locator: string, imageId: string, index: number): string {
  return `chat-gallery\u0000${agentId}\u0000user\u0000${locator}\u0000${imageId}\u0000${index}`;
}

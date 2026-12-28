/**
 * R204 shared main-chat local design image ceiling (zero side effects).
 *
 * The RPC input schema and the client renderer MUST reference these same constants:
 * occurrence is zero-based, so occurrence <= 64 (the first 65 eligible local images) is bindable;
 * further eligible images are never requested and degrade to an ordinary Markdown link instead of
 * rendering a misleading "image not found" placeholder.
 */
export const CHAT_TIMELINE_IMAGE_MAX_OCCURRENCE = 64;
export const CHAT_TIMELINE_IMAGE_MAX_COUNT = CHAT_TIMELINE_IMAGE_MAX_OCCURRENCE + 1;

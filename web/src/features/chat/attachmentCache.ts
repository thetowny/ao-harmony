export interface CachedMessageAttachment {
  name: string;
  mimeType: string;
  dataBase64?: string;
  previewUrl?: string;
  isImage: boolean;
}

interface CacheEntry {
  key: string;
  hostId: string;
  sessionId: string;
  messageId: string;
  bytes: number;
  attachments: CachedMessageAttachment[];
}

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 200;

/** Base64 text is ~4/3 the decoded byte size; previewUrl duplicates are ignored. */
export function estimateAttachmentBytes(attachments: CachedMessageAttachment[]): number {
  let total = 0;
  for (const attachment of attachments) {
    const base64 = attachment.dataBase64;
    if (base64) {
      total += Math.ceil((base64.length * 3) / 4);
    }
  }
  return total;
}

/**
 * P1-15: optimistic chat attachments are scoped by host + session + message id.
 * Text is never used as an identity, so a repeated phrase cannot pull another
 * message's image, and a byte/entry cap bounds long-running session memory.
 * Map insertion order doubles as the LRU list.
 */
export class ScopedMessageAttachmentCache {
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;

  constructor(
    private readonly maxBytes: number = DEFAULT_MAX_BYTES,
    private readonly maxEntries: number = DEFAULT_MAX_ENTRIES,
  ) {}

  private scopedKey(hostId: string, sessionId: string, messageId: string): string {
    return `${hostId}\u0000${sessionId}\u0000${messageId}`;
  }

  set(
    hostId: string | null | undefined,
    sessionId: string | null | undefined,
    messageId: string | null | undefined,
    attachments: CachedMessageAttachment[],
  ): boolean {
    if (!hostId || !sessionId || !messageId || attachments.length === 0) return false;
    const bytes = estimateAttachmentBytes(attachments);
    if (bytes > this.maxBytes) {
      // A single message can legitimately exceed the whole budget; it stays in
      // the live optimistic state but is never pinned in the cache.
      return false;
    }

    const key = this.scopedKey(hostId, sessionId, messageId);
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }

    this.entries.set(key, {
      key,
      hostId,
      sessionId,
      messageId,
      bytes,
      attachments,
    });
    this.totalBytes += bytes;

    while (
      this.totalBytes > this.maxBytes ||
      this.entries.size > this.maxEntries
    ) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey);
      if (!oldest) break;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.bytes;
    }
    return true;
  }

  get(
    hostId: string | null | undefined,
    sessionId: string | null | undefined,
    messageId: string | null | undefined,
  ): CachedMessageAttachment[] | undefined {
    if (!hostId || !sessionId || !messageId) return undefined;
    const key = this.scopedKey(hostId, sessionId, messageId);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh LRU position without changing the byte accounting.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.attachments;
  }

  /**
   * After the server acknowledges an optimistic message, move its attachments
   * from the client id to the authoritative server message id.
   */
  bindClientToServer(
    hostId: string | null | undefined,
    sessionId: string | null | undefined,
    clientMessageId: string | null | undefined,
    serverMessageId: string | null | undefined,
  ): boolean {
    if (!hostId || !sessionId || !clientMessageId || !serverMessageId) return false;
    const clientKey = this.scopedKey(hostId, sessionId, clientMessageId);
    const entry = this.entries.get(clientKey);
    if (!entry) return false;
    this.entries.delete(clientKey);
    this.totalBytes -= entry.bytes;
    this.set(hostId, sessionId, serverMessageId, entry.attachments);
    return true;
  }

  delete(
    hostId: string | null | undefined,
    sessionId: string | null | undefined,
    messageId: string | null | undefined,
  ): void {
    if (!hostId || !sessionId || !messageId) return;
    const key = this.scopedKey(hostId, sessionId, messageId);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.totalBytes -= entry.bytes;
  }

  get sizeBytes(): number {
    return this.totalBytes;
  }

  get entryCount(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

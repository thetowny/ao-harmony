import { FileText, Image as ImageIcon, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AOApiClient, ConversationContentSummary, ConversationMessage } from '../../api';
import { isImageContentItem, normalizeConversationContent } from './chatHelpers';
import type { CachedMessageAttachment } from './attachmentCache';

export type { CachedMessageAttachment } from './attachmentCache';

interface MessageAttachmentsProps {
  api: AOApiClient | null;
  idPrefix: string;
  content?: ConversationMessage['content'];
  cached?: CachedMessageAttachment[];
  tone: 'user' | 'assistant';
  onPreview?: (image: { src: string; alt: string }) => void;
}

function base64ToObjectUrl(base64: string, mimeType: string): string {
  const clean = base64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mimeType || 'application/octet-stream' }));
}

/**
 * Only allow bearer-authenticated fetches back to the paired host.
 *
 * The URI is parsed exactly once against the paired base; a value such as
 * `//other.example/x` is protocol-relative and therefore a different origin,
 * so it is rejected instead of being handed to a second URL parser.
 */
export function resolveContentPath(uri: string, baseUrl: string): string | null {
  try {
    const base = new URL(baseUrl);
    const target = new URL(uri, base);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
    if (target.origin !== base.origin) return null;
    return `${target.pathname}${target.search}`;
  } catch {
    return null;
  }
}

function findCachedImage(
  item: ConversationContentSummary,
  cached: CachedMessageAttachment[],
  index: number,
): CachedMessageAttachment | undefined {
  const byNameAndMime = cached.find(
    (entry) => entry.name === item.name && entry.mimeType === item.mimeType,
  );
  if (byNameAndMime) return byNameAndMime;
  const byName = item.name ? cached.find((entry) => entry.name === item.name) : undefined;
  if (byName) return byName;
  return cached.length === 1 ? cached[0] : cached[index];
}

function ImageAttachment({
  api,
  idPrefix,
  index,
  uri,
  data,
  mimeType,
  name,
  cached,
  tone,
  onPreview,
}: {
  api: AOApiClient | null;
  idPrefix: string;
  index: number;
  uri?: string;
  data?: string;
  mimeType?: string;
  name?: string;
  cached?: CachedMessageAttachment;
  tone: 'user' | 'assistant';
  onPreview?: (image: { src: string; alt: string }) => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'fallback'>('loading');

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;

    const applyData = (raw: string, mime: string) => {
      if (raw.startsWith('data:')) {
        setSrc(raw);
        setStatus('ready');
        return true;
      }
      try {
        setSrc(`data:${mime};base64,${raw}`);
        setStatus('ready');
        return true;
      } catch {
        setStatus('fallback');
        return false;
      }
    };

    const cachedSrc = cached?.previewUrl
      ? cached.previewUrl
      : cached?.dataBase64
        ? `data:${cached.mimeType || mimeType || 'image/png'};base64,${cached.dataBase64}`
        : null;

    // P1-15: authoritative server image data/URI always takes precedence over
    // the local optimistic cache; cached previews are fallback-only.
    if (data && applyData(data, mimeType || 'image/png')) {
      return () => {};
    }

    if (uri && (uri.startsWith('data:') || uri.startsWith('blob:'))) {
      setSrc(uri);
      setStatus('ready');
      return () => {};
    }

    const path = uri && api ? resolveContentPath(uri, api.http.baseUrl) : null;
    if (!path) {
      if (cachedSrc) {
        setSrc(cachedSrc);
        setStatus('ready');
      } else {
        setStatus('fallback');
      }
      return () => {};
    }

    void (async () => {
      try {
        const base64 = await api!.http.request<string>({
          method: 'GET',
          path,
          headers: { Accept: 'image/*,*/*' },
          responseType: 'base64',
          timeoutMs: 30_000,
        });
        if (cancelled) return;
        if (!base64) {
          if (cachedSrc) {
            setSrc(cachedSrc);
            setStatus('ready');
          } else {
            setStatus('fallback');
          }
          return;
        }
        objectUrl = base64ToObjectUrl(base64, mimeType || 'image/png');
        setSrc(objectUrl);
        setStatus('ready');
      } catch {
        if (!cancelled) {
          if (cachedSrc) {
            setSrc(cachedSrc);
            setStatus('ready');
          } else {
            setStatus('fallback');
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      if (objectUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [api, cached?.dataBase64, cached?.mimeType, cached?.previewUrl, data, mimeType, uri]);

  const borderColor = tone === 'user' ? 'rgba(255,255,255,0.35)' : 'var(--border)';
  const backgroundColor = tone === 'user' ? 'rgba(255,255,255,0.12)' : 'var(--surface-elevated)';
  const textColor = tone === 'user' ? 'var(--accent-fg)' : 'var(--fg-secondary)';

  if (status === 'ready' && src) {
    return (
      <button
        type="button"
        data-testid={`message-image-${idPrefix}-${index}`}
        aria-label={`查看图片 ${name || index + 1}`}
        onClick={() => onPreview?.({ src, alt: name || '图片附件' })}
        className="h-20 w-20 shrink-0 overflow-hidden rounded-xl border"
        style={{ borderColor, backgroundColor }}
      >
        <img src={src} alt={name || '图片附件'} className="h-full w-full object-cover" />
      </button>
    );
  }

  if (status === 'loading') {
    return (
      <div
        data-testid={`message-image-loading-${idPrefix}-${index}`}
        className="flex h-20 w-20 shrink-0 items-center justify-center rounded-xl border"
        style={{ borderColor, backgroundColor, color: textColor }}
      >
        <Loader2 className="h-4 w-4 animate-spin" />
      </div>
    );
  }

  return (
    <div
      data-testid={`image-badge-${idPrefix}-${index}`}
      title={uri || name || mimeType || '图片附件'}
      className="flex h-20 w-20 shrink-0 flex-col items-center justify-center gap-1 rounded-xl border px-1.5 text-center"
      style={{ borderColor, backgroundColor, color: textColor }}
    >
      <ImageIcon className="h-4 w-4 shrink-0" />
      <span className="line-clamp-2 text-[10px] font-medium leading-tight">
        {name || '图片附件'}
      </span>
      {mimeType && <span className="text-[9px] opacity-70">{mimeType}</span>}
    </div>
  );
}

export function MessageAttachments({
  api,
  idPrefix,
  content,
  cached,
  tone,
  onPreview,
}: MessageAttachmentsProps) {
  const items = normalizeConversationContent(content);
  const imageItems = items.filter(isImageContentItem);
  const fileItems = items.filter(
    (item) =>
      !isImageContentItem(item) &&
      item.type !== 'text' &&
      Boolean(item.name || item.mimeType || item.uri),
  );
  const cachedImages = (cached || []).filter((item) => item.isImage);
  const cachedFiles = (cached || []).filter((item) => !item.isImage);

  const displayImages =
    imageItems.length > 0
      ? imageItems.map((item, index) => ({
          item,
          index,
          cached: findCachedImage(item, cachedImages, index),
        }))
      : cachedImages.map((entry, index) => ({
          item: {
            type: 'image',
            name: entry.name,
            mimeType: entry.mimeType,
            uri: undefined,
            data: undefined,
          },
          index,
          cached: entry,
        }));

  const displayFiles =
    fileItems.length > 0
      ? fileItems
      : items.length === 0
        ? cachedFiles.map(
            (entry): ConversationContentSummary => ({
              type: 'resource',
              name: entry.name,
              mimeType: entry.mimeType,
            }),
          )
        : [];

  if (displayImages.length === 0 && displayFiles.length === 0) return null;

  return (
    <div
      data-testid={`message-attachments-${idPrefix}`}
      aria-label="消息附件"
      className="mt-2 flex max-w-full flex-wrap gap-2"
    >
      {displayImages.map(({ item, index, cached: cachedImage }) => (
        <ImageAttachment
          key={`image-${index}-${item.name || item.uri || item.mimeType || ''}`}
          api={api}
          idPrefix={idPrefix}
          index={index}
          uri={item.uri}
          data={item.data}
          mimeType={item.mimeType}
          name={item.name}
          cached={cachedImage}
          tone={tone}
          onPreview={onPreview}
        />
      ))}
      {displayFiles.map((item, index) => (
        <span
          key={`file-${index}-${item.name || item.uri || item.mimeType || ''}`}
          data-testid={`file-attachment-${idPrefix}-${index}`}
          className="inline-flex max-w-[180px] items-center gap-1.5 rounded-xl border px-2 py-1.5 text-[11px]"
          style={{
            borderColor: tone === 'user' ? 'rgba(255,255,255,0.35)' : 'var(--border)',
            backgroundColor:
              tone === 'user' ? 'rgba(255,255,255,0.12)' : 'var(--surface-elevated)',
            color: tone === 'user' ? 'var(--accent-fg)' : 'var(--fg-secondary)',
          }}
          title={item.name || item.mimeType || item.type}
        >
          <FileText className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0">
            <span className="block truncate font-medium">{item.name || item.type || '附件'}</span>
            {item.mimeType && <span className="block text-[9px] opacity-70">{item.mimeType}</span>}
          </span>
        </span>
      ))}
    </div>
  );
}

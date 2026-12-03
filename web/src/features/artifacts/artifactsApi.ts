import type { AOHttpClient } from '../../api';
import { isRouteNotFoundError } from '../../api';

export interface SessionArtifactItem {
  id?: string;
  path: string;
  name: string;
  kind: 'html' | 'markdown' | 'file' | string;
  size: number;
  updatedAt: string;
  registered?: boolean;
  previewUrl?: string;
  inlineUrl?: string;
  rawUrl?: string;
  shareUrl?: string;
  shareAccess?: 'restricted' | 'anyone' | string;
  previousPaths?: string[];
}

export interface KeptArtifactsSet {
  sessionId: string;
  projectId?: string;
  title: string;
  sessionDeleted: boolean;
  at: string;
  artifactFiles: SessionArtifactItem[];
}

export interface ArtifactVersionSummary {
  version: number;
  size: number;
  source: 'agent' | 'user' | string;
  fileFingerprint: string;
  createdAt: string;
  harness?: string;
  restoredFrom?: number;
}

export interface ArtifactVersionsList {
  path: string;
  versions: ArtifactVersionSummary[];
  mediaVersions?: boolean;
  supported: boolean;
}

export interface ArtifactVersionDetail extends ArtifactVersionSummary {
  path: string;
  content: string;
  truncated?: boolean;
}

export type ArtifactPreviewCategory =
  | 'image'
  | 'markdown'
  | 'json'
  | 'code'
  | 'text'
  | 'html'
  | 'pdf'
  | 'video'
  | 'audio'
  | 'binary';

const IMAGE_EXTS: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};

const VIDEO_EXTS: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/mp4',
  ogv: 'video/ogg',
};

const AUDIO_EXTS: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
};

const CODE_EXTS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'ets',
  'c',
  'cpp',
  'h',
  'hpp',
  'cs',
  'rb',
  'php',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'yaml',
  'yml',
  'toml',
  'xml',
  'css',
  'scss',
  'less',
  'sql',
  'graphql',
  'dockerfile',
  'diff',
  'patch',
]);

const TEXT_EXTS = new Set(['txt', 'log', 'csv', 'tsv', 'ini', 'env', 'conf', 'cfg']);

export function getFileExtension(filenameOrPath: string): string {
  const base = filenameOrPath.split('/').pop() ?? filenameOrPath;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

export function detectArtifactFormat(
  artifact: Pick<SessionArtifactItem, 'path' | 'name' | 'kind'>,
): { category: ArtifactPreviewCategory; mimeType: string; extension: string } {
  const ext = getFileExtension(artifact.path || artifact.name);
  if (ext in IMAGE_EXTS) {
    return { category: 'image', mimeType: IMAGE_EXTS[ext], extension: ext };
  }
  if (ext === 'pdf') {
    return { category: 'pdf', mimeType: 'application/pdf', extension: ext };
  }
  if (ext in VIDEO_EXTS) {
    return { category: 'video', mimeType: VIDEO_EXTS[ext], extension: ext };
  }
  if (ext in AUDIO_EXTS) {
    return { category: 'audio', mimeType: AUDIO_EXTS[ext], extension: ext };
  }
  if (artifact.kind === 'html' || ext === 'html' || ext === 'htm') {
    return { category: 'html', mimeType: 'text/html; charset=utf-8', extension: ext || 'html' };
  }
  if (artifact.kind === 'markdown' || ext === 'md' || ext === 'mdx' || ext === 'markdown') {
    return {
      category: 'markdown',
      mimeType: 'text/markdown; charset=utf-8',
      extension: ext || 'md',
    };
  }
  if (ext === 'json' || ext === 'jsonc' || ext === 'jsonl') {
    return { category: 'json', mimeType: 'application/json; charset=utf-8', extension: ext };
  }
  if (CODE_EXTS.has(ext)) {
    return { category: 'code', mimeType: 'text/plain; charset=utf-8', extension: ext };
  }
  if (TEXT_EXTS.has(ext)) {
    return { category: 'text', mimeType: 'text/plain; charset=utf-8', extension: ext };
  }
  return { category: 'binary', mimeType: 'application/octet-stream', extension: ext };
}

export function formatArtifactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatArtifactTime(iso?: string): string {
  if (!iso) return '未知时间';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60 && diffSec >= 0) return '刚刚';
  if (diffSec < 3600 && diffSec >= 0) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400 && diffSec >= 0) return `${Math.floor(diffSec / 3600)} 小时前`;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

export function encodeArtifactPath(rawPath: string): string {
  return rawPath
    .replace(/^\/+/, '')
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function resolveArtifactApiPath(sessionId: string, artifact: SessionArtifactItem): string {
  if (artifact.rawUrl && artifact.rawUrl.startsWith('/api/')) {
    return artifact.rawUrl;
  }
  return `/api/v1/sessions/${encodeURIComponent(sessionId)}/artifact-files/${encodeArtifactPath(artifact.path)}`;
}

export function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBlobUrl(base64: string, mimeType: string): string {
  const bytes = base64ToUint8Array(base64);
  const blob = new Blob([bytes], { type: mimeType });
  return URL.createObjectURL(blob);
}

function normalizeArtifactItem(raw: unknown): SessionArtifactItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const path = typeof rec.path === 'string' ? rec.path : '';
  if (!path) return null;
  const fallbackName = path.split('/').pop() || path;
  return {
    id: typeof rec.id === 'string' ? rec.id : undefined,
    path,
    name: typeof rec.name === 'string' && rec.name.trim() ? rec.name : fallbackName,
    kind: typeof rec.kind === 'string' ? rec.kind : 'file',
    size: typeof rec.size === 'number' && Number.isFinite(rec.size) ? rec.size : 0,
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : '',
    registered: typeof rec.registered === 'boolean' ? rec.registered : undefined,
    previewUrl: typeof rec.previewUrl === 'string' ? rec.previewUrl : undefined,
    inlineUrl: typeof rec.inlineUrl === 'string' ? rec.inlineUrl : undefined,
    rawUrl: typeof rec.rawUrl === 'string' ? rec.rawUrl : undefined,
    shareUrl: typeof rec.shareUrl === 'string' ? rec.shareUrl : undefined,
    shareAccess: typeof rec.shareAccess === 'string' ? rec.shareAccess : undefined,
    previousPaths: Array.isArray(rec.previousPaths)
      ? rec.previousPaths.filter((p): p is string => typeof p === 'string')
      : undefined,
  };
}

export async function fetchSessionArtifacts(
  http: AOHttpClient,
  sessionId: string,
): Promise<{ sessionTitle: string; projectId?: string; artifacts: SessionArtifactItem[] }> {
  const res = await http.request<{
    session?: {
      id?: string;
      displayName?: string;
      projectId?: string;
      artifactFiles?: unknown[];
    };
  }>({
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
  });
  const session = res?.session;
  const rawList = Array.isArray(session?.artifactFiles) ? session.artifactFiles : [];
  const artifacts = rawList
    .map(normalizeArtifactItem)
    .filter((item): item is SessionArtifactItem => item !== null);
  return {
    sessionTitle: session?.displayName || session?.id || sessionId,
    projectId: session?.projectId,
    artifacts,
  };
}

export async function fetchGlobalArtifactSets(http: AOHttpClient): Promise<KeptArtifactsSet[]> {
  const setsById = new Map<string, KeptArtifactsSet>();

  const [sessionsRes, keptRes] = await Promise.allSettled([
    http.request<{
      sessions?: Array<{
        id: string;
        projectId?: string;
        displayName?: string;
        updatedAt?: string;
        createdAt?: string;
        artifactFiles?: unknown[];
      }>;
    }>({
      method: 'GET',
      path: '/api/v1/sessions',
      query: { active: true },
    }),
    http.request<{ sets?: unknown[] }>({
      method: 'GET',
      path: '/api/v1/kept-artifacts',
    }),
  ]);

  if (sessionsRes.status === 'fulfilled' && Array.isArray(sessionsRes.value?.sessions)) {
    for (const s of sessionsRes.value.sessions) {
      const files = Array.isArray(s.artifactFiles)
        ? s.artifactFiles
            .map(normalizeArtifactItem)
            .filter((item): item is SessionArtifactItem => item !== null)
        : [];
      if (files.length === 0) continue;
      setsById.set(s.id, {
        sessionId: s.id,
        projectId: s.projectId,
        title: s.displayName || s.id,
        sessionDeleted: false,
        at: s.updatedAt || s.createdAt || files[0]?.updatedAt || '',
        artifactFiles: files,
      });
    }
  }

  if (keptRes.status === 'fulfilled' && Array.isArray(keptRes.value?.sets)) {
    for (const rawSet of keptRes.value.sets) {
      if (!rawSet || typeof rawSet !== 'object') continue;
      const rec = rawSet as Record<string, unknown>;
      const sid = typeof rec.sessionId === 'string' ? rec.sessionId : '';
      if (!sid) continue;
      const files = Array.isArray(rec.artifactFiles)
        ? rec.artifactFiles
            .map(normalizeArtifactItem)
            .filter((item): item is SessionArtifactItem => item !== null)
        : [];
      if (files.length === 0) continue;
      if (!setsById.has(sid)) {
        setsById.set(sid, {
          sessionId: sid,
          projectId: typeof rec.projectId === 'string' ? rec.projectId : undefined,
          title: typeof rec.title === 'string' && rec.title ? rec.title : sid,
          sessionDeleted: Boolean(rec.sessionDeleted),
          at: typeof rec.at === 'string' ? rec.at : '',
          artifactFiles: files,
        });
      }
    }
  }

  return Array.from(setsById.values()).sort((a, b) => Date.parse(b.at || '') - Date.parse(a.at || ''));
}

export async function fetchArtifactText(
  http: AOHttpClient,
  sessionId: string,
  artifact: SessionArtifactItem,
): Promise<string> {
  const apiPath = resolveArtifactApiPath(sessionId, artifact);
  return http.request<string>({
    method: 'GET',
    path: apiPath,
    headers: { Accept: 'text/plain, text/html, text/markdown, application/json, */*' },
    responseType: 'text',
    timeoutMs: 30_000,
  });
}

export async function fetchArtifactBinaryBase64(
  http: AOHttpClient,
  sessionId: string,
  artifact: SessionArtifactItem,
): Promise<string> {
  const apiPath = resolveArtifactApiPath(sessionId, artifact);
  return http.request<string>({
    method: 'GET',
    path: apiPath,
    headers: { Accept: '*/*' },
    responseType: 'base64',
    timeoutMs: 60_000,
  });
}

export async function deleteSessionArtifact(
  http: AOHttpClient,
  sessionId: string,
  artifactPath: string,
): Promise<void> {
  await http.request({
    method: 'DELETE',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/artifact-files`,
    query: { path: artifactPath },
    responseType: 'void',
  });
}

export async function listArtifactVersions(
  http: AOHttpClient,
  sessionId: string,
  artifactPath: string,
): Promise<ArtifactVersionsList> {
  try {
    const res = await http.request<{
      path?: string;
      versions?: ArtifactVersionSummary[];
      mediaVersions?: boolean;
    }>({
      method: 'GET',
      path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/artifact-versions`,
      query: { path: artifactPath },
    });
    return {
      path: res?.path || artifactPath,
      versions: Array.isArray(res?.versions) ? res.versions : [],
      mediaVersions: res?.mediaVersions,
      supported: true,
    };
  } catch (err) {
    if (isRouteNotFoundError(err)) {
      return { path: artifactPath, versions: [], supported: false };
    }
    throw err;
  }
}

export async function syncArtifactVersions(
  http: AOHttpClient,
  sessionId: string,
  artifactPath: string,
): Promise<ArtifactVersionsList> {
  const res = await http.request<{
    path?: string;
    versions?: ArtifactVersionSummary[];
    mediaVersions?: boolean;
  }>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/artifact-versions/sync`,
    body: { path: artifactPath },
  });
  return {
    path: res?.path || artifactPath,
    versions: Array.isArray(res?.versions) ? res.versions : [],
    mediaVersions: res?.mediaVersions,
    supported: true,
  };
}

export async function restoreArtifactVersion(
  http: AOHttpClient,
  sessionId: string,
  artifactPath: string,
  version: number,
): Promise<void> {
  await http.request({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/artifact-versions/restore`,
    body: { path: artifactPath, version },
  });
}

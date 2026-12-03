import { AOApiError, isRouteNotFoundError, type AOHttpClient } from '../../api';

type FileStatus = 'unmodified' | 'modified' | 'added' | 'deleted' | 'renamed';

export interface WorkspaceFileEntry {
  path: string;
  status?: FileStatus;
  size?: number;
  binary?: boolean;
}

export interface TreeEntry extends WorkspaceFileEntry {
  name: string;
  type: 'file' | 'dir';
  hasChanges?: boolean;
}

interface TreeResponse {
  entries: TreeEntry[];
  truncated: boolean;
}

interface SearchResponse {
  results: WorkspaceFileEntry[];
  truncated: boolean;
  nextCursor?: string;
}

interface ChangedFile extends WorkspaceFileEntry {
  previousPath?: string;
  additions: number;
  deletions: number;
}

export type DiffScope = 'combined' | 'uncommitted' | 'staged' | 'unstaged' | 'untracked' | 'committed';

interface ManifestResponse {
  workspaceVersion: string;
  files: ChangedFile[];
  sections: Partial<Record<Exclude<DiffScope, 'combined'>, ChangedFile[]>>;
  truncated: boolean;
  degraded: boolean;
  stale: boolean;
}

interface FileResponse extends WorkspaceFileEntry {
  content: string;
  contentTruncated: boolean;
  deleted: boolean;
}

interface DiffResponse {
  groups: {
    repository?: string;
    patch: string;
    truncated: boolean;
    deferred: { path: string; reason: string }[];
    errors: { code: string; message: string }[];
  }[];
}

export function workspaceUnavailable(error: unknown) {
  return isRouteNotFoundError(error) || (error instanceof AOApiError && error.status === 501);
}

export function workspaceApi(http: AOHttpClient, sessionId: string) {
  const root = `/api/v1/sessions/${encodeURIComponent(sessionId)}/workspace`;
  return {
    tree: (path: string) => http.request<TreeResponse>({ path: `${root}/tree`, query: { path } }),
    search: (query: string, cursor?: string) => http.request<SearchResponse>({
      path: `${root}/search`, query: { query, cursor, limit: 50 },
    }),
    manifest: () => http.request<ManifestResponse>({ path: `${root}/manifest` }),
    file: (path: string) => http.request<FileResponse>({ path: `${root}/file`, query: { path } }),
    diff: (path: string, scope: DiffScope, workspaceVersion: string) => http.request<DiffResponse>({
      method: 'POST',
      path: `${root}/diffs`,
      body: { scope, paths: [path], contextLines: 3, ignoreWhitespace: false, workspaceVersion },
    }),
  };
}

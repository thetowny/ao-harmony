import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, File, Folder } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { CodeViewer, MAX_FILE_SIZE } from './CodeViews';
import type { TreeEntry, WorkspaceFileEntry } from './workspaceApi';
import { FileSize, StatusMark, WorkspaceError, useManifest, type WorkspaceViewProps } from './workspaceUi';

interface DirectoryProps extends WorkspaceViewProps {
  directory: string;
  untracked: ReadonlySet<string>;
  onEnter: (path: string) => void;
  onOpen: (file: WorkspaceFileEntry) => void;
}

function Directory({ directory, scopeKey, api, untracked, onEnter, onOpen }: DirectoryProps) {
  const tree = useQuery({
    queryKey: [...scopeKey, 'tree', directory],
    queryFn: () => api.tree(directory),
    retry: false,
  });
  const entries = useMemo(() => [...(tree.data?.entries ?? [])].sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1), [tree.data]);

  if (tree.error) return <WorkspaceError error={tree.error} unavailable="目录不可用（404 或当前主机未开放文件浏览）。" retry={() => void tree.refetch()} />;
  if (tree.isPending) return <p role="status" className="text-sm text-[var(--muted)]">正在加载目录…</p>;
  if (!entries.length) return <p className="text-sm text-[var(--muted)]">此目录为空</p>;

  return (
    <>
      <ul className="min-w-0 divide-y divide-[var(--border)]">
        {entries.map((entry) => <TreeRow key={entry.path} entry={entry}
          untracked={untracked} scopeKey={scopeKey} api={api} onEnter={onEnter} onOpen={onOpen} />)}
      </ul>
      {tree.data?.truncated && <p className="p-2 text-sm text-[var(--warning)]">目录条目已截断，可通过搜索查找文件。</p>}
    </>
  );
}

function TreeRow({ entry, onEnter, onOpen, untracked, scopeKey, api }: Omit<DirectoryProps, 'directory'> & { entry: TreeEntry }) {
  const [expanded, setExpanded] = useState(false);
  const isDirectory = entry.type === 'dir';
  const Icon = isDirectory ? Folder : File;
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <li>
      <div className="flex min-w-0 items-center gap-1">
        {isDirectory && <button type="button" className="grid size-10 shrink-0 place-items-center rounded-lg hover:bg-[var(--accent-soft)]"
          aria-label={`${expanded ? '折叠' : '展开'} ${entry.name}`} aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}><Chevron size={16} aria-hidden="true" /></button>}
        <button type="button" onClick={() => isDirectory ? onEnter(entry.path) : onOpen(entry)}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left text-sm hover:bg-[var(--accent-soft)]">
          <Icon size={16} aria-hidden="true" className={`shrink-0 ${isDirectory ? 'text-[var(--accent)]' : 'text-[var(--muted)]'}`} />
          <span className="min-w-0 flex-1 wrap-anywhere">{entry.name}</span>
          <StatusMark status={entry.status} hasChanges={entry.hasChanges} untracked={untracked.has(entry.path)} />
          {!isDirectory && <FileSize size={entry.size} />}
        </button>
      </div>
      {expanded && <div className="mb-1 ml-3 min-w-0 border-l border-[var(--border)] pl-1">
        <Directory directory={entry.path} untracked={untracked} scopeKey={scopeKey} api={api} onEnter={onEnter} onOpen={onOpen} />
      </div>}
    </li>
  );
}

function SearchResults({ input, api, scopeKey, untracked, onOpen }: WorkspaceViewProps & {
  input: string;
  untracked: ReadonlySet<string>;
  onOpen: (entry: WorkspaceFileEntry) => void;
}) {
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(input), 180);
    return () => clearTimeout(timer);
  }, [input]);
  const search = useInfiniteQuery({
    queryKey: [...scopeKey, 'search', query],
    queryFn: ({ pageParam }) => api.search(query, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor || undefined,
    enabled: query === input,
    retry: false,
  });

  if (query !== input || search.isPending) return <p role="status" className="text-sm text-[var(--muted)]">正在搜索文件…</p>;
  if (search.error && !search.data) return <WorkspaceError error={search.error} unavailable="当前主机未开放工作区搜索。" retry={() => void search.refetch()} />;

  const entries = search.data?.pages.flatMap((page) => page.results) ?? [];
  return (
    <>
      {entries.length ? <ul className="divide-y divide-[var(--border)]">
        {entries.map((entry) => (
          <li key={entry.path}>
            <button className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-[var(--accent-soft)]"
              onClick={() => onOpen(entry)}>
              <File size={16} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />
              <span className="min-w-0 flex-1 wrap-anywhere">{entry.path}</span>
              <StatusMark status={entry.status} untracked={untracked.has(entry.path)} />
              <FileSize size={entry.size} />
            </button>
          </li>
        ))}
      </ul> : <p className="text-sm text-[var(--muted)]">未找到匹配文件</p>}
      {search.isFetchNextPageError && <p role="alert" className="text-sm text-[var(--warning)]">加载更多结果失败。</p>}
      {search.hasNextPage ? <button className="ao-btn-secondary" disabled={search.isFetchingNextPage}
        onClick={() => void search.fetchNextPage()}>加载更多结果</button> : search.data?.pages.at(-1)?.truncated && (
        <p className="text-sm text-[var(--warning)]">搜索结果已截断，请缩小搜索范围。</p>
      )}
    </>
  );
}

function FilePreview({ file, api, scopeKey, onClose }: WorkspaceViewProps & {
  file: WorkspaceFileEntry;
  onClose: () => void;
}) {
  const binary = '此文件是二进制文件，无法预览源码。';
  const oversized = '此文件超过 1 MiB，请在主机上查看。';
  const skip = file.status === 'deleted' ? '此文件已删除，可在 Git 变更中查看差异。'
    : file.binary ? binary : (file.size ?? 0) > MAX_FILE_SIZE ? oversized : undefined;
  const preview = useQuery({
    queryKey: [...scopeKey, 'file', file.path],
    queryFn: () => api.file(file.path),
    enabled: !skip,
    retry: false,
  });
  const data = preview.data;
  const unavailable = skip ?? (data?.deleted ? '此文件已删除，可在 Git 变更中查看差异。'
    : data?.binary ? binary : (data?.size ?? 0) > MAX_FILE_SIZE ? oversized
    : preview.isPending ? '正在加载文件…' : undefined);

  return (
    <div className="min-w-0 space-y-2">
      <CodeViewer path={file.path} content={data?.content} truncated={data?.contentTruncated}
        unavailable={unavailable} onClose={onClose} />
      {preview.error && <WorkspaceError error={preview.error} unavailable="文件不存在或当前主机未开放文件预览（404）。"
        retry={() => void preview.refetch()} />}
    </div>
  );
}

export function FileBrowser(props: WorkspaceViewProps) {
  const [directory, setDirectory] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<WorkspaceFileEntry>();
  const manifest = useManifest(props);
  const untracked = useMemo(() => new Set(manifest.data?.sections?.untracked?.map((entry) => entry.path)), [manifest.data]);
  const segments = directory ? directory.split('/') : [];

  return (
    <>
      <div hidden={Boolean(selected)}>
        <section aria-label="工作区目录" className="ao-card min-w-0 space-y-3 p-3">
          <nav aria-label="目录面包屑" className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-sm">
            <button className="min-h-10 rounded-md px-1.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
              aria-current={directory ? undefined : 'location'} onClick={() => { setDirectory(''); setSearch(''); }}>工作区根目录</button>
            {segments.map((label, index) => {
              const path = segments.slice(0, index + 1).join('/');
              return <span className="flex min-w-0 items-center gap-1" key={path}>
                <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />
                <button className="min-h-10 min-w-0 rounded-md px-1.5 text-[var(--accent)] wrap-anywhere hover:bg-[var(--accent-soft)]"
                  aria-current={path === directory ? 'location' : undefined}
                  onClick={() => { setDirectory(path); setSearch(''); }}>{label}</button>
              </span>;
            })}
          </nav>
          <input className="ao-input" type="search" aria-label="搜索工作区文件" placeholder="按文件名或路径搜索"
            value={search} onChange={(event) => setSearch(event.target.value)} />
          {search.trim() ? <SearchResults {...props} input={search.trim()} untracked={untracked} onOpen={setSelected} />
            : <Directory {...props} key={directory} directory={directory} untracked={untracked} onEnter={setDirectory} onOpen={setSelected} />}
        </section>
      </div>
      {selected && <FilePreview {...props} key={selected.path} file={selected} onClose={() => setSelected(undefined)} />}
    </>
  );
}

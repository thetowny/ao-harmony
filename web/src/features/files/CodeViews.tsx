import { useMemo, useState, type ReactNode } from 'react';
import { getPlatformBridge } from '../../bridge';
import { useSessionToast } from '../sessions/SessionToast';
import { parseUnifiedDiff } from './unifiedDiff';
import './codeViews.css';

export const MAX_FILE_SIZE = 1024 * 1024;
const PAGE_SIZE = 250;
const MAX_LINE_LENGTH = 16_000;
const CODE_PATTERN = /\/\/.*$|#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:async|await|break|case|class|const|def|else|export|false|fn|for|from|func|function|if|import|interface|let|match|new|null|package|pub|return|struct|switch|true|type|var|void|while|yield)\b|\b\d+(?:\.\d+)?\b/g;

function highlight(line: string) {
  if (line.length > 1_000) return line;
  const tokens: ReactNode[] = [];
  let end = 0;
  for (const { 0: token, index } of line.matchAll(CODE_PATTERN)) {
    tokens.push(line.slice(end, index));
    const color = token.startsWith('//') || token.startsWith('#') ? 'muted'
      : /^['"`]/.test(token) ? 'success'
      : /^\d/.test(token) ? 'warning' : 'accent';
    tokens.push(<span key={index} style={{ color: `var(--${color})` }}>{token}</span>);
    end = index + token.length;
  }
  tokens.push(line.slice(end));
  return tokens;
}

function previewLine(line: string, colorize = false) {
  if (line.length > MAX_LINE_LENGTH) return <>{line.slice(0, MAX_LINE_LENGTH)}<span className="text-[var(--muted)]"> …（行已截断）</span></>;
  return colorize ? highlight(line) : line;
}

export function CodeViewer({ path, content, unavailable, truncated, onClose }: {
  path: string;
  content?: string;
  unavailable?: string;
  truncated?: boolean;
  onClose: () => void;
}) {
  const [wrap, setWrap] = useState(false);
  const [page, setPage] = useState(0);
  const { pushToast } = useSessionToast();
  const clipped = (content?.length ?? 0) > MAX_FILE_SIZE;
  const lines = useMemo(() => (unavailable ? '' : content ?? '').slice(0, MAX_FILE_SIZE).split(/\r\n?|\n/), [content, unavailable]);
  const lastPage = Math.ceil(lines.length / PAGE_SIZE) - 1;
  const currentPage = Math.min(page, lastPage);
  const start = currentPage * PAGE_SIZE;
  const colorize = /\.(?:[cm]?[jt]sx?|json|py|rs|go|java|c|h|cpp|kt|swift|sh|ya?ml|toml|css|ets)$/i.test(path);

  async function copy(text: string, label: string) {
    try {
      await getPlatformBridge().clipboard.writeText(text);
      pushToast('success', `已复制${label}`);
    } catch {
      pushToast('error', `复制${label}失败`);
    }
  }

  return (
    <section aria-label="文件查看器" className="ao-card min-w-0 space-y-3 p-3">
      <div className="flex items-start justify-between gap-2">
        <h2 className="min-w-0 font-mono text-sm font-semibold wrap-anywhere">{path}</h2>
        <button className="ao-btn-secondary shrink-0" onClick={onClose}>关闭文件</button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button className="ao-btn-secondary" onClick={() => void copy(path, '路径')}>复制路径</button>
        {content !== undefined && !unavailable && (
          <>
            <button className="ao-btn-secondary" disabled={truncated || clipped}
              onClick={() => void copy(content, '内容')}>复制内容</button>
            <label className="flex min-h-10 items-center gap-2 text-sm">
              <input type="checkbox" checked={wrap} onChange={(event) => setWrap(event.target.checked)} />
              自动换行
            </label>
          </>
        )}
      </div>
      {unavailable && <p role="status" className="text-sm text-[var(--muted)]">{unavailable}</p>}
      {content !== undefined && !unavailable && (
        <>
          {(truncated || clipped) && <p className="text-sm text-[var(--warning)]">文件内容已截断，仅显示预览。</p>}
          {content === '' ? <p className="text-sm text-[var(--muted)]">空文件</p> : (
            <div className="m2-code-scroll" role="region" aria-label="源码" tabIndex={0}>
              <div className={wrap ? 'm2-code-lines m2-code-wrap' : 'm2-code-lines'}>
                {lines.slice(start, start + PAGE_SIZE).map((line, index) => (
                  <div className="m2-code-line" key={start + index}>
                    <span className="m2-line-number" aria-hidden="true">{start + index + 1}</span>
                    <code>{previewLine(line, colorize)}</code>
                  </div>
                ))}
              </div>
            </div>
          )}
          {lastPage > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <button className="ao-btn-secondary" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页</button>
              <span>第 {currentPage + 1} / {lastPage + 1} 页</span>
              <button className="ao-btn-secondary" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>下一页</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function UnifiedDiff({ patch, truncated }: { patch: string; truncated?: boolean }) {
  const parsed = useMemo(() => parseUnifiedDiff(patch), [patch]);
  return (
    <div className="min-w-0 space-y-2">
      {(truncated || parsed.truncated) && <p className="text-sm text-[var(--warning)]">补丁已截断，仅显示预览。</p>}
      {parsed.lines.length === 0 ? <p className="text-sm text-[var(--muted)]">没有文本差异</p> : (
        <div className="m2-code-scroll" role="region" aria-label="Unified Diff" tabIndex={0}>
          <div className="m2-code-lines">
            {parsed.lines.map((line, index) => (
              <div key={index} data-kind={line.kind} className="m2-diff-line">
                <span className="m2-line-number" aria-hidden="true">{line.oldLine}</span>
                <span className="m2-line-number" aria-hidden="true">{line.newLine}</span>
                <code>{previewLine(line.text)}</code>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

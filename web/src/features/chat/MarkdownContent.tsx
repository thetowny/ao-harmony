import { Check, Copy } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { assertSafeExternalUrl } from '../../api/security';
import { getPlatformBridge } from '../../bridge';

interface MarkdownContentProps {
  text: string;
}

type CodeTokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'type';

interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const CODE_KEYWORDS = new Set([
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'def',
  'default',
  'defer',
  'delete',
  'do',
  'elif',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'fn',
  'for',
  'from',
  'func',
  'function',
  'go',
  'if',
  'implements',
  'import',
  'in',
  'interface',
  'let',
  'match',
  'mut',
  'new',
  'nil',
  'none',
  'null',
  'package',
  'private',
  'protected',
  'pub',
  'public',
  'raise',
  'readonly',
  'return',
  'select',
  'static',
  'struct',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'var',
  'void',
  'where',
  'while',
  'with',
  'yield',
]);

function tokenizeCodeLine(line: string, lang: string): CodeToken[] {
  const normalized = lang.toLowerCase();
  const isDiff = normalized === 'diff';
  if (isDiff) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      return [{ kind: 'string', text: line }];
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      return [{ kind: 'keyword', text: line }];
    }
    if (line.startsWith('@@')) {
      return [{ kind: 'type', text: line }];
    }
  }

  const tokens: CodeToken[] = [];
  const pattern =
    /(\/\/.*$|#(?=\s|$).*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-zA-Z_][a-zA-Z0-9_]*\b)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'plain', text: line.slice(lastIndex, match.index) });
    }
    const word = match[0];
    let kind: CodeTokenKind = 'plain';
    if (word.startsWith('//') || word.startsWith('/*') || word.startsWith('#')) {
      kind = 'comment';
    } else if (word.startsWith('"') || word.startsWith("'") || word.startsWith('`')) {
      kind = 'string';
    } else if (/^\d/.test(word)) {
      kind = 'number';
    } else if (CODE_KEYWORDS.has(word)) {
      kind = 'keyword';
    } else if (/^[A-Z]/.test(word) && word.length > 1) {
      kind = 'type';
    }
    tokens.push({ kind, text: word });
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < line.length) {
    tokens.push({ kind: 'plain', text: line.slice(lastIndex) });
  }
  return tokens;
}

function tokenStyle(kind: CodeTokenKind): React.CSSProperties | undefined {
  switch (kind) {
    case 'keyword':
      return { color: 'var(--accent)', fontWeight: 600 };
    case 'string':
      return { color: 'var(--success)' };
    case 'comment':
      return { color: 'var(--muted)', fontStyle: 'italic' };
    case 'number':
      return { color: 'var(--warning)' };
    case 'type':
      return { color: 'var(--fg)', fontWeight: 600 };
    default:
      return undefined;
  }
}

function isSafeUrl(rawUrl: string): boolean {
  try {
    assertSafeExternalUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Matches inline code, links, bold, strikethrough, italic
  const inlineRegex =
    /(`[^`\n]+`)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*([^*]+)\*\*)|(~~([^~]+)~~)|(\*([^*\n]+)\*)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = inlineRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const k = `${keyPrefix}-${idx++}`;

    if (match[1]) {
      const code = match[1].slice(1, -1);
      nodes.push(
        <code
          key={k}
          className="rounded-md px-1.5 py-0.5 font-mono text-[12px]"
          style={{
            backgroundColor: 'var(--surface-elevated)',
            border: '1px solid var(--border)',
            color: 'var(--fg)',
          }}
        >
          {code}
        </code>,
      );
    } else if (match[2]) {
      const label = match[3];
      const href = match[4];
      if (isSafeUrl(href)) {
        nodes.push(
          <a
            key={k}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(ev) => {
              ev.preventDefault();
              void getPlatformBridge()
                .openExternalUrl(href)
                .catch(() => {
                  // The bridge applies the :3001 red-line; blocked links are
                  // intentionally silent instead of navigating.
                });
            }}
            className="underline decoration-1 underline-offset-2"
            style={{ color: 'var(--accent)' }}
          >
            {label}
          </a>,
        );
      } else {
        // Neutralize unsafe schemes like javascript: or data:
        nodes.push(<span key={k}>{label}</span>);
      }
    } else if (match[5]) {
      nodes.push(
        <strong key={k} className="font-semibold">
          {renderInlineMarkdown(match[6], `${k}-b`)}
        </strong>,
      );
    } else if (match[7]) {
      nodes.push(
        <del key={k} style={{ color: 'var(--muted)' }}>
          {renderInlineMarkdown(match[8], `${k}-s`)}
        </del>,
      );
    } else if (match[9]) {
      nodes.push(
        <em key={k} className="italic">
          {renderInlineMarkdown(match[10], `${k}-i`)}
        </em>,
      );
    }

    lastIndex = inlineRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    const bridge = getPlatformBridge();
    try {
      await bridge.clipboard.writeText(code);
      bridge.haptics.impact('light');
      setCopied(true);
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = setTimeout(() => {
        copyResetTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      setCopied(false);
    }
  };

  const displayLang = lang.trim() || 'text';
  const lines = code.split('\n');

  return (
    <div
      className="my-2 overflow-hidden rounded-xl border"
      style={{
        backgroundColor: 'var(--bg)',
        borderColor: 'var(--border-strong)',
      }}
    >
      <div
        className="flex items-center justify-between border-b px-3 py-1.5 text-[11px]"
        style={{
          backgroundColor: 'var(--surface-elevated)',
          borderColor: 'var(--border)',
          color: 'var(--muted)',
        }}
      >
        <span className="font-mono font-medium uppercase tracking-wide">{displayLang}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={`复制 ${displayLang} 代码`}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors"
          style={{
            backgroundColor: copied ? 'var(--success-soft)' : 'transparent',
            color: copied ? 'var(--success)' : 'var(--fg-secondary)',
          }}
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="m-0 overflow-x-auto p-3 font-mono text-[12px] leading-relaxed">
        <code>
          {lines.map((line, lineIdx) => {
            const tokens = tokenizeCodeLine(line, displayLang);
            return (
              <Fragment key={lineIdx}>
                {tokens.map((tok, tokIdx) => (
                  <span key={tokIdx} style={tokenStyle(tok.kind)}>
                    {tok.text}
                  </span>
                ))}
                {lineIdx < lines.length - 1 ? '\n' : null}
              </Fragment>
            );
          })}
        </code>
      </pre>
    </div>
  );
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right'> {
  return splitTableRow(line).map((cell) => {
    if (cell.startsWith(':') && cell.endsWith(':')) return 'center';
    if (cell.endsWith(':')) return 'right';
    return 'left';
  });
}

type MdBlock =
  | { type: 'code'; lang: string; code: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'hr' }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; alignments: Array<'left' | 'center' | 'right'>; rows: string[][] }
  | { type: 'list'; ordered: boolean; items: Array<{ text: string; checked?: boolean }> }
  | { type: 'paragraph'; lines: string[] };

function parseMarkdownBlocks(raw: string): MdBlock[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block ```
    const fenceMatch = line.match(/^```([A-Za-z0-9_+#.-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing ```
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // 2. Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // 3. Horizontal rule
    if (/^(?:[-*_]\s*){3,}$/.test(line.trim())) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // 4. Blockquote
    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // 5. GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: 'table', headers, alignments, rows });
      continue;
    }

    // 6. Lists (unordered / task / ordered)
    const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
    const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: Array<{ text: string; checked?: boolean }> = [];
      while (i < lines.length) {
        const current = lines[i];
        const m = ordered
          ? current.match(/^\s*\d+\.\s+(.*)$/)
          : current.match(/^\s*[-*+]\s+(.*)$/);
        if (!m) break;
        const rawItem = m[1];
        const taskMatch = !ordered ? rawItem.match(/^\[( |x|X)\]\s+(.*)$/) : null;
        if (taskMatch) {
          items.push({
            text: taskMatch[2],
            checked: taskMatch[1].toLowerCase() === 'x',
          });
        } else {
          items.push({ text: rawItem });
        }
        i += 1;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // 7. Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^(?:[-*_]\s*){3,}$/.test(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });
  }

  return blocks;
}

export function MarkdownContent({ text }: MarkdownContentProps) {
  if (!text) return null;
  const blocks = parseMarkdownBlocks(text);

  return (
    <div className="space-y-2 break-words text-[14px] leading-relaxed">
      {blocks.map((block, idx) => {
        const key = `b-${idx}`;
        switch (block.type) {
          case 'code':
            return <CodeBlock key={key} code={block.code} lang={block.lang} />;

          case 'heading': {
            const sizeClass =
              block.level === 1
                ? 'text-base font-bold'
                : block.level === 2
                  ? 'text-[15px] font-bold'
                  : 'text-sm font-semibold';
            return (
              <div key={key} role="heading" aria-level={block.level} className={`${sizeClass} pt-1`}>
                {renderInlineMarkdown(block.text, key)}
              </div>
            );
          }

          case 'hr':
            return <hr key={key} className="my-2 border-0 border-t" style={{ borderColor: 'var(--border)' }} />;

          case 'blockquote':
            return (
              <blockquote
                key={key}
                className="my-1.5 border-l-2 pl-3 text-[13px]"
                style={{ borderColor: 'var(--accent)', color: 'var(--fg-secondary)' }}
              >
                {block.lines.map((line, lIdx) => (
                  <p key={lIdx} className="my-0.5">
                    {renderInlineMarkdown(line, `${key}-${lIdx}`)}
                  </p>
                ))}
              </blockquote>
            );

          case 'table':
            return (
              <div
                key={key}
                className="my-2 overflow-x-auto rounded-xl border"
                style={{ borderColor: 'var(--border)' }}
              >
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr style={{ backgroundColor: 'var(--surface-elevated)' }}>
                      {block.headers.map((header, hIdx) => (
                        <th
                          key={hIdx}
                          className="border-b px-2.5 py-1.5 font-semibold"
                          style={{
                            borderColor: 'var(--border)',
                            textAlign: block.alignments[hIdx] ?? 'left',
                          }}
                        >
                          {renderInlineMarkdown(header, `${key}-h-${hIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={rIdx}
                        className="border-b last:border-b-0"
                        style={{ borderColor: 'var(--border)' }}
                      >
                        {block.headers.map((_, cIdx) => (
                          <td
                            key={cIdx}
                            className="px-2.5 py-1.5"
                            style={{ textAlign: block.alignments[cIdx] ?? 'left' }}
                          >
                            {renderInlineMarkdown(row[cIdx] ?? '', `${key}-r-${rIdx}-${cIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case 'list': {
            const ListTag = block.ordered ? 'ol' : 'ul';
            return (
              <ListTag
                key={key}
                className={`my-1 space-y-1 pl-5 ${block.ordered ? 'list-decimal' : 'list-disc'}`}
              >
                {block.items.map((item, iIdx) => (
                  <li key={iIdx} className="leading-relaxed">
                    {typeof item.checked === 'boolean' && (
                      <span
                        className="mr-1.5 inline-block font-mono text-xs"
                        style={{ color: item.checked ? 'var(--success)' : 'var(--muted)' }}
                      >
                        {item.checked ? '[✓]' : '[ ]'}
                      </span>
                    )}
                    {renderInlineMarkdown(item.text, `${key}-li-${iIdx}`)}
                  </li>
                ))}
              </ListTag>
            );
          }

          case 'paragraph':
            return (
              <p key={key} className="my-0 whitespace-pre-wrap">
                {block.lines.map((line, lIdx) => (
                  <Fragment key={lIdx}>
                    {renderInlineMarkdown(line, `${key}-p-${lIdx}`)}
                    {lIdx < block.lines.length - 1 ? <br /> : null}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}

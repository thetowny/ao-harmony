import type { Terminal } from '@xterm/xterm';

export function withControl(data: string): string {
  if (data.length !== 1) return data;
  const code = data.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code & 31);
  return data === '?' ? '\x7f' : data === ' ' ? '\x00' : data;
}

const arrows = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' } as const;

export type TerminalKey = keyof typeof arrows | 'Escape' | 'Tab' | 'CtrlC' | 'CtrlD' | 'CtrlL';

export function terminalKeyData(key: TerminalKey, applicationCursor: boolean, control: boolean): string {
  if (key === 'Escape') return '\x1b';
  if (key === 'Tab') return '\t';
  if (key === 'CtrlC' || key === 'CtrlD' || key === 'CtrlL') return withControl(key[4]);
  const prefix = control ? '\x1b[1;5' : applicationCursor ? '\x1bO' : '\x1b[';
  return prefix + arrows[key];
}

export interface BufferMatch {
  position: number;
  length: number;
}

export function findBufferMatch(
  terminal: Terminal,
  query: string,
  previous?: BufferMatch,
  backward = false,
): BufferMatch | undefined {
  const needle = query.toLowerCase();
  if (!needle) return undefined;
  const buffer = terminal.buffer.active;
  const matches: BufferMatch[] = [];
  const cell = buffer.getNullCell();
  let text = '';
  let positions: BufferMatch[] = [];

  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const nextLine = buffer.getLine(row + 1);
    const wraps = nextLine?.isWrapped;
    // The last empty cell before a wrapped wide character is layout padding.
    const skipsPadding = wraps && nextLine?.getCell(0)?.getWidth() === 2;
    for (let col = 0; col < terminal.cols; col++) {
      const value = line.getCell(col, cell);
      if (!value?.getWidth()) continue;
      const chars = value.getChars();
      if (skipsPadding && col === terminal.cols - 1 && !chars) continue;
      const normalized = (chars || ' ').toLowerCase();
      text += normalized;
      const location = { position: row * terminal.cols + col, length: value.getWidth() };
      for (let index = 0; index < normalized.length; index++) positions.push(location);
    }
    if (wraps) continue;

    text = text.trimEnd();
    for (let from = 0; from < text.length;) {
      const start = text.indexOf(needle, from);
      if (start < 0) break;
      const first = positions[start];
      const last = positions[start + needle.length - 1];
      matches.push({ position: first.position, length: last.position + last.length - first.position });
      from = start + needle.length;
    }
    text = '';
    positions = [];
  }

  if (backward) {
    const where = previous?.position ?? Infinity;
    return matches.reverse().find((match) => match.position < where) ?? matches[0];
  }
  const where = previous?.position ?? -1;
  return matches.find((match) => match.position > where) ?? matches[0];
}

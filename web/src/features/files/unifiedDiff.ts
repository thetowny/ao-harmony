export interface DiffLine {
  kind: 'add' | 'delete' | 'context' | 'meta' | 'hunk';
  text: string;
  oldLine?: number;
  newLine?: number;
}

const MAX_PATCH_LENGTH = 256_000;
const MAX_PATCH_LINES = 1_500;

export function parseUnifiedDiff(patch: string): { lines: DiffLine[]; truncated: boolean } {
  const overLength = patch.length > MAX_PATCH_LENGTH;
  const rows = patch.slice(0, MAX_PATCH_LENGTH).split(/\r?\n/, MAX_PATCH_LINES + 1);
  if (overLength || rows.at(-1) === '') rows.pop();
  const truncated = overLength || rows.length > MAX_PATCH_LINES;

  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  const lines = rows.slice(0, MAX_PATCH_LINES).map((text): DiffLine => {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (header) {
      oldLine = Number(header[1]);
      oldRemaining = Number(header[2] ?? 1);
      newLine = Number(header[3]);
      newRemaining = Number(header[4] ?? 1);
      return { kind: 'hunk', text };
    }
    if (text.startsWith('diff --git ')) {
      oldRemaining = 0;
      newRemaining = 0;
    }
    if (text.startsWith('+') && newRemaining > 0) {
      newRemaining--;
      return { kind: 'add', text, newLine: newLine++ };
    }
    if (text.startsWith('-') && oldRemaining > 0) {
      oldRemaining--;
      return { kind: 'delete', text, oldLine: oldLine++ };
    }
    if (text.startsWith(' ') && oldRemaining > 0 && newRemaining > 0) {
      oldRemaining--;
      newRemaining--;
      return { kind: 'context', text, oldLine: oldLine++, newLine: newLine++ };
    }
    return { kind: 'meta', text };
  });

  return { lines, truncated };
}

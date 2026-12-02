/**
 * A small markdown parser for assistant replies.
 *
 * The desktop renders replies with a full markdown pipeline; the phone needs
 * only what a chat reply actually uses, and it needs it to survive a reply that
 * is still streaming. So this is hand-rolled and total: no input throws, an
 * unclosed fence runs to the end of the text, and an unmatched marker stays
 * literal instead of swallowing what follows.
 *
 * What is recognised: fenced code blocks (with a language), ATX headings
 * (clamped to three levels), ordered and unordered lists, and inline code,
 * bold, italic and links, plus GFM tables. `_underscores_` are left alone on purpose: they are
 * far more often an identifier (`file_name`) than emphasis in these replies.
 */

export type InlineNode =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link'; text: string; href: string };

export type HeadingLevel = 1 | 2 | 3;

export type MarkdownBlock =
  | { kind: 'table'; header: InlineNode[][]; rows: InlineNode[][][]; align: ('left' | 'center' | 'right')[] }
  | { kind: 'paragraph'; spans: InlineNode[] }
  | { kind: 'heading'; level: HeadingLevel; spans: InlineNode[] }
  | { kind: 'list'; ordered: boolean; start: number; items: InlineNode[][] }
  | { kind: 'code'; language?: string; text: string };

const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const CONTINUATION = /^\s{2,}\S/;

const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[([^\]\n]+)\]\(([^)\s]+)\))/g;

/** Split structural pipes, preserving escaped pipes as cell content. */
function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '\\' && line[i + 1] === '|') { cell += '|'; i += 1; }
    else if (char === '|') { cells.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  cells.push(cell.trim());
  if (line.trimStart().startsWith('|')) cells.shift();
  if (line.trimEnd().endsWith('|') && !line.trimEnd().endsWith('\\|')) cells.pop();
  return cells;
}

function tableStart(lines: string[], index: number): boolean {
  const header = lines[index] ?? '';
  const delimiter = lines[index + 1] ?? '';
  const cells = tableCells(delimiter);
  return header.includes('|') && cells.length === tableCells(header).length &&
    cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

/** The blocks of one reply, in order. */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] as string;

    if (line.trim() === '') {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1] as string;
      const info = (fence[2] ?? '').trim();
      const language = info.split(/\s+/)[0] || undefined;
      const body: string[] = [];
      index += 1;
      while (index < lines.length) {
        const current = lines[index] as string;
        const close = FENCE_CLOSE.exec(current);
        const closeMarker = close?.[1];
        if (
          closeMarker &&
          closeMarker[0] === marker[0] &&
          closeMarker.length >= marker.length
        ) {
          index += 1;
          break;
        }
        body.push(current);
        index += 1;
      }
      blocks.push({ kind: 'code', language, text: body.join('\n') });
      continue;
    }

    if (tableStart(lines, index)) {
      const header = tableCells(line).map(parseInline);
      const align = tableCells(lines[index + 1] ?? '').map((cell): 'left' | 'center' | 'right' =>
        cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left');
      const rows: InlineNode[][][] = [];
      index += 2;
      while (index < lines.length) {
        const current = lines[index] ?? '';
        if (!current.trim() || !current.includes('|') || FENCE.test(current) || HEADING.test(current)) break;
        const cells = tableCells(current);
        rows.push(header.map((_, column) => parseInline(cells[column] ?? '')));
        index += 1;
      }
      blocks.push({ kind: 'table', header, rows, align });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = Math.min(3, (heading[1] as string).length) as HeadingLevel;
      blocks.push({ kind: 'heading', level, spans: parseInline(heading[2] ?? '') });
      index += 1;
      continue;
    }

    const ordered = NUMBERED.exec(line);
    const unordered = ordered ? null : BULLET.exec(line);
    if (ordered || unordered) {
      const start = ordered ? Number(ordered[1]) : 1;
      const raw: string[] = [ordered ? (ordered[2] ?? '') : (unordered?.[1] ?? '')];
      index += 1;
      while (index < lines.length) {
        const current = lines[index] as string;
        const nextItem = ordered ? NUMBERED.exec(current) : BULLET.exec(current);
        if (nextItem) {
          raw.push(ordered ? (nextItem[2] ?? '') : (nextItem[1] ?? ''));
          index += 1;
          continue;
        }
        // An indented line continues the item above it; anything else ends the list.
        if (CONTINUATION.test(current)) {
          raw[raw.length - 1] = `${raw[raw.length - 1]} ${current.trim()}`;
          index += 1;
          continue;
        }
        break;
      }
      blocks.push({
        kind: 'list',
        ordered: ordered !== null,
        start,
        items: raw.map((item) => parseInline(item)),
      });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] as string;
      if (
        current.trim() === '' ||
        tableStart(lines, index) ||
        FENCE.test(current) ||
        HEADING.test(current) ||
        BULLET.test(current) ||
        NUMBERED.test(current)
      ) {
        break;
      }
      paragraph.push(current);
      index += 1;
    }
    // Soft breaks are kept: in a chat reply the author's line breaks are part
    // of the message, unlike in markdown prose.
    blocks.push({ kind: 'paragraph', spans: parseInline(paragraph.join('\n')) });
  }

  return blocks;
}

/** The inline spans of one run of text. */
export function parseInline(source: string): InlineNode[] {
  const spans: InlineNode[] = [];
  let index = 0;
  let match: RegExpExecArray | null;
  INLINE.lastIndex = 0;

  while ((match = INLINE.exec(source)) !== null) {
    if (match.index > index) {
      spans.push({ kind: 'text', text: source.slice(index, match.index) });
    }
    const token = match[0];
    if (token.startsWith('`')) {
      spans.push({ kind: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**')) {
      spans.push({ kind: 'strong', text: token.slice(2, -2) });
    } else if (token.startsWith('[')) {
      spans.push({ kind: 'link', text: match[5] ?? '', href: match[6] ?? '' });
    } else {
      spans.push({ kind: 'em', text: token.slice(1, -1) });
    }
    index = match.index + token.length;
  }

  if (index < source.length) {
    spans.push({ kind: 'text', text: source.slice(index) });
  }
  return spans;
}

/** A link this app will open: the schemes a chat reply may carry. */
export function openableLink(href: string): string | null {
  const trimmed = href.trim();
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  if (/^mailto:\S+$/i.test(trimmed)) return trimmed;
  return null;
}

// Splits Markdown into top-level blocks that render the same one at a time as
// together, so a streamed reply re-parses only its last block per chunk.
// Splits only at a blank line outside a code fence, and never in front of a
// line that could continue the block above (indented, a list item, a table
// row, a footnote or link definition), so lists, loose lists, indented code
// and tables stay whole.

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const CONTINUES = /^(\s|[-*+] |\d{1,9}[.)] |\||\[[^\]]*\]:|\[\^)/;
const MAY_CONTINUE_START = /^[\s\-*+\d|[]/;
const REF_DEF = /^ {0,3}\[[^\]]+\]:/m;

let lastInput = "";
let lastBlocks: string[] = [];
let lastTailOffset = 0;

function splitWithTailOffset(text: string): { blocks: string[]; tailOffset: number } {
  const lines = text.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  let blank = false;
  let offset = 0;
  let tailOffset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      current.push(line);
      const close = FENCE.exec(line);
      if (
        close &&
        close[1]![0] === fence[0] &&
        close[1]!.length >= fence.length &&
        !line.trim().slice(close[0].trim().length).trim()
      )
        fence = null;
      offset += line.length + 1;
      continue;
    }
    if (!line.trim()) {
      blank = true;
      current.push(line);
      offset += line.length + 1;
      continue;
    }
    if (blank && current.some((l) => l.trim()) && !CONTINUES.test(line)) {
      while (current.length && !current[current.length - 1]!.trim()) current.pop();
      blocks.push(current.join("\n"));
      current = [];
      tailOffset = offset;
    }
    blank = false;
    current.push(line);
    const open = FENCE.exec(line);
    if (open) fence = open[1]!;
    offset += line.length + 1;
  }
  if (current.length) blocks.push(current.join("\n"));
  return { blocks: blocks.length ? blocks : [""], tailOffset };
}

export function markdownBlocks(text: string): string[] {
  if (text === lastInput && lastBlocks.length) return lastBlocks;
  if (
    lastBlocks.length >= 2 &&
    lastTailOffset > 0 &&
    text.startsWith(lastInput) &&
    (lastInput.indexOf("\n", lastTailOffset) !== -1 ||
      (lastTailOffset < lastInput.length && !MAY_CONTINUE_START.test(lastInput[lastTailOffset]!)))
  ) {
    const tailText = text.slice(lastTailOffset);
    if (!REF_DEF.test(tailText)) {
      const nextTail = splitWithTailOffset(tailText);
      const merged = [...lastBlocks.slice(0, -1), ...nextTail.blocks];
      lastInput = text;
      lastBlocks = merged;
      lastTailOffset = lastTailOffset + nextTail.tailOffset;
      return merged;
    }
  }
  if (REF_DEF.test(text)) {
    const whole = [text];
    lastInput = text;
    lastBlocks = whole;
    lastTailOffset = 0;
    return whole;
  }
  const result = splitWithTailOffset(text);
  lastInput = text;
  lastBlocks = result.blocks;
  lastTailOffset = result.tailOffset;
  return result.blocks;
}

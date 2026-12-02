/**
 * The reply renderer only needs a small part of markdown, but it must be total:
 * a reply that is still streaming is usually invalid markdown at the moment it
 * is parsed, so no unterminated construct may throw or swallow the text after
 * it.
 */
import { describe, expect, it } from 'vitest';

import {
  type MarkdownBlock,
  openableLink,
  parseInline,
  parseMarkdown,
} from '@/features/thread/markdown';

function blocks(source: string): MarkdownBlock[] {
  return parseMarkdown(source);
}

describe('markdown blocks', () => {
  it('splits paragraphs on blank lines and keeps soft breaks', () => {
    expect(blocks('one\ntwo\n\nthree')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'one\ntwo' },
        ],
      },
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'three' }] },
    ]);
  });

  it('reads a fenced code block with its language', () => {
    expect(blocks('before\n```ts\nconst a = 1;\n\nconst b = 2;\n```\nafter')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'before' }] },
      { kind: 'code', language: 'ts', text: 'const a = 1;\n\nconst b = 2;' },
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'after' }] },
    ]);
  });

  it('runs an unclosed fence to the end of a streaming reply', () => {
    expect(blocks('here:\n```sh\nnpm test')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'here:' }] },
      { kind: 'code', language: 'sh', text: 'npm test' },
    ]);
  });

  it('needs a closing fence at least as long as the opening one', () => {
    expect(blocks('```\ncode\n````')).toEqual([{ kind: 'code', language: undefined, text: 'code' }]);
    expect(blocks('````\ncode\n```')).toEqual([
      { kind: 'code', language: undefined, text: 'code\n```' },
    ]);
  });

  it('keeps markdown inside a fenced block literal', () => {
    expect(blocks('```\n**not bold**\n- not a list\n```')).toEqual([
      { kind: 'code', language: undefined, text: '**not bold**\n- not a list' },
    ]);
  });

  it('reads headings, clamped to three levels', () => {
    expect(blocks('# One\n\n#### Four')).toEqual([
      { kind: 'heading', level: 1, spans: [{ kind: 'text', text: 'One' }] },
      { kind: 'heading', level: 3, spans: [{ kind: 'text', text: 'Four' }] },
    ]);
  });

  it('reads an unordered list, including an indented continuation', () => {
    expect(blocks('- one\n- two\n  wrapped\n- three')).toEqual([
      {
        kind: 'list',
        ordered: false,
        start: 1,
        items: [
          [{ kind: 'text', text: 'one' }],
          [{ kind: 'text', text: 'two wrapped' }],
          [{ kind: 'text', text: 'three' }],
        ],
      },
    ]);
  });

  it('reads an ordered list from its first number', () => {
    expect(blocks('3. three\n4. four')).toEqual([
      {
        kind: 'list',
        ordered: true,
        start: 3,
        items: [[{ kind: 'text', text: 'three' }], [{ kind: 'text', text: 'four' }]],
      },
    ]);
  });

  it('does not treat a paragraph line as a list', () => {
    expect(blocks('see below\n- one')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'see below' }] },
      {
        kind: 'list',
        ordered: false,
        start: 1,
        items: [[{ kind: 'text', text: 'one' }]],
      },
    ]);
  });

  it('leaves an unmatched marker literal instead of eating the rest', () => {
    expect(blocks('a **b')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'a **b' }] },
    ]);
  });

  it('returns nothing for empty text', () => {
    expect(blocks('')).toEqual([]);
    expect(blocks('\n\n  \n')).toEqual([]);
  });
});

describe('inline spans', () => {
  it('reads bold, italic, inline code and links', () => {
    expect(parseInline('a **b** *c* `d` [e](https://example.com)')).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'strong', text: 'b' },
      { kind: 'text', text: ' ' },
      { kind: 'em', text: 'c' },
      { kind: 'text', text: ' ' },
      { kind: 'code', text: 'd' },
      { kind: 'text', text: ' ' },
      { kind: 'link', text: 'e', href: 'https://example.com' },
    ]);
  });

  it('does not mistake an identifier underscore for emphasis', () => {
    expect(parseInline('read file_name here')).toEqual([
      { kind: 'text', text: 'read file_name here' },
    ]);
  });

  it('keeps a half-typed marker while the reply streams', () => {
    expect(parseInline('a `b')).toEqual([{ kind: 'text', text: 'a `b' }]);
  });

  it('lets bold win over italic on the same markers', () => {
    expect(parseInline('**bold**')).toEqual([{ kind: 'strong', text: 'bold' }]);
  });
});

describe('links', () => {
  it('opens http, https and mailto', () => {
    expect(openableLink('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(openableLink('http://example.com')).toBe('http://example.com');
    expect(openableLink('mailto:team@example.com')).toBe('mailto:team@example.com');
  });

  it('refuses schemes a chat reply should not launch', () => {
    expect(openableLink('javascript:alert(1)')).toBeNull();
    expect(openableLink('file:///etc/passwd')).toBeNull();
    expect(openableLink('not a link')).toBeNull();
  });
});

 describe('GFM tables', () => {
  it('parses aligned headers and inline cell content after prose', () => {
    expect(parseMarkdown('Intro\n| Name | Link |\n| :--- | ---: |\n| **bold** | [site](https://example.com) |')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'Intro' }] },
      { kind: 'table', align: ['left', 'right'], header: [[{ kind: 'text', text: 'Name' }], [{ kind: 'text', text: 'Link' }]], rows: [[[{ kind: 'strong', text: 'bold' }], [{ kind: 'link', text: 'site', href: 'https://example.com' }]]] },
    ]);
  });
  it('handles optional outer pipes, escaped pipes, code and short rows', () => {
    const result = parseMarkdown('A | B\n--- | ---\n`x` | a\\|b\nonly |');
    expect(result[0]).toMatchObject({kind: 'table', rows: [ [[{kind: 'code', text: 'x'}], [{kind: 'text', text: 'a|b'}]], [[{kind: 'text', text: 'only'}], []] ]});
  });
  it('keeps incomplete separators and fenced tables literal', () => {
    expect(parseMarkdown('| a | b |\n| -- |')).toMatchObject([{kind: 'paragraph'}]);
    expect(parseMarkdown('```\n| a |\n| --- |\n```')).toMatchObject([{kind: 'code'}]);
  });
});

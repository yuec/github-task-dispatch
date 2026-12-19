import * as React from 'react';
import { Check, Copy } from 'lucide-react';
import { cn, copyTextToClipboard } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Separator } from '@/components/ui/separator';

export interface MarkdownContentProps {
  content?: string | null;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  compact?: boolean;
  emptyFallback?: React.ReactNode;
  commentOnlyFallback?: React.ReactNode;
  className?: string;
}

type Alignment = 'left' | 'center' | 'right' | null;

type ListItemNode = {
  task: boolean;
  checked: boolean;
  blocks: MarkdownBlock[];
};

type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'separator' }
  | { type: 'code'; lang: string; code: string }
  | { type: 'blockquote'; blocks: MarkdownBlock[] }
  | { type: 'list'; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: 'table'; alignments: Alignment[]; headers: string[]; rows: string[][] }
  | { type: 'paragraph'; text: string };

const MAX_BLOCK_DEPTH = 16;
const MAX_INLINE_DEPTH = 12;

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function isWhitespace(ch: string | undefined): boolean {
  return Boolean(ch && /\s/.test(ch));
}

function isEscapablePunctuation(ch: string | undefined): boolean {
  return Boolean(ch && /[\\!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~]/.test(ch));
}

function countBackticks(text: string, idx: number): number {
  let count = 0;
  while (idx + count < text.length && text[idx + count] === '`') {
    count++;
  }
  return count;
}

function findClosingBackticks(text: string, startAfterOpen: number, openLen: number): number {
  let i = startAfterOpen;
  while (i < text.length) {
    if (text[i] === '`') {
      const len = countBackticks(text, i);
      if (len === openLen) return i;
      i += len;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Strips HTML comments (`<!-- ... -->`) outside fenced code blocks and inline code spans
 * so internal markers like `<!-- factory:lease ... -->` or `<!-- wake:... -->` do not leak.
 */
export function stripHtmlCommentsOutsideCode(raw: string): {
  text: string;
  strippedComments: boolean;
} {
  const normalized = String(raw || '').replace(/\r\n?/g, '\n');
  let out = '';
  let i = 0;
  let strippedComments = false;
  let fenceChar: string | null = null;
  let fenceLen = 0;

  while (i < normalized.length) {
    const atLineStart = i === 0 || normalized[i - 1] === '\n';

    if (atLineStart) {
      const lineEndIdx = normalized.indexOf('\n', i);
      const lineEnd = lineEndIdx === -1 ? normalized.length : lineEndIdx;
      const line = normalized.slice(i, lineEnd);

      if (fenceChar) {
        out += line;
        if (lineEndIdx !== -1) out += '\n';
        const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(line)) {
          fenceChar = null;
          fenceLen = 0;
        }
        i = lineEndIdx === -1 ? normalized.length : lineEndIdx + 1;
        continue;
      }

      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2] || '';
        if (marker[0] !== '`' || !info.includes('`')) {
          fenceChar = marker[0];
          fenceLen = marker.length;
          out += line;
          if (lineEndIdx !== -1) out += '\n';
          i = lineEndIdx === -1 ? normalized.length : lineEndIdx + 1;
          continue;
        }
      }
    }

    if (fenceChar) {
      out += normalized[i];
      i++;
      continue;
    }

    if (normalized[i] === '`') {
      const openLen = countBackticks(normalized, i);
      const closeIdx = findClosingBackticks(normalized, i + openLen, openLen);
      if (closeIdx !== -1) {
        const end = closeIdx + openLen;
        out += normalized.slice(i, end);
        i = end;
        continue;
      }
      out += normalized.slice(i, i + openLen);
      i += openLen;
      continue;
    }

    if (normalized.startsWith('<!--', i)) {
      const closeIdx = normalized.indexOf('-->', i + 4);
      if (closeIdx !== -1) {
        strippedComments = true;
        const afterClose = closeIdx + 3;
        const lineStart = out.lastIndexOf('\n') + 1;
        const beforeOnLine = out.slice(lineStart);
        const nextNl = normalized.indexOf('\n', afterClose);
        const afterOnLine =
          nextNl === -1 ? normalized.slice(afterClose) : normalized.slice(afterClose, nextNl);

        if (/^[ \t]*$/.test(beforeOnLine) && /^[ \t]*$/.test(afterOnLine)) {
          out = out.slice(0, lineStart);
          i = nextNl === -1 ? normalized.length : nextNl + 1;
        } else {
          i = afterClose;
        }
        continue;
      }
    }

    out += normalized[i];
    i++;
  }

  return { text: out, strippedComments };
}

/**
 * Validates external URLs against an explicit protocol allowlist (`http:`, `https:`, `mailto:`).
 * Rejects `javascript:`, `data:`, `vbscript:`, relative paths, and obfuscated schemes.
 */
export function sanitizeMarkdownUrl(raw: string, allowMailto = true): string | null {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[\u0000-\u001f\u007f]/g, '');
  if (!cleaned || cleaned.startsWith('//')) return null;

  const colonIdx = cleaned.indexOf(':');
  if (colonIdx <= 0) return null;
  const rawScheme = cleaned.slice(0, colonIdx).replace(/\s+/g, '').toLowerCase();
  if (rawScheme !== 'http' && rawScheme !== 'https' && !(allowMailto && rawScheme === 'mailto')) {
    return null;
  }

  try {
    const parsed = new URL(cleaned);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'http:' || proto === 'https:') {
      return cleaned;
    }
    if (allowMailto && proto === 'mailto:') {
      return cleaned;
    }
    return null;
  } catch {
    return null;
  }
}

function parseFenceStart(line: string): { char: string; len: number; lang: string } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[1];
  const info = (match[2] || '').trim();
  if (marker[0] === '`' && info.includes('`')) return null;
  const lang = info.split(/\s+/)[0] || '';
  return { char: marker[0], len: marker.length, lang };
}

function isHorizontalRule(line: string): boolean {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function parseAtxHeading(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
  if (!match) return null;
  const level = match[1].length as 1 | 2 | 3 | 4 | 5 | 6;
  const rawText = (match[2] || '').replace(/[ \t]+#+[ \t]*$/, '').trim();
  return { level, text: rawText };
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = '';
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length) {
      if (trimmed[i + 1] === '|') {
        current += '|';
        i += 2;
        continue;
      }
      current += ch + trimmed[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const openLen = countBackticks(trimmed, i);
      const closeIdx = findClosingBackticks(trimmed, i + openLen, openLen);
      if (closeIdx !== -1) {
        current += trimmed.slice(i, closeIdx + openLen);
        i = closeIdx + openLen;
        continue;
      }
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): Alignment[] | null {
  if (!line.includes('|')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const alignments: Alignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) alignments.push('center');
    else if (right) alignments.push('right');
    else if (left) alignments.push('left');
    else alignments.push(null);
  }
  return alignments;
}

interface ParsedListMarker {
  indent: number;
  ordered: boolean;
  start: number;
  contentIndent: number;
  rest: string;
}

function leadingSpacesCount(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') count++;
    else if (line[i] === '\t') count += 2;
    else break;
  }
  return count;
}

function stripIndent(line: string, count: number): string {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < count) {
    if (line[idx] === ' ') {
      removed++;
      idx++;
    } else if (line[idx] === '\t') {
      removed += 2;
      idx++;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function parseListMarker(line: string): ParsedListMarker | null {
  const ulMatch = /^([ \t]*)([-*+])(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
  if (ulMatch) {
    const indent = leadingSpacesCount(ulMatch[1]);
    return {
      indent,
      ordered: false,
      start: 1,
      contentIndent: indent + 2,
      rest: ulMatch[3] ?? '',
    };
  }
  const olMatch = /^([ \t]*)(\d{1,9})([.)])(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
  if (olMatch) {
    const indent = leadingSpacesCount(olMatch[1]);
    return {
      indent,
      ordered: true,
      start: Number.parseInt(olMatch[2], 10) || 1,
      contentIndent: indent + olMatch[2].length + 2,
      rest: olMatch[4] ?? '',
    };
  }
  return null;
}

function isBlockInterrupt(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line || line.trim() === '') return true;
  if (parseFenceStart(line)) return true;
  if (parseAtxHeading(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (/^ {0,3}>/.test(line)) return true;
  if (parseListMarker(line)) return true;
  if (
    idx + 1 < lines.length &&
    line.includes('|') &&
    parseTableAlignments(lines[idx + 1]) !== null
  ) {
    return true;
  }
  return false;
}

function parseMarkdownBlocks(lines: string[], depth = 0): MarkdownBlock[] {
  if (depth >= MAX_BLOCK_DEPTH) {
    const joined = lines.join('\n').trim();
    return joined ? [{ type: 'paragraph', text: joined }] : [];
  }

  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }

    const fence = parseFenceStart(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}[ \\t]*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang: fence.lang, code: codeLines.join('\n') });
      continue;
    }

    const heading = parseAtxHeading(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, text: heading.text });
      i++;
      continue;
    }

    if (isHorizontalRule(line)) {
      blocks.push({ type: 'separator' });
      i++;
      continue;
    }

    if (/^ {0,3}>/.test(line)) {
      const quotedLines: string[] = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        quotedLines.push(lines[i].replace(/^ {0,3}> ?/, ''));
        i++;
      }
      blocks.push({
        type: 'blockquote',
        blocks: parseMarkdownBlocks(quotedLines, depth + 1),
      });
      continue;
    }

    if (i + 1 < lines.length && line.includes('|')) {
      const alignments = parseTableAlignments(lines[i + 1]);
      if (alignments) {
        const headers = splitTableRow(line);
        if (headers.length === alignments.length) {
          i += 2;
          const rows: string[][] = [];
          while (i < lines.length) {
            const rowLine = lines[i];
            if (
              rowLine.trim() === '' ||
              !rowLine.includes('|') ||
              parseFenceStart(rowLine) ||
              parseAtxHeading(rowLine) ||
              isHorizontalRule(rowLine) ||
              /^ {0,3}>/.test(rowLine)
            ) {
              break;
            }
            const cells = splitTableRow(rowLine);
            const normalizedRow = Array.from({ length: headers.length }, (_, ci) => cells[ci] ?? '');
            rows.push(normalizedRow);
            i++;
          }
          blocks.push({ type: 'table', alignments, headers, rows });
          continue;
        }
      }
    }

    const listStart = parseListMarker(line);
    if (listStart) {
      const baseIndent = listStart.indent;
      const ordered = listStart.ordered;
      const start = listStart.start;
      const items: ListItemNode[] = [];

      while (i < lines.length) {
        if (lines[i].trim() === '') {
          let lookahead = i + 1;
          while (lookahead < lines.length && lines[lookahead].trim() === '') {
            lookahead++;
          }
          if (lookahead >= lines.length) {
            i = lookahead;
            break;
          }
          const nextMarker = parseListMarker(lines[lookahead]);
          if (
            nextMarker &&
            Math.abs(nextMarker.indent - baseIndent) <= 1 &&
            nextMarker.ordered === ordered
          ) {
            i = lookahead;
            continue;
          }
          break;
        }

        const marker = parseListMarker(lines[i]);
        if (!marker || Math.abs(marker.indent - baseIndent) > 1 || marker.ordered !== ordered) {
          break;
        }

        let task = false;
        let checked = false;
        let firstRest = marker.rest;
        const taskMatch = /^\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/.exec(firstRest);
        if (taskMatch) {
          task = true;
          checked = taskMatch[1].toLowerCase() === 'x';
          firstRest = taskMatch[2] ?? '';
        }

        const itemLines: string[] = [firstRest];
        i++;

        while (i < lines.length) {
          const cur = lines[i];
          if (cur.trim() === '') {
            let look = i + 1;
            while (look < lines.length && lines[look].trim() === '') {
              look++;
            }
            if (look < lines.length && leadingSpacesCount(lines[look]) > baseIndent) {
              itemLines.push('');
              i++;
              continue;
            }
            break;
          }

          const curIndent = leadingSpacesCount(cur);
          if (curIndent > baseIndent) {
            const subMarker = parseListMarker(cur);
            const stripAmt = subMarker ? Math.min(curIndent, baseIndent + 2) : Math.min(curIndent, marker.contentIndent);
            itemLines.push(stripIndent(cur, stripAmt));
            i++;
            continue;
          }

          if (isBlockInterrupt(lines, i)) {
            break;
          }
          itemLines.push(cur.trimStart());
          i++;
        }

        items.push({
          task,
          checked,
          blocks: parseMarkdownBlocks(itemLines, depth + 1),
        });
      }

      blocks.push({ type: 'list', ordered, start, items });
      continue;
    }

    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockInterrupt(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const len = countBackticks(text, i);
      const close = findClosingBackticks(text, i + len, len);
      if (close !== -1) {
        i = close + len;
        continue;
      }
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function parseLinkDestination(text: string, openParenIdx: number): { url: string; endIdx: number } | null {
  let i = openParenIdx + 1;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;

  if (text[i] === '<') {
    const closeAngle = text.indexOf('>', i + 1);
    if (closeAngle === -1) return null;
    const url = text.slice(i + 1, closeAngle);
    let j = closeAngle + 1;
    while (j < text.length && text[j] !== ')') {
      if (text[j] === '\n') return null;
      j++;
    }
    if (j >= text.length) return null;
    return { url, endIdx: j + 1 };
  }

  let depth = 1;
  let urlEnd = -1;
  let j = i;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\\' && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (ch === '\n') return null;
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        if (urlEnd === -1) urlEnd = j;
        return { url: text.slice(i, urlEnd), endIdx: j + 1 };
      }
    } else if ((ch === ' ' || ch === '\t') && urlEnd === -1) {
      urlEnd = j;
    }
    j++;
  }
  return null;
}

function findDelimiterClose(
  text: string,
  startIdx: number,
  delim: string,
  wordBoundary: boolean
): number {
  let i = startIdx;
  while (i <= text.length - delim.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const len = countBackticks(text, i);
      const close = findClosingBackticks(text, i + len, len);
      if (close !== -1) {
        i = close + len;
        continue;
      }
    }
    if (text.startsWith(delim, i)) {
      const prev = i > 0 ? text[i - 1] : undefined;
      const next = i + delim.length < text.length ? text[i + delim.length] : undefined;
      const notPrecededBySpace = !isWhitespace(prev);
      const boundaryOk = !wordBoundary || !isWordChar(next);
      // Avoid matching inner delimiter of a longer run when length === 1
      const notExtraSame =
        delim.length !== 1 || (prev !== delim && next !== delim);
      if (notPrecededBySpace && boundaryOk && notExtraSame) {
        return i;
      }
    }
    i++;
  }
  return -1;
}

function trimBareUrlTrailing(raw: string): { url: string; trailing: string } {
  let end = raw.length;
  const trailingChars = '.,;:!?\'"]。，；：！？）】》」』';
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === ')') {
      let opens = 0;
      let closes = 0;
      for (let k = 0; k < end; k++) {
        if (raw[k] === '(') opens++;
        else if (raw[k] === ')') closes++;
      }
      if (closes > opens) {
        end--;
        continue;
      }
      break;
    }
    if (trailingChars.includes(ch)) {
      end--;
      continue;
    }
    break;
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

function renderInlineNodes(
  text: string,
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void,
  depth = 0
): React.ReactNode[] {
  if (!text) return [];
  if (depth >= MAX_INLINE_DEPTH) return [text];

  const nodes: React.ReactNode[] = [];
  let buffer = '';
  let keyCounter = 0;
  const nextKey = (prefix: string) => `${prefix}-${depth}-${keyCounter++}`;

  const flushBuffer = () => {
    if (buffer) {
      nodes.push(buffer);
      buffer = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // Hard line break: two or more trailing spaces before \n, or \\\n
    if (ch === ' ' && /^ {2,}\n/.test(text.slice(i))) {
      const nlIdx = text.indexOf('\n', i);
      flushBuffer();
      nodes.push(<br key={nextKey('br')} />);
      i = nlIdx + 1;
      continue;
    }

    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === '\n') {
        flushBuffer();
        nodes.push(<br key={nextKey('br')} />);
        i += 2;
        continue;
      }
      if (isEscapablePunctuation(next)) {
        buffer += next;
        i += 2;
        continue;
      }
    }

    if (ch === '\n') {
      flushBuffer();
      nodes.push(<br key={nextKey('br')} />);
      i++;
      continue;
    }

    // Inline code span
    if (ch === '`') {
      const openLen = countBackticks(text, i);
      const closeIdx = findClosingBackticks(text, i + openLen, openLen);
      if (closeIdx !== -1) {
        let inner = text.slice(i + openLen, closeIdx).replace(/\n/g, ' ');
        if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim() !== '') {
          inner = inner.slice(1, -1);
        }
        flushBuffer();
        nodes.push(
          <code
            key={nextKey('code')}
            className="break-words rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground"
          >
            {inner}
          </code>
        );
        i = closeIdx + openLen;
        continue;
      }
      buffer += text.slice(i, i + openLen);
      i += openLen;
      continue;
    }

    // Image syntax ![alt](url) - render safely without <img> DOM
    if (ch === '!' && text[i + 1] === '[') {
      const closeBracket = findMatchingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(text, closeBracket + 1);
        if (dest) {
          const alt = text.slice(i + 2, closeBracket).trim();
          const safeUrl = sanitizeMarkdownUrl(dest.url, false);
          flushBuffer();
          const label = alt ? `[图片: ${alt}]` : '[图片]';
          if (safeUrl) {
            nodes.push(
              <a
                key={nextKey('imglink')}
                href={safeUrl}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(e) => {
                  if (!onOpenExternalUrl) return;
                  e.preventDefault();
                  void onOpenExternalUrl(safeUrl);
                }}
                className="break-all text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
              >
                {label}
              </a>
            );
          } else {
            nodes.push(label);
          }
          i = dest.endIdx;
          continue;
        }
      }
    }

    // Link syntax [text](url)
    if (ch === '[') {
      const closeBracket = findMatchingBracket(text, i);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(text, closeBracket + 1);
        if (dest) {
          const labelRaw = text.slice(i + 1, closeBracket);
          const safeUrl = sanitizeMarkdownUrl(dest.url, true);
          flushBuffer();
          const children = renderInlineNodes(labelRaw, onOpenExternalUrl, depth + 1);
          if (safeUrl) {
            nodes.push(
              <a
                key={nextKey('link')}
                href={safeUrl}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(e) => {
                  if (!onOpenExternalUrl) return;
                  e.preventDefault();
                  void onOpenExternalUrl(safeUrl);
                }}
                className="break-all text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
              >
                {children.length > 0 ? children : safeUrl}
              </a>
            );
          } else {
            nodes.push(...(children.length > 0 ? children : [labelRaw]));
          }
          i = dest.endIdx;
          continue;
        }
      }
    }

    // Angle autolink <https://...> / <mailto:...>
    if (ch === '<') {
      const closeAngle = text.indexOf('>', i + 1);
      if (closeAngle !== -1 && !text.slice(i + 1, closeAngle).includes('\n')) {
        const inner = text.slice(i + 1, closeAngle);
        if (!inner.includes(' ') && !inner.includes('<')) {
          const safeUrl = sanitizeMarkdownUrl(inner, true);
          if (safeUrl) {
            flushBuffer();
            nodes.push(
              <a
                key={nextKey('autolink')}
                href={safeUrl}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(e) => {
                  if (!onOpenExternalUrl) return;
                  e.preventDefault();
                  void onOpenExternalUrl(safeUrl);
                }}
                className="break-all text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
              >
                {inner}
              </a>
            );
            i = closeAngle + 1;
            continue;
          }
        }
      }
    }

    // Bare https:// or http:// URL
    if (
      (text.startsWith('https://', i) || text.startsWith('http://', i)) &&
      (i === 0 || !isWordChar(text[i - 1]))
    ) {
      const match = /^https?:\/\/[^\s<>]+/.exec(text.slice(i));
      if (match) {
        const { url } = trimBareUrlTrailing(match[0]);
        const safeUrl = sanitizeMarkdownUrl(url, false);
        if (safeUrl) {
          flushBuffer();
          nodes.push(
            <a
              key={nextKey('bareurl')}
              href={safeUrl}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(e) => {
                if (!onOpenExternalUrl) return;
                e.preventDefault();
                void onOpenExternalUrl(safeUrl);
              }}
              className="break-all text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
            >
              {url}
            </a>
          );
          i += url.length;
          continue;
        }
      }
    }

    // Strikethrough ~~...~~
    if (text.startsWith('~~', i) && !isWhitespace(text[i + 2])) {
      const closeIdx = findDelimiterClose(text, i + 2, '~~', false);
      if (closeIdx > i + 2) {
        flushBuffer();
        nodes.push(
          <del key={nextKey('del')} className="text-muted-foreground line-through">
            {renderInlineNodes(text.slice(i + 2, closeIdx), onOpenExternalUrl, depth + 1)}
          </del>
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // Bold + Italic (*** or ___)
    if (text.startsWith('***', i) && !isWhitespace(text[i + 3])) {
      const closeIdx = findDelimiterClose(text, i + 3, '***', false);
      if (closeIdx > i + 3) {
        flushBuffer();
        nodes.push(
          <strong key={nextKey('bi')} className="font-semibold text-foreground">
            <em className="italic">
              {renderInlineNodes(text.slice(i + 3, closeIdx), onOpenExternalUrl, depth + 1)}
            </em>
          </strong>
        );
        i = closeIdx + 3;
        continue;
      }
    }

    if (text.startsWith('___', i) && !isWordChar(text[i - 1]) && !isWhitespace(text[i + 3])) {
      const closeIdx = findDelimiterClose(text, i + 3, '___', true);
      if (closeIdx > i + 3) {
        flushBuffer();
        nodes.push(
          <strong key={nextKey('bi2')} className="font-semibold text-foreground">
            <em className="italic">
              {renderInlineNodes(text.slice(i + 3, closeIdx), onOpenExternalUrl, depth + 1)}
            </em>
          </strong>
        );
        i = closeIdx + 3;
        continue;
      }
    }

    // Bold (** or __)
    if (text.startsWith('**', i) && !isWhitespace(text[i + 2])) {
      const closeIdx = findDelimiterClose(text, i + 2, '**', false);
      if (closeIdx > i + 2) {
        flushBuffer();
        nodes.push(
          <strong key={nextKey('b')} className="font-semibold text-foreground">
            {renderInlineNodes(text.slice(i + 2, closeIdx), onOpenExternalUrl, depth + 1)}
          </strong>
        );
        i = closeIdx + 2;
        continue;
      }
    }

    if (text.startsWith('__', i) && !isWordChar(text[i - 1]) && !isWhitespace(text[i + 2])) {
      const closeIdx = findDelimiterClose(text, i + 2, '__', true);
      if (closeIdx > i + 2) {
        flushBuffer();
        nodes.push(
          <strong key={nextKey('b2')} className="font-semibold text-foreground">
            {renderInlineNodes(text.slice(i + 2, closeIdx), onOpenExternalUrl, depth + 1)}
          </strong>
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic (* or _)
    if (ch === '*' && text[i + 1] !== '*' && !isWhitespace(text[i + 1])) {
      const closeIdx = findDelimiterClose(text, i + 1, '*', false);
      if (closeIdx > i + 1) {
        flushBuffer();
        nodes.push(
          <em key={nextKey('i')} className="italic">
            {renderInlineNodes(text.slice(i + 1, closeIdx), onOpenExternalUrl, depth + 1)}
          </em>
        );
        i = closeIdx + 1;
        continue;
      }
    }

    if (ch === '_' && text[i + 1] !== '_' && !isWordChar(text[i - 1]) && !isWhitespace(text[i + 1])) {
      const closeIdx = findDelimiterClose(text, i + 1, '_', true);
      if (closeIdx > i + 1) {
        flushBuffer();
        nodes.push(
          <em key={nextKey('i2')} className="italic">
            {renderInlineNodes(text.slice(i + 1, closeIdx), onOpenExternalUrl, depth + 1)}
          </em>
        );
        i = closeIdx + 1;
        continue;
      }
    }

    buffer += ch;
    i++;
  }

  flushBuffer();
  return nodes;
}

function FencedCodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copyState, setCopyState] = React.useState<'idle' | 'copied' | 'error'>('idle');
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleCopy = async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    try {
      await copyTextToClipboard(code);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopyState('idle');
    }, 1500);
  };

  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-md border border-border bg-muted/40">
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/60 px-2.5 py-1">
        {lang ? (
          <Badge variant="secondary" className="font-mono text-[10px]">
            {lang}
          </Badge>
        ) : (
          <span className="font-mono text-[10px] text-muted-foreground">code</span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => void handleCopy()}
          aria-label="复制代码"
          className="h-5 gap-1 px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
        >
          {copyState === 'copied' ? (
            <>
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              <span>已复制</span>
            </>
          ) : copyState === 'error' ? (
            <span>复制失败</span>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>复制</span>
            </>
          )}
        </Button>
      </div>
      <pre className="w-full max-w-full overflow-x-auto p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderHeading(
  level: 1 | 2 | 3 | 4 | 5 | 6,
  children: React.ReactNode[],
  compact: boolean,
  key: string
) {
  const cls = cn(
    'min-w-0 break-words leading-snug text-foreground',
    level === 1 &&
      (compact ? 'text-[13px] font-semibold' : 'border-b border-border pb-1 text-sm font-semibold'),
    level === 2 &&
      (compact
        ? 'text-xs font-semibold'
        : 'border-b border-border/60 pb-0.5 text-[13px] font-semibold'),
    level === 3 && 'text-xs font-semibold',
    level >= 4 && 'text-xs font-medium text-muted-foreground'
  );
  switch (level) {
    case 1:
      return <h1 key={key} className={cls}>{children}</h1>;
    case 2:
      return <h2 key={key} className={cls}>{children}</h2>;
    case 3:
      return <h3 key={key} className={cls}>{children}</h3>;
    case 4:
      return <h4 key={key} className={cls}>{children}</h4>;
    case 5:
      return <h5 key={key} className={cls}>{children}</h5>;
    default:
      return <h6 key={key} className={cls}>{children}</h6>;
  }
}

function renderBlocks(
  blocks: MarkdownBlock[],
  onOpenExternalUrl: ((url: string) => Promise<boolean> | void) | undefined,
  compact: boolean,
  keyPrefix = 'blk'
): React.ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (block.type) {
      case 'heading':
        return renderHeading(
          block.level,
          renderInlineNodes(block.text, onOpenExternalUrl),
          compact,
          key
        );

      case 'separator':
        return <Separator key={key} className={compact ? 'my-1.5' : 'my-2'} />;

      case 'code':
        return <FencedCodeBlock key={key} lang={block.lang} code={block.code} />;

      case 'blockquote':
        return (
          <blockquote
            key={key}
            className="min-w-0 space-y-1.5 rounded-r-md border-l-2 border-border bg-muted/40 py-1.5 pr-2.5 pl-3 text-muted-foreground"
          >
            {renderBlocks(block.blocks, onOpenExternalUrl, compact, `${key}-bq`)}
          </blockquote>
        );

      case 'table':
        return (
          <div
            key={key}
            className="w-full max-w-full overflow-x-auto rounded-md border border-border"
          >
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="bg-muted/50 text-muted-foreground">
                <tr>
                  {block.headers.map((h, ci) => (
                    <th
                      key={ci}
                      style={block.alignments[ci] ? { textAlign: block.alignments[ci]! } : undefined}
                      className="border-b border-border px-2 py-1.5 font-medium"
                    >
                      {renderInlineNodes(h, onOpenExternalUrl)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr key={ri} className="border-b border-border/60 last:border-b-0">
                    {row.map((cell, ci) => (
                      <td
                        key={ci}
                        style={
                          block.alignments[ci] ? { textAlign: block.alignments[ci]! } : undefined
                        }
                        className="break-words px-2 py-1.5 align-top"
                      >
                        {renderInlineNodes(cell, onOpenExternalUrl)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );

      case 'list': {
        const allTask = block.items.length > 0 && block.items.every((it) => it.task);
        const ListTag = block.ordered ? 'ol' : 'ul';
        return (
          <ListTag
            key={key}
            start={block.ordered && block.start !== 1 ? block.start : undefined}
            className={cn(
              'min-w-0',
              compact ? 'space-y-0.5' : 'space-y-1',
              allTask
                ? 'list-none pl-0'
                : block.ordered
                  ? 'list-decimal pl-4'
                  : 'list-disc pl-4'
            )}
          >
            {block.items.map((item, liIdx) => {
              const firstBlock = item.blocks[0];
              const singleInlinePara =
                item.blocks.length === 1 && firstBlock?.type === 'paragraph';
              const bodyNodes = singleInlinePara ? (
                <span>{renderInlineNodes(firstBlock.text, onOpenExternalUrl)}</span>
              ) : (
                <div className="min-w-0 flex-1 space-y-1">
                  {renderBlocks(item.blocks, onOpenExternalUrl, compact, `${key}-li-${liIdx}`)}
                </div>
              );

              if (item.task) {
                return (
                  <li
                    key={liIdx}
                    className={cn(
                      'flex min-w-0 list-none items-start gap-2',
                      !allTask && '-ml-4'
                    )}
                  >
                    <Checkbox
                      checked={item.checked}
                      disabled
                      tabIndex={-1}
                      aria-label={item.checked ? '已完成任务项' : '未完成任务项'}
                      className="pointer-events-none mt-0.5 h-3.5 w-3.5 disabled:opacity-90"
                    />
                    <div
                      className={cn(
                        'min-w-0 flex-1 break-words',
                        item.checked && 'text-muted-foreground'
                      )}
                    >
                      {bodyNodes}
                    </div>
                  </li>
                );
              }

              return (
                <li key={liIdx} className="min-w-0 break-words">
                  {bodyNodes}
                </li>
              );
            })}
          </ListTag>
        );
      }

      case 'paragraph':
      default:
        return (
          <p key={key} className="min-w-0 break-words leading-relaxed">
            {renderInlineNodes(block.text, onOpenExternalUrl)}
          </p>
        );
    }
  });
}

export function MarkdownContent({
  content,
  onOpenExternalUrl,
  compact = false,
  emptyFallback = null,
  commentOnlyFallback = null,
  className,
}: MarkdownContentProps) {
  const { blocks, strippedComments, hasContent } = React.useMemo(() => {
    const raw = typeof content === 'string' ? content : '';
    const { text, strippedComments: stripped } = stripHtmlCommentsOutsideCode(raw);
    const trimmed = text.trim();
    if (!trimmed) {
      return { blocks: [] as MarkdownBlock[], strippedComments: stripped, hasContent: false };
    }
    const parsed = parseMarkdownBlocks(trimmed.split('\n'));
    return { blocks: parsed, strippedComments: stripped, hasContent: parsed.length > 0 };
  }, [content]);

  if (!hasContent) {
    const fallback = strippedComments ? (commentOnlyFallback ?? emptyFallback) : emptyFallback;
    if (!fallback) return null;
    return (
      <div
        className={cn(
          'min-w-0 w-full max-w-full text-xs text-muted-foreground',
          strippedComments && 'italic',
          className
        )}
      >
        {fallback}
      </div>
    );
  }

  return (
    <div
      className={cn(
        'min-w-0 w-full max-w-full break-words text-xs leading-relaxed text-foreground',
        compact ? 'space-y-1.5' : 'space-y-2.5',
        className
      )}
    >
      {renderBlocks(blocks, onOpenExternalUrl, compact)}
    </div>
  );
}

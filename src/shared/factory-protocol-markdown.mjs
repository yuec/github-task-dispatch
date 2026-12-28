function countBackticks(text, idx) {
  let n = 0;
  while (text[idx + n] === '`') n += 1;
  return n;
}

function stripInlineBackticksInParagraph(para) {
  let out = '';
  for (let i = 0; i < para.length; ) {
    if (para[i] === '\\' && (para[i + 1] === '`' || para[i + 1] === '\\')) {
      out += para.slice(i, i + 2);
      i += 2;
    } else if (para[i] === '`') {
      const openLen = countBackticks(para, i);
      let j = i + openLen;
      let closeIdx = -1;
      while (j < para.length) {
        if (para[j] !== '`') {
          j += 1;
          continue;
        }
        const len = countBackticks(para, j);
        if (len === openLen) {
          closeIdx = j;
          break;
        }
        j += len;
      }
      out += closeIdx !== -1 ? ' ' : para.slice(i, i + openLen);
      i = closeIdx !== -1 ? closeIdx + openLen : i + openLen;
    } else {
      out += para[i++];
    }
  }
  return out;
}

const LIST_MARKER_RE = /^([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;

function measureIndent(line) {
  let col = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === ' ') {
      col += 1;
      i += 1;
    } else if (line[i] === '\t') {
      col += 4 - (col % 4);
      i += 1;
    } else {
      break;
    }
  }
  return { indent: col, rest: line.slice(i) };
}

function parseBlockquoteLine(line) {
  let rest = line;
  let depth = 0;
  while (true) {
    const m = /^[ ]{0,3}>(.*)$/.exec(rest);
    if (!m) break;
    depth += 1;
    const afterGt = m[1];
    if (afterGt.startsWith(' ')) {
      rest = afterGt.slice(1);
    } else if (afterGt.startsWith('\t')) {
      rest = '  ' + afterGt.slice(1);
    } else {
      rest = afterGt;
    }
  }
  return { depth, content: rest };
}

function computeListContentCol(indent, rest) {
  const m = LIST_MARKER_RE.exec(rest);
  if (!m) return null;
  const markerLen = m[1].length;
  const spacesRaw = m[2] || '';
  const after = m[3] || '';
  if (!spacesRaw || !after) {
    return indent + markerLen + 1;
  }
  let spaceCols = 0;
  let col = indent + markerLen;
  for (const ch of spacesRaw) {
    const step = ch === '\t' ? 4 - (col % 4) : 1;
    spaceCols += step;
    col += step;
  }
  return indent + markerLen + (spaceCols >= 5 ? 1 : spaceCols);
}

/**
 * Strip Markdown fenced blocks, indented code blocks, blockquote-wrapped fences,
 * unclosed fences (fail-closed to blockquote/document end), and inline code spans.
 */
export function stripMarkdownCodeRegionsStrict(text = '') {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const kept = [];
  const listStack = [];
  let fence = null; // { char, len, depth }

  for (const rawLine of lines) {
    const { depth, content } = parseBlockquoteLine(rawLine);
    const isBlankContent = /^[ \t]*$/.test(content);

    if (fence) {
      if (depth < fence.depth) {
        fence = null;
      } else {
        if (depth === fence.depth) {
          const { indent, rest } = measureIndent(content);
          const curCol =
            listStack.length > 0 && listStack[listStack.length - 1].depth === depth
              ? listStack[listStack.length - 1].contentCol
              : 0;
          const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(rest);
          if (
            closeMatch &&
            indent - curCol <= 3 &&
            closeMatch[1][0] === fence.char &&
            closeMatch[1].length >= fence.len
          ) {
            fence = null;
          }
        }
        kept.push('');
        continue;
      }
    }

    if (isBlankContent) {
      while (listStack.length > 0 && listStack[listStack.length - 1].depth > depth) {
        listStack.pop();
      }
      kept.push('');
      continue;
    }

    const { indent, rest } = measureIndent(content);
    while (
      listStack.length > 0 &&
      (listStack[listStack.length - 1].depth > depth ||
        (listStack[listStack.length - 1].depth === depth &&
          indent < listStack[listStack.length - 1].contentCol))
    ) {
      listStack.pop();
    }

    const curCol =
      listStack.length > 0 && listStack[listStack.length - 1].depth === depth
        ? listStack[listStack.length - 1].contentCol
        : 0;
    const relIndent = indent - curCol;

    if (relIndent >= 4) {
      kept.push('');
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(rest);
    if (openMatch && (openMatch[1][0] !== '`' || !openMatch[2].includes('`'))) {
      fence = { char: openMatch[1][0], len: openMatch[1].length, depth };
      kept.push('');
      continue;
    }

    const nextListCol = computeListContentCol(indent, rest);
    if (nextListCol !== null) {
      listStack.push({ depth, contentCol: nextListCol });
    }

    kept.push(content);
  }

  return kept
    .join('\n')
    .split(/(\n[ \t]*\n)/)
    .map((part, idx) => (idx % 2 === 1 ? part : stripInlineBackticksInParagraph(part)))
    .join('');
}

/** Strip Markdown fenced blocks (3+ backticks/tildes; unclosed left intact) & inline code spans. */
export function stripMarkdownCodeRegions(text = '') {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    const fenceChar = open?.[1][0];
    const fenceLen = open?.[1].length || 0;
    if (open && (fenceChar !== '`' || !open[2].includes('`'))) {
      const closeIdx = lines.findIndex((ln, j) => {
        if (j <= i) return false;
        const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(ln);
        return Boolean(close && close[1][0] === fenceChar && close[1].length >= fenceLen);
      });
      if (closeIdx !== -1) {
        kept.push('');
        i = closeIdx;
        continue;
      }
    }
    kept.push(lines[i]);
  }
  return kept
    .join('\n')
    .split(/(\n[ \t]*\n)/)
    .map((part, idx) => (idx % 2 === 1 ? part : stripInlineBackticksInParagraph(part)))
    .join('');
}

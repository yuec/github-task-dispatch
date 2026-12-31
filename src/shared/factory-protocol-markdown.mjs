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
const THEMATIC_BREAK_RE = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]+.*|[ \t]*)$/;
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)[ \t]*$/;

function createCursor(str) {
  return { str, pos: 0, col: 0, virtualSpaces: 0 };
}

function peekIndent(cur) {
  let cols = cur.virtualSpaces;
  let p = cur.pos;
  let c = cur.col;
  while (p < cur.str.length) {
    const ch = cur.str[p];
    if (ch === ' ') {
      cols += 1;
      c += 1;
      p += 1;
    } else if (ch === '\t') {
      const step = 4 - (c % 4);
      cols += step;
      c += step;
      p += 1;
    } else {
      break;
    }
  }
  return { availCols: cols, endPos: p, endCol: c, isBlank: p >= cur.str.length };
}

function consumeColumns(cur, count) {
  if (count <= 0) return cur;
  if (count <= cur.virtualSpaces) {
    return {
      str: cur.str,
      pos: cur.pos,
      col: cur.col,
      virtualSpaces: cur.virtualSpaces - count,
    };
  }
  let rem = count - cur.virtualSpaces;
  let p = cur.pos;
  let c = cur.col;
  while (rem > 0 && p < cur.str.length) {
    const ch = cur.str[p];
    if (ch === ' ') {
      rem -= 1;
      c += 1;
      p += 1;
    } else if (ch === '\t') {
      const step = 4 - (c % 4);
      if (step <= rem) {
        rem -= step;
        c += step;
        p += 1;
      } else {
        return {
          str: cur.str,
          pos: p + 1,
          col: c + step,
          virtualSpaces: step - rem,
        };
      }
    } else {
      break;
    }
  }
  return { str: cur.str, pos: p, col: c, virtualSpaces: 0 };
}

function consumeBlockquoteMarker(cur, info) {
  let next = { str: cur.str, pos: info.endPos + 1, col: info.endCol + 1, virtualSpaces: 0 };
  const afterGt = peekIndent(next);
  if (afterGt.availCols >= 1) {
    next = consumeColumns(next, 1);
  }
  return next;
}

/**
 * Strip Markdown fenced blocks, indented code blocks, blockquote/list-wrapped fences,
 * unclosed fences (fail-closed to container/document end), and inline code spans.
 */
export function stripMarkdownCodeRegionsStrict(text = '', { stripBlockquotes = false } = {}) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const blocks = [];
  let currentBlock = null;
  const flushBlock = () => {
    if (currentBlock && currentBlock.length > 0) {
      blocks.push(currentBlock.join('\n'));
    }
    currentBlock = null;
  };
  const pushLine = (lineText) => {
    if (stripBlockquotes && stack.some((c) => c.type === 'bq')) {
      flushBlock();
      return;
    }
    if (!currentBlock) currentBlock = [];
    currentBlock.push(lineText);
  };

  const stack = []; // { type: 'bq' } | { type: 'list', width: number }
  let fence = null; // { char, len, containerDepth }
  let inParagraph = false;
  let inHtmlComment = false;

  for (const rawLine of lines) {
    let cur = createCursor(rawLine);
    let matched = 0;

    for (let i = 0; i < stack.length; i += 1) {
      const container = stack[i];
      const info = peekIndent(cur);
      if (container.type === 'bq') {
        if (info.availCols <= 3 && cur.str[info.endPos] === '>') {
          cur = consumeBlockquoteMarker(cur, info);
          matched += 1;
        } else {
          break;
        }
      } else if (info.isBlank) {
        matched += 1;
      } else if (info.availCols >= container.width) {
        cur = consumeColumns(cur, container.width);
        matched += 1;
      } else {
        break;
      }
    }

    const allMatched = matched === stack.length;
    if (fence && matched < fence.containerDepth) {
      fence = null;
      stack.length = matched;
      inParagraph = false;
      inHtmlComment = false;
      flushBlock();
    }

    if (fence) {
      const info = peekIndent(cur);
      if (!info.isBlank && info.availCols <= 3) {
        const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(cur.str.slice(info.endPos));
        if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.len) {
          fence = null;
          inParagraph = false;
        }
      }
      flushBlock();
      continue;
    }

    const initialInfo = peekIndent(cur);
    if (initialInfo.isBlank) {
      stack.length = matched;
      inParagraph = false;
      inHtmlComment = false;
      flushBlock();
      continue;
    }

    if (inHtmlComment) {
      if (allMatched) {
        const textAfter = cur.str.slice(initialInfo.endPos);
        pushLine(textAfter);
        if (textAfter.includes('-->')) {
          inHtmlComment = false;
          inParagraph = false;
          flushBlock();
        }
        continue;
      }
      stack.length = matched;
      inHtmlComment = false;
      inParagraph = false;
      flushBlock();
    }

    let containerMatched = allMatched;
    const closeUnmatchedContainers = () => {
      if (!containerMatched) {
        stack.length = matched;
        containerMatched = true;
      }
    };

    while (true) {
      const info = peekIndent(cur);
      if (info.isBlank) {
        closeUnmatchedContainers();
        inParagraph = false;
        flushBlock();
        break;
      }

      if (info.availCols >= 4) {
        if (inParagraph) {
          pushLine(cur.str.slice(info.endPos));
          inParagraph = true;
        } else {
          closeUnmatchedContainers();
          inParagraph = false;
          flushBlock();
        }
        break;
      }

      const afterWs = cur.str.slice(info.endPos);

      if (afterWs.startsWith('>')) {
        closeUnmatchedContainers();
        cur = consumeBlockquoteMarker(cur, info);
        stack.push({ type: 'bq' });
        inParagraph = false;
        flushBlock();
        continue;
      }

      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(afterWs);
      if (openMatch && (openMatch[1][0] !== '`' || !openMatch[2].includes('`'))) {
        closeUnmatchedContainers();
        fence = { char: openMatch[1][0], len: openMatch[1].length, containerDepth: stack.length };
        inParagraph = false;
        flushBlock();
        break;
      }

      if (THEMATIC_BREAK_RE.test(afterWs)) {
        closeUnmatchedContainers();
        inParagraph = false;
        flushBlock();
        break;
      }

      const listMatch = LIST_MARKER_RE.exec(afterWs);
      if (listMatch) {
        const marker = listMatch[1];
        const hasContent = Boolean(listMatch[3] && !/^[ \t]*$/.test(listMatch[3]));
        const isOrdered = /^\d+[.)]$/.test(marker);
        const canInterruptPara =
          !containerMatched ||
          !inParagraph ||
          (hasContent && (!isOrdered || Number(marker.slice(0, -1)) === 1));
        if (canInterruptPara) {
          closeUnmatchedContainers();
          cur = {
            str: cur.str,
            pos: info.endPos + marker.length,
            col: info.endCol + marker.length,
            virtualSpaces: 0,
          };
          const afterSpaces = peekIndent(cur);
          const consumedCols = afterSpaces.isBlank || afterSpaces.availCols >= 5 ? 1 : afterSpaces.availCols;
          const width = info.availCols + marker.length + consumedCols;
          if (!afterSpaces.isBlank) {
            cur = consumeColumns(cur, consumedCols);
          } else {
            cur = { str: cur.str, pos: cur.str.length, col: cur.col, virtualSpaces: 0 };
          }
          stack.push({ type: 'list', width });
          inParagraph = false;
          flushBlock();
          continue;
        }
      }

      if (
        ATX_HEADING_RE.test(afterWs) ||
        (containerMatched && inParagraph && SETEXT_UNDERLINE_RE.test(afterWs))
      ) {
        closeUnmatchedContainers();
        inParagraph = false;
        flushBlock();
        pushLine(afterWs);
        flushBlock();
        break;
      }

      if (afterWs.startsWith('<!--')) {
        closeUnmatchedContainers();
        flushBlock();
        pushLine(afterWs);
        if (afterWs.includes('-->')) {
          inParagraph = false;
          flushBlock();
        } else {
          inHtmlComment = true;
          inParagraph = false;
        }
        break;
      }

      if (!inParagraph) {
        closeUnmatchedContainers();
      }
      pushLine(afterWs);
      inParagraph = true;
      break;
    }
  }

  flushBlock();
  return blocks.map((part) => stripInlineBackticksInParagraph(part)).join('\n\n');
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

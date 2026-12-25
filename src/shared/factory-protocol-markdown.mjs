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

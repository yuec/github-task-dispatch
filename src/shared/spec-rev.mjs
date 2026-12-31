import { stripMarkdownCodeRegionsStrict } from './factory-protocol-markdown.mjs';

const SPEC_REV_READ_RE = /^(?:\*\*)?Spec-Rev(?:\*\*)?[ \t]*:[ \t]*r(\d+)\b/im;
const SPEC_REV_STRICT_LINE_RE = /^(?:\*\*)?Spec-Rev(?:\*\*)?[ \t]*:[ \t]*(.*?)[ \t]*$/gim;
const SPEC_REV_EXACT_VERSION_RE = /^r(\d+)$/i;

/**
 * Strip raw blockquote lines (`^[ \t]*>`), list-wrapped blockquotes, and strict code regions
 * before extracting protocol markers.
 */
export function stripMarkdownForMarkers(text = '') {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  if (!normalized) return '';
  const withoutQuotes = normalized
    .split('\n')
    .map((line) => (/^[ \t]*>/.test(line) ? '' : line))
    .join('\n');
  return stripMarkdownCodeRegionsStrict(withoutQuotes, { stripBlockquotes: true });
}

/**
 * Parse `Spec-Rev: rX` from an Issue body and compute the next revision (`r(X+1)` or `r1`).
 * Strictly preserves the 4-key contract `{ currentRevNum, currentRev, nextRevNum, nextRev }`.
 */
export function parseSpecRev(bodyText) {
  const text = String(bodyText || '');
  const match = SPEC_REV_READ_RE.exec(text);
  if (!match) {
    return {
      currentRevNum: 0,
      currentRev: null,
      nextRevNum: 1,
      nextRev: 'r1',
    };
  }
  const currentRevNum = Number(match[1]);
  const nextRevNum = currentRevNum + 1;
  return {
    currentRevNum,
    currentRev: `r${currentRevNum}`,
    nextRevNum,
    nextRev: `r${nextRevNum}`,
  };
}

/**
 * Strictly parse `Spec-Rev: rN` after stripping Markdown blockquotes and code regions.
 * Fails closed on missing headers or conflicting revision numbers.
 */
export function parseSpecRevStrict(bodyText) {
  const cleaned = stripMarkdownForMarkers(bodyText);
  const allTokens = new Set();
  const validRevs = new Map();
  for (const match of cleaned.matchAll(SPEC_REV_STRICT_LINE_RE)) {
    const rawVal = String(match[1] || '').trim();
    const verMatch = SPEC_REV_EXACT_VERSION_RE.exec(rawVal);
    if (verMatch) {
      const revNum = Number(verMatch[1]);
      if (Number.isSafeInteger(revNum) && revNum >= 0) {
        const canonical = `r${revNum}`;
        allTokens.add(canonical);
        validRevs.set(canonical, revNum);
      } else {
        allTokens.add(`r${BigInt(verMatch[1]).toString()}`);
      }
    } else {
      allTokens.add(rawVal ? rawVal.toLowerCase() : '<empty>');
    }
  }
  if (allTokens.size === 0) {
    return {
      ok: false,
      code: 'SPEC_REV_MISSING',
      error: 'Missing valid Spec-Rev: rN header',
    };
  }
  if (allTokens.size > 1) {
    return {
      ok: false,
      code: 'SPEC_REV_CONFLICT',
      error: `Conflicting Spec-Rev headers found: ${[...allTokens].join(', ')}`,
    };
  }
  if (validRevs.size !== 1) {
    return {
      ok: false,
      code: 'SPEC_REV_MISSING',
      error: 'Missing valid Spec-Rev: rN header',
    };
  }
  const [[rev, revNum]] = [...validRevs.entries()];
  return {
    ok: true,
    rev,
    revNum,
  };
}

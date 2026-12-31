import { stripMarkdownCodeRegionsStrict } from './factory-protocol-markdown.mjs';

const SPEC_REV_READ_RE = /^(?:\*\*)?Spec-Rev(?:\*\*)?[ \t]*:[ \t]*r(\d+)\b/im;
const SPEC_REV_READ_GLOBAL_RE = /^(?:\*\*)?Spec-Rev(?:\*\*)?[ \t]*:[ \t]*r(\d+)\b/gim;

/**
 * Strip blockquote lines (`^[ \t]*>`) before strict Markdown code-region stripping
 * so quoted fences cannot swallow trailing text and quoted markers are always ignored.
 */
export function stripMarkdownForMarkers(text = '') {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  if (!normalized) return '';
  const withoutQuotes = normalized
    .split('\n')
    .map((line) => (/^[ \t]*>/.test(line) ? '' : line))
    .join('\n');
  return stripMarkdownCodeRegionsStrict(withoutQuotes);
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
  const distinctTokens = new Set();
  for (const match of cleaned.matchAll(SPEC_REV_READ_GLOBAL_RE)) {
    const normalizedDigits = BigInt(match[1]).toString();
    distinctTokens.add(normalizedDigits);
  }
  if (distinctTokens.size === 0) {
    return {
      ok: false,
      code: 'SPEC_REV_MISSING',
      error: 'Missing valid Spec-Rev: rN header',
    };
  }
  if (distinctTokens.size > 1) {
    const list = [...distinctTokens].map((n) => `r${n}`).join(', ');
    return {
      ok: false,
      code: 'SPEC_REV_CONFLICT',
      error: `Conflicting Spec-Rev headers found: ${list}`,
    };
  }
  const [onlyToken] = [...distinctTokens];
  const revNum = Number(onlyToken);
  if (!Number.isSafeInteger(revNum) || revNum < 0) {
    return {
      ok: false,
      code: 'SPEC_REV_INVALID',
      error: `Invalid Spec-Rev revision number: r${onlyToken}`,
    };
  }
  return {
    ok: true,
    rev: `r${revNum}`,
    revNum,
  };
}

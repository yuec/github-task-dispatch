import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { closeSharedDb, getSharedDb } from '../src/shared/db.mjs';
import { detectWorkspaceRepo, rememberRepoLocalPath } from '../src/shared/workspace.mjs';

export function extractHookPayload(rawStdin = '', fallbackCwd = process.cwd()) {
  let payload = {};
  const trimmed = String(rawStdin || '').trim();
  if (trimmed) {
    try {
      payload = JSON.parse(trimmed);
    } catch {
      payload = {};
    }
  }
  const conversationId = String(payload?.conversationId || '').trim();
  const candidatePaths = Array.from(
    new Set(
      [
        ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
        payload?.cwd,
        fallbackCwd,
      ]
        .map((p) => String(p || '').trim())
        .filter(Boolean)
    )
  );
  return { conversationId, candidatePaths };
}

export async function runWorkspaceHook({ rawStdin = '', fallbackCwd = process.cwd(), db = null } = {}) {
  const { conversationId, candidatePaths } = extractHookPayload(rawStdin, fallbackCwd);
  let primaryInfo = null;
  let targetDb = null;
  for (const p of candidatePaths) {
    const info = await detectWorkspaceRepo(p);
    if (!info) continue;
    if (!targetDb) targetDb = db || getSharedDb();
    rememberRepoLocalPath(targetDb, info.repo, info.localPath);
    if (!primaryInfo) {
      primaryInfo = info;
      targetDb.setKv(
        'workspace_context',
        {
          ...info,
          ...(conversationId ? { conversationId } : {}),
        },
        Date.now()
      );
    }
  }
  return primaryInfo;
}

function readStdinSafe() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

async function main() {
  try {
    const rawStdin = readStdinSafe();
    await runWorkspaceHook({ rawStdin, fallbackCwd: process.cwd() });
    closeSharedDb();
  } catch {
    // Hooks must fail open and never block Antigravity startup
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

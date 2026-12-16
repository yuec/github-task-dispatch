import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
import { detectWorkspaceRepo } from '../shared/workspace.mjs';

async function main() {
  try {
    const cwd = process.cwd();
    const info = await detectWorkspaceRepo(cwd);
    if (info) {
      const db = getSharedDb();
      db.setKv('workspace_context', info, Date.now());
      closeSharedDb();
    }
  } catch {
    // Hooks must fail open and never slow down Antigravity startup
  }
}

await main();

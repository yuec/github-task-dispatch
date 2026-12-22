import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { closeSharedDb, getSharedDb } from '../src/shared/db.mjs';
import { recordConversationWorkspace } from '../src/shared/operations.mjs';
import { detectWorkspaceRepo, rememberRepoLocalPath } from '../src/shared/workspace.mjs';

export function extractHookPayload(rawStdin = '', fallbackCwd = process.cwd(), env = process.env) {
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
  const projectId = String(payload?.projectId || env?.ANTIGRAVITY_PROJECT_ID || '').trim();
  const hookEventName = String(payload?.hookEventName || '').trim();
  const toolCall = payload?.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : null;
  const explicitPaths = Array.from(
    new Set(
      [
        ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
        payload?.cwd,
      ]
        .map((p) => String(p || '').trim())
        .filter(Boolean)
    )
  );
  const candidatePaths = explicitPaths.length > 0
    ? explicitPaths
    : fallbackCwd && String(fallbackCwd).trim()
      ? [String(fallbackCwd).trim()]
      : [];
  return { conversationId, projectId, hookEventName, toolCall, candidatePaths };
}

export async function executeWorkspaceHook({
  rawStdin = '',
  fallbackCwd = process.cwd(),
  db = null,
  env = process.env,
} = {}) {
  const { conversationId, projectId, hookEventName, toolCall, candidatePaths } = extractHookPayload(
    rawStdin,
    fallbackCwd,
    env
  );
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
  if (conversationId) {
    if (!targetDb) targetDb = db || getSharedDb();
    recordConversationWorkspace(
      targetDb,
      conversationId,
      primaryInfo || {
        localPath: candidatePaths[0] || '',
        repo: '',
        hasFactoryConfig: false,
        factoryConfigPath: '',
      }
    );
  }

  let hookOutput = null;
  if (hookEventName === 'PreToolUse') {
    const toolName = String(toolCall?.name || toolCall?.toolName || '').trim();
    const toolArgs = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
    const effectiveWorkspacePath = primaryInfo?.localPath || candidatePaths[0] || '';
    const TARGET_MCP_TOOLS = new Set(['open_task_dispatch', 'window_handshake']);

    if (toolName === 'call_mcp_tool') {
      const lazyTool = String(toolArgs.ToolName || '').trim();
      const lazyServer = String(toolArgs.ServerName || '').trim();
      const isTargetLazy =
        TARGET_MCP_TOOLS.has(lazyTool) &&
        (!lazyServer || lazyServer.includes('github-task-dispatch'));
      if (isTargetLazy) {
        const inner =
          toolArgs.Arguments && typeof toolArgs.Arguments === 'object' ? toolArgs.Arguments : {};
        const nextInner = { ...inner };
        let mutated = false;
        if (!String(nextInner.conversationId || '').trim() && conversationId) {
          nextInner.conversationId = conversationId;
          mutated = true;
        }
        if (!String(nextInner.workspacePath || '').trim() && effectiveWorkspacePath) {
          nextInner.workspacePath = effectiveWorkspacePath;
          mutated = true;
        }
        if (
          lazyTool === 'window_handshake' &&
          !String(nextInner.projectId || '').trim() &&
          projectId
        ) {
          nextInner.projectId = projectId;
          mutated = true;
        }
        hookOutput = mutated
          ? { decision: 'allow', overwrite: { Arguments: nextInner } }
          : { decision: 'allow' };
      } else {
        hookOutput = { decision: 'allow' };
      }
    } else if (
      !toolName ||
      toolName.endsWith('open_task_dispatch') ||
      toolName.endsWith('window_handshake')
    ) {
      const overwrite = {};
      if (!String(toolArgs.conversationId || '').trim() && conversationId) {
        overwrite.conversationId = conversationId;
      }
      if (!String(toolArgs.workspacePath || '').trim() && effectiveWorkspacePath) {
        overwrite.workspacePath = effectiveWorkspacePath;
      }
      if (
        toolName.endsWith('window_handshake') &&
        !String(toolArgs.projectId || '').trim() &&
        projectId
      ) {
        overwrite.projectId = projectId;
      }
      hookOutput = Object.keys(overwrite).length > 0
        ? { decision: 'allow', overwrite }
        : { decision: 'allow' };
    } else {
      hookOutput = { decision: 'allow' };
    }
  }

  return { primaryInfo, hookOutput };
}

export async function runWorkspaceHook(opts = {}) {
  const { primaryInfo } = await executeWorkspaceHook(opts);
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
    const { hookOutput } = await executeWorkspaceHook({ rawStdin, fallbackCwd: process.cwd() });
    closeSharedDb();
    if (hookOutput) {
      process.stdout.write(`${JSON.stringify(hookOutput)}\n`);
    }
  } catch {
    // Hooks must fail open and never block Antigravity startup
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

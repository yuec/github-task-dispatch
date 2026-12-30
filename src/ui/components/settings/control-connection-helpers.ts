import {
  DISCOVERY_MODES,
  normalizeExpectedPubKeyFp,
  normalizeHttpsEndpointUrl,
} from '../../../shared/cluster/discovery-config.mjs';

export const DIAGNOSTIC_GUIDANCE_MAP: Record<string, string> = {
  EPERM: 'macOS Sequoia 等系统限制了本地网络广播权限，请在「系统设置 -> 隐私与安全性 -> 本地网络」授权，或下方改填手动 HTTPS Control URL。',
  EACCES: '局域网 UDP 套接字权限被拒绝，请检查系统防火墙/网络策略，或改用手动 Control HTTPS URL。',
  ENETUNREACH: '当前网卡或 VPN 路由不可达，请检查局域网接口状态并点击重新检测。',
  salt_epoch_mismatch: 'Control 集群盐值已轮换（可能节点已被撤销或 Control 重建），需重新使用配对码配对。',
  ONE_WAY_UNREACHABLE: 'LAN 信标单向不可达，常见于 Wi-Fi AP 客户端隔离或跨子网隔离，建议改用手动 HTTPS URL 直连。',
};

const FORBIDDEN_HOST_CHAR_RE = /[/?#@\\\s\x00-\x1f\x7f\u00b7]/;
const FORBIDDEN_DISPLAY_NAME_RE = /[\x00-\x1f\x7f\u00b7]/;

export function formatShortFp(fp?: string): string {
  const clean = String(fp || '').trim();
  if (!clean || clean.length <= 16) return clean;
  return `${clean.slice(0, 8)}...${clean.slice(-6)}`;
}

export function isLoopbackHostUi(host: string): boolean {
  const bare = String(host || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    .toLowerCase();
  if (!bare) return false;
  return bare === 'localhost' || bare === '::1' || bare.startsWith('127.') || bare.startsWith('::ffff:127.');
}

export function validateControlServerDraft({
  host,
  port,
  displayName,
}: {
  host: string;
  port: string;
  displayName: string;
}):
  | { ok: true; parsed: { host: string; port: number; displayName: string } }
  | { ok: false; field: 'host' | 'port' | 'displayName'; error: string } {
  const cleanHost = String(host || '').trim();
  if (cleanHost && (cleanHost.includes('://') || FORBIDDEN_HOST_CHAR_RE.test(cleanHost))) {
    return {
      ok: false,
      field: 'host',
      error: '监听 Host 格式无效：禁止包含协议头、路径、空白或控制字符',
    };
  }
  const rawPort = String(port ?? '').trim();
  let parsedPort = 0;
  if (rawPort) {
    if (!/^\d+$/.test(rawPort)) {
      return { ok: false, field: 'port', error: '监听端口必须为 0..65535 的整数' };
    }
    parsedPort = Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      return { ok: false, field: 'port', error: '监听端口必须为 0..65535 的整数' };
    }
  }
  const rawName = String(displayName ?? '');
  if (rawName.length > 128) {
    return { ok: false, field: 'displayName', error: 'Control 显示名称不能超过 128 个字符' };
  }
  if (FORBIDDEN_DISPLAY_NAME_RE.test(rawName)) {
    return { ok: false, field: 'displayName', error: 'Control 显示名称包含非法控制字符或中点符号' };
  }
  return {
    ok: true,
    parsed: { host: cleanHost, port: parsedPort, displayName: rawName.trim() },
  };
}

export function validateControlConnectionDraft({
  discoveryMode,
  manualUrl,
  expectedPubKeyFp,
  registryUrl,
}: {
  discoveryMode: string;
  manualUrl: string;
  expectedPubKeyFp: string;
  registryUrl?: string;
}):
  | {
      ok: true;
      parsed: {
        discoveryMode: string;
        manualUrl: string;
        expectedPubKeyFp: string;
        registryUrl?: string;
      };
    }
  | {
      ok: false;
      field: 'discoveryMode' | 'manualUrl' | 'expectedPubKeyFp' | 'registryUrl';
      error: string;
    } {
  const mode = String(discoveryMode || 'lan').trim();
  if (!DISCOVERY_MODES.includes(mode)) {
    return { ok: false, field: 'discoveryMode', error: `不支持的发现模式: ${mode}` };
  }
  let cleanUrl = '';
  try {
    cleanUrl = normalizeHttpsEndpointUrl(manualUrl, 'manualUrl');
  } catch (err: any) {
    return {
      ok: false,
      field: 'manualUrl',
      error: err?.message || 'Control URL 必须使用合法的 https:// 地址',
    };
  }
  if (mode === 'manual' && !cleanUrl) {
    return {
      ok: false,
      field: 'manualUrl',
      error: '手动直连模式下必须填写以 https:// 开头的 Control URL',
    };
  }
  let cleanFp = '';
  try {
    cleanFp = normalizeExpectedPubKeyFp(expectedPubKeyFp, 'expectedPubKeyFp');
  } catch (err: any) {
    return {
      ok: false,
      field: 'expectedPubKeyFp',
      error: err?.message || 'expectedPubKeyFp 必须为 64 位小写十六进制 SHA-256 指纹',
    };
  }
  let cleanRegistryUrl: string | undefined;
  if (registryUrl !== undefined) {
    try {
      cleanRegistryUrl = normalizeHttpsEndpointUrl(registryUrl, 'registryUrl');
    } catch (err: any) {
      return {
        ok: false,
        field: 'registryUrl',
        error: err?.message || 'Registry URL 必须使用合法的 https:// 地址',
      };
    }
  }
  return {
    ok: true,
    parsed: {
      discoveryMode: mode,
      manualUrl: cleanUrl,
      expectedPubKeyFp: cleanFp,
      ...(cleanRegistryUrl !== undefined ? { registryUrl: cleanRegistryUrl } : {}),
    },
  };
}

export function sanitizeMessageSecret(msg: string, secret: string): string {
  const raw = String(msg || '');
  const cleanSecret = String(secret || '').trim();
  const redacted = cleanSecret ? raw.replaceAll(cleanSecret, '[REDACTED]') : raw;
  return redacted.replace(/gtd-pair:\/\/v1\/[A-Za-z0-9_-]{8,}/gi, '[REDACTED]');
}

export function formatControlFailureMessage(res: any, fallback: string): string {
  const code = String(res?.code || '').trim();
  const detail = String(res?.error || res?.hint || '').trim();
  const savedPrefix = res?.configSaved ? '配置已保存，但操作未完全生效：' : '';
  if (code === 'STANDALONE_CONTROL_ACTIVE') {
    return `${savedPrefix}检测到独立 Control 守护进程（standalone-control）正在运行，请先执行 "dispatch control daemon stop"。${detail ? ` (${detail})` : ''}`;
  }
  if (code === 'SIDECAR_NOT_RUNNING') {
    return `${savedPrefix}宿主 Sidecar 当前未运行，请启动或重载宿主后重试。${detail ? ` (${detail})` : ''}`;
  }
  if (code === 'CONTROL_START_FAILED') {
    return `${savedPrefix}Control 服务启动失败${detail ? `：${detail}` : '，请检查端口或监听地址。'}`;
  }
  if (code === 'CONTROL_STOP_TIMEOUT') {
    return `${savedPrefix}等待 Control 服务停止超时${detail ? `：${detail}` : '，请稍后点击重新检测。'}`;
  }
  if (code === 'NO_LAN_CANDIDATE_URL') {
    return '未检测到可用的局域网 IPv4 地址（NO_LAN_CANDIDATE_URL），请切换为仅本机 (local) 模式或在高级配置中指定显式地址。';
  }
  if (detail) {
    return `${savedPrefix}${detail}${code ? ` [${code}]` : ''}`;
  }
  return `${savedPrefix}${code || fallback}`;
}

const PAIRING_CODE_PREFIX = 'gtd-pair://v1/';
export const MAX_PAIRING_CODE_BYTES = 2048;

/**
 * Inspect trimmed pairing code input for common paste/corruption defects without echoing the secret.
 */
export function diagnosePairingCodeInput(trimmed: string, isPlaintext = false): string | null {
  if (!trimmed) {
    return '请先粘贴 Center 生成的配对码';
  }
  const firstPrefixIdx = trimmed.indexOf(PAIRING_CODE_PREFIX);
  if (
    firstPrefixIdx !== -1 &&
    trimmed.indexOf(PAIRING_CODE_PREFIX, firstPrefixIdx + PAIRING_CODE_PREFIX.length) !== -1
  ) {
    return '检测到包含多段配对码（出现多个 gtd-pair://v1/），请清空后仅粘贴一次最新的配对码';
  }
  const inspectOrClearCopy = isPlaintext
    ? '请检查上方明文内容或清空后重新复制'
    : '请点击眼睛图标排查或清空后重新复制';
  const inspectOrClearPaste = isPlaintext
    ? '请检查上方明文内容或清空后重新粘贴'
    : '请点击眼睛图标排查或清空后重新粘贴';
  if (trimmed.includes('\u00b7')) {
    return `配对码中包含非法中点符号（U+00B7），${inspectOrClearCopy}`;
  }
  if (/[\r\n]/.test(trimmed)) {
    return `配对码中包含换行符（可能误粘贴了多行内容），${inspectOrClearPaste}`;
  }
  if (/\s/.test(trimmed)) {
    return `配对码中包含内部空格或制表符（可能混入了多余文本），${inspectOrClearPaste}`;
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return '配对码中包含非法控制字符，请清空后重新复制粘贴';
  }
  if (new TextEncoder().encode(trimmed).length > MAX_PAIRING_CODE_BYTES) {
    return `配对码长度超过 ${MAX_PAIRING_CODE_BYTES} 字节上限（可能误粘贴了其他内容），请清空后重新粘贴`;
  }
  if (!trimmed.startsWith(PAIRING_CODE_PREFIX)) {
    return '配对码格式无效：必须以 gtd-pair://v1/ 开头，请确认复制了完整配对码';
  }
  return null;
}

/**
 * Map pairing errors (including English decodePairingCode messages) to actionable Chinese hints without echoing secrets.
 */
export function formatPairingCodeFailure(
  rawError: string,
  submittedInput: string,
  sanitizeSecret: (msg: string, secret: string) => string,
  isPlaintext = false
): string {
  const safeRaw = sanitizeSecret(rawError, submittedInput);
  if (/Invalid pairing code:/i.test(safeRaw)) {
    const inputDiag = diagnosePairingCodeInput(submittedInput, isPlaintext);
    if (inputDiag) return inputDiag;
    if (/forbidden whitespace or control characters/i.test(safeRaw)) {
      return isPlaintext
        ? '配对码包含非法空白字符、换行、控制字符或中点符号（U+00B7），请检查上方明文内容或清空后重新粘贴'
        : '配对码包含非法空白字符、换行、控制字符或中点符号（U+00B7），请点击眼睛图标排查或清空后重新粘贴';
    }
    if (/expected gtd-pair:\/\/v1\/ prefix/i.test(safeRaw)) {
      return '配对码格式无效：必须以 gtd-pair://v1/ 开头，请确认复制了完整配对码';
    }
    const exceedsMatch = safeRaw.match(/exceeds (\d+) UTF-8 bytes/i);
    if (exceedsMatch) {
      const limitBytes = Number(exceedsMatch[1]) || MAX_PAIRING_CODE_BYTES;
      return `配对码长度超过 ${limitBytes} 字节上限（可能误粘贴了其他内容），请清空后重新粘贴`;
    }
    if (/malformed unpadded base64url|non-canonical base64url/i.test(safeRaw)) {
      return '配对码载荷编码损坏（非标准 Base64URL），请确认复制完整且未截断，或重新生成配对码';
    }
    if (/invalid UTF-8|malformed JSON|payload must be a JSON object|unsupported payload field|unsupported version/i.test(safeRaw)) {
      return '配对码内容解析失败或版本不受支持，请在 Center 重新生成最新配对码';
    }
    if (/wildcard listen host/i.test(safeRaw)) {
      return '配对码中的 Center 地址无效（禁止通配符监听地址），请在 Center 切换具体网卡地址后重新生成';
    }
    if (/malformed url|url must not|url is required|pubKeyFp is required/i.test(safeRaw)) {
      return '配对码缺少有效的 Center 地址或公钥指纹，请在 Center 重新生成配对码';
    }
    return isPlaintext
      ? '配对码校验未通过，请检查上方明文内容或清空后在 Center 重新生成'
      : '配对码校验未通过，请点击眼睛图标检查内容或清空后在 Center 重新生成';
  }
  return safeRaw;
}

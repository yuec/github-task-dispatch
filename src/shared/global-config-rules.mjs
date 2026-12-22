export const GLOBAL_CONFIG_LIMITS = {
  pollIntervalSec: { min: 10, max: 3600, default: 30 },
  channelPollIntervalSec: { min: 3, max: 300, default: 3 },
  defaultOccupancyTtlMin: { min: 5, max: 480, default: 45 },
  defaultModel: { default: 'inherit', maxLength: 128 },
};

export const MODEL_DECLARATION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/#@+-]*$/;

export function normalizeModelDeclaration(raw, { allowEmpty = true } = {}) {
  const value = String(raw ?? '').trim();
  if (!value) {
    if (allowEmpty) return '';
    throw new Error('Model declaration cannot be empty');
  }
  if (
    value.length > GLOBAL_CONFIG_LIMITS.defaultModel.maxLength ||
    !MODEL_DECLARATION_RE.test(value)
  ) {
    throw new Error(`Invalid model declaration: ${value}`);
  }
  return value;
}

function parseStrictIntegerInRange(raw, { min, max, label }) {
  const text = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim();
  if (!text) {
    return { ok: false, error: `${label}不能为空（有效范围 ${min}-${max}）` };
  }
  const num = Number(text);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
    return { ok: false, error: `${label}需为 ${min}-${max} 之间的整数` };
  }
  return { ok: true, value: num };
}

export function validateGlobalConfigDraft({
  pollIntervalSec,
  channelPollIntervalSec,
  defaultOccupancyTtlMin,
  defaultModel,
  defaultFallbackModels,
} = {}) {
  const errors = {};
  const parsed = {};

  if (pollIntervalSec !== undefined) {
    const res = parseStrictIntegerInRange(pollIntervalSec, {
      ...GLOBAL_CONFIG_LIMITS.pollIntervalSec,
      label: 'GitHub 轮询周期（秒）',
    });
    if (!res.ok) errors.pollIntervalSec = res.error;
    else parsed.pollIntervalSec = res.value;
  }

  if (channelPollIntervalSec !== undefined) {
    const res = parseStrictIntegerInRange(channelPollIntervalSec, {
      ...GLOBAL_CONFIG_LIMITS.channelPollIntervalSec,
      label: '外部渠道轮询周期（秒）',
    });
    if (!res.ok) errors.channelPollIntervalSec = res.error;
    else parsed.channelPollIntervalSec = res.value;
  }

  if (defaultOccupancyTtlMin !== undefined) {
    const res = parseStrictIntegerInRange(defaultOccupancyTtlMin, {
      ...GLOBAL_CONFIG_LIMITS.defaultOccupancyTtlMin,
      label: '槽位占用超时 TTL（分钟）',
    });
    if (!res.ok) errors.defaultOccupancyTtlMin = res.error;
    else parsed.defaultOccupancyTtlMin = res.value;
  }

  if (defaultModel !== undefined) {
    const trimmed = String(defaultModel ?? '').trim();
    if (!trimmed) {
      errors.defaultModel = '全局默认模型不能为空（例如 inherit、pro、flash）';
    } else {
      try {
        parsed.defaultModel = normalizeModelDeclaration(trimmed, { allowEmpty: false });
      } catch {
        errors.defaultModel = `全局默认模型格式无效: ${trimmed}`;
      }
    }
  }

  if (defaultFallbackModels !== undefined) {
    const rawList = Array.isArray(defaultFallbackModels)
      ? defaultFallbackModels
      : String(defaultFallbackModels ?? '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
    const cleaned = [];
    const seen = new Set();
    for (const item of rawList) {
      const val = String(item ?? '').trim();
      if (!val) continue;
      try {
        const norm = normalizeModelDeclaration(val, { allowEmpty: false });
        if (!seen.has(norm)) {
          seen.add(norm);
          cleaned.push(norm);
        }
      } catch {
        errors.defaultFallbackModels = `回退模型链包含无效模型名称: ${val}`;
        break;
      }
    }
    if (!errors.defaultFallbackModels) {
      parsed.defaultFallbackModels = cleaned;
    }
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    parsed,
  };
}

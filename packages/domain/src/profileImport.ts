/**
 * 听力档案 JSON 导入解析与校验（纯函数）。
 *
 * 兼容三种常见格式：
 * 1. 双耳补偿配置 JSON（`CompensationConfig`，「复制配置 JSON」与桌面端 `profile.json` 均为此格式）；
 * 2. 单份档案记录 JSON（`{ name?, left, right }`）；
 * 3. 「设置 → 导出全部数据」生成的备份 JSON（`{ profiles: [...] }`）。
 */

import {
  classifyGrade,
  pureToneAverage,
  type DynamicSettings,
  type Ear,
  type EarCompensation,
  type EqBand,
  type FrequencyThreshold,
  type GradeKey,
  type LimiterSettings,
} from './audiogram';

const VALID_GRADE_KEYS: ReadonlySet<string> = new Set<GradeKey>([
  'normal',
  'mild',
  'moderate',
  'moderately_severe',
  'severe',
  'profound',
  'complete',
]);

export interface ImportedProfileData {
  name?: string;
  left: EarCompensation | null;
  right: EarCompensation | null;
  generatedAt?: string;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseAudiogram(value: unknown, earLabel: string): FrequencyThreshold[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${earLabel}缺少有效的 audiogram 频点数组`);
  }

  return value.map((item, index) => {
    if (!isObject(item)) {
      throw new Error(`${earLabel}第 ${index + 1} 个频点数据格式不正确`);
    }
    const { frequency, thresholdDbHl, maxLevelTestedDbHl, heardCount } = item;
    if (!isFiniteNumber(frequency) || frequency <= 0) {
      throw new Error(`${earLabel}第 ${index + 1} 个频点的 frequency 必须为正数`);
    }
    if (thresholdDbHl !== null && !isFiniteNumber(thresholdDbHl)) {
      throw new Error(`${earLabel} ${frequency} Hz 的 thresholdDbHl 必须为数字或 null`);
    }
    const maxLevel = isFiniteNumber(maxLevelTestedDbHl)
      ? maxLevelTestedDbHl
      : thresholdDbHl ?? 90;
    const count =
      isFiniteNumber(heardCount) && heardCount >= 0
        ? heardCount
        : thresholdDbHl === null
          ? 0
          : 1;

    return {
      frequency,
      thresholdDbHl,
      maxLevelTestedDbHl: maxLevel,
      heardCount: count,
    };
  });
}

function parseEqBands(value: unknown, earLabel: string): EqBand[] {
  if (!Array.isArray(value)) {
    throw new Error(`${earLabel}缺少有效的 eqBands 数组`);
  }

  return value.map((item, index) => {
    if (!isObject(item)) {
      throw new Error(`${earLabel}第 ${index + 1} 个 EQ 频带格式不正确`);
    }
    const { frequency, gainDb, q, type } = item;
    if (!isFiniteNumber(frequency) || frequency <= 0) {
      throw new Error(`${earLabel}第 ${index + 1} 个 EQ 频带的 frequency 必须为正数`);
    }
    if (!isFiniteNumber(gainDb)) {
      throw new Error(`${earLabel}第 ${index + 1} 个 EQ 频带的 gainDb 必须为数字`);
    }
    if (!isFiniteNumber(q) || q <= 0) {
      throw new Error(`${earLabel}第 ${index + 1} 个 EQ 频带的 q 必须为正数`);
    }
    if (type !== undefined && type !== 'peaking') {
      throw new Error(`${earLabel}第 ${index + 1} 个 EQ 频带仅支持 peaking 类型`);
    }
    return { frequency, gainDb, q, type: 'peaking' };
  });
}

function parseCompressor(value: unknown, earLabel: string): DynamicSettings {
  if (!isObject(value)) {
    throw new Error(`${earLabel}缺少有效的 compressor 参数`);
  }
  const { thresholdDb, kneeDb, ratio, attackMs, releaseMs } = value;
  if (
    !isFiniteNumber(thresholdDb) ||
    !isFiniteNumber(kneeDb) ||
    !isFiniteNumber(ratio) ||
    ratio <= 0 ||
    !isFiniteNumber(attackMs) ||
    attackMs < 0 ||
    !isFiniteNumber(releaseMs) ||
    releaseMs < 0
  ) {
    throw new Error(`${earLabel}的 compressor 参数包含非法数值`);
  }
  return { thresholdDb, kneeDb, ratio, attackMs, releaseMs };
}

function parseLimiter(value: unknown, earLabel: string): LimiterSettings {
  if (!isObject(value)) {
    throw new Error(`${earLabel}缺少有效的 limiter 参数`);
  }
  const { thresholdDb, ratio, attackMs, releaseMs } = value;
  if (
    !isFiniteNumber(thresholdDb) ||
    !isFiniteNumber(ratio) ||
    ratio <= 0 ||
    !isFiniteNumber(attackMs) ||
    attackMs < 0 ||
    !isFiniteNumber(releaseMs) ||
    releaseMs < 0
  ) {
    throw new Error(`${earLabel}的 limiter 参数包含非法数值`);
  }
  return { thresholdDb, ratio, attackMs, releaseMs };
}

function parseEarCompensation(
  value: unknown,
  expectedEar: Ear,
  fallbackGeneratedAt: string,
): EarCompensation | null {
  if (value === null || value === undefined) return null;

  const earLabel = expectedEar === 'LEFT' ? '左耳' : '右耳';
  if (!isObject(value)) {
    throw new Error(`${earLabel}数据必须为对象或 null`);
  }

  if (value.ear !== undefined && value.ear !== expectedEar) {
    throw new Error(`${earLabel}的 ear 字段与预期不符（期望 ${expectedEar}）`);
  }

  const audiogram = parseAudiogram(value.audiogram, earLabel);
  const eqBands = parseEqBands(value.eqBands, earLabel);

  if (!isFiniteNumber(value.preGainDb)) {
    throw new Error(`${earLabel}缺少有效的 preGainDb 数值`);
  }

  const compressor = parseCompressor(value.compressor, earLabel);
  const limiter = parseLimiter(value.limiter, earLabel);

  let ptaDbHl: number | null;
  if (value.ptaDbHl === undefined) {
    ptaDbHl = pureToneAverage(audiogram);
  } else if (value.ptaDbHl === null || isFiniteNumber(value.ptaDbHl)) {
    ptaDbHl = value.ptaDbHl;
  } else {
    throw new Error(`${earLabel}的 ptaDbHl 必须为数字或 null`);
  }

  let grade: { key: GradeKey; label: string };
  if (
    isObject(value.grade) &&
    typeof value.grade.key === 'string' &&
    VALID_GRADE_KEYS.has(value.grade.key) &&
    typeof value.grade.label === 'string' &&
    value.grade.label.trim().length > 0
  ) {
    grade = { key: value.grade.key as GradeKey, label: value.grade.label };
  } else {
    grade = classifyGrade(ptaDbHl);
  }

  const sourceTestId = typeof value.sourceTestId === 'string' ? value.sourceTestId : null;
  const generatedAt =
    typeof value.generatedAt === 'string' && value.generatedAt.trim().length > 0
      ? value.generatedAt
      : fallbackGeneratedAt;

  return {
    ear: expectedEar,
    sourceTestId,
    generatedAt,
    audiogram,
    ptaDbHl,
    grade,
    eqBands,
    preGainDb: value.preGainDb,
    compressor,
    limiter,
  };
}

function parseSingleEntry(entry: JsonObject, fallbackGeneratedAt: string): ImportedProfileData {
  const generatedAt =
    typeof entry.generatedAt === 'string' && entry.generatedAt.trim().length > 0
      ? entry.generatedAt
      : fallbackGeneratedAt;
  const name =
    typeof entry.name === 'string' && entry.name.trim().length > 0
      ? entry.name.trim()
      : undefined;

  let rawLeft: unknown;
  let rawRight: unknown;

  if (isObject(entry.ears)) {
    rawLeft = entry.ears.LEFT;
    rawRight = entry.ears.RIGHT;
  } else if ('left' in entry || 'right' in entry) {
    rawLeft = entry.left;
    rawRight = entry.right;
  } else {
    throw new Error('未识别的档案格式：缺少 ears（LEFT/RIGHT）或 left/right 字段');
  }

  const left = parseEarCompensation(rawLeft, 'LEFT', generatedAt);
  const right = parseEarCompensation(rawRight, 'RIGHT', generatedAt);

  if (!left && !right) {
    throw new Error('档案中至少需要包含左耳或右耳的补偿数据');
  }

  return { name, left, right, generatedAt };
}

/**
 * 解析并校验用户粘贴或上传的听力档案 JSON。
 * 返回至少 1 份可用档案；若格式或字段不合法则抛出明确中文错误。
 */
export function parseImportedProfiles(
  rawJson: string,
  now: Date = new Date(),
): ImportedProfileData[] {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    throw new Error('请粘贴 JSON 内容或选择本地 .json 文件');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('JSON 格式有误，请检查是否完整复制了首尾大括号');
  }

  if (!isObject(parsed)) {
    throw new Error('JSON 顶层必须是对象');
  }

  const fallbackGeneratedAt = now.toISOString();

  // 格式 3：全量备份 JSON（{ profiles: [...] }）
  if (Array.isArray(parsed.profiles)) {
    if (parsed.profiles.length === 0) {
      throw new Error('备份文件中的 profiles 列表为空');
    }
    const imported: ImportedProfileData[] = [];
    for (const item of parsed.profiles) {
      if (!isObject(item)) {
        throw new Error('备份文件中存在非对象格式的档案条目');
      }
      // 跳过全量备份中尚未测听的空档案
      const hasLeft = item.left !== null && item.left !== undefined;
      const hasRight = item.right !== null && item.right !== undefined;
      if (!hasLeft && !hasRight) continue;
      imported.push(parseSingleEntry(item, fallbackGeneratedAt));
    }
    if (imported.length === 0) {
      throw new Error('备份文件中没有包含有效测听数据的档案');
    }
    return imported;
  }

  // 格式 1（CompensationConfig）与格式 2（ProfileRecord）
  return [parseSingleEntry(parsed, fallbackGeneratedAt)];
}

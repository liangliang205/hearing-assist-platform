/**
 * 声音增强方案。
 *
 * 方案一（gain）：按听力曲线做增益补偿，已实现。
 * 方案二由桌面 Rust 内核渲染，浏览器仅支持增益补偿。
 */

import type { FrequencyThreshold } from './audiogram';

export type ProcessingScheme = 'gain' | 'frequencyLowering';

export interface SchemeCapability {
  key: ProcessingScheme;
  /** 面向用户的名称 */
  label: string;
  /** 一句话说明原理 */
  summary: string;
  /** 适合谁 */
  suitableFor: string;
  available: boolean;
  /** 补充说明（已实现方案的适用范围 / 未实现方案的计划） */
  plannedNote?: string;
}

export const PROCESSING_SCHEMES: readonly SchemeCapability[] = [
  {
    key: 'gain',
    label: '方案一 · 增益补偿',
    summary: '把对应频段的响度提上来，让原本听不清的声音变大。',
    suitableFor: '各频段都有残余听力、只是听阈升高的情况',
    available: true,
  },
  {
    key: 'frequencyLowering',
    label: '方案二 · 频率重映射',
    summary: '把高频能量搬移到你还听得见的中频区，保留信息而不是单纯放大。',
    suitableFor: '高频损失严重、放大也听不到辅音的情况',
    available: true,
    plannedNote: '桌面版支持系统、试听和导出。浏览器仅支持方案一。',
  },
] as const;

export function getScheme(key: ProcessingScheme): SchemeCapability {
  const found = PROCESSING_SCHEMES.find((item) => item.key === key);
  if (!found) throw new Error(`未知处理方案：${key}`);
  return found;
}

export function isSchemeAvailable(key: ProcessingScheme): boolean {
  return getScheme(key).available;
}

export type FrequencyLoweringStrategy = 'bandShift' | 'linearCompression' | 'nonlinearCompression';

/**
 * 方案二的参数规划结果。
 *
 * `implemented` 恒为 false：这个结构只做「参数规划」，真正的 STFT 搬移在桌面
 * Rust 引擎里执行，搬移量由引擎按半带宽推导（`shiftHz` 为 null 时）。
 */
export interface FrequencyLoweringPlan {
  implemented: false;
  strategy: FrequencyLoweringStrategy;
  /** 搬移量（Hz）；规划阶段为 null，由引擎按半带宽推导 */
  shiftHz: number | null;
  /** 起始频率：从这个频率往上开始搬移 */
  fmin: number;
  /** 上边界频率 */
  fmax: number;
  /** 选中的起始频率依据（哪个频点开始明显下降） */
  reason: string;
  note: string;
}

/** 有明显下降的判定阈值（dB HL）。 */
const LOWERING_THRESHOLD_DB = 40;

/**
 * 依据听力图规划频率重映射参数。
 *
 * 规则很简单：找出第一个「明显下降」的频点作为起始频率 fmin，
 * 把 fmin 以上的能量当作需要搬移的对象。真实算法还需要考虑残留听力上限、
 * 搬移后的音质与可懂度，这里只是把接口和默认值定下来。
 */
export function planFrequencyLowering(audiogram: FrequencyThreshold[]): FrequencyLoweringPlan {
  const affected = audiogram
    .filter((item) => (item.thresholdDbHl ?? 95) > LOWERING_THRESHOLD_DB)
    .map((item) => item.frequency)
    .sort((a, b) => a - b);

  const fmin = affected[0] ?? 4000;
  const reason =
    affected.length > 0
      ? `${fmin} Hz 起听阈超过 ${LOWERING_THRESHOLD_DB} dB，是第一个明显下降的频点`
      : `未发现超过 ${LOWERING_THRESHOLD_DB} dB 的明显下降，暂按 4000 Hz 预留`;

  return {
    implemented: false,
    strategy: 'bandShift',
    shiftHz: null,
    fmin,
    fmax: 8000,
    reason,
    note: '搬移量由桌面引擎按半带宽推导；浏览器不支持此方案，两个方案互斥。',
  };
}

/** 旧版半带宽规则必须让整个副本都落在正频率范围，实际格点仍由 Rust 校验。 */
export function canShiftFullBand(plan: FrequencyLoweringPlan): boolean {
  const width = plan.fmax - plan.fmin;
  const shift = plan.shiftHz ?? width / 2;
  return width >= 200 && shift >= 50 && plan.fmin > shift;
}

/**
 * 方案一（增益补偿）听感舒适度档位。
 *
 * 对应 3 频段 WDRC（600 / 1800 Hz LR4 分频）+ 5 ms 真峰值前瞻限幅的两套参数：
 * - balanced（均衡清晰 · 推荐，研究报告 M3）：轻声高频补偿充分，中大声平滑收敛；
 * - gentle（柔和舒适，研究报告 M4）：高频上限更温和，减少齿音刺激，适合长时间聆听。
 */
export type GainComfortPreset = 'balanced' | 'gentle';

export const DEFAULT_GAIN_COMFORT: GainComfortPreset = 'balanced';

export interface WdrcBandParams {
  /** 轻声段最大补偿上限（dB） */
  maxSoftGainDb: number;
  /** 压缩拐点（dBFS） */
  thresholdDb: number;
  /** 压缩比（> 1） */
  ratio: number;
  /** 起音时间（ms） */
  attackMs: number;
  /** 释放时间（ms） */
  releaseMs: number;
}

export interface GainComfortOption {
  key: GainComfortPreset;
  label: string;
  shortLabel: string;
  summary: string;
  suitableFor: string;
  crossoverHz: readonly [number, number];
  kneeDb: number;
  limiterCeilingDb: number;
  lookaheadMs: number;
  bands: {
    low: WdrcBandParams;
    mid: WdrcBandParams;
    high: WdrcBandParams;
  };
}

export const GAIN_COMFORT_PRESETS: readonly GainComfortOption[] = [
  {
    key: 'balanced',
    label: '均衡清晰（推荐）',
    shortLabel: '均衡清晰',
    summary: '3 频段动态压缩 + 5 ms 前瞻防爆音，轻声辅音清晰，大声自动收敛不削波。',
    suitableFor: '日常看视频、开会、听人声，兼顾高频清晰度与耐听度',
    crossoverHz: [600, 1800],
    kneeDb: 6,
    limiterCeilingDb: -1.0,
    lookaheadMs: 5.0,
    bands: {
      low: { maxSoftGainDb: 12, thresholdDb: -35, ratio: 1.35, attackMs: 10, releaseMs: 120 },
      mid: { maxSoftGainDb: 16, thresholdDb: -38, ratio: 1.75, attackMs: 8, releaseMs: 90 },
      high: { maxSoftGainDb: 26, thresholdDb: -44, ratio: 2.8, attackMs: 4, releaseMs: 60 },
    },
  },
  {
    key: 'gentle',
    label: '柔和舒适',
    shortLabel: '柔和舒适',
    summary: '高频补偿上限更温和、齿音压限更早介入，听感柔和不发尖。',
    suitableFor: '对齿音/尖锐人声敏感、或需要长时间连续佩戴聆听',
    crossoverHz: [600, 1800],
    kneeDb: 6,
    limiterCeilingDb: -1.0,
    lookaheadMs: 5.0,
    bands: {
      low: { maxSoftGainDb: 12, thresholdDb: -35, ratio: 1.35, attackMs: 10, releaseMs: 120 },
      mid: { maxSoftGainDb: 16, thresholdDb: -38, ratio: 1.8, attackMs: 8, releaseMs: 90 },
      high: { maxSoftGainDb: 19, thresholdDb: -45, ratio: 3.0, attackMs: 4, releaseMs: 60 },
    },
  },
] as const;

export function isGainComfortPreset(value: unknown): value is GainComfortPreset {
  return value === 'balanced' || value === 'gentle';
}

export function getGainComfortPreset(key?: GainComfortPreset | null): GainComfortOption {
  const target = isGainComfortPreset(key) ? key : DEFAULT_GAIN_COMFORT;
  return GAIN_COMFORT_PRESETS.find((item) => item.key === target) ?? GAIN_COMFORT_PRESETS[0];
}

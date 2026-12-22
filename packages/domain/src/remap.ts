import type { CompensationConfig, Ear, FrequencyThreshold } from './audiogram';

export type CopyLevel = -18 | -12 | -6 | null;
export type RemapMode = 'narrow' | 'gated' | 'compression';
export interface RemapSettings {
  mode: RemapMode;
  source: number;
  target: number;
  levels: Record<Ear, CopyLevel>;
}
export interface Candidate {
  source: number;
  target: number;
  ears: Ear[];
}
export const experimental: RemapSettings = {
  mode: 'narrow', source: 4000, target: 2000, levels: { LEFT: -18, RIGHT: -18 },
};

// 仅用实际响应的锚点，导入记录的未响应上限可能是补值。
function supports(points: FrequencyThreshold[], source: number, target: number) {
  const threshold = (hz: number) => {
    const matches = points.filter((point) => point.frequency === hz);
    return matches.length === 1 ? matches[0].thresholdDbHl : null;
  };
  const a = threshold(target), b = threshold(target + 1000);
  const c = threshold(source), d = threshold(source + 2000);
  if (a == null || b == null || c == null || d == null) return false;
  return [a,b,c,d].every(Number.isFinite) && Math.min(c,d) - Math.max(a,b) >= 20;
}

export function candidates(config: CompensationConfig): Candidate[] {
  const windows: Candidate[] = [];
  for (const source of [4000, 6000]) {
    for (const target of [3000, 2000]) {
      if (source <= target + 1000) continue;
      const ears = (['LEFT','RIGHT'] as const).filter((ear) =>
        supports(config.ears[ear]?.audiogram ?? [], source, target));
      if (ears.length) windows.push({ source, target, ears });
    }
  }
  return windows.sort((a,b) => b.ears.length - a.ears.length ||
    (a.source - a.target) - (b.source - b.target));
}

export function withRemap(config: CompensationConfig, settings: RemapSettings): CompensationConfig {
  const compression = settings.mode === 'compression';
  return {
    ...config,
    frequencyLowering: {
      enabled: true, fmin: compression ? 3000 : settings.source,
      fmax: compression ? 8000 : settings.source + 1000,
      shiftHz: compression ? null : settings.source - settings.target,
      note: '实验设置，未做临床标定',
      advanced: {
        mode: settings.mode,
        leftDb: config.ears.LEFT ? settings.levels.LEFT : null,
        rightDb: config.ears.RIGHT ? settings.levels.RIGHT : null,
      },
    },
  };
}

// Restore only recognized draft values for the same version of a local profile.
export function readRemap(raw: string | null): RemapSettings | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!['narrow','gated','compression'].includes(value.mode) ||
      ![4000,6000].includes(value.source) || ![2000,3000].includes(value.target) ||
      value.source <= value.target + 1000 ||
      ![value.levels.LEFT,value.levels.RIGHT].every(v => [null,-18,-12,-6].includes(v)) ||
      (!value.levels.LEFT && !value.levels.RIGHT)) return null;
    return value;
  } catch {
    return null;
  }
}

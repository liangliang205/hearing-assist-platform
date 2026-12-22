import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FrequencyThreshold } from './audiogram';
import {
  canShiftFullBand,
  DEFAULT_GAIN_COMFORT,
  GAIN_COMFORT_PRESETS,
  getGainComfortPreset,
  getScheme,
  isGainComfortPreset,
  isSchemeAvailable,
  planFrequencyLowering,
  PROCESSING_SCHEMES,
} from './schemes';

function threshold(frequency: number, value: number | null): FrequencyThreshold {
  return {
    frequency,
    thresholdDbHl: value,
    maxLevelTestedDbHl: value ?? 90,
    heardCount: value === null ? 0 : 1,
  };
}

describe('PROCESSING_SCHEMES', () => {
  it('提供两个方案，都已可用', () => {
    assert.equal(PROCESSING_SCHEMES.length, 2);

    const gain = getScheme('gain');
    assert.equal(gain.available, true);

    const lowering = getScheme('frequencyLowering');
    assert.equal(lowering.available, true);
    assert.ok(lowering.plannedNote, '方案二应说明桌面与浏览器的能力差异');
  });

  it('isSchemeAvailable 与定义一致', () => {
    assert.equal(isSchemeAvailable('gain'), true);
    assert.equal(isSchemeAvailable('frequencyLowering'), true);
  });

  it('未知方案抛错', () => {
    // @ts-expect-error 故意传入非法值
    assert.throws(() => getScheme('unknown'), /未知处理方案/);
  });
});

describe('planFrequencyLowering', () => {
  it('以第一个明显下降的频点作为起始频率', () => {
    const plan = planFrequencyLowering([
      threshold(250, 15),
      threshold(500, 20),
      threshold(1000, 30),
      threshold(2000, 45),
      threshold(4000, 70),
      threshold(8000, 80),
    ]);

    assert.equal(plan.implemented, false);
    assert.equal(plan.fmin, 2000);
    assert.equal(plan.fmax, 8000);
    assert.equal(plan.shiftHz, null);
    assert.ok(plan.reason.includes('2000 Hz'));
  });

  it('未测出的频点按明显下降处理', () => {
    const plan = planFrequencyLowering([
      threshold(250, 20),
      threshold(500, 20),
      threshold(1000, 20),
      threshold(2000, 20),
      threshold(4000, null),
      threshold(8000, null),
    ]);
    assert.equal(plan.fmin, 4000);
  });

  it('没有明显下降时按 4000 Hz 预留', () => {
    const plan = planFrequencyLowering([
      threshold(500, 15),
      threshold(1000, 20),
      threshold(2000, 25),
      threshold(4000, 30),
    ]);
    assert.equal(plan.fmin, 4000);
    assert.ok(plan.reason.includes('未发现'));
  });

  it('参数规划不返回可用位移量（由引擎按半带宽推导）', () => {
    const plan = planFrequencyLowering([threshold(4000, 80)]);
    assert.equal(plan.shiftHz, null);
    assert.equal(plan.strategy, 'bandShift');
    assert.ok(plan.note.includes('桌面引擎'));
  });
});

describe('canShiftFullBand', () => {
  it('拒绝会搬到零频以下的频段和空频段，保留基线', () => {
    for (const hz of [1000, 2000, 8000]) {
      assert.equal(canShiftFullBand(planFrequencyLowering([threshold(hz, 60)])), false);
    }
    assert.equal(canShiftFullBand(planFrequencyLowering([threshold(4000, 60)])), true);
  });
});

describe('GAIN_COMFORT_PRESETS（方案一舒适度档位）', () => {
  it('提供均衡清晰（默认）与柔和舒适两档，且柔和档高频更温和', () => {
    assert.equal(GAIN_COMFORT_PRESETS.length, 2);
    assert.equal(DEFAULT_GAIN_COMFORT, 'balanced');

    const balanced = getGainComfortPreset('balanced');
    const gentle = getGainComfortPreset('gentle');
    assert.equal(balanced.key, 'balanced');
    assert.equal(gentle.key, 'gentle');
    assert.ok(gentle.bands.high.maxSoftGainDb < balanced.bands.high.maxSoftGainDb);
    assert.ok(gentle.bands.high.ratio >= balanced.bands.high.ratio);
    assert.equal(balanced.lookaheadMs, 5);
    assert.equal(gentle.lookaheadMs, 5);
  });

  it('缺失或未知值回退到默认档位，兼容旧配置', () => {
    assert.equal(getGainComfortPreset(undefined).key, 'balanced');
    assert.equal(getGainComfortPreset(null).key, 'balanced');
    assert.equal(isGainComfortPreset('gentle'), true);
    assert.equal(isGainComfortPreset('balanced'), true);
    assert.equal(isGainComfortPreset('unknown'), false);
  });
});

import { candidates, experimental, withRemap, readRemap } from './remap';
import type { CompensationConfig } from './audiogram';

describe('双耳实验频带', () => {
  const graph = (high: number | null) => [threshold(2000,20), threshold(3000,25),
    threshold(4000,45), threshold(6000,high), threshold(8000,70)];
  const config = (left: FrequencyThreshold[], right?:FrequencyThreshold[]) => ({
    ears: { LEFT: { audiogram:left }, RIGHT: right ? {audiogram:right} : null },
  }) as CompensationConfig;

  it('优先共同候选，拒绝缺测、重复与未响应锚点', () => {
    const shared = candidates(config(graph(60), graph(55)));
    assert.deepEqual(shared[0],{source:4000,target:2000,ears:['LEFT','RIGHT']});
    assert.equal(candidates(config(graph(null))).length,0);
    assert.equal(candidates(config(graph(60).filter(v=>v.frequency!==3000))).length,0);
    assert.equal(candidates(config([...graph(60), threshold(6000,20)])).length,0);
    assert.deepEqual(candidates(config(graph(null),graph(60)))[0].ears,['RIGHT']);
  });
  it('未测侧无副本，压缩使用固定拐点',()=>{
    const result=withRemap(config(graph(60)),{...experimental,mode:'compression'}).frequencyLowering;
    assert.equal(result.advanced?.rightDb,null);
    assert.equal(result.fmin,3000);
    assert.equal(result.fmax,8000);
    assert.equal(result.shiftHz,null);
  });
  it('无效的历史设置不进入处理链',()=>{
    assert.equal(readRemap('{'),null);
    assert.equal(readRemap(JSON.stringify({...experimental,levels:{LEFT:12,RIGHT:null}})),null);
    assert.deepEqual(readRemap(JSON.stringify(experimental)),experimental);
  });
});
